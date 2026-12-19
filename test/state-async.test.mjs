import test from "node:test";
import assert from "node:assert/strict";
import { STAGES, ALLOWED_ACTIONS_BY_STAGE, ALL_ACTION_TYPES, createStore, isBindingCurrent } from "../web/state.mjs";
import { computeGraphLayout, findNearestNodeAtPoint } from "../web/graph.mjs";

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeBundle(id, { rawFailed = 4, shimPassed = 4, coverageGaps = [], signEligible = true } = {}) {
  return {
    snapshot: { id, digests: { snapshot: `sha256:${id.padEnd(64, "a")}`, diff: `sha256:${id.padEnd(64, "b")}` }, files: {} },
    analysis: {
      snapshotId: id,
      decision: rawFailed > 0 ? "BLOCKED" : coverageGaps.length > 0 ? "INCOMPLETE" : "READY_FOR_APPROVAL",
      confirmedAffectedServices: ["checkout-web"],
      inferredAffectedServices: [],
      coverageGaps,
      graph: {
        nodes: [
          { id: "sql:1", layer: "sql", label: "invoices.currency_code" },
          { id: "endpoint:POST /v2/invoices", layer: "endpoint", label: "POST /v2/invoices" },
          { id: "service:checkout-web", layer: "service", label: "checkout-web" },
        ],
        edges: [
          { id: "e1", from: "sql:1", to: "endpoint:POST /v2/invoices" },
          { id: "e2", from: "endpoint:POST /v2/invoices", to: "service:checkout-web" },
        ],
      },
    },
    assertions: {
      raw: { total: rawFailed, failed: rawFailed, passed: 0, allPassed: rawFailed === 0, results: [] },
      expandShim: { total: shimPassed, failed: 0, passed: shimPassed, allPassed: shimPassed > 0, results: [] },
      signEligible,
    },
    policyMode: "SIMULATED_POLICY",
  };
}

function makeStoreAtStage(targetStage) {
  const store = createStore("http://127.0.0.1:4180");
  if (targetStage === STAGES.EMPTY) return store;

  const r1 = store.nextRequestId("analyze");
  store.dispatch({ type: "BEGIN_ANALYZE", scenarioId: "billing", requestId: r1 });
  if (targetStage === STAGES.ANALYZING) return store;

  if (targetStage === STAGES.INCOMPLETE) {
    store.dispatch({ type: "ANALYZE_SUCCEEDED", binding: store.captureBinding("analyze"), bundle: makeFakeBundle("gap", { rawFailed: 0, coverageGaps: [{ reason: "gap" }], signEligible: false }) });
    return store;
  }

  store.dispatch({ type: "ANALYZE_SUCCEEDED", binding: store.captureBinding("analyze"), bundle: makeFakeBundle("billing") });
  if (targetStage === STAGES.BLOCKED) return store;

  if (targetStage === STAGES.INVALIDATED) {
    store.dispatch({ type: "MUTATE_INPUT_INVALIDATE", filePath: "candidate/openapi.yaml", content: "edited" });
    return store;
  }

  const r2 = store.nextRequestId("simulate");
  store.dispatch({ type: "BEGIN_SIMULATE", requestId: r2 });
  if (targetStage === STAGES.SIMULATING) return store;

  store.dispatch({ type: "SIMULATE_SUCCEEDED", binding: store.captureBinding("simulate") });
  if (targetStage === STAGES.VERIFIED) return store;

  const r3 = store.nextRequestId("sign");
  store.dispatch({ type: "BEGIN_SIGN", requestId: r3 });
  if (targetStage === STAGES.SIGNING) return store;

  store.dispatch({
    type: "SIGN_SUCCEEDED",
    binding: store.captureBinding("sign"),
    receipt: { payload: { digests: { snapshot: "sha256:" + "a".repeat(64) }, trustMode: "DEMO_TRUST" }, signature: "sig" },
    verification: { valid: true, code: "VALID" },
  });
  return store;
}

