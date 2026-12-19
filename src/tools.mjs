import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  loadWorkspaceSnapshot,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  generateSigningIdentity,
  computeKeyId,
  signReleaseReceipt,
  verifyReleaseReceipt,
  buildReleaseBrief,
  NonceLeaseManager,
  sha256Prefixed,
  POLICY_VERSION,
} from "./core/index.mjs";

export function resolveConfiguredWorkspace(params, pluginConfig) {
  const candidate = params?.workspaceDir || pluginConfig?.workspaceRoot || process.cwd();
  return path.resolve(candidate);
}

/**
 * Loads external trust root and signing identity strictly without self-trust shortcuts (P0-01).
 * - In staging/production (or whenever trustedKeyPath is set), trustedKeyPath MUST exist,
 *   parse cleanly as a non-empty array of valid Ed25519 keys, AND signingKeyPath MUST match
 *   one of those trusted keys. Ephemeral DEMO_TRUST keys are strictly forbidden outside sandbox.
 */
export function resolveTrustContext(pluginConfig, environment, demoIdentity) {
  const requiresExternalTrust = environment !== "sandbox" || Boolean(pluginConfig?.trustedKeyPath);

  if (!requiresExternalTrust) {
    return {
      ok: true,
      trustMode: "DEMO_TRUST",
      identity: demoIdentity,
      trustedKeys: [
        {
          keyId: demoIdentity.keyId,
          publicJwk: demoIdentity.publicJwk,
          trustMode: "DEMO_TRUST",
        },
      ],
    };
  }

  if (!pluginConfig?.trustedKeyPath || typeof pluginConfig.trustedKeyPath !== "string") {
    return {
      ok: false,
      code: "MISSING_TRUST_ROOT",
      reason: `Environment '${environment}' requires an external trustedKeyPath; DEMO_TRUST is strictly limited to sandbox.`,
    };
  }
  const trustPath = path.resolve(pluginConfig.trustedKeyPath);
  if (!fs.existsSync(trustPath) || !fs.statSync(trustPath).isFile()) {
    return {
      ok: false,
      code: "TRUST_ROOT_NOT_FOUND",
      reason: `Configured trustedKeyPath does not exist: ${pluginConfig.trustedKeyPath}`,
    };
  }

  let rawTrusted;
  try {
    rawTrusted = JSON.parse(fs.readFileSync(trustPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      code: "TRUST_ROOT_INVALID_JSON",
      reason: `Configured trustedKeyPath is invalid JSON: ${err.message}`,
    };
  }

  if (!Array.isArray(rawTrusted) || rawTrusted.length === 0) {
    return {
      ok: false,
      code: "TRUST_ROOT_EMPTY",
      reason: "Configured trustedKeyPath must contain at least one trusted Ed25519 key.",
    };
  }

  const trustedKeys = [];
  for (const item of rawTrusted) {
    if (!item?.publicJwk || item.publicJwk.kty !== "OKP" || item.publicJwk.crv !== "Ed25519" || !item.publicJwk.x) {
      return {
        ok: false,
        code: "TRUST_ROOT_MALFORMED_KEY",
        reason: "Trusted key entry is missing valid OKP/Ed25519 publicJwk.",
      };
    }
    const derived = computeKeyId(item.publicJwk);
    if (item.keyId && item.keyId !== derived) {
      return {
        ok: false,
        code: "TRUST_ROOT_KEY_ID_MISMATCH",
        reason: `Trusted key entry keyId does not match publicJwk digest.`,
      };
    }
    trustedKeys.push({
      keyId: derived,
      publicJwk: { kty: "OKP", crv: "Ed25519", x: item.publicJwk.x },
      trustMode: "TRUSTED_ROOT",
    });
  }

  if (!pluginConfig?.signingKeyPath || typeof pluginConfig.signingKeyPath !== "string") {
    return {
      ok: false,
      code: "MISSING_SIGNING_KEY",
      reason: `External trust root configured for '${environment}', but signingKeyPath is missing; refusing to self-trust ephemeral keys.`,
      trustedKeys,
    };
  }

  const signPath = path.resolve(pluginConfig.signingKeyPath);
  if (!fs.existsSync(signPath) || !fs.statSync(signPath).isFile()) {
    return {
      ok: false,
      code: "SIGNING_KEY_NOT_FOUND",
      reason: `Configured signingKeyPath does not exist: ${pluginConfig.signingKeyPath}`,
      trustedKeys,
    };
  }

  try {
    const rawSign = JSON.parse(fs.readFileSync(signPath, "utf8"));
    const privateKey = crypto.createPrivateKey({ key: rawSign.privateJwk || rawSign, format: "jwk" });
    const pubJwkFull = crypto.createPublicKey(privateKey).export({ format: "jwk" });
    const publicJwk = { kty: pubJwkFull.kty, crv: pubJwkFull.crv, x: pubJwkFull.x };
    const keyId = computeKeyId(publicJwk);
    const inRoot = trustedKeys.some((k) => k.keyId === keyId && k.publicJwk.x === publicJwk.x);
    if (!inRoot) {
      return {
        ok: false,
        code: "SIGNING_KEY_UNTRUSTED",
        reason: `Signing key ${keyId} is not present in trustedKeyPath.`,
        trustedKeys,
      };
    }
    return {
      ok: true,
      trustMode: "TRUSTED_ROOT",
      identity: {
        issuer: String(rawSign.issuer || "configured-release-signer"),
        trustMode: "TRUSTED_ROOT",
        keyId,
        publicJwk,
        privateKey,
      },
      trustedKeys,
    };
  } catch (err) {
    return {
      ok: false,
      code: "SIGNING_KEY_INVALID",
      reason: `Configured signingKeyPath could not be loaded: ${err.message}`,
      trustedKeys,
    };
  }
}

export function createDriftGateTools(runtimeState) {
  const { pluginConfig, ledger, demoIdentity } = runtimeState;

  const scanDiffTool = {
    name: "driftgate_scan_diff",
    label: "DriftGate Scan Diff",
    description:
      "Parse PostgreSQL schema migrations, OpenAPI 3.x specs, and downstream JS/TS/Python consumer files to detect breaking contract drift and coverage gaps.",
    parameters: {
      type: "object",
      properties: {
        workspaceDir: {
          type: "string",
          description: "Workspace directory containing baseline/, candidate/, and services/.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: [
        "snapshotId",
        "decision",
        "snapshotDigest",
        "diffDigest",
        "schemaDigest",
        "sqlBreakingCount",
        "openApiBreakingCount",
        "confirmedAffectedServices",
        "inferredAffectedServices",
        "coverageGapCount",
      ],
      properties: {
        snapshotId: { type: "string" },
        decision: { type: "string" },
        snapshotDigest: { type: "string" },
        diffDigest: { type: "string" },
        schemaDigest: { type: "string" },
        sqlBreakingCount: { type: "integer" },
        openApiBreakingCount: { type: "integer" },
        confirmedAffectedServices: { type: "array", items: { type: "string" } },
        inferredAffectedServices: { type: "array", items: { type: "string" } },
        coverageGapCount: { type: "integer" },
      },
      additionalProperties: false,
    },
    async execute(_id, params) {
      const dir = resolveConfiguredWorkspace(params, pluginConfig);
      const snapshot = loadWorkspaceSnapshot(dir);
      const analysis = analyzeWorkspace(snapshot);
      const details = {
        snapshotId: analysis.snapshotId,
        decision: analysis.decision,
        snapshotDigest: snapshot.digests.snapshot,
        diffDigest: snapshot.digests.diff,
        schemaDigest: analysis.digests.schema,
        sqlBreakingCount: analysis.sqlChanges.filter((c) => c.breaking).length,
        openApiBreakingCount: analysis.openApiChanges.filter((c) => c.breaking).length,
        confirmedAffectedServices: analysis.confirmedAffectedServices,
        inferredAffectedServices: analysis.inferredAffectedServices,
        coverageGapCount: analysis.coverageGaps.length,
      };
      return {
        content: [
          {
            type: "text",
            text: `DriftGate scan (${details.snapshotId}): ${details.decision} — ${details.sqlBreakingCount} SQL breaking changes, ${details.openApiBreakingCount} OpenAPI breaking changes, ${details.confirmedAffectedServices.length} confirmed affected services (${details.confirmedAffectedServices.join(", ") || "none"}), ${details.coverageGapCount} coverage gaps.`,
          },
        ],
        details,
      };
    },
  };

  const blastRadiusTool = {
    name: "driftgate_blast_radius",
    label: "DriftGate Blast Radius",
    description:
      "Compute the typed evidence dependency graph from changed SQL columns and OpenAPI fields to exact downstream consumer file:line call sites.",
    parameters: {
      type: "object",
      properties: {
        workspaceDir: {
          type: "string",
          description: "Workspace directory to inspect.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: [
        "snapshotId",
        "decision",
        "confirmedAffectedServices",
        "inferredAffectedServices",
        "impactCount",
        "nodeCount",
        "edgeCount",
        "coverageGapCount",
        "impacts",
      ],
      properties: {
        snapshotId: { type: "string" },
        decision: { type: "string" },
        confirmedAffectedServices: { type: "array", items: { type: "string" } },
        inferredAffectedServices: { type: "array", items: { type: "string" } },
        impactCount: { type: "integer" },
        nodeCount: { type: "integer" },
        edgeCount: { type: "integer" },
        coverageGapCount: { type: "integer" },
        impacts: {
          type: "array",
          items: {
            type: "object",
            required: [
              "service",
              "file",
              "line",
              "endpoint",
              "property",
              "direction",
              "confidence",
              "expected",
              "received",
            ],
            properties: {
              service: { type: "string" },
              file: { type: "string" },
              line: { type: "integer" },
              endpoint: { type: "string" },
              property: { type: "string" },
              direction: { type: "string" },
              confidence: { type: "string" },
              expected: { type: "string" },
              received: { type: "string" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    async execute(_id, params) {
      const dir = resolveConfiguredWorkspace(params, pluginConfig);
      const snapshot = loadWorkspaceSnapshot(dir);
      const analysis = analyzeWorkspace(snapshot);
      const details = {
        snapshotId: analysis.snapshotId,
        decision: analysis.decision,
        confirmedAffectedServices: analysis.confirmedAffectedServices,
        inferredAffectedServices: analysis.inferredAffectedServices,
        impactCount: analysis.impacts.length,
        nodeCount: analysis.graph.nodes.length,
        edgeCount: analysis.graph.edges.length,
        coverageGapCount: analysis.coverageGaps.length,
        impacts: analysis.impacts.map((imp) => ({
          service: imp.service,
          file: imp.file,
          line: imp.evidence.line,
          endpoint: imp.endpoint,
          property: imp.property,
          direction: imp.direction,
          confidence: imp.confidence,
          expected: imp.expected,
          received: imp.received,
        })),
      };
      return {
        content: [
          {
            type: "text",
            text: `Blast radius (${details.snapshotId}): ${details.confirmedAffectedServices.length} confirmed services, ${details.impactCount} impacted call sites across ${details.edgeCount} evidence-backed graph edges (${details.coverageGapCount} coverage gaps).`,
          },
        ],
        details,
      };
    },
  };

  const planExpandContractTool = {
    name: "driftgate_plan_expand_contract",
    label: "DriftGate Plan Expand-Contract",
    description:
      "Generate a 3-phase Expand-Backfill-Contract rollout plan, reversible Expand SQL, lossless API adapter transforms, and run deterministic raw-vs-shimmed compatibility assertions.",
    parameters: {
      type: "object",
      properties: {
        workspaceDir: {
          type: "string",
          description: "Workspace directory to plan.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: [
        "snapshotId",
        "planDigest",
        "assertionsDigest",
        "simulatedDecision",
        "signEligible",
        "expandShimAllPassed",
        "coverageGapCount",
        "unshimmableCount",
        "rawFailed",
        "rawTotal",
        "shimPassed",
        "shimTotal",
        "contractReversibility",
        "expandSqlLines",
        "shimRuleCount",
        "shimDescriptions",
      ],
      properties: {
        snapshotId: { type: "string" },
        planDigest: { type: "string" },
        assertionsDigest: { type: "string" },
        simulatedDecision: { type: "string" },
        signEligible: { type: "boolean" },
        expandShimAllPassed: { type: "boolean" },
        coverageGapCount: { type: "integer" },
        unshimmableCount: { type: "integer" },
        rawFailed: { type: "integer" },
        rawTotal: { type: "integer" },
        shimPassed: { type: "integer" },
        shimTotal: { type: "integer" },
        contractReversibility: { type: "string" },
        expandSqlLines: { type: "array", items: { type: "string" } },
        shimRuleCount: { type: "integer" },
        shimDescriptions: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    async execute(_id, params) {
      const dir = resolveConfiguredWorkspace(params, pluginConfig);
      const snapshot = loadWorkspaceSnapshot(dir);
      const analysis = analyzeWorkspace(snapshot);
      const plan = buildExpandContractPlan(analysis);
      const assertions = runCompatibilityAssertions(analysis, plan);

      const details = {
        snapshotId: analysis.snapshotId,
        planDigest: plan.planDigest,
        assertionsDigest: assertions.assertionsDigest,
        simulatedDecision: assertions.simulatedDecision,
        signEligible: assertions.signEligible,
        expandShimAllPassed: assertions.expandShim.allPassed,
        coverageGapCount: analysis.coverageGaps.length,
        unshimmableCount: plan.unshimmableChanges.length,
        rawFailed: assertions.raw.failed,
        rawTotal: assertions.raw.total,
        shimPassed: assertions.expandShim.passed,
        shimTotal: assertions.expandShim.total,
        contractReversibility: plan.phases[2]?.reversibility || "RESTORE_REQUIRED",
        expandSqlLines: plan.phases[0]?.sql || [],
        shimRuleCount: plan.shimTransforms.length,
        shimDescriptions: plan.shimTransforms.map((s) => s.description),
      };
      return {
        content: [
          {
            type: "text",
            text: `Expand-Contract plan (${details.snapshotId}): raw fails ${details.rawFailed}/${details.rawTotal}; Expand + lossless adapter passes ${details.shimPassed}/${details.shimTotal} -> ${details.simulatedDecision} (signEligible=${details.signEligible}, gaps=${details.coverageGapCount}, unshimmable=${details.unshimmableCount}). Destructive Contract phase remains locked (${details.contractReversibility}).`,
          },
        ],
        details,
      };
    },
  };

  const signReleaseGateTool = {
    name: "driftgate_sign_release_gate",
    label: "DriftGate Sign Release Gate",
    description:
      "Recompute all compatibility assertions from workspace source, enforce external trust-root requirements, mint a content-bound Ed25519 Expand-phase release receipt, and return the release brief.",
    parameters: {
      type: "object",
      properties: {
        workspaceDir: {
          type: "string",
          description: "Workspace directory to verify and sign.",
        },
        environment: {
          type: "string",
          enum: ["sandbox", "staging", "production"],
          description: "Target deployment environment (staging/production require configured trustedKeyPath and signingKeyPath).",
        },
        targetCommand: {
          type: "string",
          description: "Optional exact Expand-phase command to bind into scope.operationDigest for execution gating.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: [
        "signed",
        "decision",
        "trustMode",
        "keyId",
        "snapshotDigest",
        "diffDigest",
        "operationDigest",
        "receiptSignaturePrefix",
        "recommendation",
        "briefMarkdown",
        "reason",
      ],
      properties: {
        signed: { type: "boolean" },
        decision: { type: "string" },
        trustMode: { type: "string" },
        keyId: { type: "string" },
        snapshotDigest: { type: "string" },
        diffDigest: { type: "string" },
        operationDigest: { type: "string" },
        receiptSignaturePrefix: { type: "string" },
        recommendation: { type: "string" },
        briefMarkdown: { type: "string" },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
    async execute(_id, params) {
      const configuredRoot = pluginConfig?.workspaceRoot ? path.resolve(pluginConfig.workspaceRoot) : null;
      const dir = resolveConfiguredWorkspace(params, pluginConfig);
      const environment = params?.environment || pluginConfig?.environment || "sandbox";

      // Enforce shared workspace identity between signing tool and active before_tool_call hook (P1-R2-05)
      if (configuredRoot && dir !== configuredRoot) {
        const reason = `[WORKSPACE_MISMATCH] Refusing to sign execution receipt for '${dir}' while active plugin hook workspaceRoot is '${configuredRoot}'.`;
        return {
          content: [{ type: "text", text: reason }],
          details: {
            signed: false,
            decision: "BLOCKED",
            trustMode: "UNTRUSTED",
            keyId: "",
            snapshotDigest: "",
            diffDigest: "",
            operationDigest: "",
            receiptSignaturePrefix: "",
            recommendation: "DO NOT MERGE — WORKSPACE MISMATCH",
            briefMarkdown: reason,
            reason,
          },
        };
      }

      const snapshot = loadWorkspaceSnapshot(dir);
      const analysis = analyzeWorkspace(snapshot);
      const plan = buildExpandContractPlan(analysis);
      const assertions = runCompatibilityAssertions(analysis, plan);

      const trustCtx = resolveTrustContext(pluginConfig, environment, demoIdentity);
      if (!trustCtx.ok) {
        const brief = buildReleaseBrief({ analysis, plan, assertions, hostEnforced: true });
        const details = {
          signed: false,
          decision: "BLOCKED",
          trustMode: "UNTRUSTED",
          keyId: "",
          snapshotDigest: snapshot.digests.snapshot,
          diffDigest: snapshot.digests.diff,
          operationDigest: "",
          receiptSignaturePrefix: "",
          recommendation: brief.recommendation,
          briefMarkdown: brief.markdown,
          reason: `[${trustCtx.code}] ${trustCtx.reason}`,
        };
        return {
          content: [{ type: "text", text: details.reason }],
          details,
        };
      }

      if (!assertions.signEligible) {
        const brief = buildReleaseBrief({ analysis, plan, assertions, hostEnforced: true });
        const details = {
          signed: false,
          decision: assertions.simulatedDecision,
          trustMode: trustCtx.trustMode,
          keyId: trustCtx.identity.keyId,
          snapshotDigest: snapshot.digests.snapshot,
          diffDigest: snapshot.digests.diff,
          operationDigest: "",
          receiptSignaturePrefix: "",
          recommendation: brief.recommendation,
          briefMarkdown: brief.markdown,
          reason:
            analysis.coverageGaps.length > 0
              ? `Cannot mint receipt: ${analysis.coverageGaps.length} unresolved coverage gap(s).`
              : plan.unshimmableChanges.length > 0
                ? `Cannot mint receipt: ${plan.unshimmableChanges.length} unshimmable breaking change(s) require manual remediation.`
                : analysis.decision === "NO_CHANGE"
                  ? "Cannot mint release approval receipt for a workspace with NO_CHANGE (0 contract checks)."
                  : `Cannot mint receipt: ${assertions.expandShim.failed} compatibility check(s) still failing.`,
        };
        return {
          content: [{ type: "text", text: details.reason }],
          details,
        };
      }

      const receipt = signReleaseReceipt({
        identity: trustCtx.identity,
        snapshot,
        analysis,
        plan,
        assertions,
        policyDigest: sha256Prefixed(POLICY_VERSION),
        auditCheckpoint: ledger.getCheckpointDigest(),
        environment,
        targetCommand: params?.targetCommand || null,
        targetCwd: dir,
      });

      const verification = verifyReleaseReceipt({
        receipt,
        trustedKeys: trustCtx.trustedKeys,
        expectedSnapshot: snapshot,
        expectedAnalysis: analysis,
        expectedPlan: plan,
        expectedAssertions: assertions,
        expectedPolicyDigest: sha256Prefixed(POLICY_VERSION),
        expectedEnvironment: environment,
        expectedPhase: "expand",
      });

      runtimeState.latestReceipts.set(dir, {
        receipt,
        trustedKeys: trustCtx.trustedKeys,
        snapshotDigest: snapshot.digests.snapshot,
      });

      const brief = buildReleaseBrief({
        analysis,
        plan,
        assertions,
        receipt,
        receiptVerification: verification,
        hostEnforced: true,
      });

      const details = {
        signed: verification.valid,
        decision: "READY_FOR_APPROVAL",
        trustMode: receipt.payload.trustMode,
        keyId: receipt.payload.keyId,
        snapshotDigest: receipt.payload.digests.snapshot,
        diffDigest: receipt.payload.digests.diff,
        operationDigest: receipt.payload.scope.operationDigest,
        receiptSignaturePrefix: receipt.signature.slice(0, 24),
        recommendation: brief.recommendation,
        briefMarkdown: brief.markdown,
        reason: verification.reason,
      };
      return {
        content: [{ type: "text", text: brief.markdown }],
        details,
      };
    },
  };

  return [scanDiffTool, blastRadiusTool, planExpandContractTool, signReleaseGateTool];
}

export function createRuntimeState(pluginConfig = {}, ledger) {
  const demoIdentity = generateSigningIdentity({
    issuer: "openclaw-driftgate-sandbox",
    trustMode: "DEMO_TRUST",
  });
  return {
    pluginConfig,
    ledger,
    demoIdentity,
    latestReceipts: new Map(),
    nonceManager: new NonceLeaseManager(),
  };
}
