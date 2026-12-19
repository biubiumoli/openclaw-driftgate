import { sha256Prefixed } from "./snapshot.mjs";

function formatSqlIdent(name, quoted) {
  return quoted ? `"${String(name).replaceAll('"', '""')}"` : String(name);
}

function formatTableName(sc) {
  const parts = String(sc.fullTable || sc.table).split(".");
  if (parts.length === 2) {
    return `${parts[0]}.${formatSqlIdent(parts[1], sc.tableQuoted)}`;
  }
  return formatSqlIdent(sc.table, sc.tableQuoted);
}

/**
 * Generates an honest 3-phase Expand -> Backfill -> Contract rollout plan.
 *
 * Domain Integrity Invariants (P0-R2-01, P0-R2-02, P1-R2-03):
 * - Preserves exact baseline column SQL types (including TIMESTAMP(p) WITH TIME ZONE,
 *   schema-qualified/quoted types) and quoted identifiers in generated DDL.
 * - Verifies creation ownership before generating ADD COLUMN + DROP COLUMN rollback
 *   (refuses silent IF NOT EXISTS over pre-existing columns).
 * - Keeps Phase 1 Expand strictly additive (batched UPDATE backfill belongs exclusively in Phase 2).
 * - NEVER fabricates business values and NEVER mutates emitted enum values inside response shims.
 * - Marks unshimmable changes (endpoint/schema removal, required-to-optional response fields,
 *   type narrowing, SET NOT NULL, target column collisions) so signEligible stays false.
 */
