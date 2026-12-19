#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadWorkspaceSnapshot,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  buildReleaseBrief,
} from "../../../src/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultWorkspace = path.resolve(__dirname, "../../../fixtures/billing");
const targetDir = path.resolve(process.argv[2] || defaultWorkspace);

const snapshot = loadWorkspaceSnapshot(targetDir);
const analysis = analyzeWorkspace(snapshot);
const plan = buildExpandContractPlan(analysis);
const assertions = runCompatibilityAssertions(analysis, plan);
const brief = buildReleaseBrief({ analysis, plan, assertions, hostEnforced: false });

console.log(
  JSON.stringify(
    {
      snapshotId: analysis.snapshotId,
      decision: analysis.decision,
      simulatedDecision: assertions.simulatedDecision,
      diffDigest: snapshot.digests.diff,
      confirmedAffectedServices: analysis.confirmedAffectedServices,
      inferredAffectedServices: analysis.inferredAffectedServices,
      coverageGaps: analysis.coverageGaps.length,
      raw: { failed: assertions.raw.failed, total: assertions.raw.total },
      expandShim: { passed: assertions.expandShim.passed, total: assertions.expandShim.total },
      recommendation: brief.recommendation,
    },
    null,
    2,
  ),
);
