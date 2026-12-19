# DriftGate — OpenClaw Contract Drift & Release Gate Plugin

**OpenClaw catches breaking migrations before they ship, shows who breaks, and prepares a verifiable rollout plan.**

DriftGate is a zero-dependency native plugin, workspace skill, zero-LLM automation script, and local interactive review workbench for **OpenClaw `2026.12.14`**. It traces PostgreSQL DDL migrations, OpenAPI 3.0/3.1 contract changes, and TypeScript/JavaScript/Python consumer call sites into a single evidence-backed dependency graph, blocks destructive schema tool calls inside OpenClaw's `before_tool_call` hook, runs deterministic raw-vs-shimmed compatibility checks, and mints content-bound Ed25519 Expand-phase release receipts.

## Quickstart (Zero API Keys, Zero `npm install`)

Requires **Node.js 24+**.

```bash
# 1. Run deterministic contract audit on PR #418 (Billing v2)
node ./src/cli.mjs audit ./fixtures/billing

# 2. Check how DriftGate's before_tool_call policy evaluates a breaking migration command
node ./src/cli.mjs hook-check 'psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql' --workspace ./fixtures/billing

# 3. Launch the interactive local Workbench (binds strictly to 127.0.0.1:4180)
node ./src/cli.mjs serve
```

Open `http://127.0.0.1:4180` to inspect the live blast-radius graph, simulate the Expand + compatibility adapter rollout, mint an Ed25519 release receipt (`DEMO_TRUST`), tamper-test signature verification, or edit a real source file to see live receipt invalidation.

## Install into OpenClaw `2026.12.14`

```bash
# Validate manifest & static compatibility (0 warnings)
openclaw plugins validate --root . --entry ./src/plugin.mjs --json
openclaw plugins lint --root . --json

# Link, review capabilities, point to a workspace, optionally enable persistent JSONL ledger, and enable
openclaw plugins install --link . --force --accept-capabilities
openclaw config set plugins.entries.driftgate.config.workspaceRoot "$(pwd)/fixtures/billing"
# Optional: persist hash-chained audit ledger to disk (defaults to in-memory if unset)
openclaw config set plugins.entries.driftgate.config.ledgerPath "$(pwd)/.driftgate-ledger.jsonl"
openclaw plugins enable driftgate
openclaw plugins inspect driftgate --runtime --json

# Verify bundled workspace skill
openclaw skills info driftgate --json
openclaw skills lint . --json

# Optional: schedule the zero-LLM Automation Script Job (silent `no_change` when clean)
openclaw automations create "*/15 * * * *" \
  --name "DriftGate release check" \
  --script ./automation/check-drift.js \
  --session isolated \
  --announce
```

## Registered OpenClaw Surface

### Tools (`contracts.tools`)
- `driftgate_scan_diff` — Parses PostgreSQL DDL, OpenAPI 3.0/3.1 (JSON + documented YAML subset), and downstream consumers; reports explicit parser coverage gaps instead of silently claiming safety.
- `driftgate_blast_radius` — Builds the typed `Evidence { file, line, column, sourceDigest, relation, confidence }` dependency graph separating `confirmed` consumer impacts from `inferred` name matches.
- `driftgate_plan_expand_contract` — Synthesizes a 3-phase Expand → Backfill → Contract plan, reversible Expand SQL, executable API compatibility adapter transforms, and raw-vs-shimmed assertion results.
- `driftgate_sign_release_gate` — Recomputes assertions from source, binds all workspace/schema/plan/assertion/policy digests plus the pre-signing audit checkpoint into an RFC 8785 JCS Ed25519 receipt, and generates an executive release brief.

### Typed Plugin Hooks
- `before_tool_call` (`matcher: ["exec", "apply_patch"]`, `priority: 90`) — Blocks inline destructive SQL (`DROP COLUMN`, `DROP TABLE`, `TRUNCATE`, `ALTER COLUMN ... TYPE`, `RENAME COLUMN`), breaking SQL files (`psql -f`), shell-chained / subshell bypass attempts (`sh -c`, `$()`, unclosed quotes), opaque `code_mode_exec`, and breaking `apply_patch` edits (`DG-BLOCK-*`). Upgrades verified Expand-phase runners to native single-use human approval (`requireApproval`, `allowedDecisions: ["allow-once", "deny"]`).
- `after_tool_call` (`matcher: ["exec", "apply_patch"]`) — Logs `EXECUTION_OBSERVED` entries (`SUCCEEDED`, `FAILED`, or `UNKNOWN` when neither error nor result is present) into the serialized hash-chained audit ledger (in-memory by default, or persisted to JSONL when `ledgerPath` is configured).
- **Synchronous execution boundary**: Because OpenClaw's `before_tool_call` `onResolution` callback observes operator decisions asynchronously, `executeGuardedMigration` / `node ./src/cli.mjs guarded-exec` re-verifies the live disk snapshot, trust root, expiry, exact execution context (`command + cwd + repository + environment`), and single-use nonce synchronously immediately before running a guarded Expand migration.

## Honest Scope & Boundaries

- **Parser Scope**: Handles PostgreSQL DDL (nested comments, single/double quotes, case-sensitive quoted identifiers, dollar-quoted blocks, multi-action `ALTER TABLE`, `NUMERIC(p, s)` integer + scale narrowing), OpenAPI 3.0 `nullable` and 3.1 type arrays, local `$ref` with cycle detection, and explicit JS/TS/Python consumer access. Unsupported constructs (dynamic `DO $$` SQL, YAML anchors/aliases/merge keys, external `$ref`, dynamic consumer URLs/keys) surface as explicit `coverageGaps` and keep the decision `INCOMPLETE`.
- **Verification Scope**: Compatibility assertions verify API request/response payloads and adapter shims against repository contracts in pure Node.js; they do not measure live PostgreSQL table lock durations or production backfill throughput.
- **Trust & Policy Labels**: Standalone sandbox mode clearly displays `SIMULATED POLICY` and `DEMO_TRUST`. Non-sandbox (`staging` / `production`) deployments must supply external key paths (`trustedKeyPath` and `signingKeyPath`) and refuse ephemeral fallback keys. Destructive Contract-phase cleanup (`RESTORE_REQUIRED` / `IRREVERSIBLE`) stays blocked even after Phase 1 Expand receives approval.

## Run Automated Tests

```bash
npm test          # 18 zero-dependency tests: parsers, policy hooks, nonce-race, synchronous guarded-exec, 86-char Ed25519 tamper matrix, 9-stage illegal-action matrix, async epoch guards
npm run test:all  # 23 total tests: adds optional real Chrome Playwright E2E (set PLAYWRIGHT_MODULE) and isolated OpenClaw 2026.12.14 CLI + native createHookRunner + runCodeModeScriptHeadless smoke proof
```

## License

MIT — see [LICENSE](./LICENSE).