export function buildExpandContractPlan(analysis) {
  const expandSql = [];
  const expandRollbackSql = [];
  const backfillSteps = [];
  const contractSql = [];
  const shimTransforms = [];
  const unshimmableChanges = [];
  const manualFollowUps = [];

  for (const sc of analysis.sqlChanges) {
    const tbl = formatTableName(sc);
    const col = formatSqlIdent(sc.column, sc.columnQuoted);

    if (sc.kind === "SQL_RENAME_COLUMN") {
      const newCol = formatSqlIdent(sc.newColumn, sc.newColumnQuoted);
      const colType = sc.oldType || null;
      if (!colType) {
        unshimmableChanges.push({
          id: sc.id,
          reason: `Cannot generate safe Expand DDL for renaming ${tbl}.${col} -> ${newCol} because baseline SQL column type is missing.`,
        });
      } else if (sc.targetAlreadyExists) {
        unshimmableChanges.push({
          id: sc.id,
          reason: `Target column ${tbl}.${newCol} already exists in baseline schema; refusing ADD/DROP Expand rollback that could destroy pre-existing data.`,
        });
      } else {
        expandSql.push(
          `ALTER TABLE ${tbl} ADD COLUMN ${newCol} ${colType}; -- Newly created in Phase 1 Expand (rollback-owned)`,
          `-- Deploy dual-write application logic so new writes populate both ${col} and ${newCol} before Phase 2 backfill`,
        );
        expandRollbackSql.push(
          `-- Safe rollback: ${newCol} verified absent in baseline schema prior to Phase 1 Expand`,
          `ALTER TABLE ${tbl} DROP COLUMN ${newCol};`,
        );
        backfillSteps.push(
          `Phase 2 batched backfill: UPDATE ${tbl} SET ${newCol} = ${col} WHERE ${newCol} IS NULL in keyset batches (e.g. 5,000 rows/tx) until 0 NULL rows remain.`,
        );
        contractSql.push(`ALTER TABLE ${tbl} DROP COLUMN ${col}; -- BLOCKED until all v1 readers migrate`);
      }
    } else if (sc.kind === "SQL_DROP_COLUMN") {
      expandSql.push(
        `-- Retain existing ${tbl}.${col}${sc.oldType ? ` (${sc.oldType})` : ""} during Phase 1 Expand so active readers continue receiving persisted row values.`,
      );
      backfillSteps.push(
        `Migrate consumers (${analysis.confirmedAffectedServices.join(", ") || "all callers"}) off ${tbl}.${col} and verify zero read traffic before Phase 3 Contract cleanup.`,
      );
      contractSql.push(`ALTER TABLE ${tbl} DROP COLUMN ${col}; -- RESTORE_REQUIRED once executed`);
    } else if (sc.kind === "SQL_ADD_NOT_NULL_NO_DEFAULT") {
      const colType = sc.newType && sc.newType !== "unknown" ? sc.newType : null;
      if (!colType) {
        unshimmableChanges.push({
          id: sc.id,
          reason: `Cannot generate Expand DDL for ${tbl}.${col} because column type is unknown.`,
        });
      } else if (sc.columnAlreadyExists) {
        unshimmableChanges.push({
          id: sc.id,
          reason: `Column ${tbl}.${col} already exists in baseline schema; refusing unconditional ADD/DROP rollback.`,
        });
      } else {
        expandSql.push(
          `ALTER TABLE ${tbl} ADD COLUMN ${col} ${colType}; -- Nullable in Phase 1 Expand (rollback-owned)`,
        );
        expandRollbackSql.push(
          `-- Safe rollback: ${col} verified absent in baseline schema prior to Phase 1 Expand`,
          `ALTER TABLE ${tbl} DROP COLUMN ${col};`,
        );
        backfillSteps.push(
          `Phase 2 backfill: populate ${tbl}.${col} in batches, deploy writers supplying ${col}, add CHECK (${col} IS NOT NULL) NOT VALID, then VALIDATE CONSTRAINT before Phase 3 SET NOT NULL.`,
        );
        contractSql.push(
          `ALTER TABLE ${tbl} ALTER COLUMN ${col} SET NOT NULL; -- Run only after 0 NULL rows verified`,
        );
      }
    } else if (sc.kind === "SQL_SET_NOT_NULL") {
      const constraintName = `chk_${sc.table}_${sc.column}_not_null`.toLowerCase();
      expandSql.push(
        `-- Do NOT execute blocking SET NOT NULL directly; validate existing rows with NOT VALID first:`,
        `ALTER TABLE ${tbl} ADD CONSTRAINT ${constraintName} CHECK (${col} IS NOT NULL) NOT VALID;`,
      );
      expandRollbackSql.push(`ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${constraintName};`);
      backfillSteps.push(
        `Phase 2 backfill: backfill NULL rows in ${tbl}.${col}, run ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${constraintName}, then enforce NOT NULL in Phase 3.`,
      );
      contractSql.push(`ALTER TABLE ${tbl} ALTER COLUMN ${col} SET NOT NULL;`);
      unshimmableChanges.push({
        id: sc.id,
        reason: `SET NOT NULL on ${tbl}.${col} cannot be verified statically without live database NULL-row count audit.`,
      });
    } else if (sc.kind === "SQL_ALTER_TYPE_NARROWING") {
      const shadowCol = formatSqlIdent(`${sc.column}_v2`, sc.columnQuoted);
      expandSql.push(
        `-- Keep ${tbl}.${col} (${sc.oldType}) unchanged in Phase 1; add shadow column ${shadowCol} ${sc.newType} to audit out-of-range values first.`,
        `ALTER TABLE ${tbl} ADD COLUMN ${shadowCol} ${sc.newType};`,
      );
      expandRollbackSql.push(`ALTER TABLE ${tbl} DROP COLUMN ${shadowCol};`);
      backfillSteps.push(
        `Phase 2 audit: verify all existing ${tbl}.${col} rows fit within ${sc.newType} bounds before cutting over readers.`,
      );
      contractSql.push(
        `-- IRREVERSIBLE precision cutover for ${tbl}.${col}; requires verified snapshot backup before cutover.`,
      );
    } else if (sc.kind === "SQL_DROP_TABLE" || sc.kind === "SQL_TRUNCATE_TABLE") {
      expandSql.push(`-- Defer destructive ${sc.kind} on ${tbl}; archive and drain all consumers first.`);
      backfillSteps.push(`Take verified logical backup of ${tbl} and confirm 0 active queries.`);
      contractSql.push(`-- ${sc.kind} ${tbl} remains BLOCKED (RESTORE_REQUIRED).`);
      unshimmableChanges.push({
        id: sc.id,
        reason: `Destructive ${sc.kind} on ${tbl} cannot be safely shimmed in Expand phase.`,
      });
    }
  }

  // Executable API compatibility adapter rules (STRICTLY lossless / non-fabricating!)
  const sqlRenames = new Map(
    analysis.sqlChanges
      .filter((c) => c.kind === "SQL_RENAME_COLUMN" && c.newColumn && !c.targetAlreadyExists)
      .map((c) => [c.column, c.newColumn]),
  );
  const sqlRenameTargets = new Map(
    analysis.sqlChanges
      .filter((c) => c.kind === "SQL_RENAME_COLUMN" && c.newColumn && !c.targetAlreadyExists)
      .map((c) => [c.newColumn, c.column]),
  );
  const sqlDrops = new Set(
    analysis.sqlChanges.filter((c) => c.kind === "SQL_DROP_COLUMN").map((c) => c.column),
  );
  const sqlAddedNotNull = new Set(
    analysis.sqlChanges
      .filter((c) => c.kind === "SQL_ADD_NOT_NULL_NO_DEFAULT" && !c.columnAlreadyExists)
      .map((c) => c.column),
  );

  for (const ac of analysis.openApiChanges) {
    if (ac.kind === "OPENAPI_REQUEST_TYPE_NARROWED" && ac.nullabilityNarrowedOnly && sqlAddedNotNull.has(ac.property)) {
      shimTransforms.push({
        id: `shim:req-nullable:${ac.endpoint}:${ac.property}`,
        coversKind: ac.kind,
        endpoint: ac.endpoint,
        direction: "request",
        property: ac.property,
        action: "defer_required_in_expand",
        provenance: "nullable_expand_phase",
        description: `Keep '${ac.property}' nullable on v1 ${ac.endpoint} during Phase 1 Expand until callers upgrade.`,
      });
      continue;
    }

    if (
      ac.kind === "OPENAPI_ENDPOINT_REMOVED" ||
      ac.kind === "OPENAPI_RESPONSE_SCHEMA_REMOVED" ||
      ac.kind === "OPENAPI_RESPONSE_REQUIRED_REMOVED" ||
      ac.kind === "OPENAPI_REQUEST_SCHEMA_ADDED" ||
      ac.kind === "OPENAPI_REQUEST_TYPE_NARROWED" ||
      ac.kind === "OPENAPI_RESPONSE_TYPE_CHANGED"
    ) {
      unshimmableChanges.push({
        id: ac.id,
        reason: `${ac.summary} Cannot be auto-shimmed without explicit semantic migration code.`,
      });
      continue;
    }

    if (ac.kind === "OPENAPI_RESPONSE_PROPERTY_REMOVED") {
      const renamedTarget = sqlRenames.get(ac.property) || null;
      const isDroppedSqlCol = sqlDrops.has(ac.property);

      if (renamedTarget) {
        shimTransforms.push({
          id: `shim:res-alias:${ac.endpoint}:${ac.property}`,
          coversKind: ac.kind,
          endpoint: ac.endpoint,
          direction: "response",
          property: ac.property,
          action: "alias_from_new_property",
          sourceProperty: renamedTarget,
          provenance: "lossless_rename_mirror",
          description: `Dual-emit response.${ac.property} directly from renamed response.${renamedTarget} on ${ac.endpoint}.`,
        });
      } else if (isDroppedSqlCol) {
        shimTransforms.push({
          id: `shim:res-retain:${ac.endpoint}:${ac.property}`,
          coversKind: ac.kind,
          endpoint: ac.endpoint,
          direction: "response",
          property: ac.property,
          action: "retain_baseline_column",
          provenance: "retained_expand_column",
          description: `Retain database column '${ac.property}' in Phase 1 Expand and serve persisted baseline row values on ${ac.endpoint} (verified against baseline/contract_samples.json).`,
        });
      } else {
        unshimmableChanges.push({
          id: ac.id,
          reason: `Response property '${ac.property}' removed on ${ac.endpoint} has no verified rename or retained column source; refusing to fabricate placeholder data.`,
        });
      }
    } else if (ac.kind === "OPENAPI_REQUEST_PROPERTY_REMOVED") {
      const mappedTo = sqlRenames.get(ac.property) || null;
      if (mappedTo) {
        shimTransforms.push({
          id: `shim:req-alias:${ac.endpoint}:${ac.property}`,
          coversKind: ac.kind,
          endpoint: ac.endpoint,
          direction: "request",
          property: ac.property,
          targetProperty: mappedTo,
          action: "translate_legacy_request_key",
          provenance: "lossless_rename_mirror",
          description: `Translate legacy request.${ac.property} -> request.${mappedTo} on ${ac.endpoint}.`,
        });
      } else {
        shimTransforms.push({
          id: `shim:req-retain:${ac.endpoint}:${ac.property}`,
          coversKind: ac.kind,
          endpoint: ac.endpoint,
          direction: "request",
          property: ac.property,
          action: "accept_deprecated_request_key",
          provenance: "retained_expand_column",
          description: `Continue accepting legacy request.${ac.property} during Phase 1 Expand on ${ac.endpoint}.`,
        });
      }
    } else if (ac.kind === "OPENAPI_REQUEST_REQUIRED_ADDED") {
      const legacySource = sqlRenameTargets.get(ac.property) || null;
      if (legacySource) {
        shimTransforms.push({
          id: `shim:req-from-legacy:${ac.endpoint}:${ac.property}`,
          coversKind: ac.kind,
          endpoint: ac.endpoint,
          direction: "request",
          property: ac.property,
          sourceLegacyProperty: legacySource,
          action: "populate_from_legacy_rename",
          provenance: "lossless_rename_mirror",
          description: `Populate required request.${ac.property} from legacy request.${legacySource} on ${ac.endpoint}.`,
        });
      } else if (sqlAddedNotNull.has(ac.property)) {
        shimTransforms.push({
          id: `shim:req-defer:${ac.endpoint}:${ac.property}`,
          coversKind: ac.kind,
          endpoint: ac.endpoint,
          direction: "request",
          property: ac.property,
          action: "defer_required_in_expand",
          provenance: "nullable_expand_phase",
          description: `Keep '${ac.property}' optional on v1 ${ac.endpoint} during Phase 1 Expand while column stays nullable; enforce required only in Phase 3 after callers upgrade.`,
        });
        manualFollowUps.push(
          `Upgrade callers of ${ac.endpoint} to supply '${ac.property}' before enforcing NOT NULL / required in Phase 3.`,
        );
      } else {
        unshimmableChanges.push({
          id: ac.id,
          reason: `New required request field '${ac.property}' on ${ac.endpoint} has no legacy rename source or nullable Expand column; refusing to invent a synthetic default value.`,
        });
      }
    } else if (ac.kind === "OPENAPI_RESPONSE_ENUM_EXPANDED") {
      // Modeled strictly at the producer feature-gate boundary: response shims NEVER rewrite an emitted new status!
      shimTransforms.push({
        id: `shim:res-enum-gate:${ac.endpoint}:${ac.property}`,
        coversKind: ac.kind,
        endpoint: ac.endpoint,
        direction: "response",
        property: ac.property,
        action: "gate_new_enum_in_expand",
        boundary: "producer_feature_gate",
        baselineEnum: ac.baselineEnum || [],
        addedValues: ac.addedValues || [],
        provenance: "producer_feature_gate_hold",
        description: `Hold new enum value(s) (${(ac.addedValues || []).join(", ")}) OFF at the producer feature gate during Phase 1 Expand. Response adapter refuses to rewrite already-emitted values.`,
      });
      manualFollowUps.push(
        `Update exhaustive enum handlers on '${ac.property}' (${ac.endpoint}) before enabling producer emission of ${(ac.addedValues || []).join(", ")} in Phase 2/3.`,
      );
    }
  }

  shimTransforms.sort((a, b) => {
    const rank = (x) =>
      x.action === "translate_legacy_request_key"
        ? 0
        : x.action === "populate_from_legacy_rename"
          ? 1
          : x.action === "accept_deprecated_request_key"
            ? 2
            : x.action === "defer_required_in_expand"
              ? 3
              : 4;
    return rank(a) - rank(b);
  });

  const hasIrreversibleContract = analysis.sqlChanges.some(
    (c) => c.reversibility === "RESTORE_REQUIRED" || c.reversibility === "IRREVERSIBLE",
  );

  const phases = [
    {
      id: "expand",
      title: "Phase 1 · Expand + Lossless Adapter",
      status: unshimmableChanges.length > 0 ? "BLOCKED_MANUAL_FIX_REQUIRED" : "READY_TO_SIMULATE",
      reversibility: "REVERSIBLE",
      sql: expandSql.length ? expandSql : ["-- Additive Expand phase: no destructive DDL executed."],
      rollbackSql: expandRollbackSql.length
        ? expandRollbackSql
        : ["-- Revert adapter feature flag to disable dual-emit compatibility layer."],
      preconditions: [
        "All identified consumer compatibility assertions pass using provenance-bearing baseline samples (zero fabricated defaults).",
        "Producer feature flags keep newly added response enum states disabled until exhaustive callers upgrade.",
        "OpenClaw operator grants single-use approval (`allow-once`) verified at the synchronous execution gate.",
      ],
      stopConditions: [
        "Abort if dual-write serialization mismatch rate > 0% in staging canary.",
        "Abort if any workspace file changes after signing (invalidates Ed25519 receipt).",
      ],
    },
    {
      id: "backfill",
      title: "Phase 2 · Backfill & Consumer Cutover",
      status: "PENDING_EXPAND",
      reversibility: "REVERSIBLE",
      steps: [...backfillSteps, ...manualFollowUps],
      preconditions: [
        "Phase 1 Expand deployed and dual-write parity verified.",
        "Phase 2 batched backfill completed with 0 NULL / out-of-range rows and exhaustive consumer handlers updated.",
      ],
    },
    {
      id: "contract",
      title: "Phase 3 · Contract Cleanup (Destructive)",
      status: "BLOCKED_UNTIL_BACKFILL",
      reversibility: hasIrreversibleContract ? "RESTORE_REQUIRED" : "REVERSIBLE",
      sql: contractSql.length ? contractSql : ["-- No destructive cleanup required."],
      rollbackNote: hasIrreversibleContract
        ? "RESTORE_REQUIRED / IRREVERSIBLE: Dropping columns or narrowing numeric precision cannot be reversed with SQL alone; requires verified backup snapshot."
        : "Reversible with standard DDL.",
      preconditions: [
        "Zero v1 consumer traffic observed on deprecated fields across monitoring window.",
        "Fresh verified backup snapshot recorded before lifting DriftGate Contract block.",
      ],
    },
  ];

  const plan = {
    phases,
    shimTransforms,
    unshimmableChanges,
    manualFollowUps,
    scopeNote:
      "Contract simulation replays provenance-bearing baseline samples from baseline/contract_samples.json against lossless rename mirrors, retained Phase 1 columns, and producer-side enum feature gates (response adapters never rewrite emitted statuses or fabricate business defaults). Live PostgreSQL lock duration and Phase 2 backfill throughput must still be measured on staging.",
  };

  return {
    ...plan,
    planDigest: sha256Prefixed(JSON.stringify(plan)),
  };
}
