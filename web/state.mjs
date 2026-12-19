/**
 * DriftGate Workbench State Machine & Per-Channel Async Epoch Guard (RSI-008 & RSI-012).
 *
 * Full 9-Stage Allowlist Matrix:
 *   EMPTY, ANALYZING, BLOCKED, INCOMPLETE, SIMULATING, VERIFIED, SIGNING, RECEIPT_READY, INVALIDATED
 *
 * Invariants:
 *   1. Every illegal cross-stage action is rejected with ZERO state, counter, or listener mutation.
 *   2. getState() AND each individual subscriber receive their own deep-cloned snapshot.
 *   3. Every async action registers a monotonic per-channel requestId + requestDigest + epoch +
 *      origin + contentDigest + drawerInstanceId BEFORE awaiting; out-of-order same-epoch,
 *      cross-epoch, mismatched-requestDigest, and closed/reopened-drawer callbacks are dropped
 *      (P0-07 & P1-R2-09).
 *   4. BEGIN_ANALYZE synchronously clears stale bundle, receipt, verification, and lastPolicyCheck.
 */

export const STAGES = Object.freeze({
  EMPTY: "EMPTY",
  ANALYZING: "ANALYZING",
  BLOCKED: "BLOCKED",
  INCOMPLETE: "INCOMPLETE",
  SIMULATING: "SIMULATING",
  VERIFIED: "VERIFIED",
  SIGNING: "SIGNING",
  RECEIPT_READY: "RECEIPT_READY",
  INVALIDATED: "INVALIDATED",
});

export const ALLOWED_ACTIONS_BY_STAGE = Object.freeze({
  [STAGES.EMPTY]: new Set(["BEGIN_ANALYZE", "SET_DRAWER"]),
  [STAGES.ANALYZING]: new Set(["BEGIN_ANALYZE", "ANALYZE_SUCCEEDED", "ANALYZE_FAILED", "SET_DRAWER"]),
  [STAGES.BLOCKED]: new Set([
    "BEGIN_ANALYZE",
    "BEGIN_SIMULATE",
    "SET_VIEW_MODE",
    "SELECT_NODE",
    "SET_DRAWER",
    "SET_POLICY_COMMAND",
    "MUTATE_INPUT_INVALIDATE",
    "BEGIN_POLICY_CHECK",
    "RECORD_POLICY_CHECK",
  ]),
  [STAGES.INCOMPLETE]: new Set([
    "BEGIN_ANALYZE",
    "SELECT_NODE",
    "SET_DRAWER",
    "SET_POLICY_COMMAND",
    "MUTATE_INPUT_INVALIDATE",
    "BEGIN_POLICY_CHECK",
    "RECORD_POLICY_CHECK",
  ]),
  [STAGES.SIMULATING]: new Set(["BEGIN_ANALYZE", "SIMULATE_SUCCEEDED", "SET_DRAWER"]),
  [STAGES.VERIFIED]: new Set([
    "BEGIN_ANALYZE",
    "BEGIN_SIGN",
    "SET_VIEW_MODE",
    "SELECT_NODE",
    "SET_DRAWER",
    "SET_POLICY_COMMAND",
    "MUTATE_INPUT_INVALIDATE",
    "BEGIN_POLICY_CHECK",
    "RECORD_POLICY_CHECK",
  ]),
  [STAGES.SIGNING]: new Set(["BEGIN_ANALYZE", "SIGN_SUCCEEDED", "SIGN_FAILED", "SET_DRAWER"]),
  [STAGES.RECEIPT_READY]: new Set([
    "BEGIN_ANALYZE",
    "SET_VIEW_MODE",
    "SELECT_NODE",
    "SET_DRAWER",
    "SET_POLICY_COMMAND",
    "MUTATE_INPUT_INVALIDATE",
    "BEGIN_POLICY_CHECK",
    "RECORD_POLICY_CHECK",
    "BEGIN_VERIFY_RECEIPT",
    "UPDATE_RECEIPT_VERIFICATION",
  ]),
  [STAGES.INVALIDATED]: new Set([
    "BEGIN_ANALYZE",
    "SELECT_NODE",
    "SET_DRAWER",
    "SET_POLICY_COMMAND",
    "MUTATE_INPUT_INVALIDATE",
    "BEGIN_POLICY_CHECK",
    "RECORD_POLICY_CHECK",
  ]),
});

