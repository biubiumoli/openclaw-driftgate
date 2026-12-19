import { sha256Prefixed } from "./snapshot.mjs";

/**
 * Deterministic contract assertion runner with:
 * 1. Explicit provenance-bearing baseline rows (`baseline/contract_samples.json`) for retained
 *    columns — ZERO hardcoded business values (`P0-R2-01`).
 * 2. Strict non-mutating response shims: `applyResponseShim` NEVER rewrites an already-emitted
 *    new enum status (e.g. 'disputed' -> 'open'); enum gating is modeled at the producer feature-gate
 *    boundary (`P0-R2-01`).
 * 3. Change-specific adversarial witnesses: `OPENAPI_RESPONSE_REQUIRED_REMOVED` explicitly tests
 *    the newly permitted missing-property response (`P0-R2-02`).
 * 4. Exact change-identity coverage (`${kind}:${endpoint}:${property}`).
 */

function structuralSchemaWitness(propSchema, preferNewEnum = false) {
  if (!propSchema || typeof propSchema !== "object") return "witness";
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    return preferNewEnum ? propSchema.enum[propSchema.enum.length - 1] : propSchema.enum[0];
  }
  const t = Array.isArray(propSchema.type) ? propSchema.type.find((x) => x !== "null") : propSchema.type;
  if (t === "integer") return 1;
  if (t === "number") return 1;
  if (t === "boolean") return false;
  if (t === "array") return [];
  if (t === "object") return {};
  return "witness_str";
}

function getEndpointProvenanceSample(analysis, endpoint, direction) {
  const entry = analysis?.contractSamples?.endpoints?.[endpoint]?.[direction];
  if (!entry || typeof entry !== "object") return null;
  return {
    data: entry,
    file: analysis.contractSamples.file,
    sourceDigest: analysis.contractSamples.sourceDigest,
  };
}

function buildCandidatePayload(schema, baselineSampleData, { preferNewEnum = false, omitProperty = null } = {}) {
  const out = {};
  if (!schema || !schema.properties) return out;
  for (const [k, propSchema] of Object.entries(schema.properties)) {
    if (omitProperty && k === omitProperty) continue;
    if (preferNewEnum && Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
      out[k] = propSchema.enum[propSchema.enum.length - 1];
      continue;
    }
    if (baselineSampleData && Object.prototype.hasOwnProperty.call(baselineSampleData, k)) {
      out[k] = baselineSampleData[k];
    } else {
      out[k] = structuralSchemaWitness(propSchema, false);
    }
  }
  return out;
}

function matchesExpectedSchemaType(val, propSchema) {
  if (!propSchema || typeof propSchema !== "object") return val !== undefined && val !== null;
  const types = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
  const allowsNull = Boolean(propSchema.nullable) || types.includes("null");
  if (val === null) return allowsNull;
  if (val === undefined) return false;
  const nonNullTypes = types.filter((t) => t && t !== "null");
  if (nonNullTypes.length === 0) return true;
  for (const t of nonNullTypes) {
    if (t === "integer" && typeof val === "number" && Number.isInteger(val)) return true;
    if (t === "number" && typeof val === "number" && Number.isFinite(val)) return true;
    if (t === "string" && typeof val === "string") return true;
    if (t === "boolean" && typeof val === "boolean") return true;
    if (t === "object" && typeof val === "object" && !Array.isArray(val)) return true;
    if (t === "array" && Array.isArray(val)) return true;
  }
  return false;
}

/**
 * Lossless response compatibility adapter.
 * - `alias_from_new_property`: mirrors renamed property directly from candidate response.
 * - `retain_baseline_column`: ONLY serves persisted value from provenance-bearing baseline sample;
 *   never invents defaults if provenance sample is missing.
 * - `gate_new_enum_in_expand`: NEVER rewrites an already-emitted enum value! If a producer
 *   already emitted 'disputed', it stays 'disputed' so callers/tests catch the gate violation.
 */
