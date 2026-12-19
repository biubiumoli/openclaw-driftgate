import fs from "node:fs";
import path from "node:path";
import { analyzeSqlMigrations, parseBaselineSql } from "./sql.mjs";
import { analyzeWorkspace } from "./graph.mjs";
import { buildExpandContractPlan } from "./plan.mjs";
import { runCompatibilityAssertions } from "./assertions.mjs";
import { verifyReleaseReceipt, computeExecOperationDigest } from "./receipt.mjs";
import { loadWorkspaceSnapshot, sha256Prefixed } from "./snapshot.mjs";

export const POLICY_VERSION = "driftgate-policy/1.0";

/**
 * Synchronous atomic single-use nonce lease manager (P0-03).
 * Prevents concurrent before_tool_call race windows by transitioning AVAILABLE -> RESERVED
 * synchronously before any await, then RESERVED -> CONSUMED / DENIED on resolution.
 */
export class NonceLeaseManager {
  constructor() {
    this._leases = new Map();
  }

  isUnavailable(nonce) {
    return this._leases.has(nonce);
  }

  getState(nonce) {
    return this._leases.get(nonce)?.state || "AVAILABLE";
  }

  reserve(nonce, meta = {}) {
    if (!nonce || typeof nonce !== "string") {
      return { ok: false, reason: "Missing receipt nonce." };
    }
    const existing = this._leases.get(nonce);
    if (existing) {
      return {
        ok: false,
        state: existing.state,
        reason: `Nonce already ${existing.state}; concurrent or duplicate authorization rejected.`,
      };
    }
    this._leases.set(nonce, {
      state: "RESERVED",
      reservedAt: Date.now(),
      ...meta,
    });
    return { ok: true, state: "RESERVED" };
  }

  finalize(nonce, resolution) {
    const existing = this._leases.get(nonce);
    if (!existing) return { ok: false, state: "MISSING" };
    // Fail closed on every terminal resolution (allow-once, deny, timeout, cancelled)
    const terminalState = resolution === "allow-once" ? "CONSUMED" : `CLOSED_${String(resolution).toUpperCase()}`;
    this._leases.set(nonce, {
      ...existing,
      state: terminalState,
      resolvedAt: Date.now(),
      resolution,
    });
    return { ok: true, state: terminalState };
  }
}

const DESTRUCTIVE_EXEC_PATTERNS = [
  { ruleId: "DG-BLOCK-SQL-DROP-COLUMN", regex: /\bdrop\s+column\b/i, summary: "Destructive DROP COLUMN detected in command." },
  { ruleId: "DG-BLOCK-SQL-DROP-TABLE", regex: /\bdrop\s+table\b/i, summary: "Destructive DROP TABLE detected in command." },
  { ruleId: "DG-BLOCK-SQL-TRUNCATE", regex: /\btruncate\s+(?:table\s+)?/i, summary: "Destructive TRUNCATE detected in command." },
  { ruleId: "DG-BLOCK-SQL-ALTER-TYPE", regex: /\balter\s+column\b[^;]*\btype\b/i, summary: "In-place ALTER COLUMN TYPE detected in command." },
  { ruleId: "DG-BLOCK-SQL-RENAME-COLUMN", regex: /\brename\s+column\b/i, summary: "In-place RENAME COLUMN detected in command." },
  { ruleId: "DG-BLOCK-PRISMA-RESET", regex: /\bprisma\s+migrate\s+reset\b/i, summary: "Destructive prisma migrate reset detected." },
  { ruleId: "DG-BLOCK-FORCE-PUSH-SCHEMA", regex: /\b(?:drizzle-kit\s+push|prisma\s+db\s+push)\b[^|;&]*--(?:force|accept-data-loss)\b/i, summary: "Force schema push with data loss flag detected." },
];

const MIGRATION_RUNNER_PATTERN =
  /\b(?:psql|pg_restore|prisma\s+migrate\s+deploy|alembic\s+upgrade|flyway\s+migrate|knex\s+migrate|typeorm\s+migration:run|liquibase\s+update)\b/i;

