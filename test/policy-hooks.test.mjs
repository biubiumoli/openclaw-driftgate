import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  loadWorkspaceSnapshot,
  applyFileOverrides,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  evaluateToolCallPolicy,
  executeGuardedMigration,
  generateSigningIdentity,
  signReleaseReceipt,
  AuditLedger,
  NonceLeaseManager,
} from "../src/core/index.mjs";
import { createDriftGateTools, createRuntimeState } from "../src/tools.mjs";
import { createBeforeToolCallHandler, createAfterToolCallHandler } from "../src/hooks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BILLING_DIR = path.resolve(__dirname, "../fixtures/billing");
const AUTH_DIR = path.resolve(__dirname, "../fixtures/auth");

test("Policy blocks inline destructive SQL, shell chaining, subshells, code_mode_exec, and breaking SQL files", () => {
  const snap = loadWorkspaceSnapshot(BILLING_DIR);

  const cases = [
    { name: "inline DROP COLUMN", event: { toolName: "exec", params: { command: 'psql -c "ALTER TABLE invoices DROP COLUMN legacy_tax_rate;"' } }, rule: "DG-BLOCK-SQL-DROP-COLUMN" },
    { name: "shell chained DROP TABLE", event: { toolName: "exec", params: { command: 'echo "starting" && psql -c "DROP TABLE invoices;"' } }, rule: "DG-BLOCK-SQL-DROP-TABLE" },
    { name: "opaque sh -c wrapper", event: { toolName: "exec", params: { command: 'sh -c "psql -f candidate/migrations/0042_billing_v2.sql"' } }, rule: "DG-BLOCK-OPAQUE-SHELL-WRAPPER" },
    { name: "subshell expansion", event: { toolName: "exec", params: { command: "psql -f $(echo candidate/migrations/0042_billing_v2.sql)" } }, rule: "DG-BLOCK-OPAQUE-SHELL-WRAPPER" },
    { name: "unclosed shell quote", event: { toolName: "exec", params: { command: 'psql -c "ALTER TABLE invoices' } }, rule: "DG-BLOCK-UNPARSEABLE-SHELL" },
    { name: "code_mode_exec fail closed", event: { toolName: "exec", toolKind: "code_mode_exec", params: { code: "runMigration()" } }, rule: "DG-BLOCK-OPAQUE-CODE-MODE" },
    { name: "breaking SQL migration file", event: { toolName: "exec", params: { command: 'psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql' } }, rule: "DG-BLOCK-BREAKING-MIGRATION-FILE" },
    { name: "missing SQL file fails closed", event: { toolName: "exec", params: { command: "psql -f candidate/migrations/nonexistent_999.sql" } }, rule: "DG-BLOCK-UNVERIFIED-SQL-FILE" },
  ];

  for (const tc of cases) {
    const res = evaluateToolCallPolicy(tc.event, { snapshot: snap, workspaceRoot: BILLING_DIR });
    assert.equal(res.decision, "BLOCK", `Expected BLOCK for ${tc.name}, got ${res.decision}`);
    assert.equal(res.ruleId, tc.rule);
  }

  const safeRes = evaluateToolCallPolicy(
    { toolName: "exec", params: { command: "git status --short" } },
    { snapshot: snap, workspaceRoot: BILLING_DIR },
  );
  assert.equal(safeRes.decision, "ALLOW");
});

test("apply_patch blocks breaking OpenAPI removal, destructive SQL, contract deletion, and malformed derivedPaths", () => {
  const snap = loadWorkspaceSnapshot(BILLING_DIR);

  const breakingApiPatch = `*** Update File: candidate/openapi.yaml\n@@\n-        currency_code:\n-          type: string\n+        currency:\n+          type: string`;
  assert.equal(evaluateToolCallPolicy({ toolName: "apply_patch", params: { patch: breakingApiPatch } }, { snapshot: snap }).ruleId, "DG-BLOCK-PATCH-BREAKING-OPENAPI");

  const dropSqlPatch = `*** Add File: candidate/migrations/0043_drop.sql\n+ALTER TABLE public.invoices DROP COLUMN legacy_tax_rate;`;
  assert.equal(evaluateToolCallPolicy({ toolName: "apply_patch", params: { patch: dropSqlPatch } }, { snapshot: snap }).ruleId, "DG-BLOCK-PATCH-DESTRUCTIVE-SQL");

  const deleteContractPatch = `*** Delete File: baseline/schema.sql`;
  assert.equal(evaluateToolCallPolicy({ toolName: "apply_patch", params: { patch: deleteContractPatch } }, { snapshot: snap }).ruleId, "DG-BLOCK-PATCH-DELETE-CONTRACT");

  const malformedDerived = evaluateToolCallPolicy(
    { toolName: "apply_patch", params: { patch: "garbage-no-headers" }, derivedPaths: ["candidate/openapi.yaml"] },
    { snapshot: snap },
  );
  assert.equal(malformedDerived.ruleId, "DG-BLOCK-PATCH-MALFORMED");
});