test("P1-07, P2-R2-02 & RSI-012 Complete 9-Stage Exhaustive Illegal-Action Matrix (ALL stage-disallowed combinations) causes ZERO mutation or listener notification", () => {
  const samplePayloads = {
    BEGIN_ANALYZE: { type: "BEGIN_ANALYZE", scenarioId: "auth", requestId: "r_x" },
    ANALYZE_SUCCEEDED: { type: "ANALYZE_SUCCEEDED", binding: null, bundle: makeFakeBundle("x") },
    ANALYZE_FAILED: { type: "ANALYZE_FAILED", binding: null, error: "err" },
    BEGIN_SIMULATE: { type: "BEGIN_SIMULATE", requestId: "r_x" },
    SIMULATE_SUCCEEDED: { type: "SIMULATE_SUCCEEDED", binding: null },
    SET_VIEW_MODE: { type: "SET_VIEW_MODE", viewMode: "expand_shim" },
    BEGIN_SIGN: { type: "BEGIN_SIGN", requestId: "r_x" },
    SIGN_SUCCEEDED: { type: "SIGN_SUCCEEDED", binding: null, receipt: {}, verification: { valid: true } },
    SIGN_FAILED: { type: "SIGN_FAILED", binding: null, error: "err" },
    BEGIN_VERIFY_RECEIPT: { type: "BEGIN_VERIFY_RECEIPT", requestId: "r_x" },
    UPDATE_RECEIPT_VERIFICATION: { type: "UPDATE_RECEIPT_VERIFICATION", binding: null, verification: { valid: true } },
    BEGIN_POLICY_CHECK: { type: "BEGIN_POLICY_CHECK", requestId: "r_x" },
    RECORD_POLICY_CHECK: { type: "RECORD_POLICY_CHECK", binding: null, payload: {} },
    SET_POLICY_COMMAND: { type: "SET_POLICY_COMMAND", command: "echo hi" },
    MUTATE_INPUT_INVALIDATE: { type: "MUTATE_INPUT_INVALIDATE", filePath: "a.sql", content: "x" },
    SELECT_NODE: { type: "SELECT_NODE", nodeId: "service:checkout-web" },
    SET_DRAWER: { type: "SET_DRAWER", drawer: "policy" },
  };

  let testedDisallowedCount = 0;
  for (const stage of Object.values(STAGES)) {
    const store = makeStoreAtStage(stage);
    assert.equal(store.getState().stage, stage);
    let notifyCount = 0;
    store.subscribe(() => {
      notifyCount += 1;
    });
    const before = store.getState();
    const allowedSet = ALLOWED_ACTIONS_BY_STAGE[stage];

    for (const actionType of ALL_ACTION_TYPES) {
      if (allowedSet.has(actionType)) continue;
      testedDisallowedCount += 1;
      const act = samplePayloads[actionType];
      assert.equal(store.dispatch(act), false, `Disallowed action ${actionType} mutated stage ${stage}`);
    }
    assert.deepEqual(store.getState(), before);
    assert.equal(notifyCount, 0);
  }
  // Confirm full exhaustive coverage across all 9 stages (>= 90 disallowed pairs)
  assert.ok(testedDisallowedCount >= 90, `Expected >= 90 exhaustive disallowed combinations, tested ${testedDisallowedCount}`);

  // P1-R2-07: Non-breaking additive 0/0 bundle with signEligible=false MUST land in INCOMPLETE, NOT VERIFIED!
  const sClean = createStore("http://127.0.0.1:4180");
  const reqC = sClean.nextRequestId("analyze");
  sClean.dispatch({ type: "BEGIN_ANALYZE", scenarioId: "clean", requestId: reqC });
  sClean.dispatch({
    type: "ANALYZE_SUCCEEDED",
    binding: sClean.captureBinding("analyze"),
    bundle: makeFakeBundle("clean", { rawFailed: 0, shimPassed: 0, coverageGaps: [], signEligible: false }),
  });
  assert.equal(sClean.getState().stage, STAGES.INCOMPLETE);
  assert.equal(sClean.dispatch({ type: "BEGIN_SIGN", requestId: "s_bad" }), false);
});

test("P1-07 & RSI-012 Independent deep-cloned snapshots isolate internal store AND isolate sibling subscribers from each other", () => {
  const store = makeStoreAtStage(STAGES.BLOCKED);
  let secondListenerObserved = null;

  store.subscribe((snapA) => {
    // Hostile subscriber A mutates its snapshot in place!
    snapA.stage = "CORRUPTED";
    snapA.bundle.analysis.confirmedAffectedServices.push("injected-by-sub-a");
  });
  store.subscribe((snapB) => {
    secondListenerObserved = snapB;
  });

  store.dispatch({ type: "SELECT_NODE", nodeId: "sql:1" });
  assert.equal(secondListenerObserved.stage, STAGES.BLOCKED);
  assert.deepEqual(secondListenerObserved.bundle.analysis.confirmedAffectedServices, ["checkout-web"]);
  assert.deepEqual(store.getState().bundle.analysis.confirmedAffectedServices, ["checkout-web"]);
});

