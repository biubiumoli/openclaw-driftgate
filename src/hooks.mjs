import path from "node:path";
import { loadWorkspaceSnapshot, evaluateToolCallPolicy } from "./core/index.mjs";
import { resolveTrustContext } from "./tools.mjs";

function loadCurrentSnapshotSafe(workspaceRoot) {
  if (!workspaceRoot) return null;
  try {
    return loadWorkspaceSnapshot(workspaceRoot);
  } catch {
    return null;
  }
}

export function createBeforeToolCallHandler(runtimeState) {
  const { pluginConfig, ledger, latestReceipts, nonceManager, demoIdentity } = runtimeState;

  return async function handleBeforeToolCall(event, ctx = {}) {
    // 1. Synchronous workspace & policy evaluation BEFORE any await so nonce reservation is atomic (P0-03)
    const workspaceRoot = path.resolve(pluginConfig?.workspaceRoot || process.cwd());
    const snapshot = loadCurrentSnapshotSafe(workspaceRoot);
    const cached = latestReceipts.get(workspaceRoot) || null;
    const environment = pluginConfig?.environment || "sandbox";

    const trustCtx = resolveTrustContext(pluginConfig, environment, demoIdentity);
    const effectiveTrustedKeys = trustCtx.ok ? trustCtx.trustedKeys : trustCtx.trustedKeys || [];

    const effectiveCwd = event?.params?.cwd || ctx?.cwd || workspaceRoot;
    const policyResult = evaluateToolCallPolicy(event, {
      workspaceRoot,
      cwd: effectiveCwd,
      snapshot,
      receipt: cached?.receipt || null,
      trustedKeys: effectiveTrustedKeys,
      environment,
      nonceManager,
      requireExactOperationMatch: true,
      toolKind: event?.toolKind || ctx?.toolKind || null,
    });

    // Atomically reserve single-use receipt nonce SYNCHRONOUSLY ONLY when policy consumed the verified receipt (P0-03 & P1-R2-06)
    let reservedNonce = null;
    if (
      policyResult.decision === "REQUIRE_APPROVAL" &&
      policyResult.receiptConsumed === true &&
      cached?.receipt?.payload?.nonce
    ) {
      const candidateNonce = cached.receipt.payload.nonce;
      const lease = nonceManager.reserve(candidateNonce, {
        operationDigest: policyResult.operationDigest,
        snapshotDigest: snapshot?.digests?.snapshot || null,
      });
      if (!lease.ok) {
        policyResult.decision = "BLOCK";
        policyResult.ruleId = "DG-BLOCK-NONCE-IN-USE";
        policyResult.reason = `Blocked concurrent or duplicate execution attempt: ${lease.reason}`;
        delete policyResult.requireApproval;
      } else {
        reservedNonce = candidateNonce;
      }
    }

    const hostRunId = event?.runId ?? ctx?.runId ?? null;
    const hostToolCallId = event?.toolCallId ?? ctx?.toolCallId ?? null;

    try {
      await ledger.append({
        type: "POLICY_EVALUATED",
        source: "openclaw_host",
        toolName: event?.toolName || null,
        ruleId: policyResult.ruleId,
        decision: policyResult.decision,
        operationDigest: policyResult.operationDigest,
        snapshotDigest: snapshot?.digests?.snapshot || null,
        hostRunId,
        hostToolCallId,
        summary: policyResult.reason,
      });
    } catch (err) {
      if (reservedNonce) nonceManager.finalize(reservedNonce, "ledger_error");
      if (policyResult.decision !== "ALLOW") {
        return {
          block: true,
          blockReason: `[DG-BLOCK-LEDGER-FAILURE] Audit ledger write failed (${err.message}); blocking protected operation fail-closed.`,
        };
      }
    }

    if (policyResult.decision === "BLOCK") {
      try {
        await ledger.append({
          type: "BLOCKED",
          source: "openclaw_host",
          toolName: event?.toolName || null,
          ruleId: policyResult.ruleId,
          decision: "BLOCK",
          operationDigest: policyResult.operationDigest,
          snapshotDigest: snapshot?.digests?.snapshot || null,
          hostRunId,
          hostToolCallId,
          summary: policyResult.reason,
        });
      } catch {
        // Still return terminal block
      }
      return {
        block: true,
        blockReason: `[${policyResult.ruleId}] ${policyResult.reason}`,
      };
    }

    if (policyResult.decision === "REQUIRE_APPROVAL" && policyResult.requireApproval) {
      const boundSnapshotDigest = snapshot?.digests?.snapshot || null;
      await ledger.append({
        type: "APPROVAL_REQUESTED",
        source: "openclaw_host",
        toolName: event?.toolName || null,
        ruleId: policyResult.ruleId,
        decision: "REQUIRE_APPROVAL",
        operationDigest: policyResult.operationDigest,
        snapshotDigest: boundSnapshotDigest,
        hostRunId,
        hostToolCallId,
        summary: policyResult.reason,
      });

      return {
        requireApproval: {
          ...policyResult.requireApproval,
          pluginId: "driftgate",
          async onResolution(resolution) {
            // Observation + nonce cleanup callback (terminal execution gating is enforced synchronously by executeGuardedMigration per P0-R2-03)
            const currentSnap = loadCurrentSnapshotSafe(workspaceRoot);
            const driftedDuringApproval =
              boundSnapshotDigest && currentSnap?.digests?.snapshot !== boundSnapshotDigest;
            const effectiveDecision = driftedDuringApproval ? "invalidated_during_approval" : String(resolution);

            if (reservedNonce) {
              // If executeGuardedMigration already consumed it or workspace drifted, finalize fail-closed
              const curState = nonceManager.getState(reservedNonce);
              if (curState === "RESERVED") {
                nonceManager.finalize(reservedNonce, effectiveDecision);
              }
            }
            await ledger.append({
              type: "APPROVAL_RESOLVED",
              source: "openclaw_host",
              toolName: event?.toolName || null,
              ruleId: policyResult.ruleId,
              decision: effectiveDecision,
              operationDigest: policyResult.operationDigest,
              snapshotDigest: currentSnap?.digests?.snapshot || null,
              hostRunId,
              hostToolCallId,
              summary: driftedDuringApproval
                ? "Observed workspace change during suspended approval; nonce closed fail-closed (synchronous execution boundary will abort)."
                : `Observed operator approval resolution '${resolution}'.`,
            });
          },
        },
      };
    }

    return undefined;
  };
}

export function createAfterToolCallHandler(runtimeState) {
  const { ledger } = runtimeState;

  return async function handleAfterToolCall(event, ctx = {}) {
    // Follow OpenClaw tool-policy docs: absent result & absent error -> UNKNOWN, never fake SUCCEEDED (P2-01)
    let outcome = "UNKNOWN";
    if (event?.error) {
      outcome = "FAILED";
    } else if (event && Object.prototype.hasOwnProperty.call(event, "result") && event.result !== undefined) {
      outcome = "SUCCEEDED";
    }

    await ledger.append({
      type: "EXECUTION_OBSERVED",
      source: "openclaw_host",
      toolName: event?.toolName || null,
      ruleId: null,
      decision: outcome,
      operationDigest: null,
      snapshotDigest: null,
      hostRunId: event?.runId ?? ctx?.runId ?? null,
      hostToolCallId: event?.toolCallId ?? ctx?.toolCallId ?? null,
      summary:
        outcome === "FAILED"
          ? `Tool ${event?.toolName} finished with error.`
          : outcome === "SUCCEEDED"
            ? `Tool ${event?.toolName} completed (${Number(event?.durationMs || 0)}ms).`
            : `Tool ${event?.toolName} observed with unknown result outcome.`,
    });
  };
}
