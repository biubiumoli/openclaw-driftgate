/**
 * OpenClaw 2026.12.14 Automation Script Job (zero LLM model calls).
 *
 * Schedule with:
 *   openclaw automations create "0/15 * * * *" \
 *     --name "DriftGate release check" \
 *     --script ./automation/check-drift.js \
 *     --session isolated \
 *     --announce
 *
 * Runs inside OpenClaw's headless async script executor (requires explicit top-level `return await`).
 * Tracks full `snapshotDigest` (covering schema, consumers, and config) so any meaningful change
 * re-alerts while unchanged workspaces return quiet `ok` (`no_change`) with zero notification.
 */
async function run(trigger) {
  const prevState = trigger?.state && typeof trigger.state === "object" ? trigger.state : {};
  const scan = await driftgate_scan_diff({});
  const details = scan?.details || scan;

  if (!details || !details.snapshotDigest || !details.diffDigest) {
    return {
      result: {
        outcome: "needs_attention",
        summary: "DriftGate automation could not read scan details.",
      },
      notify: "DriftGate check failed to obtain a valid scan result. Inspect workspace configuration.",
      state: prevState,
    };
  }

  const unchanged =
    prevState.lastSnapshotDigest === details.snapshotDigest &&
    prevState.lastDiffDigest === details.diffDigest &&
    prevState.lastDecision === details.decision;

  const nextState = {
    lastSnapshotDigest: details.snapshotDigest,
    lastDiffDigest: details.diffDigest,
    lastDecision: details.decision,
    checkedAt: new Date().toISOString(),
  };

  if (unchanged) {
    return {
      result: {
        outcome: "ok",
        summary: `no_change (${details.snapshotId}: ${details.decision})`,
      },
      state: nextState,
    };
  }

  if (details.decision === "BLOCKED" || details.decision === "INCOMPLETE") {
    const services = (details.confirmedAffectedServices || []).join(", ") || "none";
    const summary = `${details.snapshotId}: ${details.decision} (${details.sqlBreakingCount} SQL, ${details.openApiBreakingCount} OpenAPI, services: ${services}, gaps: ${details.coverageGapCount})`;
    return {
      result: { outcome: "needs_attention", summary },
      notify: `DriftGate blocked release drift — ${summary}. Run /skill driftgate to inspect and generate an Expand-Contract rollout plan.`,
      state: nextState,
    };
  }

  return {
    result: {
      outcome: "ok",
      summary: `${details.snapshotId}: ${details.decision} (no blocking contract drift)`,
    },
    state: nextState,
  };
}

return await run(typeof trigger !== "undefined" ? trigger : {});
