#!/usr/bin/env node
/**
 * DriftGate zero-dependency Node 24 CLI.
 * Enforces independent external trust-root verification (--keys required on verify/hook-check).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadWorkspaceSnapshot,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  evaluateToolCallPolicy,
  executeGuardedMigration,
  generateSigningIdentity,
  signReleaseReceipt,
  verifyReleaseReceipt,
  buildReleaseBrief,
  sha256Prefixed,
  POLICY_VERSION,
} from "./core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function printHelp() {
  console.log(`DriftGate CLI (pure Node 24)

Usage:
  node src/cli.mjs audit [workspace-dir] [--json]
  node src/cli.mjs plan [workspace-dir] [--json]
  node src/cli.mjs sign [workspace-dir] [--env sandbox] [--target-command <cmd>] [--out receipt.json] [--out-keys keys.json]
  node src/cli.mjs verify <receipt.json> --keys <keys.json> [--workspace <dir>] [--env <env>]
  node src/cli.mjs hook-check <command> [--workspace <dir>] [--receipt <receipt.json> --keys <keys.json>] [--env <env>]
  node src/cli.mjs guarded-exec <command> --workspace <dir> --receipt <receipt.json> --keys <keys.json> [--env <env>] [--dry-run]
  node src/cli.mjs brief [workspace-dir]
  node src/cli.mjs serve [--port 4180] [--host 127.0.0.1]
`);
}

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const { positional, flags } = parseFlags(rest);
  const defaultWs = path.join(REPO_ROOT, "fixtures/billing");

  if (cmd === "audit") {
    const dir = path.resolve(positional[0] || defaultWs);
    const snapshot = loadWorkspaceSnapshot(dir);
    const analysis = analyzeWorkspace(snapshot);
    const plan = buildExpandContractPlan(analysis);
    const assertions = runCompatibilityAssertions(analysis, plan);
    const payload = {
      snapshotId: analysis.snapshotId,
      decision: analysis.decision,
      simulatedDecision: assertions.simulatedDecision,
      signEligible: assertions.signEligible,
      snapshotDigest: snapshot.digests.snapshot,
      diffDigest: snapshot.digests.diff,
      sqlChanges: analysis.sqlChanges,
      openApiChanges: analysis.openApiChanges,
      confirmedAffectedServices: analysis.confirmedAffectedServices,
      inferredAffectedServices: analysis.inferredAffectedServices,
      coverageGaps: analysis.coverageGaps,
      unshimmableChanges: plan.unshimmableChanges,
      raw: { failed: assertions.raw.failed, total: assertions.raw.total },
      expandShim: { passed: assertions.expandShim.passed, total: assertions.expandShim.total },
    };
    if (flags.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`DriftGate Audit · ${analysis.title}`);
      console.log(`Decision:   ${analysis.decision} (expand plan: ${assertions.simulatedDecision})`);
      console.log(`Services:   ${analysis.confirmedAffectedServices.length} confirmed (${analysis.confirmedAffectedServices.join(", ") || "none"})`);
      console.log(`Checks:     raw ${assertions.raw.failed}/${assertions.raw.total} failed · expand+shim ${assertions.expandShim.passed}/${assertions.expandShim.total} passed`);
      console.log(`Gaps:       ${analysis.coverageGaps.length}`);
      console.log(`Snapshot:   ${snapshot.digests.snapshot}`);
    }
    return;
  }

  if (cmd === "plan") {
    const dir = path.resolve(positional[0] || defaultWs);
    const snapshot = loadWorkspaceSnapshot(dir);
    const analysis = analyzeWorkspace(snapshot);
    const plan = buildExpandContractPlan(analysis);
    const assertions = runCompatibilityAssertions(analysis, plan);
    console.log(JSON.stringify({ plan, assertions }, null, 2));
    return;
  }

  if (cmd === "sign") {
    const dir = path.resolve(positional[0] || defaultWs);
    const env = String(flags.env || "sandbox");
    if (env !== "sandbox") {
      throw new Error(`CLI ephemeral DEMO_TRUST signing is limited to --env sandbox (requested '${env}').`);
    }
    const snapshot = loadWorkspaceSnapshot(dir);
    const analysis = analyzeWorkspace(snapshot);
    const plan = buildExpandContractPlan(analysis);
    const assertions = runCompatibilityAssertions(analysis, plan);
    const identity = generateSigningIdentity({ issuer: "driftgate-cli-sandbox", trustMode: "DEMO_TRUST" });
    const receipt = signReleaseReceipt({
      identity,
      snapshot,
      analysis,
      plan,
      assertions,
      policyDigest: sha256Prefixed(POLICY_VERSION),
      environment: env,
      targetCommand: flags["target-command"] ? String(flags["target-command"]) : null,
      targetCwd: dir,
    });
    const keysArray = [{ keyId: identity.keyId, publicJwk: identity.publicJwk, trustMode: identity.trustMode }];
    if (flags.out) {
      fs.writeFileSync(path.resolve(flags.out), JSON.stringify(receipt, null, 2), "utf8");
      if (flags["out-keys"]) {
        fs.writeFileSync(path.resolve(flags["out-keys"]), JSON.stringify(keysArray, null, 2), "utf8");
      }
      console.log(`Wrote receipt to ${flags.out}${flags["out-keys"] ? ` and external DEMO_TRUST key to ${flags["out-keys"]}` : ""}`);
    } else {
      console.log(JSON.stringify({ receipt, externalTrustRoot: keysArray }, null, 2));
    }
    return;
  }

  if (cmd === "verify") {
    const receiptPath = path.resolve(positional[0] || "");
    if (!flags.keys) {
      throw new Error("Independent external trust root required: pass --keys <trusted-keys.json> (receipts cannot supply their own trust list).");
    }
    const rawJson = fs.readFileSync(receiptPath, "utf8");
    const trustedKeys = JSON.parse(fs.readFileSync(path.resolve(flags.keys), "utf8"));
    const expectedSnapshot = flags.workspace ? loadWorkspaceSnapshot(path.resolve(flags.workspace)) : null;
    const expectedAnalysis = expectedSnapshot ? analyzeWorkspace(expectedSnapshot) : null;
    const expectedPlan = expectedAnalysis ? buildExpandContractPlan(expectedAnalysis) : null;
    const expectedAssertions = expectedAnalysis && expectedPlan ? runCompatibilityAssertions(expectedAnalysis, expectedPlan) : null;

    const res = verifyReleaseReceipt({
      rawJson,
      trustedKeys,
      expectedSnapshot,
      expectedAnalysis,
      expectedPlan,
      expectedAssertions,
      expectedPolicyDigest: sha256Prefixed(POLICY_VERSION),
      expectedEnvironment: flags.env ? String(flags.env) : "sandbox",
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) process.exitCode = 1;
    return;
  }

  if (cmd === "hook-check") {
    const commandStr = positional.join(" ");
    const dir = path.resolve(flags.workspace || defaultWs);
    const snapshot = loadWorkspaceSnapshot(dir);
    let receipt = null;
    let trustedKeys = null;
    if (flags.receipt) {
      if (!flags.keys) {
        throw new Error("When passing --receipt, you must also supply an independent --keys <trusted-keys.json> file.");
      }
      receipt = JSON.parse(fs.readFileSync(path.resolve(flags.receipt), "utf8"));
      trustedKeys = JSON.parse(fs.readFileSync(path.resolve(flags.keys), "utf8"));
    }
    const res = evaluateToolCallPolicy(
      { toolName: "exec", params: { command: commandStr, cwd: dir } },
      {
        workspaceRoot: dir,
        cwd: dir,
        snapshot,
        receipt,
        trustedKeys,
        environment: String(flags.env || "sandbox"),
        requireExactOperationMatch: true,
      },
    );
    console.log(JSON.stringify(res, null, 2));
    if (res.decision === "BLOCK") process.exitCode = 2;
    return;
  }

  if (cmd === "guarded-exec") {
    const commandStr = positional.join(" ");
    const dir = path.resolve(flags.workspace || defaultWs);
    if (!flags.receipt || !flags.keys) {
      throw new Error("guarded-exec requires --receipt <receipt.json> and external --keys <keys.json>.");
    }
    const receipt = JSON.parse(fs.readFileSync(path.resolve(flags.receipt), "utf8"));
    const trustedKeys = JSON.parse(fs.readFileSync(path.resolve(flags.keys), "utf8"));
    const outcome = executeGuardedMigration({
      workspaceRoot: dir,
      command: commandStr,
      cwd: dir,
      environment: String(flags.env || "sandbox"),
      receipt,
      trustedKeys,
      runner: (c) => ({ dryRun: true, command: c }),
    });
    console.log(JSON.stringify(outcome, null, 2));
    if (!outcome.executed) process.exitCode = 43;
    return;
  }

  if (cmd === "brief") {
    const dir = path.resolve(positional[0] || defaultWs);
    const snapshot = loadWorkspaceSnapshot(dir);
    const analysis = analyzeWorkspace(snapshot);
    const plan = buildExpandContractPlan(analysis);
    const assertions = runCompatibilityAssertions(analysis, plan);
    const brief = buildReleaseBrief({ analysis, plan, assertions, hostEnforced: false });
    console.log(brief.markdown);
    return;
  }

  if (cmd === "serve") {
    const { startWorkbenchServer } = await import("./server.mjs");
    const port = Number(flags.port || 4180);
    const host = String(flags.host || "127.0.0.1");
    await startWorkbenchServer({ port, host });
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`DriftGate CLI error: ${err.message}`);
  process.exitCode = 1;
});
