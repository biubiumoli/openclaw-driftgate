---
name: driftgate
description: "Detect breaking SQL and OpenAPI contract drift, map affected services, and prepare a verifiable Expand-Contract rollout plan."
metadata: { "openclaw": { "emoji": "🛡️", "requires": { "bins": ["node"] } } }
---

# DriftGate Release Contract Guardian

Use DriftGate whenever a pull request or migration touches PostgreSQL schemas (`baseline/*.sql`, `candidate/migrations/*.sql`) or OpenAPI contracts (`baseline/openapi.*`, `candidate/openapi.*`).

## Preferred OpenClaw Tool Flow

1. Run `driftgate_scan_diff` on the target workspace to detect breaking SQL/OpenAPI changes and any parser `coverageGapCount`.
2. Run `driftgate_blast_radius` to list every confirmed downstream consumer file and line number impacted by the change.
3. Run `driftgate_plan_expand_contract` to generate the 3-phase Expand-Backfill-Contract SQL, lossless compatibility adapter rules (`shimDescriptions`), and deterministic raw-vs-shimmed compatibility assertion results (`rawFailed`, `shimPassed`, `shimTotal`).
4. Only when `signEligible === true` (`expandShimAllPassed === true`, `coverageGapCount === 0`, and `unshimmableCount === 0`), run `driftgate_sign_release_gate` (passing `targetCommand` when authorizing an exact Expand execution command) to mint a content-bound Ed25519 Expand-phase release receipt and release brief.
5. Never bypass `before_tool_call` blocks (`DG-BLOCK-*`) or execute destructive `DROP COLUMN` / `DROP TABLE` / `ALTER COLUMN ... TYPE` commands directly. Destructive Contract-phase cleanup remains locked until backfill completes.

## Standalone CLI Helper

If running outside a registered plugin tool surface, execute the bundled helper:

```bash
node {baseDir}/scripts/audit.mjs <workspace-dir>
```

The script outputs deterministic JSON summarizing the release decision (`BLOCKED`, `INCOMPLETE`, `NO_CHANGE`, or `READY_FOR_APPROVAL`), confirmed affected services, raw vs Expand-shim check counts, and the release recommendation.
