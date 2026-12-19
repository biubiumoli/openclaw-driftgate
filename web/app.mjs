import { STAGES, createStore, isBindingCurrent } from "./state.mjs";
import { renderTopology } from "./graph.mjs";

const store = createStore(window.location.origin);
let lastTriggerElement = null;

// Expose read-only diagnostic hook returning a deep-cloned snapshot
window.__DRIFTGATE_STATE__ = () => store.getState();

const els = {
  scenarioSelect: document.getElementById("scenario-select"),
  policyModePill: document.getElementById("policy-mode-pill"),
  policyModeText: document.getElementById("policy-mode-text"),
  heroBanner: document.getElementById("hero-banner"),
  verdictBadge: document.getElementById("verdict-badge"),
  heroMeta: document.getElementById("hero-meta"),
  heroHeadline: document.getElementById("hero-headline"),
  heroSubline: document.getElementById("hero-subline"),
  primaryCta: document.getElementById("primary-cta"),
  graphBody: document.getElementById("graph-body"),
  inspectorBody: document.getElementById("inspector-body"),
  inspectSourceBtn: document.getElementById("inspect-source-btn"),
  stepRaw: document.getElementById("step-raw"),
  stepRawMeta: document.getElementById("step-raw-meta"),
  stepExpand: document.getElementById("step-expand"),
  stepExpandMeta: document.getElementById("step-expand-meta"),
  stepContract: document.getElementById("step-contract"),
  stepContractMeta: document.getElementById("step-contract-meta"),
  footerDigest: document.getElementById("footer-digest"),
  modalBackdrop: document.getElementById("modal-backdrop"),
  modalDialog: document.getElementById("modal-dialog"),
  modalTitle: document.getElementById("modal-title"),
  modalBody: document.getElementById("modal-body"),
  modalClose: document.getElementById("modal-close"),
};

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Computes the live Executive Release Brief strictly from current state (P0-06).
 * Guarantees an invalidated or rejected receipt NEVER produces an approval recommendation.
 */