test("P0-01 & P0-02: Production refuses missing/invalid external trust root; config change and wrong target command invalidate execution authorization", async () => {
  const ledger = new AuditLedger();
  // Production with non-existent trustedKeyPath MUST refuse signing (never self-trust!)
  const prodState = createRuntimeState({ workspaceRoot: BILLING_DIR, environment: "production", trustedKeyPath: "/nonexistent/keys.json" }, ledger);
  const prodTools = Object.fromEntries(createDriftGateTools(prodState).map((t) => [t.name, t]));
  const resMissing = await prodTools.driftgate_sign_release_gate.execute("p1", { workspaceDir: BILLING_DIR, environment: "production" });
  assert.equal(resMissing.details.signed, false);
  assert.match(resMissing.details.reason, /TRUST_ROOT_NOT_FOUND/);

  // Production with NO trustedKeyPath at all MUST refuse DEMO_TRUST
  const prodNoKey = createRuntimeState({ workspaceRoot: BILLING_DIR, environment: "production" }, ledger);
  const prodNoKeyTools = Object.fromEntries(createDriftGateTools(prodNoKey).map((t) => [t.name, t]));
  const resNoKey = await prodNoKeyTools.driftgate_sign_release_gate.execute("p2", { workspaceDir: BILLING_DIR, environment: "production" });
  assert.equal(resNoKey.details.signed, false);
  assert.match(resNoKey.details.reason, /MISSING_TRUST_ROOT/);

  // P1-R2-05: Active plugin configured for BILLING_DIR MUST refuse signing execution receipt for AUTH_DIR!
  const wsMismatchState = createRuntimeState({ workspaceRoot: BILLING_DIR, environment: "sandbox" }, ledger);
  const wsMismatchTools = Object.fromEntries(createDriftGateTools(wsMismatchState).map((t) => [t.name, t]));
  const resMismatch = await wsMismatchTools.driftgate_sign_release_gate.execute("p3", {
    workspaceDir: AUTH_DIR,
    environment: "sandbox",
    targetCommand: "prisma migrate deploy --schema=expand",
  });
  assert.equal(resMismatch.details.signed, false);
  assert.match(resMismatch.details.reason, /WORKSPACE_MISMATCH/);

  // Exact operationDigest (command + cwd + repo + env) & config-change invalidation check
  const snap = loadWorkspaceSnapshot(BILLING_DIR);
  const analysis = analyzeWorkspace(snap);
  const plan = buildExpandContractPlan(analysis);
  const assertions = runCompatibilityAssertions(analysis, plan);
  const identity = generateSigningIdentity({ issuer: "ops-signer", trustMode: "TRUSTED_ROOT" });
  const trustedKeys = [{ keyId: identity.keyId, publicJwk: identity.publicJwk, trustMode: "TRUSTED_ROOT" }];
  const targetCommand = "prisma migrate deploy --schema=expand";

  const receipt = signReleaseReceipt({
    identity,
    snapshot: snap,
    analysis,
    plan,
    assertions,
    environment: "staging",
    targetCommand,
    targetCwd: BILLING_DIR,
  });

  // Matching command & cwd -> REQUIRE_APPROVAL with receiptConsumed=true
  const ok = evaluateToolCallPolicy(
    { toolName: "exec", params: { command: targetCommand, cwd: BILLING_DIR } },
    { snapshot: snap, cwd: BILLING_DIR, receipt, trustedKeys, environment: "staging", requireExactOperationMatch: true },
  );
  assert.equal(ok.decision, "REQUIRE_APPROVAL");
  assert.equal(ok.receiptConsumed, true);

  // Same command but DIFFERENT cwd -> BLOCK (OPERATION_MISMATCH)
  const wrongCwd = evaluateToolCallPolicy(
    { toolName: "exec", params: { command: targetCommand, cwd: "/tmp/other-cwd" } },
    { snapshot: snap, cwd: "/tmp/other-cwd", receipt, trustedKeys, environment: "staging", requireExactOperationMatch: true },
  );
  assert.equal(wrongCwd.decision, "BLOCK");
  assert.equal(wrongCwd.receiptCheck.code, "OPERATION_MISMATCH");

  // Different command with same receipt -> BLOCK (OPERATION_MISMATCH)
  const wrongCmd = evaluateToolCallPolicy(
    { toolName: "exec", params: { command: "prisma migrate deploy --schema=other" } },
    { snapshot: snap, receipt, trustedKeys, environment: "staging", requireExactOperationMatch: true },
  );
  assert.equal(wrongCmd.decision, "BLOCK");
  assert.equal(wrongCmd.receiptCheck.code, "OPERATION_MISMATCH");

  // Changing ONLY repository in driftgate.config.json invalidates receipt (P0-02)!
  const cfgObj = JSON.parse(snap.files["driftgate.config.json"]);
  cfgObj.repository = "evil/other-repo";
  const mutatedCfg = applyFileOverrides(snap, { "driftgate.config.json": JSON.stringify(cfgObj, null, 2) });
  const cfgBlocked = evaluateToolCallPolicy(
    { toolName: "exec", params: { command: targetCommand } },
    { snapshot: mutatedCfg, receipt, trustedKeys, environment: "staging", requireExactOperationMatch: true },
  );
  assert.equal(cfgBlocked.decision, "BLOCK");
  assert.equal(cfgBlocked.receiptCheck.code, "RECEIPT_CONTENT_MISMATCH");
});