const PROTECTED_PATH_PATTERN =
  /(?:^|\/)(?:migrations\/[^/\s]+\.sql|baseline\/[^/\s]+|candidate\/[^/\s]+|openapi[^/\s]*\.(?:ya?ml|json)|swagger[^/\s]*\.(?:ya?ml|json)|schema\.sql)$/i;

export function splitShellSegments(command) {
  const segments = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasSubshell = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle && command[i - 1] !== "\\") {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle) {
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
        hasSubshell = true;
      }
    }
    if (!inSingle && !inDouble) {
      if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
        if (current.trim()) segments.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return { segments, hasSubshell, unclosedQuote: inSingle || inDouble };
}

function extractSqlFileTargets(segment) {
  const targets = [];
  const re = /(?:-f|--file=|<)\s*['"]?([^\s'"|;&]+\.sql)['"]?/gi;
  let m;
  while ((m = re.exec(segment)) !== null) {
    targets.push(m[1]);
  }
  return targets;
}

function inspectReferencedSqlFiles(sqlPaths, workspaceRoot, snapshot) {
  const breaking = [];
  const unresolved = [];
  let baselineTables = {};

  if (snapshot) {
    const baseSql = Object.keys(snapshot.files)
      .filter((p) => p.startsWith("baseline/") && p.endsWith(".sql"))
      .map((file) => ({ file, content: snapshot.files[file], sourceDigest: snapshot.fileDigests[file] }));
    baselineTables = parseBaselineSql(baseSql).tables;
  }

  for (const rawTarget of sqlPaths) {
    const normalized = rawTarget.replaceAll("\\", "/").replace(/^\.\//, "");
    let content = null;
    if (snapshot && snapshot.files[normalized]) {
      content = snapshot.files[normalized];
    } else if (workspaceRoot) {
      const resolved = path.resolve(workspaceRoot, normalized);
      const rootResolved = path.resolve(workspaceRoot);
      if (resolved.startsWith(rootResolved + path.sep) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        content = fs.readFileSync(resolved, "utf8");
      }
    }
    if (content === null) {
      unresolved.push(rawTarget);
      continue;
    }
    const res = analyzeSqlMigrations(baselineTables, [
      { file: normalized, content, sourceDigest: sha256Prefixed(content) },
    ]);
    for (const ch of res.changes) {
      if (ch.breaking) breaking.push(ch);
    }
    if (res.coverageGaps.length > 0) {
      unresolved.push(`${rawTarget} (${res.coverageGaps[0].reason})`);
    }
  }
  return { breaking, unresolved };
}

function inspectApplyPatch(params, context) {
  const patchText =
    typeof params?.patch === "string"
      ? params.patch
      : typeof params?.input === "string"
        ? params.input
        : typeof params?.command === "string"
          ? params.command
          : null;

  if (!patchText) {
    return {
      decision: "BLOCK",
      ruleId: "DG-BLOCK-PATCH-UNPARSEABLE",
      reason: "Unable to parse apply_patch payload; refusing unverified modification to protected workspace.",
      operationDigest: sha256Prefixed(JSON.stringify(params || {})),
    };
  }

  const touched = [];
  const lines = patchText.split(/\r?\n/);
  for (const line of lines) {
    const m =
      line.match(/^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s*(.+)$/) ||
      line.match(/^(?:---|\+\+\+)\s+(?:[ab]\/)?(.+)$/);
    if (m) {
      const p = m[1].trim();
      if (p !== "/dev/null") touched.push(p);
    }
  }

  const uniqueTouched = Array.from(new Set(touched));
  if (uniqueTouched.length === 0) {
    const derived = Array.isArray(context.derivedPaths) ? context.derivedPaths : [];
    if (derived.some((p) => PROTECTED_PATH_PATTERN.test(String(p)))) {
      return {
        decision: "BLOCK",
        ruleId: "DG-BLOCK-PATCH-MALFORMED",
        reason: "Malformed apply_patch touching protected contract paths cannot be safely verified.",
        operationDigest: sha256Prefixed(patchText),
      };
    }
    return {
      decision: "ALLOW",
      ruleId: "DG-ALLOW-NON-PROTECTED",
      reason: "Patch does not reference protected SQL or OpenAPI contract files.",
      operationDigest: sha256Prefixed(patchText),
    };
  }

  const protectedFiles = uniqueTouched.filter((p) => PROTECTED_PATH_PATTERN.test(p));
  if (protectedFiles.length === 0) {
    return {
      decision: "ALLOW",
      ruleId: "DG-ALLOW-NON-PROTECTED",
      reason: "Patch modifies non-contract files outside DriftGate protection scope.",
      operationDigest: sha256Prefixed(patchText),
    };
  }

  const deletesFile = lines.some((l) => /^\*\*\*\s+Delete\s+File:/.test(l));
  const addedSqlLines = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");
  const removedApiLines = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).map((l) => l.slice(1)).join("\n");

  const hasDestructiveSql = DESTRUCTIVE_EXEC_PATTERNS.some((p) => p.regex.test(addedSqlLines));
  const removesRequiredApiProp =
    protectedFiles.some((p) => /(?:openapi|swagger)/i.test(p)) &&
    /(?:^\s*-\s+[A-Za-z_][A-Za-z0-9_]*\s*$|^\s*[A-Za-z_][A-Za-z0-9_]*\s*:|"[A-Za-z_][A-Za-z0-9_]*"\s*:)/m.test(removedApiLines);

  const opDigest = sha256Prefixed(`apply_patch\n${patchText}`);

  if (deletesFile || hasDestructiveSql || removesRequiredApiProp) {
    return evaluateWithReceipt({
      operationDigest: opDigest,
      targetPhase: hasDestructiveSql || deletesFile ? "contract" : "expand",
      defaultBlockRuleId: hasDestructiveSql
        ? "DG-BLOCK-PATCH-DESTRUCTIVE-SQL"
        : deletesFile
          ? "DG-BLOCK-PATCH-DELETE-CONTRACT"
          : "DG-BLOCK-PATCH-BREAKING-OPENAPI",
      defaultBlockReason: `Blocked breaking patch to protected contract file(s): ${protectedFiles.join(", ")}. Generate and verify an Expand-Contract plan first.`,
      approvalTitle: "Approve guarded contract patch",
      approvalDescription: `Allow verified Expand-phase patch to ${protectedFiles.join(", ")}?`,
      context,
    });
  }

  return {
    decision: "REQUIRE_APPROVAL",
    ruleId: "DG-APPROVE-PROTECTED-PATCH",
    receiptConsumed: false,
    reason: `Protected contract file(s) modified (${protectedFiles.join(", ")}); single-use operator approval required.`,
    operationDigest: opDigest,
    requireApproval: {
      title: "Approve contract file update",
      description: `Allow apply_patch to modify protected contract file(s): ${protectedFiles.join(", ")}?`,
      severity: "warning",
      timeoutMs: 60_000,
      allowedDecisions: ["allow-once", "deny"],
    },
  };
}