function buildLiveBriefFromState(state) {
  const b = state.bundle;
  if (!b) {
    return {
      approved: false,
      recommendation: "NO RELEASE LOADED",
      markdown: "No workspace analysis is currently loaded.",
    };
  }
  const { analysis, plan, assertions, policyMode } = b;
  const prTag = analysis.prNumber ? `PR #${analysis.prNumber}` : analysis.snapshotId;
  const affectedCount = analysis.confirmedAffectedServices.length;
  const rawFailed = assertions.raw.failed;
  const shimPassed = assertions.expandShim.passed;
  const shimTotal = assertions.expandShim.total;

  let recommendation = "DO NOT MERGE — CONTRACT DRIFT BLOCKED";
  let approved = false;

  const expiresMs = state.receipt?.payload?.expiresAt ? Date.parse(state.receipt.payload.expiresAt) : NaN;
  const isExpiredNow = Boolean(state.receipt && Number.isFinite(expiresMs) && Date.now() > expiresMs);

  if (state.stage === STAGES.INVALIDATED) {
    recommendation = "DO NOT MERGE — WORKSPACE MODIFIED (RECEIPT INVALIDATED)";
  } else if (isExpiredNow) {
    recommendation = "DO NOT MERGE — RECEIPT REJECTED (RECEIPT_EXPIRED)";
  } else if (state.receipt && state.receiptVerification && !state.receiptVerification.valid) {
    recommendation = `DO NOT MERGE — RECEIPT REJECTED (${state.receiptVerification.code})`;
  } else if (analysis.decision === "NO_CHANGE") {
    recommendation = "NO CONTRACT CHANGES DETECTED";
  } else if (analysis.coverageGaps.length > 0 || (assertions.uncoveredBreakingChanges?.length || 0) > 0) {
    recommendation = "HOLD — INCOMPLETE CONTRACT COVERAGE";
  } else if (
    state.stage === STAGES.RECEIPT_READY &&
    assertions.signEligible &&
    state.receipt &&
    state.receiptVerification?.valid
  ) {
    recommendation = "APPROVE EXPAND PHASE ONLY";
    approved = true;
  } else if (state.stage === STAGES.VERIFIED && assertions.signEligible) {
    recommendation = "READY FOR EXPAND RECEIPT & APPROVAL";
  }

  const isStale = state.stage === STAGES.INVALIDATED;
  const lines = [
    `${prTag} · Release recommendation`,
    ``,
    `**${recommendation}**`,
    ``,
    isStale
      ? `- Compatibility summary STALE (workspace files edited after last analysis — re-audit required)`
      : `- ${affectedCount} confirmed affected service${affectedCount === 1 ? "" : "s"} identified (${analysis.confirmedAffectedServices.join(", ") || "none"})`,
    isStale
      ? `- Previous raw/Expand counts are invalidated until re-audit completes`
      : `- Raw PR fails ${rawFailed}/${assertions.raw.total} identified compatibility check${assertions.raw.total === 1 ? "" : "s"}`,
    ...(isStale
      ? []
      : [
          `- Expand + lossless adapter passes ${shimPassed}/${shimTotal} identified check${shimTotal === 1 ? "" : "s"} (zero fabricated defaults)`,
        ]),
    `- Destructive Contract phase (${plan.phases[2]?.reversibility || "RESTORE_REQUIRED"}) remains blocked until backfill and consumer migration finish`,
    `- Policy mode: ${policyMode === "OPENCLAW_ENFORCED" ? "OPENCLAW HOST ENFORCED" : "SIMULATED POLICY (standalone)"}`,
  ];

  if (plan.manualFollowUps?.length > 0 && !isStale) {
    lines.push(`- Follow-ups before Phase 3: ${plan.manualFollowUps.join(" | ")}`);
  }
  if (state.receipt && state.receiptVerification) {
    const validNow = state.stage === STAGES.RECEIPT_READY && state.receiptVerification.valid && !isExpiredNow;
    const failCode =
      state.stage === STAGES.INVALIDATED
        ? "RECEIPT_CONTENT_MISMATCH"
        : isExpiredNow
          ? "RECEIPT_EXPIRED"
          : state.receiptVerification.code;
    lines.push(
      `- Release receipt: ${validNow ? "VERIFIED" : `INVALID (${failCode})`} · trust=${state.receipt.payload.trustMode} · snapshot=${state.receipt.payload.digests.snapshot.slice(0, 22)}…`,
    );
  }
  lines.push(
    ``,
    `Next review: after Phase 2 backfill completes and v1 consumer traffic drops to zero.`,
    `Scope note: ${plan.scopeNote}`,
  );

  return { approved, recommendation, markdown: lines.join("\n") };
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

async function analyzeCurrent({ scenarioId, overrides = {}, customFiles = null } = {}) {
  const targetScenario = scenarioId || store.getState().scenarioId;
  const requestId = store.nextRequestId("analyze");
  store.dispatch({
    type: "BEGIN_ANALYZE",
    scenarioId: targetScenario,
    overrides,
    customFiles,
    requestId,
  });
  const binding = store.captureBinding("analyze");

  try {
    const bundle = await postJson("/api/analyze", {
      scenarioId: targetScenario,
      overrides,
      customFiles,
    });
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({ type: "ANALYZE_SUCCEEDED", binding, bundle });
  } catch (err) {
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({ type: "ANALYZE_FAILED", binding, error: err.message });
  }
}

async function runRolloutSimulation() {
  const requestId = store.nextRequestId("simulate");
  if (!store.dispatch({ type: "BEGIN_SIMULATE", requestId })) return;
  const binding = store.captureBinding("simulate");
  await new Promise((r) => setTimeout(r, 120));
  if (!isBindingCurrent(store.getState(), binding)) return;
  store.dispatch({ type: "SIMULATE_SUCCEEDED", binding });
}

async function signCurrentRelease() {
  const requestId = store.nextRequestId("sign");
  if (!store.dispatch({ type: "BEGIN_SIGN", requestId })) return;
  const binding = store.captureBinding("sign");
  const snap = store.getState();

  try {
    const res = await postJson("/api/sign", {
      scenarioId: snap.scenarioId,
      overrides: snap.overrides,
      customFiles: snap.customFiles,
      environment: "sandbox",
      targetCommand: "prisma migrate deploy --schema=expand",
    });
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({
      type: "SIGN_SUCCEEDED",
      binding,
      receipt: res.receipt,
      verification: res.verification,
    });
  } catch (err) {
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({ type: "SIGN_FAILED", binding, error: err.message });
  }
}

async function runPolicyCheck({ toolName, command, patch }) {
  const requestId = store.nextRequestId("policy");
  const requestDigest = `${toolName}:${command || patch || ""}`;
  if (!store.dispatch({ type: "BEGIN_POLICY_CHECK", requestId, requestDigest, command })) return;
  // Bind to BOTH drawer lifetime AND exact requestDigest (P1-R2-09)
  const binding = store.captureBinding("policy", { includeDrawer: true, requestDigest });
  const snap = store.getState();
  try {
    const res = await postJson("/api/policy-check", {
      scenarioId: snap.scenarioId,
      overrides: snap.overrides,
      customFiles: snap.customFiles,
      toolName,
      command,
      patch,
      receipt: snap.stage === STAGES.RECEIPT_READY ? snap.receipt : null,
      environment: "sandbox",
    });
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({ type: "RECORD_POLICY_CHECK", binding, payload: res });
  } catch (err) {
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({
      type: "RECORD_POLICY_CHECK",
      binding,
      payload: { policyMode: "SIMULATED_POLICY", result: { decision: "BLOCK", ruleId: "DG-ERROR", reason: err.message } },
    });
  }
}

async function verifyReceiptInServer(receiptToVerify) {
  const requestId = store.nextRequestId("verify");
  const requestDigest = `${receiptToVerify?.signature || ""}:${receiptToVerify?.payload?.nonce || ""}`;
  if (!store.dispatch({ type: "BEGIN_VERIFY_RECEIPT", requestId, requestDigest })) return;
  const binding = store.captureBinding("verify", { includeDrawer: true, requestDigest });
  const snap = store.getState();
  try {
    const res = await postJson("/api/verify-receipt", {
      scenarioId: snap.scenarioId,
      overrides: snap.overrides,
      customFiles: snap.customFiles,
      receipt: receiptToVerify,
      environment: "sandbox",
    });
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({
      type: "UPDATE_RECEIPT_VERIFICATION",
      binding,
      verification: res.verification,
    });
  } catch (err) {
    if (!isBindingCurrent(store.getState(), binding)) return;
    store.dispatch({
      type: "UPDATE_RECEIPT_VERIFICATION",
      binding,
      verification: { valid: false, code: "VERIFY_ERROR", reason: err.message },
    });
  }
}

function renderHero(state) {
  const b = state.bundle;
  if (!b) {
    els.verdictBadge.textContent = state.stage === STAGES.ANALYZING ? "ANALYZING" : state.error ? "ERROR" : "EMPTY";
    els.heroHeadline.textContent = state.error || "Loading release contract analysis…";
    els.heroSubline.textContent = "";
    els.primaryCta.disabled = true;
    return;
  }

  const { analysis, assertions, policyMode } = b;
  const affectedCount = analysis.confirmedAffectedServices.length;
  const rawFailed = assertions.raw.failed;
  const rawTotal = assertions.raw.total;
  const shimPassed = assertions.expandShim.passed;
  const shimTotal = assertions.expandShim.total;
  const gapCount = analysis.coverageGaps.length;

  els.policyModeText.textContent = policyMode === "OPENCLAW_ENFORCED" ? "OPENCLAW ENFORCED" : "SIMULATED POLICY";
  els.policyModePill.classList.toggle("is-enforced", policyMode === "OPENCLAW_ENFORCED");
  els.heroMeta.textContent = `${analysis.repository} · diff ${b.snapshot.digests.diff.slice(0, 19)}…`;
  els.footerDigest.textContent = `snapshot ${b.snapshot.digests.snapshot.slice(0, 19)}… · trust ${b.trustMode}`;

  els.heroBanner.className = "hero-banner";
  els.primaryCta.className = "primary-cta";
  els.primaryCta.disabled = false;

  if (state.stage === STAGES.INVALIDATED) {
    els.heroBanner.classList.add("tone-invalidated");
    els.verdictBadge.textContent = "RECEIPT INVALIDATED";
    els.heroHeadline.textContent = "Workspace files changed after verification.";
    els.heroSubline.textContent =
      state.receiptVerification?.reason || "Previous release receipt no longer matches current source digests. Re-audit before proceeding.";
    els.primaryCta.textContent = "Re-audit changed files →";
    return;
  }

  if (state.stage === STAGES.INCOMPLETE || gapCount > 0) {
    els.heroBanner.classList.add("tone-incomplete");
    els.verdictBadge.textContent = analysis.decision === "NO_CHANGE" ? "NO CONTRACT DRIFT" : "INCOMPLETE COVERAGE";
    els.heroHeadline.textContent =
      analysis.decision === "NO_CHANGE"
        ? "No breaking SQL or OpenAPI contract drift detected."
        : `Cannot certify release: ${gapCount} unresolved coverage gap${gapCount === 1 ? "" : "s"}.`;
    els.heroSubline.textContent =
      analysis.coverageGaps[0]?.reason || "No Expand-Contract release receipt needed for clean changes.";
    els.primaryCta.textContent = "Inspect workspace →";
    return;
  }

  if (state.stage === STAGES.RECEIPT_READY && state.receiptVerification?.valid) {
    els.heroBanner.classList.add("tone-receipt");
    els.verdictBadge.textContent = "READY FOR APPROVAL";
    els.heroHeadline.textContent = `Approve Expand phase only — ${shimPassed}/${shimTotal} checks verified.`;
    els.heroSubline.textContent = `Ed25519 receipt (${state.receipt.payload.trustMode}) bound to snapshot ${state.receipt.payload.digests.snapshot.slice(0, 19)}…. Destructive cleanup stays blocked.`;
    els.primaryCta.classList.add("is-emerald");
    els.primaryCta.textContent = "Open release brief →";
    return;
  }

  if (state.stage === STAGES.RECEIPT_READY && state.receiptVerification && !state.receiptVerification.valid) {
    els.heroBanner.classList.add("tone-blocked");
    els.verdictBadge.textContent = "RECEIPT REJECTED";
    els.heroHeadline.textContent = `Release receipt verification failed (${state.receiptVerification.code}).`;
    els.heroSubline.textContent = state.receiptVerification.reason;
    els.primaryCta.textContent = "Inspect receipt →";
    return;
  }

  if (state.stage === STAGES.VERIFIED || state.stage === STAGES.SIGNING) {
    els.heroBanner.classList.add("tone-verified");
    els.verdictBadge.textContent = "SHIM VERIFIED";
    els.heroHeadline.textContent = `Expand + lossless adapter passes ${shimPassed}/${shimTotal} checks across ${affectedCount} service${affectedCount === 1 ? "" : "s"}.`;
    els.heroSubline.textContent = "Retained Expand columns preserve real values (zero fabricated defaults). Destructive cleanup remains blocked.";
    els.primaryCta.classList.add("is-emerald");
    els.primaryCta.textContent = state.stage === STAGES.SIGNING ? "Signing receipt…" : "Mint Ed25519 receipt →";
    els.primaryCta.disabled = state.stage === STAGES.SIGNING || !assertions.signEligible;
    return;
  }

  els.heroBanner.classList.add("tone-blocked");
  els.verdictBadge.textContent = "RELEASE BLOCKED";
  els.heroHeadline.textContent = `This migration breaks ${affectedCount} confirmed service${affectedCount === 1 ? "" : "s"}.`;
  const blockLead =
    policyMode === "OPENCLAW_ENFORCED"
      ? "OpenClaw stopped it before execution."
      : "DriftGate policy blocks this change before execution.";
  els.heroSubline.textContent = `${blockLead} ${rawFailed} of ${rawTotal} compatibility checks failed.`;
  els.primaryCta.textContent = state.stage === STAGES.SIMULATING ? "Simulating rollout…" : "Test rollout plan →";
  els.primaryCta.disabled = state.stage === STAGES.SIMULATING;
}

function getSourceExcerpt(files, filePath, lineNo) {
  const raw = files?.[filePath];
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const start = Math.max(0, lineNo - 2);
  const end = Math.min(lines.length, lineNo + 2);
  return lines
    .slice(start, end)
    .map((ln, idx) => {
      const n = start + idx + 1;
      const mark = n === lineNo ? ">" : " ";
      return `${mark} ${String(n).padStart(2, " ")} | ${ln}`;
    })
    .join("\n");
}

function renderInspector(state) {
  const b = state.bundle;
  if (!b) {
    els.inspectorBody.innerHTML = `<p class="hero-subline">${state.error ? esc(state.error) : "No workspace loaded."}</p>`;
    return;
  }
  const { analysis, assertions, snapshot, plan } = b;
  // Overlay live unsaved/invalidated overrides so inspector excerpts reflect edited content (P1-R2-10)
  const effectiveFiles = { ...(snapshot.files || {}), ...(state.overrides || {}) };
  const node = analysis.graph.nodes.find((n) => n.id === state.selectedNodeId) || analysis.graph.nodes[0];
  if (!node) {
    els.inspectorBody.innerHTML = `<p class="hero-subline">No breaking contract nodes detected.</p>`;
    return;
  }

  const suite = state.viewMode === "expand_shim" ? assertions.expandShim : assertions.raw;
  let html = "";

  if (state.stage === STAGES.INVALIDATED) {
    html += `<div class="gap-banner"><strong>STALE ANALYSIS:</strong> Workspace files were edited after verification. Re-audit changed files to recompute compatibility results.</div>`;
  }
  if (analysis.coverageGaps.length > 0) {
    html += `<div class="gap-banner"><strong>Coverage gap (${analysis.coverageGaps.length}):</strong> ${esc(analysis.coverageGaps[0].reason)} (${esc(analysis.coverageGaps[0].file)}:${analysis.coverageGaps[0].line})</div>`;
  }

  if (node.layer === "service") {
    const svcName = node.label;
    const checks = suite.results.filter((r) => r.service === svcName);
    const firstFile = checks[0]?.file || node.evidence?.file || "";
    const firstLine = checks[0]?.line || node.evidence?.line || 1;
    html += `
      <div class="inspector-header">
        <div>
          <h3 class="inspector-name">${esc(svcName)}</h3>
          <div class="inspector-file">${esc(firstFile)}:${firstLine}</div>
        </div>
        <span class="conf-tag">${esc(node.confidence || "confirmed")}</span>
      </div>
      <div class="check-list">
        ${checks
          .map(
            (c) => `
          <div class="check-card ${c.passed && state.stage !== STAGES.INVALIDATED ? "is-pass" : ""}">
            <div class="check-top">
              <span class="check-prop">${esc(c.direction)} · ${esc(c.property)}</span>
              <span class="check-pill">${state.stage === STAGES.INVALIDATED ? "STALE" : c.passed ? "PASS" : "FAIL"}</span>
            </div>
            <div class="check-kv"><strong>Expected:</strong> ${esc(c.expected)}</div>
            <div class="check-kv"><strong>Actual:</strong> ${esc(c.actual)}</div>
            <div class="check-kv">${esc(c.diagnostic)}</div>
            <pre class="code-snippet">${esc(getSourceExcerpt(effectiveFiles, c.file, c.line))}</pre>
          </div>`,
          )
          .join("")}
      </div>
    `;
  } else if (node.layer === "sql") {
    const sc = node.meta;
    const phase1Sql = (plan.phases[0]?.sql || []).join("\n");
    html += `
      <div class="inspector-header">
        <div>
          <h3 class="inspector-name">${esc(node.label)}</h3>
          <div class="inspector-file">${esc(node.evidence.file)}:${node.evidence.line}</div>
        </div>
        <span class="conf-tag">${esc(sc.reversibility)}</span>
      </div>
      <div class="check-card ${state.viewMode === "expand_shim" && state.stage !== STAGES.INVALIDATED ? "is-pass" : ""}">
        <div class="check-top">
          <span class="check-prop">${esc(sc.kind)}</span>
          <span class="check-pill">${state.stage === STAGES.INVALIDATED ? "STALE" : state.viewMode === "expand_shim" ? "EXPAND" : "BLOCKED"}</span>
        </div>
        <div class="check-kv">${esc(sc.summary)}</div>
        <pre class="code-snippet">${esc(getSourceExcerpt(effectiveFiles, node.evidence.file, node.evidence.line))}</pre>
      </div>
      <div>
        <span class="field-label">Safe Phase 1 Expand SQL</span>
        <pre class="code-snippet">${esc(phase1Sql)}</pre>
      </div>
    `;
  } else {
    const changes = node.changes || [];
    html += `
      <div class="inspector-header">
        <div>
          <h3 class="inspector-name">${esc(node.label)}</h3>
          <div class="inspector-file">${esc(node.evidence.file)}:${node.evidence.line}</div>
        </div>
        <span class="conf-tag">${changes.length} changes</span>
      </div>
      <div class="check-list">
        ${changes
          .map(
            (c) => `
          <div class="check-card ${state.viewMode === "expand_shim" ? "is-pass" : ""}">
            <div class="check-top">
              <span class="check-prop">${esc(c.direction)} · ${esc(c.property)}</span>
              <span class="check-pill">${state.viewMode === "expand_shim" ? "SHIMMED" : "DRIFT"}</span>
            </div>
            <div class="check-kv">${esc(c.summary)}</div>
          </div>`,
          )
          .join("")}
      </div>
    `;
  }

  els.inspectorBody.innerHTML = html;
}

function renderStepper(state) {
  const b = state.bundle;
  if (!b) return;
  const { assertions, plan } = b;
  const isStale = state.stage === STAGES.INVALIDATED;
  const isShim = state.viewMode === "expand_shim" && !isStale;
  const canSwitchToShim = !isStale && (state.stage === STAGES.VERIFIED || state.stage === STAGES.RECEIPT_READY);

  els.stepRaw.className = `step-card is-fail ${!isShim ? "is-active" : ""}`;
  els.stepRawMeta.textContent = isStale
    ? "Stale — re-audit required"
    : `${assertions.raw.failed} of ${assertions.raw.total} failed`;

  els.stepExpand.className = `step-card ${canSwitchToShim ? "is-pass" : ""} ${isShim ? "is-active" : ""}`;
  els.stepExpandMeta.textContent = isStale
    ? "Invalidated — re-audit required"
    : canSwitchToShim
      ? `${assertions.expandShim.passed}/${assertions.expandShim.total} passed with lossless adapter`
      : "Click to run simulation";

  const rev = plan.phases[2]?.reversibility || "RESTORE_REQUIRED";
  els.stepContractMeta.textContent = `Blocked (${rev})`;
}

function renderModal(state) {
  const isOpen = Boolean(state.activeDrawer);
  els.modalBackdrop.classList.toggle("is-open", isOpen);
  els.modalBackdrop.setAttribute("aria-hidden", isOpen ? "false" : "true");
  if (!isOpen) return;

  const b = state.bundle;

  if (state.activeDrawer === "policy") {
    els.modalTitle.textContent = "OpenClaw before_tool_call Policy Inspector";
    const last = state.lastPolicyCheck;
    const defaultCmd =
      b?.analysis?.attemptedCommand || 'psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql';
    const currentCmd = state.policyCommandInput ?? defaultCmd;
    els.modalBody.innerHTML = `
      <p class="hero-subline">
        Shared deterministic policy engine (<code>src/core/policy.mjs</code>) used by OpenClaw's
        <code>before_tool_call</code> hook. Mode: <strong>${esc(last?.policyMode || "SIMULATED_POLICY")}</strong>.
      </p>
      <div class="btn-row">
        <button type="button" class="preset-btn" data-policy-cmd='${esc(defaultCmd)}'>Breaking psql -f migration</button>
        <button type="button" class="preset-btn" data-policy-cmd='echo ok && sh -c "psql -c DROP COLUMN legacy_tax_rate"'>Bypass attempt (sh -c)</button>
        <button type="button" class="preset-btn" data-policy-cmd='prisma migrate deploy --schema=expand'>Guarded Expand runner</button>
        <button type="button" class="preset-btn" data-policy-cmd='git status --short'>Safe non-contract cmd</button>
      </div>
      <div>
        <label class="field-label" for="policy-cmd-input">Command passed to exec tool</label>
        <input id="policy-cmd-input" class="text-input" type="text" value="${esc(currentCmd)}" />
      </div>
      <div class="btn-row">
        <button id="run-policy-btn" type="button" class="primary-cta">Evaluate before_tool_call</button>
      </div>
      <div id="policy-result-box" class="result-box ${last?.result?.decision === "BLOCK" ? "is-block" : last?.result?.decision === "REQUIRE_APPROVAL" ? "is-valid" : ""}">${esc(JSON.stringify(last?.result || {}, null, 2))}</div>
    `;

    const cmdInput = document.getElementById("policy-cmd-input");
    cmdInput?.addEventListener("input", () => {
      store.dispatch({ type: "SET_POLICY_COMMAND", command: cmdInput.value });
    });

    els.modalBody.querySelectorAll("[data-policy-cmd]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.getAttribute("data-policy-cmd") || "";
        if (cmdInput) cmdInput.value = val;
        runPolicyCheck({ toolName: "exec", command: val });
      });
    });
    document.getElementById("run-policy-btn")?.addEventListener("click", () => {
      runPolicyCheck({ toolName: "exec", command: cmdInput?.value || "" });
    });
    return;
  }

  if (state.activeDrawer === "evidence") {
    els.modalTitle.textContent = "Ed25519 Release Receipt & Live File Mutation Proof";
    // Overlay saved overrides on top of bundle files so saved edits are ALWAYS preserved and displayed (P1-R2-10)
    const files = { ...(b?.snapshot?.files || {}), ...(state.overrides || {}) };
    const fileKeys = Object.keys(files).sort();
    const initialFile =
      (state.selectedEditFile && Object.prototype.hasOwnProperty.call(files, state.selectedEditFile)
        ? state.selectedEditFile
        : null) ||
      fileKeys.find((k) => k.startsWith("candidate/migrations/")) ||
      fileKeys.find((k) => k.startsWith("services/")) ||
      fileKeys[0] ||
      "";
    const ver = state.receiptVerification;

    els.modalBody.innerHTML = `
      <div>
        <span class="field-label">1. Cryptographic Release Receipt (${esc(b?.trustMode || "DEMO_TRUST")})</span>
        ${
          state.receipt
            ? `
          <div class="btn-row" style="margin-bottom:8px;">
            <button id="tamper-sig-btn" type="button" class="preset-btn" ${state.stage === STAGES.INVALIDATED ? "disabled" : ""}>Flip 1 signature byte (tamper test)</button>
            <button id="reverify-btn" type="button" class="preset-btn" ${state.stage === STAGES.INVALIDATED ? "disabled" : ""}>Re-verify original receipt</button>
          </div>
          <div class="result-box ${ver?.valid && state.stage === STAGES.RECEIPT_READY ? "is-valid" : "is-block"}">${esc(JSON.stringify({ verification: ver, keyId: state.receipt.payload.keyId, snapshotDigest: state.receipt.payload.digests.snapshot, signature: `${state.receipt.signature.slice(0, 32)}…` }, null, 2))}</div>
        `
            : `<p class="hero-subline">Run the rollout simulation and click <strong>Mint Ed25519 receipt</strong> first to inspect or tamper-test a signed receipt.</p>`
        }
      </div>
      <div>
        <label class="field-label" for="live-file-select">2. Live Workspace File Editor (edit any file to prove real re-parsing &amp; receipt invalidation)</label>
        <select id="live-file-select" class="scenario-select" style="width:100%;margin-bottom:8px;">
          ${fileKeys.map((k) => `<option value="${esc(k)}" ${k === initialFile ? "selected" : ""}>${esc(k)}</option>`).join("")}
        </select>
        <textarea id="live-file-editor" class="code-textarea">${esc(files[initialFile] || "")}</textarea>
      </div>
      <div class="btn-row">
        <button id="mutate-invalidate-btn" type="button" class="primary-cta">Save edit (invalidate receipt)</button>
        <button id="mutate-reanalyze-btn" type="button" class="ghost-btn">Save edit &amp; re-analyze live</button>
      </div>
    `;

    const sel = document.getElementById("live-file-select");
    const ed = document.getElementById("live-file-editor");
    sel?.addEventListener("change", () => {
      if (ed) ed.value = files[sel.value] || "";
    });

    document.getElementById("tamper-sig-btn")?.addEventListener("click", () => {
      const s = store.getState();
      if (!s.receipt || s.stage !== STAGES.RECEIPT_READY) return;
      const tampered = structuredClone(s.receipt);
      const first = tampered.signature[0];
      tampered.signature = (first === "A" ? "B" : "A") + tampered.signature.slice(1);
      verifyReceiptInServer(tampered);
    });

    document.getElementById("reverify-btn")?.addEventListener("click", () => {
      const s = store.getState();
      if (s.receipt && s.stage === STAGES.RECEIPT_READY) verifyReceiptInServer(s.receipt);
    });

    document.getElementById("mutate-invalidate-btn")?.addEventListener("click", () => {
      if (!sel || !ed) return;
      store.dispatch({
        type: "MUTATE_INPUT_INVALIDATE",
        filePath: sel.value,
        content: ed.value,
      });
    });

    document.getElementById("mutate-reanalyze-btn")?.addEventListener("click", () => {
      if (!sel || !ed) return;
      const cur = store.getState();
      const nextOverrides = { ...cur.overrides, [sel.value]: ed.value };
      store.dispatch({ type: "SET_DRAWER", drawer: null });
      analyzeCurrent({ scenarioId: cur.scenarioId, overrides: nextOverrides, customFiles: cur.customFiles });
    });
    return;
  }

  if (state.activeDrawer === "custom") {
    els.modalTitle.textContent = "Audit Custom SQL + OpenAPI + Consumer Code";
    const starterSqlBase = "CREATE TABLE public.orders (id UUID PRIMARY KEY, total_cents NUMERIC(12,2) NOT NULL, region_code VARCHAR(8) NOT NULL);";
    const starterSqlCand = "ALTER TABLE public.orders RENAME COLUMN region_code TO market_code;\nALTER TABLE public.orders DROP COLUMN total_cents;";
    const starterApiBase = JSON.stringify(
      {
        openapi: "3.0.4",
        paths: {
          "/v1/orders/{id}": {
            get: {
              responses: {
                200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } },
              },
            },
          },
        },
        components: {
          schemas: {
            Order: {
              type: "object",
              required: ["id", "total_cents", "region_code"],
              properties: { id: { type: "string" }, total_cents: { type: "number" }, region_code: { type: "string" } },
            },
          },
        },
      },
      null,
      2,
    );
    const starterApiCand = JSON.stringify(
      {
        openapi: "3.0.4",
        paths: {
          "/v1/orders/{id}": {
            get: {
              responses: {
                200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } },
              },
            },
          },
        },
        components: {
          schemas: {
            Order: {
              type: "object",
              required: ["id", "market_code"],
              properties: { id: { type: "string" }, market_code: { type: "string" } },
            },
          },
        },
      },
      null,
      2,
    );
    const starterConsumer =
      'export async function loadOrder(id: string) {\n  const res = await fetch(`/v1/orders/${id}`);\n  const order = await res.json();\n  return `${order.region_code}:${order.total_cents}`;\n}';

    els.modalBody.innerHTML = `
      <p class="hero-subline">Runs the exact same deterministic SQL, OpenAPI, and consumer parsers on your own snippet.</p>
      <div><label class="field-label" for="c-sql-base">baseline/schema.sql</label><textarea id="c-sql-base" class="code-textarea" style="min-height:64px;">${esc(starterSqlBase)}</textarea></div>
      <div><label class="field-label" for="c-sql-cand">candidate/migrations/001_change.sql</label><textarea id="c-sql-cand" class="code-textarea" style="min-height:64px;">${esc(starterSqlCand)}</textarea></div>
      <div><label class="field-label" for="c-api-base">baseline/openapi.json</label><textarea id="c-api-base" class="code-textarea" style="min-height:90px;">${esc(starterApiBase)}</textarea></div>
      <div><label class="field-label" for="c-api-cand">candidate/openapi.json</label><textarea id="c-api-cand" class="code-textarea" style="min-height:90px;">${esc(starterApiCand)}</textarea></div>
      <div><label class="field-label" for="c-consumer">services/orders-web/client.ts</label><textarea id="c-consumer" class="code-textarea" style="min-height:80px;">${esc(starterConsumer)}</textarea></div>
      <div class="btn-row">
        <button id="run-custom-audit" type="button" class="primary-cta">Analyze custom workspace →</button>
      </div>
    `;

    document.getElementById("run-custom-audit")?.addEventListener("click", () => {
      const customFiles = {
        "driftgate.config.json": JSON.stringify({
          id: "custom-orders",
          title: "Custom PR · Orders contract check",
          repository: "custom/orders-service",
          serializerBindings: [
            { table: "orders", column: "region_code", schema: "Order", property: "region_code" },
            { table: "orders", column: "total_cents", schema: "Order", property: "total_cents" },
          ],
        }),
        "baseline/schema.sql": document.getElementById("c-sql-base")?.value || "",
        "baseline/contract_samples.json": JSON.stringify(
          {
            provenance: "Custom Diff baseline contract sample",
            endpoints: {
              "GET /v1/orders/{id}": {
                response: { id: "ord_101", total_cents: 4900, region_code: "US" },
              },
            },
          },
          null,
          2,
        ),
        "candidate/migrations/001_change.sql": document.getElementById("c-sql-cand")?.value || "",
        "baseline/openapi.json": document.getElementById("c-api-base")?.value || "{}",
        "candidate/openapi.json": document.getElementById("c-api-cand")?.value || "{}",
        "services/orders-web/client.ts": document.getElementById("c-consumer")?.value || "",
      };
      store.dispatch({ type: "SET_DRAWER", drawer: null });
      analyzeCurrent({ scenarioId: "custom-orders", overrides: {}, customFiles });
    });
    return;
  }

  if (state.activeDrawer === "brief") {
    els.modalTitle.textContent = "Executive Release Recommendation Brief";
    const liveBrief = buildLiveBriefFromState(state);
    els.modalBody.innerHTML = `
      <div id="brief-result-box" class="result-box ${liveBrief.approved ? "is-valid" : "is-block"}">${esc(liveBrief.markdown)}</div>
      <div class="btn-row">
        <button id="copy-brief-btn" type="button" class="primary-cta ${liveBrief.approved ? "is-emerald" : ""}">Copy Markdown brief</button>
        <span id="copy-brief-status" class="hero-meta"></span>
      </div>
    `;
    document.getElementById("copy-brief-btn")?.addEventListener("click", async () => {
      const clipBinding = store.captureBinding(null, { includeDrawer: true });
      // Recompute fresh live brief right at copy time so an expired/revoked receipt can NEVER copy approval (P1-R2-08)
      const freshBrief = buildLiveBriefFromState(store.getState());
      const box = document.getElementById("brief-result-box");
      if (box) {
        box.textContent = freshBrief.markdown;
        box.className = `result-box ${freshBrief.approved ? "is-valid" : "is-block"}`;
      }
      try {
        await navigator.clipboard.writeText(freshBrief.markdown);
        if (!isBindingCurrent(store.getState(), clipBinding)) return;
        const st = document.getElementById("copy-brief-status");
        if (st) st.textContent = "Copied to clipboard.";
      } catch {
        if (!isBindingCurrent(store.getState(), clipBinding)) return;
        const st = document.getElementById("copy-brief-status");
        if (st) st.textContent = "Select text above to copy.";
      }
    });
  }
}

