/**
 * Generates an executive release recommendation strictly from live verified state (P0-06).
 * Never emits an approval recommendation when coverage is incomplete, assertions are
 * ineligible, workspace was invalidated, or receipt verification failed.
 */
export function buildReleaseBrief({
  analysis,
  plan,
  assertions,
  receipt = null,
  receiptVerification = null,
  hostEnforced = false,
  invalidated = false,
}) {
  const prTag = analysis.prNumber ? `PR #${analysis.prNumber}` : analysis.snapshotId;
  const affectedCount = analysis.confirmedAffectedServices.length;
  const rawFailed = assertions.raw.failed;
  const shimPassed = assertions.expandShim.passed;
  const shimTotal = assertions.expandShim.total;

  let recommendation = "DO NOT MERGE — CONTRACT DRIFT BLOCKED";
  if (invalidated) {
    recommendation = "DO NOT MERGE — WORKSPACE MODIFIED (RECEIPT INVALIDATED)";
  } else if (receipt && receiptVerification && !receiptVerification.valid) {
    recommendation = `DO NOT MERGE — RECEIPT REJECTED (${receiptVerification.code})`;
  } else if (analysis.decision === "NO_CHANGE") {
    recommendation = "NO CONTRACT CHANGES DETECTED";
  } else if (analysis.coverageGaps.length > 0 || (assertions.uncoveredBreakingChanges?.length || 0) > 0) {
    recommendation = "HOLD — INCOMPLETE CONTRACT COVERAGE";
  } else if (assertions.signEligible && receipt && receiptVerification?.valid) {
    recommendation = "APPROVE EXPAND PHASE ONLY";
  } else if (assertions.signEligible) {
    recommendation = "READY FOR EXPAND RECEIPT & APPROVAL";
  }

  const lines = [
    `${prTag} · Release recommendation`,
    ``,
    `**${recommendation}**`,
    ``,
    `- ${affectedCount} confirmed affected service${affectedCount === 1 ? "" : "s"} identified (${analysis.confirmedAffectedServices.join(", ") || "none"})`,
    `- Raw PR fails ${rawFailed}/${assertions.raw.total} identified compatibility check${assertions.raw.total === 1 ? "" : "s"}`,
    `- Expand + lossless adapter passes ${shimPassed}/${shimTotal} identified check${shimTotal === 1 ? "" : "s"} (zero fabricated business defaults)`,
    `- Destructive Contract phase (${plan.phases[2]?.reversibility || "RESTORE_REQUIRED"}) remains blocked until backfill and consumer cutover finish`,
    `- Policy mode: ${hostEnforced ? "OPENCLAW HOST ENFORCED" : "SIMULATED POLICY (standalone)"}`,
  ];

  if (plan.manualFollowUps?.length > 0) {
    lines.push(`- Required consumer follow-ups before Phase 3: ${plan.manualFollowUps.join(" | ")}`);
  }
  if (analysis.inferredAffectedServices.length > 0) {
    lines.push(`- Inferred (unverified) services: ${analysis.inferredAffectedServices.join(", ")}`);
  }
  if (analysis.coverageGaps.length > 0) {
    lines.push(`- Unresolved coverage gaps: ${analysis.coverageGaps.length} (requires manual review)`);
  }
  if (receipt && receiptVerification) {
    lines.push(
      `- Release receipt: ${receiptVerification.valid && !invalidated ? "VERIFIED" : `INVALID (${invalidated ? "RECEIPT_CONTENT_MISMATCH" : receiptVerification.code})`} · trust=${receipt.payload.trustMode} · snapshot=${receipt.payload.digests.snapshot.slice(0, 22)}...`,
    );
  }
  lines.push(
    ``,
    `Next review: after Phase 2 backfill completes and v1 consumer traffic drops to zero.`,
    `Scope note: ${plan.scopeNote}`,
  );

  return {
    recommendation,
    markdown: lines.join("\n"),
  };
}
