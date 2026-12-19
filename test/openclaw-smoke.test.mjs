import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { AuditLedger } from "../src/core/ledger.mjs";
import { executeGuardedMigration } from "../src/core/policy.mjs";
import { createDriftGateTools, createRuntimeState } from "../src/tools.mjs";
import { createBeforeToolCallHandler, createAfterToolCallHandler } from "../src/hooks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BILLING_DIR = path.join(REPO_ROOT, "fixtures/billing");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function findOpenClawDistDir() {
  const candidates = [
    process.env.OPENCLAW_DIST_DIR,
    path.resolve(REPO_ROOT, "../.tools_openclaw/node_modules/openclaw/dist"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
  }
  return null;
}

function findOpenClawBin() {
  const candidates = [
    process.env.OPENCLAW_BIN,
    path.resolve(REPO_ROOT, "../.tools_openclaw/node_modules/.bin/openclaw"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const which = spawnSync("which", ["openclaw"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  return null;
}

function parseJsonFromMixedOutput(stdout) {
  const idx = stdout.indexOf("{");
  assert.notEqual(idx, -1, `Expected JSON object in OpenClaw CLI output, got:\n${stdout}`);
  return JSON.parse(stdout.slice(idx));
}

function runOpenClaw(bin, sandboxHome, args, { cwd = REPO_ROOT } = {}) {
  return spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: sandboxHome,
      XDG_CONFIG_HOME: path.join(sandboxHome, ".config"),
      XDG_DATA_HOME: path.join(sandboxHome, ".local/share"),
      XDG_STATE_HOME: path.join(sandboxHome, ".local/state"),
      NO_COLOR: "1",
    },
  });
}

test("Real OpenClaw 2026.12.14 CLI validates, lints (0 warnings), installs, inspects plugin & skill", (t) => {
  const ocBin = findOpenClawBin();
  if (!ocBin) {
    t.skip("openclaw binary not found in environment or ../.tools_openclaw");
    return;
  }

  const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "driftgate-oc-sbx-"));
  fs.mkdirSync(path.join(sandboxHome, ".openclaw/workspace"), { recursive: true });

  try {
    const valRes = runOpenClaw(ocBin, sandboxHome, [
      "plugins",
      "validate",
      "--root",
      REPO_ROOT,
      "--entry",
      "./src/plugin.mjs",
      "--json",
    ]);
    assert.equal(valRes.status, 0, `plugins validate failed: ${valRes.stderr}`);
    const valJson = parseJsonFromMixedOutput(valRes.stdout);
    assert.equal(valJson.valid, true);
    assert.equal(valJson.pluginId, "driftgate");
    assert.deepEqual(valJson.errors, []);

    const lintRes = runOpenClaw(ocBin, sandboxHome, ["plugins", "lint", "--root", REPO_ROOT, "--json"]);
    assert.equal(lintRes.status, 0, `plugins lint failed: ${lintRes.stderr}`);
    const lintJson = parseJsonFromMixedOutput(lintRes.stdout);
    assert.equal(lintJson.complete, true);
    assert.ok(lintJson.scannedFiles > 0);
    assert.deepEqual(lintJson.warnings, []);

    const instRes = runOpenClaw(ocBin, sandboxHome, [
      "plugins",
      "install",
      "--link",
      REPO_ROOT,
      "--force",
      "--accept-capabilities",
    ]);
    assert.equal(instRes.status, 0, `plugins install failed: ${instRes.stdout}\n${instRes.stderr}`);

    const enRes = runOpenClaw(ocBin, sandboxHome, ["plugins", "enable", "driftgate"]);
    assert.equal(enRes.status, 0, `plugins enable failed: ${enRes.stderr}`);

    const inspRes = runOpenClaw(ocBin, sandboxHome, ["plugins", "inspect", "driftgate", "--runtime", "--json"]);
    assert.equal(inspRes.status, 0, `plugins inspect failed: ${inspRes.stderr}`);
    const inspJson = parseJsonFromMixedOutput(inspRes.stdout);
    assert.equal(inspJson.plugin.status, "loaded");
    assert.equal(inspJson.plugin.imported, true);
    assert.deepEqual(inspJson.diagnostics, []);

    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "openclaw.plugin.json"), "utf8"));
    assert.deepEqual([...inspJson.plugin.toolNames].sort(), [...manifest.contracts.tools].sort());
    assert.deepEqual(inspJson.typedHooks.map((h) => h.name).sort(), ["after_tool_call", "before_tool_call"]);

    const skillInfoRes = runOpenClaw(ocBin, sandboxHome, ["skills", "info", "driftgate", "--json"]);
    assert.equal(skillInfoRes.status, 0, `skills info failed: ${skillInfoRes.stderr}`);
    const skillInfo = parseJsonFromMixedOutput(skillInfoRes.stdout);
    assert.equal(skillInfo.name, "driftgate");
    assert.equal(skillInfo.eligible, true);
    assert.equal(skillInfo.userInvocable, true);

    const skillCheckRes = runOpenClaw(ocBin, sandboxHome, ["skills", "check", "--json"]);
    assert.equal(skillCheckRes.status, 0);
    assert.ok(skillCheckRes.stdout.includes('"driftgate"'));

    const skillLintRes = runOpenClaw(ocBin, sandboxHome, ["skills", "lint", REPO_ROOT, "--json"]);
    const skillLint = parseJsonFromMixedOutput(skillLintRes.stdout);
    assert.deepEqual((skillLint.findings || []).filter((f) => f.skill === "driftgate"), []);
  } finally {
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  }
});