export const ALL_ACTION_TYPES = Object.freeze([
  "BEGIN_ANALYZE",
  "ANALYZE_SUCCEEDED",
  "ANALYZE_FAILED",
  "BEGIN_SIMULATE",
  "SIMULATE_SUCCEEDED",
  "SET_VIEW_MODE",
  "BEGIN_SIGN",
  "SIGN_SUCCEEDED",
  "SIGN_FAILED",
  "BEGIN_VERIFY_RECEIPT",
  "UPDATE_RECEIPT_VERIFICATION",
  "BEGIN_POLICY_CHECK",
  "RECORD_POLICY_CHECK",
  "SET_POLICY_COMMAND",
  "MUTATE_INPUT_INVALIDATE",
  "SELECT_NODE",
  "SET_DRAWER",
]);

export function createInitialState(origin = "http://127.0.0.1") {
  return {
    stage: STAGES.EMPTY,
    epoch: 0,
    origin,
    scenarioId: "billing",
    contentDigest: "unloaded",
    viewMode: "raw",
    selectedNodeId: null,
    activeDrawer: null,
    drawerInstanceId: 0,
    policyCommandInput: null,
    selectedEditFile: null,
    bundle: null,
    receipt: null,
    receiptVerification: null,
    overrides: {},
    customFiles: null,
    lastPolicyCheck: null,
    error: null,
    mutationCount: 0,
    activeRequests: {
      analyze: null,
      simulate: null,
      sign: null,
      policy: null,
      verify: null,
    },
    activeRequestDigests: {
      analyze: null,
      simulate: null,
      sign: null,
      policy: null,
      verify: null,
    },
  };
}

export function isBindingCurrent(state, binding) {
  if (!binding) return false;
  if (state.epoch !== binding.epoch) return false;
  if (state.origin !== binding.origin) return false;
  if (state.contentDigest !== binding.contentDigest) return false;
  if (binding.channel) {
    if (state.activeRequests?.[binding.channel] !== binding.requestId) {
      return false;
    }
    if (
      binding.requestDigest !== undefined &&
      binding.requestDigest !== null &&
      state.activeRequestDigests?.[binding.channel] !== binding.requestDigest
    ) {
      return false;
    }
  }
  if (binding.drawerInstanceId !== undefined && state.drawerInstanceId !== binding.drawerInstanceId) {
    return false;
  }
  return true;
}