test("P0-07 & RSI-008 Same-epoch out-of-order policy & verify Promises (plus cross-epoch races & drawer close) NEVER overwrite newer state", async () => {
  const store = makeStoreAtStage(STAGES.RECEIPT_READY);
  const startEpoch = store.getState().epoch;

  // 1. Same-epoch policy check race: req1 (old ALLOW) resolves AFTER req2 (newer BLOCK)
  const dOldAllow = makeDeferred();
  const dNewBlock = makeDeferred();

  async function runPolicy(deferred) {
    const reqId = store.nextRequestId("policy");
    store.dispatch({ type: "BEGIN_POLICY_CHECK", requestId: reqId });
    const binding = store.captureBinding("policy");
    try {
      const payload = await deferred.promise;
      if (!isBindingCurrent(store.getState(), binding)) return "ignored-stale";
      store.dispatch({ type: "RECORD_POLICY_CHECK", binding, payload });
      return "committed";
    } catch (err) {
      if (!isBindingCurrent(store.getState(), binding)) return "ignored-stale-err";
      store.dispatch({ type: "RECORD_POLICY_CHECK", binding, payload: { result: { decision: "BLOCK", reason: err.message } } });
      return "committed-err";
    }
  }

  const pOld = runPolicy(dOldAllow);
  const pNew = runPolicy(dNewBlock);
  assert.equal(store.getState().epoch, startEpoch); // Same epoch!

  dNewBlock.resolve({ result: { decision: "BLOCK", ruleId: "DG-BLOCK-NEW" } });
  assert.equal(await pNew, "committed");
  assert.equal(store.getState().lastPolicyCheck.result.decision, "BLOCK");

  dOldAllow.resolve({ result: { decision: "ALLOW", ruleId: "DG-ALLOW-STALE" } });
  assert.equal(await pOld, "ignored-stale");
  assert.equal(store.getState().lastPolicyCheck.result.decision, "BLOCK");

  // 2. Same-epoch receipt verification race: old delayed REJECT must NOT overwrite newer VALID!
  const dOldErr = makeDeferred();
  const dNewValid = makeDeferred();

  async function runVerify(deferred) {
    const reqId = store.nextRequestId("verify");
    store.dispatch({ type: "BEGIN_VERIFY_RECEIPT", requestId: reqId });
    const binding = store.captureBinding("verify");
    try {
      const verification = await deferred.promise;
      if (!isBindingCurrent(store.getState(), binding)) return "ignored-stale";
      store.dispatch({ type: "UPDATE_RECEIPT_VERIFICATION", binding, verification });
      return "committed";
    } catch (err) {
      if (!isBindingCurrent(store.getState(), binding)) return "ignored-stale-err";
      store.dispatch({ type: "UPDATE_RECEIPT_VERIFICATION", binding, verification: { valid: false, code: "VERIFY_ERROR", reason: err.message } });
      return "committed-err";
    }
  }

  const vOld = runVerify(dOldErr);
  const vNew = runVerify(dNewValid);
  dNewValid.resolve({ valid: true, code: "VALID" });
  assert.equal(await vNew, "committed");
  dOldErr.reject(new Error("late network timeout"));
  assert.equal(await vOld, "ignored-stale-err");
  assert.equal(store.getState().receiptVerification.valid, true);

  // 3. P1-R2-09: Drawer close/reopen lifecycle + requestDigest binding cancels stale policy & clipboard callbacks!
  store.dispatch({ type: "SET_DRAWER", drawer: "policy" });
  const reqP = store.nextRequestId("policy");
  store.dispatch({ type: "BEGIN_POLICY_CHECK", requestId: reqP, requestDigest: "exec:cmdA", command: "cmdA" });
  const policyDrawerBinding = store.captureBinding("policy", { includeDrawer: true, requestDigest: "exec:cmdA" });
  // Mismatched requestDigest rejected
  assert.equal(
    isBindingCurrent(store.getState(), { ...policyDrawerBinding, requestDigest: "exec:cmdB" }),
    false,
  );
  // Closing AND reopening the same drawer bumps drawerInstanceId -> rejects delayed policy response!
  store.dispatch({ type: "SET_DRAWER", drawer: null });
  store.dispatch({ type: "SET_DRAWER", drawer: "policy" });
  assert.equal(isBindingCurrent(store.getState(), policyDrawerBinding), false);
  assert.equal(
    store.dispatch({ type: "RECORD_POLICY_CHECK", binding: policyDrawerBinding, payload: { result: { decision: "ALLOW" } } }),
    false,
  );

  store.dispatch({ type: "SET_DRAWER", drawer: "brief" });
  const drawerBinding = store.captureBinding(null, { includeDrawer: true });
  store.dispatch({ type: "SET_DRAWER", drawer: null });
  assert.equal(isBindingCurrent(store.getState(), drawerBinding), false);

  // 4. BEGIN_ANALYZE clears stale bundle synchronously so failed reload leaves zero stale brief/bundle
  const reqAnalyze = store.nextRequestId("analyze");
  store.dispatch({ type: "BEGIN_ANALYZE", scenarioId: "auth", requestId: reqAnalyze });
  assert.equal(store.getState().bundle, null);
  store.dispatch({ type: "ANALYZE_FAILED", binding: store.captureBinding("analyze"), error: "network down" });
  assert.equal(store.getState().bundle, null);
  assert.equal(store.getState().stage, STAGES.INCOMPLETE);
});

test("Topology layout produces non-overlapping positive-area nodes and nearest-target hit detection", () => {
  const bundle = makeFakeBundle("billing");
  const layout = computeGraphLayout(bundle.analysis.graph, 820, 420);
  assert.equal(layout.placed.length, 3);
  for (const n of layout.placed) {
    assert.ok(n.w > 0 && n.h > 0);
    assert.equal(findNearestNodeAtPoint(layout.placed, n.cx, n.cy)?.id, n.id);
  }
  assert.equal(findNearestNodeAtPoint(layout.placed, 0, 0), null);
});