function render(state) {
  renderHero(state);
  if (state.bundle) {
    renderTopology(els.graphBody, {
      analysis: state.bundle.analysis,
      assertions: state.bundle.assertions,
      viewMode: state.stage === STAGES.INVALIDATED ? "raw" : state.viewMode,
      selectedNodeId: state.selectedNodeId,
      onSelect: (nodeId) => store.dispatch({ type: "SELECT_NODE", nodeId }),
    });
  }
  renderInspector(state);
  renderStepper(state);
  renderModal(state);
}

store.subscribe(render);

els.primaryCta.addEventListener("click", () => {
  const s = store.getState();
  if (s.stage === STAGES.BLOCKED) {
    runRolloutSimulation();
  } else if (s.stage === STAGES.VERIFIED) {
    signCurrentRelease();
  } else if (s.stage === STAGES.RECEIPT_READY) {
    openDrawer(s.receiptVerification?.valid ? "brief" : "evidence", els.primaryCta);
  } else if (s.stage === STAGES.INVALIDATED) {
    analyzeCurrent({ scenarioId: s.scenarioId, overrides: s.overrides, customFiles: s.customFiles });
  } else if (s.stage === STAGES.INCOMPLETE) {
    openDrawer("evidence", els.primaryCta);
  }
});

els.scenarioSelect.addEventListener("change", () => {
  analyzeCurrent({ scenarioId: els.scenarioSelect.value, overrides: {}, customFiles: null });
});