test("Causal plugin tool/hook execution + P1-01 AsyncFunction headless automation script (explicit return await + snapshotDigest dedup)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "driftgate-causal-"));
  const ledgerPath = path.join(tmpDir, "ledger.jsonl");

  try {
    const ledger = new AuditLedger({ filePath: ledgerPath });
    const runtimeState = createRuntimeState(
      { workspaceRoot: BILLING_DIR, environment: "sandbox", ledgerPath },
      ledger,
    );
    const tools = createDriftGateTools(runtimeState);
    const toolByName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const beforeToolCall = createBeforeToolCallHandler(runtimeState);
    const afterToolCall = createAfterToolCallHandler(runtimeState);

    let guardedExecCount = 0;
    async function invokeGuardedExec(command, { approveDecision = "deny", runId = "run_causal_1", toolCallId = "tc_1" } = {}) {
      const event = { toolName: "exec", params: { command, cwd: BILLING_DIR }, runId, toolCallId };
      const hookDecision = await beforeToolCall(event, { runId, cwd: BILLING_DIR });
      if (hookDecision?.block) return { blocked: true, reason: hookDecision.blockReason };
      if (hookDecision?.requireApproval) {
        if (approveDecision !== "allow-once") {
          await hookDecision.requireApproval.onResolution(approveDecision);
          return { blocked: true, deniedByOperator: true, reason: "Operator denied approval." };
        }
        // Execute through synchronous terminal boundary (P0-R2-03) before observation callback
        const cached = runtimeState.latestReceipts.get(BILLING_DIR);
        const execOutcome = executeGuardedMigration({
          workspaceRoot: BILLING_DIR,
          command,
          cwd: BILLING_DIR,
          environment: "sandbox",
          receipt: cached?.receipt || null,
          trustedKeys: cached?.trustedKeys || [],
          nonceManager: runtimeState.nonceManager,
          runner: () => {
            guardedExecCount += 1;
            return { exitCode: 0 };
          },
        });
        await hookDecision.requireApproval.onResolution(execOutcome.executed ? "allow-once" : "invalidated_during_approval");
        if (!execOutcome.executed) {
          return { blocked: true, reason: execOutcome.reason };
        }
        await afterToolCall({ toolName: "exec", runId, toolCallId, result: { exitCode: 0 }, durationMs: 4 }, { runId });
        return { blocked: false, executed: true };
      }
      guardedExecCount += 1;
      await afterToolCall({ toolName: "exec", runId, toolCallId, result: { exitCode: 0 }, durationMs: 4 }, { runId });
      return { blocked: false, executed: true };
    }

    // 1. Breaking migration blocked with 0 executions
    const blockedRes = await invokeGuardedExec('psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql');
    assert.equal(blockedRes.blocked, true);
    assert.match(blockedRes.reason, /\[DG-BLOCK-BREAKING-MIGRATION-FILE\]/);
    assert.equal(guardedExecCount, 0);

    // 2. All 4 tools run and match aligned SKILL.md fields (P2-02)
    const scanOut = await toolByName.driftgate_scan_diff.execute("c1", { workspaceDir: BILLING_DIR });
    assert.equal(scanOut.details.decision, "BLOCKED");
    assert.ok(scanOut.details.snapshotDigest.startsWith("sha256:"));

    const radiusOut = await toolByName.driftgate_blast_radius.execute("c2", { workspaceDir: BILLING_DIR });
    assert.equal(radiusOut.details.impactCount, 11);

    const planOut = await toolByName.driftgate_plan_expand_contract.execute("c3", { workspaceDir: BILLING_DIR });
    assert.equal(planOut.details.expandShimAllPassed, true);
    assert.equal(planOut.details.signEligible, true);
    assert.equal(planOut.details.coverageGapCount, 0);
    assert.equal(planOut.details.unshimmableCount, 0);

    // 3. Sign bound to exact Expand targetCommand
    const expandCmd = "prisma migrate deploy --schema=expand";
    const signOut = await toolByName.driftgate_sign_release_gate.execute("c4", {
      workspaceDir: BILLING_DIR,
      environment: "sandbox",
      targetCommand: expandCmd,
    });
    assert.equal(signOut.details.signed, true);

    // Operator deny burns the single-use attempt (0 executions)
    const deniedRes = await invokeGuardedExec(expandCmd, { approveDecision: "deny", toolCallId: "tc_2" });
    assert.equal(deniedRes.blocked, true);
    assert.equal(guardedExecCount, 0);

    // Re-sign fresh receipt -> allow-once runs EXACTLY ONCE -> replay blocked!
    const sign2 = await toolByName.driftgate_sign_release_gate.execute("c5", {
      workspaceDir: BILLING_DIR,
      environment: "sandbox",
      targetCommand: expandCmd,
    });
    assert.equal(sign2.details.signed, true);

    const allowedRes = await invokeGuardedExec(expandCmd, { approveDecision: "allow-once", toolCallId: "tc_3" });
    assert.equal(allowedRes.executed, true);
    assert.equal(guardedExecCount, 1);

    const replayRes = await invokeGuardedExec(expandCmd, { approveDecision: "allow-once", toolCallId: "tc_4" });
    assert.equal(replayRes.blocked, true);
    assert.equal(guardedExecCount, 1);

    assert.equal(ledger.verifyChain().valid, true);

    // 4. P1-01: Execute automation/check-drift.js as an async function body (matches OpenClaw headless executor!)
    const scriptSrc = fs.readFileSync(path.join(REPO_ROOT, "automation/check-drift.js"), "utf8");
    const headlessFn = new AsyncFunction("trigger", "driftgate_scan_diff", scriptSrc);

    const firstAuto = await headlessFn({ state: {} }, (p) => toolByName.driftgate_scan_diff.execute("auto1", p));
    assert.ok(firstAuto, "Headless async function body MUST return a non-null result object!");
    assert.equal(firstAuto.result.outcome, "needs_attention");
    assert.ok(typeof firstAuto.notify === "string" && firstAuto.notify.includes("BLOCKED"));

    // Second run with persisted state -> quiet no_change, NO notify
    const secondAuto = await headlessFn({ state: firstAuto.state }, (p) => toolByName.driftgate_scan_diff.execute("auto2", p));
    assert.equal(secondAuto.result.outcome, "ok");
    assert.match(secondAuto.result.summary, /no_change/);
    assert.equal(secondAuto.notify, undefined);

    // Third run if consumer/config snapshotDigest changes -> alerts again!
    const mutatedState = { ...secondAuto.state, lastSnapshotDigest: "sha256:" + "0".repeat(64) };
    const thirdAuto = await headlessFn({ state: mutatedState }, (p) => toolByName.driftgate_scan_diff.execute("auto3", p));
    assert.equal(thirdAuto.result.outcome, "needs_attention");
    assert.ok(typeof thirdAuto.notify === "string");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Native OpenClaw 2026.12.14 createHookRunner + runCodeModeScriptHeadless end-to-end proof (P0-R2-04 & P2-R2-05)", async (t) => {
  const distDir = findOpenClawDistDir();
  if (!distDir) {
    t.skip("openclaw dist runtime not installed alongside repo");
    return;
  }

  const hooksFile = fs
    .readdirSync(distDir)
    .find((f) => f.startsWith("hooks-") && f.endsWith(".mjs") && fs.readFileSync(path.join(distDir, f), "utf8").includes("createHookRunner as "));
  const cmFile = fs
    .readdirSync(distDir)
    .find((f) => f.startsWith("code-mode-") && f.endsWith(".mjs") && fs.readFileSync(path.join(distDir, f), "utf8").includes("runCodeModeScriptHeadless as "));
  const tsFile = fs
    .readdirSync(distDir)
    .find((f) => f.endsWith(".mjs") && fs.readFileSync(path.join(distDir, f), "utf8").includes("registerHeadlessToolSearchCatalog as "));
  assert.ok(hooksFile && cmFile && tsFile, "Expected OpenClaw native runtime exports in dist/");

  const hooksMod = await import(pathToFileURL(path.join(distDir, hooksFile)).href);
  const cmMod = await import(pathToFileURL(path.join(distDir, cmFile)).href);
  const tsMod = await import(pathToFileURL(path.join(distDir, tsFile)).href);
  const createHookRunner = Object.values(hooksMod).find((v) => typeof v === "function" && v.name === "createHookRunner");
  const runCodeModeScriptHeadless = Object.values(cmMod).find((v) => typeof v === "function" && v.name === "runCodeModeScriptHeadless");
  const registerHeadlessToolSearchCatalog = Object.values(tsMod).find(
    (v) => typeof v === "function" && v.name === "registerHeadlessToolSearchCatalog",
  );

  const ledger = new AuditLedger();
  const runtimeState = createRuntimeState({ workspaceRoot: BILLING_DIR, environment: "sandbox" }, ledger);
  const tools = createDriftGateTools(runtimeState);
  const toolByName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  // 1. Native OpenClaw createHookRunner dispatches before_tool_call -> BLOCK on PR #418 -> REQUIRE_APPROVAL after signing
  const hookRunner = createHookRunner({
    typedHooks: [
      {
        pluginId: "driftgate",
        hookName: "before_tool_call",
        handler: createBeforeToolCallHandler(runtimeState),
        priority: 90,
        matcher: ["exec", "apply_patch"],
      },
      {
        pluginId: "driftgate",
        hookName: "after_tool_call",
        handler: createAfterToolCallHandler(runtimeState),
        priority: 0,
        matcher: ["exec", "apply_patch"],
      },
    ],
    hooks: [],
  });

  const blockVerdict = await hookRunner.runBeforeToolCall(
    {
      toolName: "exec",
      params: { command: 'psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql', cwd: BILLING_DIR },
      runId: "native_run_1",
      toolCallId: "native_tc_1",
    },
    { agentId: "main", sessionKey: "session:native", runId: "native_run_1", toolName: "exec" },
  );
  assert.equal(blockVerdict?.block, true);
  assert.match(blockVerdict.blockReason, /DG-BLOCK-BREAKING-MIGRATION-FILE/);

  const expandCmd = "prisma migrate deploy --schema=expand";
  const signOut = await toolByName.driftgate_sign_release_gate.execute("nat_sign", {
    workspaceDir: BILLING_DIR,
    environment: "sandbox",
    targetCommand: expandCmd,
  });
  assert.equal(signOut.details.signed, true);

  const approveVerdict = await hookRunner.runBeforeToolCall(
    {
      toolName: "exec",
      params: { command: expandCmd, cwd: BILLING_DIR },
      runId: "native_run_2",
      toolCallId: "native_tc_2",
    },
    { agentId: "main", sessionKey: "session:native", runId: "native_run_2", toolName: "exec" },
  );
  assert.ok(approveVerdict?.requireApproval);
  assert.deepEqual(approveVerdict.requireApproval.allowedDecisions, ["allow-once", "deny"]);

  // Execute once through synchronous execution boundary, then verify replay blocked via native createHookRunner!
  let execs = 0;
  const cached = runtimeState.latestReceipts.get(BILLING_DIR);
  const runOutcome = executeGuardedMigration({
    workspaceRoot: BILLING_DIR,
    command: expandCmd,
    cwd: BILLING_DIR,
    environment: "sandbox",
    receipt: cached.receipt,
    trustedKeys: cached.trustedKeys,
    nonceManager: runtimeState.nonceManager,
    runner: () => {
      execs += 1;
      return "ok";
    },
  });
  assert.equal(runOutcome.executed, true);
  assert.equal(execs, 1);

  const replayVerdict = await hookRunner.runBeforeToolCall(
    {
      toolName: "exec",
      params: { command: expandCmd, cwd: BILLING_DIR },
      runId: "native_run_3",
      toolCallId: "native_tc_3",
    },
    { agentId: "main", sessionKey: "session:native", runId: "native_run_3", toolName: "exec" },
  );
  assert.equal(replayVerdict?.block, true);
  assert.equal(execs, 1);

  // 2. Native OpenClaw runCodeModeScriptHeadless executes automation/check-drift.js across 3 consecutive runs!
  const scriptSrc = fs.readFileSync(path.join(REPO_ROOT, "automation/check-drift.js"), "utf8");
  const catalogRef = { id: "driftgate-native-headless-test" };
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools,
    hookContext: { agentId: "main", sessionKey: "cron:driftgate" },
  });
  const ctx = {
    config: {},
    runtimeConfig: {},
    agentId: "main",
    sessionKey: "cron:driftgate",
    runId: "headless_native_run",
    catalogRef,
    executeTool: async (r) => r.tool.execute(r.toolCallId, r.input, r.signal, r.onUpdate),
  };
  const makeTriggerNs = (st) => ({
    id: "cron:trigger",
    globalName: "trigger",
    scope: { kind: "object", entries: [["state", { kind: "value", value: st }]] },
  });

  const h1 = await runCodeModeScriptHeadless({ ctx, code: scriptSrc, wallClockMs: 15000, maxToolCalls: 5, extraNamespaces: [makeTriggerNs({})] });
  assert.equal(h1.status, "completed");
  assert.equal(h1.toolCallCount, 1);
  assert.equal(h1.value.result.outcome, "needs_attention");

  const h2 = await runCodeModeScriptHeadless({ ctx, code: scriptSrc, wallClockMs: 15000, maxToolCalls: 5, extraNamespaces: [makeTriggerNs(h1.value.state)] });
  assert.equal(h2.status, "completed");
  assert.equal(h2.toolCallCount, 1);
  assert.equal(h2.value.result.outcome, "ok");
  assert.match(h2.value.result.summary, /no_change/);
  assert.equal(h2.value.notify, undefined);

  const h3 = await runCodeModeScriptHeadless({
    ctx,
    code: scriptSrc,
    wallClockMs: 15000,
    maxToolCalls: 5,
    extraNamespaces: [makeTriggerNs({ ...h2.value.state, lastSnapshotDigest: "sha256:" + "0".repeat(64) })],
  });
  assert.equal(h3.status, "completed");
  assert.equal(h3.value.result.outcome, "needs_attention");
});