test("P0-03 & P2-01: Concurrent before_tool_call race atomically grants at most ONE approval; after_tool_call records UNKNOWN when result absent", async () => {
  const ledger = new AuditLedger();
  const runtimeState = createRuntimeState({ workspaceRoot: BILLING_DIR, environment: "sandbox" }, ledger);
  const tools = Object.fromEntries(createDriftGateTools(runtimeState).map((t) => [t.name, t]));
  const beforeToolCall = createBeforeToolCallHandler(runtimeState);
  const afterToolCall = createAfterToolCallHandler(runtimeState);

  const cmd = "prisma migrate deploy --schema=expand";
  const signed = await tools.driftgate_sign_release_gate.execute("s1", {
    workspaceDir: BILLING_DIR,
    environment: "sandbox",
    targetCommand: cmd,
  });
  assert.equal(signed.details.signed, true);

  // P1-R2-06: Unrelated protected-file apply_patch (comment-only) MUST NOT reserve or consume migration receipt nonce!
  const unrelatedPatch = await beforeToolCall({
    toolName: "apply_patch",
    params: { patch: "*** Update File: candidate/openapi.yaml\n@@\n+# harmless comment" },
    runId: "r_conc",
    toolCallId: "tc_patch",
  });
  assert.ok(unrelatedPatch?.requireApproval);
  await unrelatedPatch.requireApproval.onResolution("deny");
  const cachedNonce = runtimeState.latestReceipts.get(BILLING_DIR).receipt.payload.nonce;
  assert.equal(runtimeState.nonceManager.getState(cachedNonce), "AVAILABLE");

  // Fire TWO concurrent before_tool_call invocations simultaneously with the exact same receipt!
  const [r1, r2] = await Promise.all([
    beforeToolCall({ toolName: "exec", params: { command: cmd, cwd: BILLING_DIR }, runId: "r_conc", toolCallId: "tc_1" }),
    beforeToolCall({ toolName: "exec", params: { command: cmd, cwd: BILLING_DIR }, runId: "r_conc", toolCallId: "tc_2" }),
  ]);

  const approvals = [r1, r2].filter((r) => Boolean(r?.requireApproval));
  const blocks = [r1, r2].filter((r) => Boolean(r?.block));
  assert.equal(approvals.length, 1, "At most ONE concurrent invocation may receive requireApproval!");
  assert.equal(blocks.length, 1, "Concurrent duplicate invocation MUST be blocked atomically!");
  assert.match(blocks[0].blockReason, /DG-BLOCK-(?:NONCE-IN-USE|INVALID-RECEIPT)/);

  // Resolve the single winning approval
  await approvals[0].requireApproval.onResolution("allow-once");

  // P2-01: after_tool_call with neither error nor result records UNKNOWN (not SUCCEEDED!)
  await afterToolCall({ toolName: "exec", runId: "r_conc", toolCallId: "tc_1" });
  const last = ledger.getSnapshot().at(-1);
  assert.equal(last.type, "EXECUTION_OBSERVED");
  assert.equal(last.decision, "UNKNOWN");

  // Explicit result records SUCCEEDED
  await afterToolCall({ toolName: "exec", runId: "r_conc", toolCallId: "tc_1", result: { ok: true }, durationMs: 5 });
  assert.equal(ledger.getSnapshot().at(-1).decision, "SUCCEEDED");
});