els.stepRaw.addEventListener("click", () => {
  store.dispatch({ type: "SET_VIEW_MODE", viewMode: "raw" });
});
els.stepExpand.addEventListener("click", () => {
  const s = store.getState();
  if (s.stage === STAGES.BLOCKED) {
    runRolloutSimulation();
  } else {
    store.dispatch({ type: "SET_VIEW_MODE", viewMode: "expand_shim" });
  }
});

function openDrawer(drawerName, triggerEl) {
  lastTriggerElement = triggerEl || document.activeElement;
  store.dispatch({ type: "SET_DRAWER", drawer: drawerName });
  const focusables = getModalFocusables();
  (focusables[0] || els.modalDialog).focus();
}

function closeDrawer() {
  if (!store.getState().activeDrawer) return;
  store.dispatch({ type: "SET_DRAWER", drawer: null });
  if (lastTriggerElement && typeof lastTriggerElement.focus === "function") {
    lastTriggerElement.focus();
  }
}

function getModalFocusables() {
  return Array.from(
    els.modalDialog.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
}

document.querySelectorAll("[data-open-drawer]").forEach((btn) => {
  btn.addEventListener("click", () => openDrawer(btn.getAttribute("data-open-drawer"), btn));
});
els.inspectSourceBtn.addEventListener("click", () => openDrawer("evidence", els.inspectSourceBtn));
els.modalClose.addEventListener("click", closeDrawer);
els.modalBackdrop.addEventListener("click", (ev) => {
  if (ev.target === els.modalBackdrop) closeDrawer();
});

document.addEventListener("keydown", (ev) => {
  if (!store.getState().activeDrawer) return;
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    closeDrawer();
    return;
  }
  if (ev.key === "Tab") {
    const focusables = getModalFocusables();
    if (focusables.length === 0) {
      ev.preventDefault();
      els.modalDialog.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && (document.activeElement === first || !els.modalDialog.contains(document.activeElement))) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && (document.activeElement === last || !els.modalDialog.contains(document.activeElement))) {
      ev.preventDefault();
      first.focus();
    }
    return;
  }
  if (ev.key === " " && !els.modalDialog.contains(document.activeElement)) {
    ev.preventDefault();
    ev.stopPropagation();
  }
});

analyzeCurrent({ scenarioId: "billing" });