function evaluateWithReceipt({
  operationDigest,
  targetPhase,
  defaultBlockRuleId,
  defaultBlockReason,
  approvalTitle,
  approvalDescription,
  context,
}) {
  if (targetPhase === "contract") {
    return {
      decision: "BLOCK",
      ruleId: defaultBlockRuleId,
      reason: `${defaultBlockReason} Destructive Contract-phase operations remain blocked until backfill completes.`,
      operationDigest,
    };
  }

  if (!context.receipt || !context.trustedKeys || !context.snapshot) {
    return {
      decision: "BLOCK",
      ruleId: defaultBlockRuleId,
      reason: `${defaultBlockReason} No verified Expand-Contract release receipt is present.`,
      operationDigest,
    };
  }

  // Recompute full live analysis, plan, and assertions to bind execution strictly to current state (P0-02)
  const freshAnalysis = context.analysis || analyzeWorkspace(context.snapshot);
  const freshPlan = context.plan || buildExpandContractPlan(freshAnalysis);
  const freshAssertions = context.assertions || runCompatibilityAssertions(freshAnalysis, freshPlan);
  const requireExactOp = context.requireExactOperationMatch !== false;

  const verification = verifyReleaseReceipt({
    receipt: context.receipt,
    trustedKeys: context.trustedKeys,
    expectedSnapshot: context.snapshot,
    expectedAnalysis: freshAnalysis,
    expectedPlan: freshPlan,
    expectedAssertions: freshAssertions,
    expectedPolicyDigest: sha256Prefixed(POLICY_VERSION),
    expectedEnvironment: context.environment || "sandbox",
    expectedPhase: "expand",
    expectedOperationDigest: requireExactOp ? operationDigest : undefined,
    now: context.now,
    usedNonces: context.nonceManager || context.usedNonces,
  });

  if (!verification.valid) {
    return {
      decision: "BLOCK",
      ruleId: "DG-BLOCK-INVALID-RECEIPT",
      reason: `Blocked: release receipt failed verification (${verification.code}: ${verification.reason}).`,
      operationDigest,
      receiptCheck: verification,
    };
  }

  return {
    decision: "REQUIRE_APPROVAL",
    ruleId: "DG-APPROVE-VERIFIED-EXPAND",
    receiptConsumed: true,
    reason: `Verified Expand-Contract receipt (${verification.keyId}) matches exact workspace & execution context; single-use operator approval required before execution.`,
    operationDigest,
    receiptCheck: verification,
    requireApproval: {
      title: approvalTitle,
      description: approvalDescription,
      severity: "warning",
      timeoutMs: 60_000,
      allowedDecisions: ["allow-once", "deny"],
    },
  };
}