test("P0-R2-03: Synchronous execution boundary (executeGuardedMigration) aborts with 0 target executions if workspace mutates or receipt expires during suspended approval", async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "driftgate-suspend-"));
  fs.cpSync(BILLING_DIR, tmpWs, { recursive: true });
  try {
    const ledger = new AuditLedger();
    const runtimeState = createRuntimeState({ workspaceRoot: tmpWs, environment: "sandbox" }, ledger);
    const tools = Object.fromEntries(createDriftGateTools(runtimeState).map((t) => [t.name, t]));
    const beforeToolCall = createBeforeToolCallHandler(runtimeState);

    const cmd = "prisma migrate deploy --schema=expand";
    const signed = await tools.driftgate_sign_release_gate.execute("s1", {
      workspaceDir: tmpWs,
      environment: "sandbox",
      targetCommand: cmd,
    });
    assert.equal(signed.details.signed, true);
    const cached = runtimeState.latestReceipts.get(tmpWs);

    // 1. before_tool_call suspends awaiting human approval
    const hookRes = await beforeToolCall({ toolName: "exec", params: { command: cmd, cwd: tmpWs }, runId: "r_susp", toolCallId: "tc_susp" });
    assert.ok(hookRes?.requireApproval);

    // 2. While approval is suspended, attacker/editor mutates a SQL file on disk!
    const migPath = path.join(tmpWs, "candidate/migrations/0042_billing_v2.sql");
    fs.appendFileSync(migPath, "\n-- mutated during suspended approval\n");

    // 3. Even if operator resolves allow-once, synchronous execution boundary ABORTS with 0 target executions!
    let targetExecCount = 0;
    const execOutcome = executeGuardedMigration({
      workspaceRoot: tmpWs,
      command: cmd,
      cwd: tmpWs,
      environment: "sandbox",
      receipt: cached.receipt,
      trustedKeys: cached.trustedKeys,
      nonceManager: runtimeState.nonceManager,
      runner: () => {
        targetExecCount += 1;
        return "ran";
      },
    });
    assert.equal(execOutcome.executed, false);
    assert.equal(execOutcome.blocked, true);
    assert.equal(execOutcome.code, "RECEIPT_CONTENT_MISMATCH");
    assert.equal(targetExecCount, 0);

    // 4. Expired receipt at execution boundary also aborts with 0 target executions!
    const futureNow = new Date(Date.now() + 3600_000);
    const expOutcome = executeGuardedMigration({
      workspaceRoot: tmpWs,
      command: cmd,
      cwd: tmpWs,
      environment: "sandbox",
      receipt: cached.receipt,
      trustedKeys: cached.trustedKeys,
      now: futureNow,
      runner: () => {
        targetExecCount += 1;
        return "ran";
      },
    });
    assert.equal(expOutcome.executed, false);
    assert.equal(expOutcome.code, "RECEIPT_EXPIRED");
    assert.equal(targetExecCount, 0);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test("AuditLedger preserves hash chain integrity, detects disk tampering, and keeps absent host IDs null", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "driftgate-ledger-"));
  const ledgerFile = path.join(tmpDir, "audit.jsonl");
  const identity = generateSigningIdentity();

  const ledger = new AuditLedger({ filePath: ledgerFile, signingIdentity: identity });
  const r1 = await ledger.append({
    type: "POLICY_EVALUATED",
    source: "openclaw_host",
    toolName: "exec",
    ruleId: "DG-BLOCK-BREAKING-MIGRATION-FILE",
    decision: "BLOCK",
    summary: "Blocked migration 0042",
  });
  assert.equal(r1.hostRunId, null);
  assert.equal(r1.hostToolCallId, null);
  assert.equal(ledger.verifyChain().valid, true);

  const raw = fs.readFileSync(ledgerFile, "utf8");
  fs.writeFileSync(ledgerFile, raw.replace("Blocked migration 0042", "Allowed migration 0042"), "utf8");
  assert.throws(() => new AuditLedger({ filePath: ledgerFile }), /integrity failure/i);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