export function reduceState(state, action) {
  if (!action || typeof action.type !== "string") {
    return { state, changed: false };
  }

  const allowed = ALLOWED_ACTIONS_BY_STAGE[state.stage];
  if (!allowed || !allowed.has(action.type)) {
    return { state, changed: false };
  }

  switch (action.type) {
    case "BEGIN_ANALYZE": {
      const nextEpoch = state.epoch + 1;
      const nextScenario =
        typeof action.scenarioId === "string" && action.scenarioId ? action.scenarioId : state.scenarioId;
      const nextOverrides = action.overrides !== undefined ? structuredClone(action.overrides) : {};
      const nextCustom = action.customFiles !== undefined ? structuredClone(action.customFiles) : null;
      const reqId = action.requestId || `analyze_${nextEpoch}`;
      const reqDigest = action.requestDigest ?? null;
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.ANALYZING,
          epoch: nextEpoch,
          scenarioId: nextScenario,
          contentDigest: action.pendingDigest || `pending:${nextEpoch}`,
          overrides: nextOverrides,
          customFiles: nextCustom,
          policyCommandInput: null,
          selectedEditFile: null,
          viewMode: "raw",
          selectedNodeId: null,
          bundle: null,
          receipt: null,
          receiptVerification: null,
          lastPolicyCheck: null,
          error: null,
          activeRequests: {
            analyze: reqId,
            simulate: null,
            sign: null,
            policy: null,
            verify: null,
          },
          activeRequestDigests: {
            analyze: reqDigest,
            simulate: null,
            sign: null,
            policy: null,
            verify: null,
          },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "ANALYZE_SUCCEEDED": {
      if (!isBindingCurrent(state, action.binding) || !action.bundle) {
        return { state, changed: false };
      }
      const bundle = structuredClone(action.bundle);
      const hasGaps = (bundle.analysis?.coverageGaps?.length || 0) > 0;
      const isNoChange = bundle.analysis?.decision === "NO_CHANGE";
      const signEligible = Boolean(bundle.assertions?.signEligible);
      const hasRawFail = (bundle.assertions?.raw?.failed || 0) > 0 || bundle.analysis?.decision === "BLOCKED";
      // Strictly prevent 0/0 non-eligible changes from entering VERIFIED (P1-R2-07)
      const nextStage = hasRawFail
        ? STAGES.BLOCKED
        : hasGaps || isNoChange || !signEligible
          ? STAGES.INCOMPLETE
          : STAGES.VERIFIED;
      const firstService = bundle.analysis?.confirmedAffectedServices?.[0];
      const defaultNode = firstService
        ? `service:${firstService}`
        : bundle.analysis?.graph?.nodes?.[0]?.id || null;

      return {
        changed: true,
        state: {
          ...state,
          stage: nextStage,
          contentDigest: bundle.snapshot?.digests?.snapshot || state.contentDigest,
          bundle,
          selectedNodeId: defaultNode,
          policyCommandInput:
            bundle.analysis?.attemptedCommand || 'psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql',
          viewMode: nextStage === STAGES.VERIFIED ? "expand_shim" : "raw",
          receipt: null,
          receiptVerification: null,
          lastPolicyCheck: bundle.initialPolicy ? { policyMode: bundle.policyMode, result: bundle.initialPolicy } : null,
          error: null,
          activeRequests: { ...state.activeRequests, analyze: null },
          activeRequestDigests: { ...state.activeRequestDigests, analyze: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "ANALYZE_FAILED": {
      if (!isBindingCurrent(state, action.binding)) {
        return { state, changed: false };
      }
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.INCOMPLETE,
          bundle: null,
          receipt: null,
          receiptVerification: null,
          error: String(action.error || "Analysis failed."),
          activeRequests: { ...state.activeRequests, analyze: null },
          activeRequestDigests: { ...state.activeRequestDigests, analyze: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "BEGIN_SIMULATE": {
      if (!state.bundle) return { state, changed: false };
      const nextEpoch = state.epoch + 1;
      const reqId = action.requestId || `simulate_${nextEpoch}`;
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.SIMULATING,
          epoch: nextEpoch,
          error: null,
          activeRequests: { ...state.activeRequests, simulate: reqId },
          activeRequestDigests: { ...state.activeRequestDigests, simulate: action.requestDigest ?? null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SIMULATE_SUCCEEDED": {
      if (!isBindingCurrent(state, action.binding)) {
        return { state, changed: false };
      }
      const hasGaps = (state.bundle?.analysis?.coverageGaps?.length || 0) > 0;
      const signEligible = Boolean(state.bundle?.assertions?.signEligible);
      const nextStage = hasGaps ? STAGES.INCOMPLETE : signEligible ? STAGES.VERIFIED : STAGES.BLOCKED;
      return {
        changed: true,
        state: {
          ...state,
          stage: nextStage,
          viewMode: "expand_shim",
          activeRequests: { ...state.activeRequests, simulate: null },
          activeRequestDigests: { ...state.activeRequestDigests, simulate: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SET_VIEW_MODE": {
      if (!state.bundle) return { state, changed: false };
      const mode = action.viewMode === "expand_shim" ? "expand_shim" : "raw";
      if (mode === "expand_shim" && state.stage !== STAGES.VERIFIED && state.stage !== STAGES.RECEIPT_READY) {
        return { state, changed: false };
      }
      if (state.viewMode === mode) return { state, changed: false };
      return {
        changed: true,
        state: {
          ...state,
          viewMode: mode,
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "BEGIN_SIGN": {
      if (!state.bundle || !state.bundle.assertions?.signEligible) {
        return { state, changed: false };
      }
      const nextEpoch = state.epoch + 1;
      const reqId = action.requestId || `sign_${nextEpoch}`;
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.SIGNING,
          epoch: nextEpoch,
          error: null,
          activeRequests: { ...state.activeRequests, sign: reqId },
          activeRequestDigests: { ...state.activeRequestDigests, sign: action.requestDigest ?? null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SIGN_SUCCEEDED": {
      if (!isBindingCurrent(state, action.binding) || !action.receipt || !action.verification) {
        return { state, changed: false };
      }
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.RECEIPT_READY,
          receipt: structuredClone(action.receipt),
          receiptVerification: structuredClone(action.verification),
          error: null,
          activeRequests: { ...state.activeRequests, sign: null },
          activeRequestDigests: { ...state.activeRequestDigests, sign: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SIGN_FAILED": {
      if (!isBindingCurrent(state, action.binding)) {
        return { state, changed: false };
      }
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.VERIFIED,
          error: String(action.error || "Receipt signing failed."),
          activeRequests: { ...state.activeRequests, sign: null },
          activeRequestDigests: { ...state.activeRequestDigests, sign: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "BEGIN_VERIFY_RECEIPT": {
      if (!state.receipt || !action.requestId) return { state, changed: false };
      return {
        changed: true,
        state: {
          ...state,
          activeRequests: { ...state.activeRequests, verify: action.requestId },
          activeRequestDigests: { ...state.activeRequestDigests, verify: action.requestDigest ?? null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "UPDATE_RECEIPT_VERIFICATION": {
      if (!state.receipt || !isBindingCurrent(state, action.binding)) {
        return { state, changed: false };
      }
      return {
        changed: true,
        state: {
          ...state,
          receiptVerification: structuredClone(action.verification),
          activeRequests: { ...state.activeRequests, verify: null },
          activeRequestDigests: { ...state.activeRequestDigests, verify: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SET_POLICY_COMMAND": {
      if (typeof action.command !== "string") return { state, changed: false };
      if (state.policyCommandInput === action.command) return { state, changed: false };
      return {
        changed: true,
        state: {
          ...state,
          policyCommandInput: action.command,
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "BEGIN_POLICY_CHECK": {
      if (!state.bundle || !action.requestId) return { state, changed: false };
      return {
        changed: true,
        state: {
          ...state,
          policyCommandInput: typeof action.command === "string" ? action.command : state.policyCommandInput,
          activeRequests: { ...state.activeRequests, policy: action.requestId },
          activeRequestDigests: { ...state.activeRequestDigests, policy: action.requestDigest ?? null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "RECORD_POLICY_CHECK": {
      if (!state.bundle || !isBindingCurrent(state, action.binding)) {
        return { state, changed: false };
      }
      return {
        changed: true,
        state: {
          ...state,
          lastPolicyCheck: structuredClone(action.payload),
          activeRequests: { ...state.activeRequests, policy: null },
          activeRequestDigests: { ...state.activeRequestDigests, policy: null },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "MUTATE_INPUT_INVALIDATE": {
      if (!state.bundle || typeof action.filePath !== "string" || !action.filePath) {
        return { state, changed: false };
      }
      const nextOverrides = { ...structuredClone(state.overrides), [action.filePath]: String(action.content) };
      const prevVerification = state.receipt
        ? {
            valid: false,
            code: "RECEIPT_CONTENT_MISMATCH",
            reason: `File '${action.filePath}' modified after signing; previous receipt is invalidated until re-audit.`,
          }
        : state.receiptVerification;
      return {
        changed: true,
        state: {
          ...state,
          stage: STAGES.INVALIDATED,
          epoch: state.epoch + 1,
          contentDigest: `dirty:${state.epoch + 1}`,
          overrides: nextOverrides,
          selectedEditFile: action.filePath,
          receiptVerification: prevVerification,
          activeRequests: {
            analyze: null,
            simulate: null,
            sign: null,
            policy: null,
            verify: null,
          },
          activeRequestDigests: {
            analyze: null,
            simulate: null,
            sign: null,
            policy: null,
            verify: null,
          },
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SELECT_NODE": {
      if (!state.bundle || typeof action.nodeId !== "string") {
        return { state, changed: false };
      }
      const exists = (state.bundle.analysis?.graph?.nodes || []).some((n) => n.id === action.nodeId);
      if (!exists || state.selectedNodeId === action.nodeId) {
        return { state, changed: false };
      }
      return {
        changed: true,
        state: {
          ...state,
          selectedNodeId: action.nodeId,
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    case "SET_DRAWER": {
      const allowedDrawers = new Set([null, "policy", "evidence", "custom", "brief"]);
      const next = allowedDrawers.has(action.drawer) ? action.drawer : null;
      if (state.activeDrawer === next) return { state, changed: false };
      return {
        changed: true,
        state: {
          ...state,
          activeDrawer: next,
          drawerInstanceId: state.drawerInstanceId + 1,
          mutationCount: state.mutationCount + 1,
        },
      };
    }

    default:
      return { state, changed: false };
  }
}

export function createStore(origin = "http://127.0.0.1") {
  let state = createInitialState(origin);
  const listeners = new Set();
  let reqSeq = 0;

  return {
    getState() {
      return structuredClone(state);
    },
    nextRequestId(channel = "req") {
      reqSeq += 1;
      return `${channel}_${reqSeq}`;
    },
    captureBinding(channel = null, { includeDrawer = false, requestDigest = null } = {}) {
      const requestId = channel ? state.activeRequests?.[channel] || `${channel}_${reqSeq}` : `req_${reqSeq}`;
      const effectiveDigest =
        requestDigest !== null
          ? requestDigest
          : channel
            ? state.activeRequestDigests?.[channel] ?? null
            : null;
      const b = {
        epoch: state.epoch,
        origin: state.origin,
        contentDigest: state.contentDigest,
        channel,
        requestId,
        requestDigest: effectiveDigest,
      };
      if (includeDrawer) {
        b.drawerInstanceId = state.drawerInstanceId;
      }
      return Object.freeze(b);
    },
    dispatch(action) {
      const result = reduceState(state, action);
      if (!result.changed) return false;
      state = result.state;
      for (const fn of listeners) {
        fn(structuredClone(state));
      }
      return true;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