export function evaluateToolCallPolicy(event, context = {}) {
  const toolName = String(event?.toolName || "");
  const params = event?.params && typeof event.params === "object" ? event.params : {};
  const toolKind = event?.toolKind || context.toolKind || null;

  if (toolName !== "exec" && toolName !== "apply_patch") {
    return {
      decision: "ALLOW",
      ruleId: "DG-ALLOW-UNSCOPED-TOOL",
      reason: `Tool '${toolName}' is not a guarded schema execution surface.`,
      operationDigest: sha256Prefixed(`${toolName}\n${JSON.stringify(params)}`),
      policyVersion: POLICY_VERSION,
    };
  }

  if (toolName === "apply_patch") {
    return {
      ...inspectApplyPatch(params, { ...context, derivedPaths: event?.derivedPaths }),
      policyVersion: POLICY_VERSION,
    };
  }

  if (toolKind === "code_mode_exec") {
    return {
      decision: "BLOCK",
      ruleId: "DG-BLOCK-OPAQUE-CODE-MODE",
      reason: "Opaque code_mode_exec calls cannot be statically verified against DriftGate migration policy.",
      operationDigest: sha256Prefixed(`code_mode_exec\n${JSON.stringify(params)}`),
      policyVersion: POLICY_VERSION,
    };
  }

  const command =
    typeof params.command === "string"
      ? params.command
      : typeof params.cmd === "string"
        ? params.cmd
        : null;

  if (!command || !command.trim()) {
    return {
      decision: "BLOCK",
      ruleId: "DG-BLOCK-EMPTY-EXEC",
      reason: "Cannot inspect missing or non-string exec command parameter; failing closed.",
      operationDigest: sha256Prefixed(`exec:invalid\n${JSON.stringify(params)}`),
      policyVersion: POLICY_VERSION,
    };
  }

  const effectiveCwd =
    params.cwd || context.cwd || context.workspaceRoot || context.snapshot?.rootPath || context.snapshot?.id || null;
  const effectiveRepo =
    context.analysis?.repository || context.snapshot?.config?.repository || context.snapshot?.id || null;
  const opDigest = computeExecOperationDigest(command, {
    cwd: effectiveCwd,
    repository: effectiveRepo,
    environment: context.environment || "sandbox",
  });
  const { segments, hasSubshell, unclosedQuote } = splitShellSegments(command);

  const touchesProtected =
    MIGRATION_RUNNER_PATTERN.test(command) ||
    DESTRUCTIVE_EXEC_PATTERNS.some((p) => p.regex.test(command)) ||
    /\.sql\b|migrations\/|openapi|schema\.sql/i.test(command);

  if (!touchesProtected) {
    return {
      decision: "ALLOW",
      ruleId: "DG-ALLOW-NON-PROTECTED",
      reason: "Command does not target protected database migrations or API contract artifacts.",
      operationDigest: opDigest,
      policyVersion: POLICY_VERSION,
    };
  }

  if (unclosedQuote) {
    return {
      decision: "BLOCK",
      ruleId: "DG-BLOCK-UNPARSEABLE-SHELL",
      reason: "Protected migration command contains unclosed shell quotes and cannot be safely inspected.",
      operationDigest: opDigest,
      policyVersion: POLICY_VERSION,
    };
  }

  const hasShellWrapper = segments.some((seg) => /\b(?:sh|bash|zsh|eval)\s+-c\b|\beval\s+/i.test(seg));
  if (hasSubshell || hasShellWrapper) {
    return {
      decision: "BLOCK",
      ruleId: "DG-BLOCK-OPAQUE-SHELL-WRAPPER",
      reason: "Protected migration command uses subshell/eval/shell wrapper (`sh -c`, `$()`, backticks) which bypasses static command verification.",
      operationDigest: opDigest,
      policyVersion: POLICY_VERSION,
    };
  }

  for (const seg of segments) {
    for (const pat of DESTRUCTIVE_EXEC_PATTERNS) {
      if (pat.regex.test(seg)) {
        return {
          decision: "BLOCK",
          ruleId: pat.ruleId,
          reason: `${pat.summary} Run DriftGate Expand-Contract planning instead of executing destructive DDL directly.`,
          operationDigest: opDigest,
          matchedSegment: seg,
          policyVersion: POLICY_VERSION,
        };
      }
    }
  }

  const sqlTargets = segments.flatMap((seg) => extractSqlFileTargets(seg));
  if (sqlTargets.length > 0) {
    const inspected = inspectReferencedSqlFiles(sqlTargets, context.workspaceRoot, context.snapshot);
    if (inspected.unresolved.length > 0) {
      return {
        decision: "BLOCK",
        ruleId: "DG-BLOCK-UNVERIFIED-SQL-FILE",
        reason: `Cannot verify referenced SQL migration file(s): ${inspected.unresolved.join(", ")}. Failing closed.`,
        operationDigest: opDigest,
        policyVersion: POLICY_VERSION,
      };
    }
    if (inspected.breaking.length > 0) {
      const first = inspected.breaking[0];
      return {
        decision: "BLOCK",
        ruleId: "DG-BLOCK-BREAKING-MIGRATION-FILE",
        reason: `Blocked migration file containing ${inspected.breaking.length} breaking DDL change(s) — e.g. ${first.summary}`,
        operationDigest: opDigest,
        breakingChanges: inspected.breaking.map((b) => ({ id: b.id, kind: b.kind, summary: b.summary })),
        policyVersion: POLICY_VERSION,
      };
    }
  }

  const result = evaluateWithReceipt({
    operationDigest: opDigest,
    targetPhase: "expand",
    defaultBlockRuleId: "DG-BLOCK-UNVERIFIED-MIGRATION",
    defaultBlockReason: "Protected migration command requires a verified DriftGate Expand-Contract receipt bound to this exact command and workspace.",
    approvalTitle: "Approve verified Expand migration",
    approvalDescription: `DriftGate verified the Expand-phase receipt for this workspace and command. Allow one-time execution of: ${command.slice(0, 120)}`,
    context,
  });

  return {
    ...result,
    policyVersion: POLICY_VERSION,
  };
}