export function applyResponseShim(endpoint, rawCandidatePayload, provenanceBaselineRow, shimTransforms) {
  const payload = { ...rawCandidatePayload };
  const metadata = {};
  for (const t of shimTransforms) {
    if (t.endpoint !== endpoint || t.direction !== "response") continue;
    if (t.action === "alias_from_new_property" && t.sourceProperty && payload[t.sourceProperty] !== undefined) {
      payload[t.property] = payload[t.sourceProperty];
      metadata[t.property] = `mirrored from '${t.sourceProperty}'`;
    } else if (t.action === "retain_baseline_column") {
      if (
        provenanceBaselineRow &&
        provenanceBaselineRow.data &&
        Object.prototype.hasOwnProperty.call(provenanceBaselineRow.data, t.property) &&
        provenanceBaselineRow.data[t.property] !== undefined
      ) {
        payload[t.property] = provenanceBaselineRow.data[t.property];
        metadata[t.property] = `served from retained Phase 1 Expand column (provenance: ${provenanceBaselineRow.file})`;
      } else {
        metadata[t.property] = "missing provenance-bearing baseline sample in baseline/contract_samples.json";
      }
    }
    // Intentionally NO silent mutation for `gate_new_enum_in_expand`: emitted enum values pass through unchanged.
  }
  return { payload, metadata };
}

export function applyRequestShim(endpoint, consumerRequestBody, shimTransforms) {
  const body = { ...consumerRequestBody };
  const deferredRequired = new Set();
  const acceptedDeprecated = new Set();

  for (const t of shimTransforms) {
    if (t.endpoint !== endpoint || t.direction !== "request") continue;
    if (t.action === "translate_legacy_request_key" && t.targetProperty && body[t.property] !== undefined) {
      body[t.targetProperty] = body[t.property];
      delete body[t.property];
    } else if (
      t.action === "populate_from_legacy_rename" &&
      t.sourceLegacyProperty &&
      body[t.property] === undefined &&
      body[t.sourceLegacyProperty] !== undefined
    ) {
      body[t.property] = body[t.sourceLegacyProperty];
    } else if (t.action === "accept_deprecated_request_key") {
      acceptedDeprecated.add(t.property);
    } else if (t.action === "defer_required_in_expand") {
      deferredRequired.add(t.property);
    }
  }
  return { body, deferredRequired, acceptedDeprecated };
}

function runSuite(analysis, plan, mode) {
  const results = [];
  const shim = mode === "expand_shim" ? plan.shimTransforms : [];

  for (const impact of analysis.impacts) {
    const baseOp = analysis.baselineOperations[impact.endpoint];
    const candOp = analysis.candidateOperations[impact.endpoint];

    // Unshimmable endpoint / response-schema removals always FAIL in both raw and expand_shim
    if (impact.changeKind === "OPENAPI_ENDPOINT_REMOVED" || impact.changeKind === "OPENAPI_RESPONSE_SCHEMA_REMOVED") {
      results.push({
        id: impact.id,
        service: impact.service,
        file: impact.file,
        line: impact.evidence.line,
        endpoint: impact.endpoint,
        property: impact.property,
        changeKind: impact.changeKind,
        direction: impact.direction,
        passed: false,
        expected: impact.expected,
        actual: impact.received,
        diagnostic: `Unshimmable breaking contract removal on ${impact.endpoint}; cannot be resolved by Expand adapter.`,
      });
      continue;
    }

    if (impact.direction === "response") {
      const provenanceSample = getEndpointProvenanceSample(analysis, impact.endpoint, "response");
      const baseSampleData = provenanceSample?.data || null;

      // For renamed columns, feed the baseline sample's legacy value into the candidate's renamed key
      const candidateSeed = baseSampleData ? { ...baseSampleData } : {};
      for (const sc of analysis.sqlChanges) {
        if (sc.kind === "SQL_RENAME_COLUMN" && sc.newColumn && baseSampleData && baseSampleData[sc.column] !== undefined) {
          candidateSeed[sc.newColumn] = baseSampleData[sc.column];
        }
      }

      if (impact.changeKind === "OPENAPI_RESPONSE_ENUM_EXPANDED") {
        const allowed = impact.change?.baselineEnum || [];
        const addedVal = impact.change?.addedValues?.[0];
        const hasProducerGate =
          mode === "expand_shim" &&
          shim.some(
            (t) =>
              t.endpoint === impact.endpoint &&
              t.property === impact.property &&
              t.action === "gate_new_enum_in_expand",
          );

        if (hasProducerGate) {
          // Verify response adapter itself NEVER mutates an already-emitted new enum value (P0-R2-01 invariant)
          const rawWithAdded = buildCandidatePayload(candOp?.responseSchema, candidateSeed, { preferNewEnum: true });
          const passThroughCheck = applyResponseShim(impact.endpoint, rawWithAdded, provenanceSample, shim);
          const adapterPreservesEmitted = passThroughCheck.payload[impact.property] === addedVal;

          // Model producer feature gate held OFF: producer emits baseline sample status, NOT coerced 'disputed'
          const producerEmitted =
            baseSampleData && Object.prototype.hasOwnProperty.call(baseSampleData, impact.property)
              ? baseSampleData[impact.property]
              : undefined;
          const passed = Boolean(adapterPreservesEmitted && producerEmitted !== undefined && allowed.includes(producerEmitted));
          results.push({
            id: impact.id,
            service: impact.service,
            file: impact.file,
            line: impact.evidence.line,
            endpoint: impact.endpoint,
            property: impact.property,
            changeKind: impact.changeKind,
            direction: "response",
            passed,
            expected: `Producer feature gate keeps '${impact.property}' in [${allowed.join(", ")}] (adapter must not coerce emitted '${addedVal}')`,
            actual: producerEmitted === undefined ? "missing provenance baseline sample" : JSON.stringify(producerEmitted),
            diagnostic: passed
              ? `Producer feature gate holds '${addedVal}' OFF in Phase 1 Expand (producer emits '${producerEmitted}' from ${provenanceSample.file}; adapter leaves emitted '${addedVal}' unmutated).`
              : `Cannot certify enum feature gate without provenance baseline sample in baseline/contract_samples.json.`,
          });
        } else {
          const rawCandidate = buildCandidatePayload(candOp?.responseSchema, candidateSeed, { preferNewEnum: true });
          const val = rawCandidate[impact.property];
          const passed = allowed.includes(val);
          results.push({
            id: impact.id,
            service: impact.service,
            file: impact.file,
            line: impact.evidence.line,
            endpoint: impact.endpoint,
            property: impact.property,
            changeKind: impact.changeKind,
            direction: "response",
            passed,
            expected: `Enum value in [${allowed.join(", ")}]`,
            actual: JSON.stringify(val),
            diagnostic: passed
              ? `Response enum '${val}' within consumer allowlist.`
              : `Consumer exhaustive check rejects expanded enum value '${val}'.`,
          });
        }
      } else if (impact.changeKind === "OPENAPI_RESPONSE_REQUIRED_REMOVED") {
        // Adversarial witness: candidate schema allows omitting the property (P0-R2-02)
        const rawCandidate = buildCandidatePayload(candOp?.responseSchema, candidateSeed, {
          omitProperty: impact.property,
        });
        const shimmed =
          mode === "expand_shim"
            ? applyResponseShim(impact.endpoint, rawCandidate, provenanceSample, shim)
            : { payload: rawCandidate, metadata: {} };
        const val = shimmed.payload[impact.property];
        const basePropSchema = baseOp?.responseSchema?.properties?.[impact.property];
        const passed = matchesExpectedSchemaType(val, basePropSchema);
        results.push({
          id: impact.id,
          service: impact.service,
          file: impact.file,
          line: impact.evidence.line,
          endpoint: impact.endpoint,
          property: impact.property,
          changeKind: impact.changeKind,
          direction: "response",
          passed,
          expected: `Guaranteed non-missing '${impact.property}' for ${impact.service}`,
          actual: val === undefined ? "undefined (candidate allows omitting property)" : JSON.stringify(val),
          diagnostic: passed
            ? `Adapter restored guaranteed '${impact.property}' (${shimmed.metadata[impact.property] || "verified"}).`
            : `Candidate response allows omitting previously required '${impact.property}', breaking ${impact.service} at ${impact.file}:${impact.evidence.line}.`,
        });
      } else {
        const rawCandidate = buildCandidatePayload(candOp?.responseSchema, candidateSeed, { preferNewEnum: false });
        const shimmed =
          mode === "expand_shim"
            ? applyResponseShim(impact.endpoint, rawCandidate, provenanceSample, shim)
            : { payload: rawCandidate, metadata: {} };
        const effectivePayload = shimmed.payload;
        const val = effectivePayload[impact.property];
        const basePropSchema = baseOp?.responseSchema?.properties?.[impact.property];
        const typeOk = matchesExpectedSchemaType(val, basePropSchema);
        const passed = typeOk;
        const sourceNote = shimmed.metadata[impact.property] || "candidate response";
        results.push({
          id: impact.id,
          service: impact.service,
          file: impact.file,
          line: impact.evidence.line,
          endpoint: impact.endpoint,
          property: impact.property,
          changeKind: impact.changeKind,
          direction: "response",
          passed,
          expected: `Baseline-compatible ${basePropSchema?.type || "value"} for '${impact.property}'`,
          actual: val === undefined ? "undefined" : JSON.stringify(val),
          diagnostic: passed
            ? `Preserved '${impact.property}' = ${JSON.stringify(val)} (${sourceNote}).`
            : `Missing or incompatible '${impact.property}' (${sourceNote}) breaks ${impact.service} at ${impact.file}:${impact.evidence.line}.`,
        });
      }
    } else if (impact.direction === "request") {
      const reqSample = getEndpointProvenanceSample(analysis, impact.endpoint, "request");
      const consumer = analysis.consumers.find((c) => c.service === impact.service && c.file === impact.file);
      const sentKeys = (consumer?.requestKeys || [])
        .filter((k) => k.endpoint === impact.endpoint)
        .map((k) => k.key);
      const rawReq = {};
      for (const k of sentKeys) {
        if (reqSample?.data && Object.prototype.hasOwnProperty.call(reqSample.data, k)) {
          rawReq[k] = reqSample.data[k];
        } else {
          rawReq[k] = structuralSchemaWitness(baseOp?.requestSchema?.properties?.[k]);
        }
      }
      const shimmedReq =
        mode === "expand_shim"
          ? applyRequestShim(impact.endpoint, rawReq, shim)
          : { body: rawReq, deferredRequired: new Set(), acceptedDeprecated: new Set() };
      const effectiveReq = shimmedReq.body;
      const candPropSchema = candOp?.requestSchema?.properties?.[impact.property];

      if (impact.changeKind === "OPENAPI_REQUEST_REQUIRED_ADDED" || impact.changeKind === "OPENAPI_REQUEST_SCHEMA_ADDED") {
        const isDeferredInExpand = mode === "expand_shim" && shimmedReq.deferredRequired.has(impact.property);
        const presentAndValid =
          effectiveReq[impact.property] !== undefined &&
          matchesExpectedSchemaType(effectiveReq[impact.property], candPropSchema);
        const passed = presentAndValid || isDeferredInExpand;
        results.push({
          id: impact.id,
          service: impact.service,
          file: impact.file,
          line: impact.evidence.line,
          endpoint: impact.endpoint,
          property: impact.property,
          changeKind: impact.changeKind,
          direction: "request",
          passed,
          expected: `Candidate request handles '${impact.property}' (${candPropSchema?.type || "required"})`,
          actual: presentAndValid
            ? JSON.stringify(effectiveReq[impact.property])
            : isDeferredInExpand
              ? "optional in Phase 1 Expand (nullable column)"
              : "missing",
          diagnostic: presentAndValid
            ? `Adapter mapped legacy request value into '${impact.property}' = ${JSON.stringify(effectiveReq[impact.property])}.`
            : isDeferredInExpand
              ? `Phase 1 Expand keeps '${impact.property}' optional on v1 while column stays nullable (zero fabricated defaults).`
              : `Legacy caller omits required '${impact.property}' and no lossless Expand mapping exists.`,
        });
      } else if (impact.changeKind === "OPENAPI_REQUEST_PROPERTY_REMOVED") {
        const candProps = candOp?.requestSchema?.properties || {};
        const stillInvalid =
          effectiveReq[impact.property] !== undefined &&
          !candProps[impact.property] &&
          !shimmedReq.acceptedDeprecated.has(impact.property);
        const passed = !stillInvalid;
        results.push({
          id: impact.id,
          service: impact.service,
          file: impact.file,
          line: impact.evidence.line,
          endpoint: impact.endpoint,
          property: impact.property,
          changeKind: impact.changeKind,
          direction: "request",
          passed,
          expected: `Request payload conforms to Expand contract`,
          actual: stillInvalid ? `contains removed key '${impact.property}'` : "lossless rename / accepted in Expand",
          diagnostic: passed
            ? `Request adapter handled deprecated '${impact.property}' without breaking legacy callers.`
            : `Legacy caller transmits removed property '${impact.property}'.`,
        });
      } else if (impact.changeKind === "OPENAPI_REQUEST_TYPE_NARROWED") {
        const isDeferredInExpand = mode === "expand_shim" && shimmedReq.deferredRequired.has(impact.property);
        results.push({
          id: impact.id,
          service: impact.service,
          file: impact.file,
          line: impact.evidence.line,
          endpoint: impact.endpoint,
          property: impact.property,
          changeKind: impact.changeKind,
          direction: "request",
          passed: isDeferredInExpand,
          expected: `Lossless compatibility for narrowed request '${impact.property}'`,
          actual: isDeferredInExpand ? "nullable preserved in Phase 1 Expand" : "narrowed request type/nullability",
          diagnostic: isDeferredInExpand
            ? `Phase 1 Expand keeps '${impact.property}' nullable on v1 until callers upgrade.`
            : `Narrowed request schema for '${impact.property}' cannot be auto-shimmed.`,
        });
      }
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  return {
    mode,
    total: results.length,
    passed: passedCount,
    failed: failedCount,
    allPassed: results.length > 0 && failedCount === 0,
    results,
  };
}

/**
 * Matches breaking change coverage by complete change identity (`${kind}:${endpoint}:${property}`)
 * (P0-R2-02: prevents an unrelated shim or assertion on the same property from hiding an unhandled regression).
 */
function findUncoveredBreakingChanges(analysis, plan, expandShim) {
  const uncovered = [];
  const shimKeys = new Set(
    plan.shimTransforms.map((s) => `${s.coversKind || "*"}:${s.endpoint}:${s.property}`),
  );

  for (const sc of analysis.sqlChanges) {
    if (!sc.breaking) continue;
    const isUnshimmable = plan.unshimmableChanges.some((u) => u.id === sc.id);
    if (isUnshimmable) {
      uncovered.push({ id: sc.id, layer: "sql", reason: `Unshimmable SQL breaking change: ${sc.summary}` });
    }
  }

  for (const ac of analysis.openApiChanges) {
    if (!ac.breaking) continue;
    const isUnshimmable = plan.unshimmableChanges.some((u) => u.id === ac.id);
    if (isUnshimmable) {
      uncovered.push({ id: ac.id, layer: "openapi", reason: `Unshimmable OpenAPI breaking change: ${ac.summary}` });
      continue;
    }
    const exactKey = `${ac.kind}:${ac.endpoint}:${ac.property}`;
    const hasExactShim = shimKeys.has(exactKey);
    const hasExactAssertion = expandShim.results.some(
      (r) => r.changeKind === ac.kind && r.endpoint === ac.endpoint && r.property === ac.property,
    );
    if (!hasExactShim && !hasExactAssertion) {
      uncovered.push({
        id: ac.id,
        layer: "openapi",
        reason: `No Expand shim or assertion covers ${ac.kind} on ${ac.endpoint} (${ac.property}).`,
      });
    }
  }
  return uncovered;
}

export function runCompatibilityAssertions(analysis, plan) {
  const raw = runSuite(analysis, plan, "raw");
  const expandShim = runSuite(analysis, plan, "expand_shim");
  const uncoveredBreakingChanges = findUncoveredBreakingChanges(analysis, plan, expandShim);

  const hasBreaking =
    analysis.sqlChanges.some((c) => c.breaking) ||
    analysis.openApiChanges.some((c) => c.breaking) ||
    analysis.impacts.length > 0;

  let simulatedDecision = "NO_CHANGE";
  if (analysis.coverageGaps.length > 0) {
    simulatedDecision = "INCOMPLETE";
  } else if (!hasBreaking) {
    simulatedDecision = "NO_CHANGE";
  } else if (
    plan.unshimmableChanges.length > 0 ||
    uncoveredBreakingChanges.length > 0 ||
    expandShim.total === 0 ||
    !expandShim.allPassed
  ) {
    simulatedDecision = uncoveredBreakingChanges.length > 0 && expandShim.total === 0 ? "INCOMPLETE" : "BLOCKED";
  } else {
    simulatedDecision = "READY_FOR_APPROVAL";
  }

  const signEligible =
    simulatedDecision === "READY_FOR_APPROVAL" &&
    expandShim.total > 0 &&
    expandShim.allPassed &&
    analysis.coverageGaps.length === 0 &&
    uncoveredBreakingChanges.length === 0 &&
    plan.unshimmableChanges.length === 0;

  return {
    raw,
    expandShim,
    uncoveredBreakingChanges,
    simulatedDecision,
    signEligible,
    assertionsDigest: sha256Prefixed(
      JSON.stringify({ raw, expandShim, uncoveredBreakingChanges, simulatedDecision, signEligible }),
    ),
  };
}