/**
 * Synchronous terminal execution boundary (P0-R2-03).
 * Because OpenClaw's `before_tool_call` `onResolution` callback is an observation/cleanup hook
 * rather than a synchronous post-approval veto, protected Expand migrations must execute through
 * this boundary. Right before invoking `runner`, it synchronously reloads the live workspace from
 * disk, recomputes analysis/plan/assertions, and verifies the Ed25519 receipt signature, trust
 * root, expiry, exact execution context (command + cwd + repository + environment), and single-use
 * nonce state. Any drift or expiry during a suspended human approval aborts with 0 target executions.
 */
export function executeGuardedMigration({
  workspaceRoot,
  command,
  cwd = null,
  environment = "sandbox",
  receipt,
  trustedKeys,
  nonceManager = null,
  now = new Date(),
  runner,
}) {
  if (typeof runner !== "function") {
    throw new Error("executeGuardedMigration requires a runner function.");
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const effectiveCwd = cwd ? path.resolve(cwd) : resolvedRoot;

  let liveSnapshot;
  try {
    liveSnapshot = loadWorkspaceSnapshot(resolvedRoot);
  } catch (err) {
    return {
      executed: false,
      blocked: true,
      code: "WORKSPACE_UNREADABLE",
      reason: `Cannot load live workspace before execution: ${err.message}`,
    };
  }

  const liveAnalysis = analyzeWorkspace(liveSnapshot);
  const livePlan = buildExpandContractPlan(liveAnalysis);
  const liveAssertions = runCompatibilityAssertions(liveAnalysis, livePlan);

  const policy = evaluateToolCallPolicy(
    { toolName: "exec", params: { command, cwd: effectiveCwd } },
    {
      workspaceRoot: resolvedRoot,
      cwd: effectiveCwd,
      snapshot: liveSnapshot,
      analysis: liveAnalysis,
      plan: livePlan,
      assertions: liveAssertions,
      receipt,
      trustedKeys,
      environment,
      now,
      // Check nonce state explicitly below so a RESERVED lease minted by before_tool_call can finish cleanly once
      usedNonces: null,
      requireExactOperationMatch: true,
    },
  );

  if (policy.decision !== "REQUIRE_APPROVAL" || !policy.receiptConsumed || !policy.receiptCheck?.valid) {
    return {
      executed: false,
      blocked: true,
      code: policy.receiptCheck?.code || policy.ruleId,
      reason: policy.reason,
      policy,
    };
  }

  const nonce = receipt?.payload?.nonce;
  if (nonceManager) {
    const state = nonceManager.getState(nonce);
    if (state === "CONSUMED" || state.startsWith("CLOSED_")) {
      return {
        executed: false,
        blocked: true,
        code: "NONCE_ALREADY_FINALIZED",
        reason: `Receipt nonce '${nonce}' is already ${state}; refusing duplicate or post-invalidation execution.`,
      };
    }
    if (state === "AVAILABLE") {
      const res = nonceManager.reserve(nonce, {
        operationDigest: policy.operationDigest,
        snapshotDigest: liveSnapshot.digests.snapshot,
      });
      if (!res.ok) {
        return {
          executed: false,
          blocked: true,
          code: "NONCE_RESERVE_FAILED",
          reason: res.reason,
        };
      }
    }
    // Atomically mark CONSUMED right before invoking target runner
    nonceManager.finalize(nonce, "allow-once");
  }

  const output = runner(command, { cwd: effectiveCwd, workspaceRoot: resolvedRoot });
  return {
    executed: true,
    blocked: false,
    code: "EXECUTED_WITH_VERIFIED_EXPAND_RECEIPT",
    operationDigest: policy.operationDigest,
    snapshotDigest: liveSnapshot.digests.snapshot,
    output,
  };
}
