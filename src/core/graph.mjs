import { parseBaselineSql, analyzeSqlMigrations } from "./sql.mjs";
import { parseOpenApiDocument, diffOpenApi } from "./openapi.mjs";
import { scanConsumerFiles } from "./consumers.mjs";
import { sha256Prefixed } from "./snapshot.mjs";

function parseSerializerBindingsFromCode(snapshot) {
  const bindings = [];
  const serializerFiles = Object.keys(snapshot.files)
    .filter((p) => /(?:^|\/)serializer\.(?:ts|js|mjs)$/i.test(p))
    .sort();

  for (const file of serializerFiles) {
    const content = snapshot.files[file];
    const sourceDigest = snapshot.fileDigests[file];
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const m = lines[idx].match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:row|body)\.([A-Za-z_][A-Za-z0-9_]*)/);
      if (m) {
        bindings.push({
          property: m[1],
          column: m[2],
          evidence: {
            file,
            line: idx + 1,
            column: lines[idx].indexOf(m[1]) + 1,
            sourceDigest,
            relation: "serializer_code_binding",
            confidence: "confirmed",
          },
        });
      }
    }
  }
  return bindings;
}

/**
 * Validates declared serializerBindings from driftgate.config.json against actual
 * source files, strict positive integer line bounds, and non-comment mapping code.
 * Unverified/invalid/comment-only references downgrade to 'declared' (P1-R2-04).
 */
function validateDeclaredBindings(snapshot) {
  if (!Array.isArray(snapshot.config.serializerBindings)) return [];
  const out = [];
  for (const b of snapshot.config.serializerBindings) {
    const sourceFile = typeof b?.sourceFile === "string" ? b.sourceFile : null;
    const rawLine = b?.line;
    const isValidPositiveInt =
      typeof rawLine === "number" && Number.isInteger(rawLine) && rawLine >= 1;
    let verifiedInSource = false;
    if (sourceFile && isValidPositiveInt && typeof snapshot.files[sourceFile] === "string") {
      const lines = snapshot.files[sourceFile].split(/\r?\n/);
      if (rawLine <= lines.length) {
        const targetLine = lines[rawLine - 1];
        const trimmed = targetLine.trim();
        const isComment = /^(?:\/\/|#|\/\*|\*)/.test(trimmed);
        if (!isComment) {
          // Strip trailing inline comments before checking mapping expressions
          const codePart = trimmed.replace(/\/\/.*$/, "").replace(/#.*$/, "");
          const colEsc = String(b.column || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const propEsc = String(b.property || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const hasMappingExpr =
            (colEsc && new RegExp(`\\b${propEsc}\\s*:\\s*[^,}]*\\b${colEsc}\\b`).test(codePart)) ||
            (propEsc && new RegExp(`(?:const|let|var)\\s*\\{[^}]*\\b${propEsc}\\b[^}]*\\}\\s*=`).test(codePart)) ||
            (colEsc && new RegExp(`(?:row|body|record|data)\\.${colEsc}\\b`).test(codePart));
          if (hasMappingExpr) {
            verifiedInSource = true;
          }
        }
      }
    }
    out.push({
      table: b.table,
      column: b.column,
      schema: b.schema,
      property: b.property,
      evidence: {
        file: verifiedInSource ? sourceFile : "driftgate.config.json",
        line: verifiedInSource ? rawLine : 1,
        column: 1,
        sourceDigest: verifiedInSource
          ? snapshot.fileDigests[sourceFile]
          : snapshot.fileDigests["driftgate.config.json"] || snapshot.digests.snapshot,
        relation: verifiedInSource ? "serializer_binding_verified" : "manual_config_declared",
        confidence: verifiedInSource ? "confirmed" : "declared",
      },
    });
  }
  return out;
}

function loadContractSamples(snapshot) {
  const sampleFile = "baseline/contract_samples.json";
  const raw = snapshot.files[sampleFile];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.endpoints !== "object") {
      return null;
    }
    return {
      file: sampleFile,
      sourceDigest: snapshot.fileDigests[sampleFile],
      provenance: String(parsed.provenance || sampleFile),
      endpoints: parsed.endpoints,
    };
  } catch {
    return null;
  }
}

export function analyzeWorkspace(snapshot) {
  const baselineSqlFiles = Object.keys(snapshot.files)
    .filter((p) => p.startsWith("baseline/") && p.endsWith(".sql"))
    .sort()
    .map((file) => ({ file, content: snapshot.files[file], sourceDigest: snapshot.fileDigests[file] }));

  const candidateSqlFiles = Object.keys(snapshot.files)
    .filter((p) => p.startsWith("candidate/") && p.endsWith(".sql"))
    .sort()
    .map((file) => ({ file, content: snapshot.files[file], sourceDigest: snapshot.fileDigests[file] }));

  const baselineApiFiles = Object.keys(snapshot.files)
    .filter((p) => p.startsWith("baseline/") && /(?:openapi|swagger).*\.(?:ya?ml|json)$/i.test(p))
    .sort();
  const candidateApiFiles = Object.keys(snapshot.files)
    .filter((p) => p.startsWith("candidate/") && /(?:openapi|swagger).*\.(?:ya?ml|json)$/i.test(p))
    .sort();

  const coverageGaps = [];

  // Guard against scanning an unconfigured directory lacking baseline/ and candidate/ (P0-04)
  const hasBaselineInputs = baselineSqlFiles.length > 0 || baselineApiFiles.length > 0;
  const hasCandidateInputs = candidateSqlFiles.length > 0 || candidateApiFiles.length > 0;
  if (!hasBaselineInputs || !hasCandidateInputs) {
    coverageGaps.push({
      layer: "workspace",
      file: "workspace",
      line: 1,
      column: 1,
      sourceDigest: snapshot.digests.snapshot,
      reason: "Workspace is missing baseline/ or candidate/ contract inputs; release readiness cannot be certified.",
    });
  }

  const baseSql = parseBaselineSql(baselineSqlFiles);
  const sqlDiff = analyzeSqlMigrations(baseSql.tables, candidateSqlFiles);
  coverageGaps.push(...baseSql.coverageGaps, ...sqlDiff.coverageGaps);

  const openApiChanges = [];
  const baselineOperations = {};
  const candidateOperations = {};

  // Process ALL matched OpenAPI pairs and flag extra/unpaired specs as coverage gaps (P1-03)
  const pairCount = Math.min(baselineApiFiles.length, candidateApiFiles.length);
  for (let i = 0; i < pairCount; i += 1) {
    const bFile = baselineApiFiles[i];
    const cFile = candidateApiFiles[i];
    const baseDoc = parseOpenApiDocument(bFile, snapshot.files[bFile], snapshot.fileDigests[bFile]);
    const candDoc = parseOpenApiDocument(cFile, snapshot.files[cFile], snapshot.fileDigests[cFile]);
    const diff = diffOpenApi(baseDoc, candDoc);
    openApiChanges.push(...diff.changes);
    coverageGaps.push(...diff.coverageGaps);
    Object.assign(baselineOperations, diff.baselineOperations);
    Object.assign(candidateOperations, diff.candidateOperations);
  }
  if (baselineApiFiles.length !== candidateApiFiles.length) {
    const extra = baselineApiFiles.length > candidateApiFiles.length
      ? baselineApiFiles.slice(pairCount)
      : candidateApiFiles.slice(pairCount);
    for (const unmatched of extra) {
      coverageGaps.push({
        layer: "openapi",
        file: unmatched,
        line: 1,
        column: 1,
        sourceDigest: snapshot.fileDigests[unmatched],
        reason: `Unpaired OpenAPI specification '${unmatched}' has no counterpart in baseline/candidate; API diff is incomplete.`,
      });
    }
  }

  const knownEndpoints = Array.from(
    new Set([...Object.keys(baselineOperations), ...Object.keys(candidateOperations)]),
  ).sort();

  const consumerScan = scanConsumerFiles(snapshot, knownEndpoints);
  coverageGaps.push(...consumerScan.coverageGaps);

  const codeBindings = parseSerializerBindingsFromCode(snapshot);
  const configBindings = validateDeclaredBindings(snapshot);

  const nodes = [];
  const edges = [];
  const nodeMap = new Map();

  const addNode = (node) => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node);
      nodes.push(node);
    }
    return nodeMap.get(node.id);
  };

  for (const sc of sqlDiff.changes) {
    addNode({
      id: sc.id,
      layer: "sql",
      label: sc.column === "*" ? sc.fullTable : `${sc.table}.${sc.column}`,
      sublabel: sc.kind.replace("SQL_", "").toLowerCase().replaceAll("_", " "),
      breaking: sc.breaking,
      severity: sc.severity,
      reversibility: sc.reversibility,
      summary: sc.summary,
      evidence: sc.evidence,
      meta: sc,
    });
  }

  const endpointNodes = new Map();
  for (const ac of openApiChanges) {
    const epNodeId = `endpoint:${ac.endpoint}`;
    if (!endpointNodes.has(epNodeId)) {
      endpointNodes.set(epNodeId, {
        id: epNodeId,
        layer: "endpoint",
        label: ac.endpoint,
        sublabel: ac.schema,
        breaking: false,
        severity: "info",
        changes: [],
        evidence: ac.evidence,
      });
    }
    const epNode = endpointNodes.get(epNodeId);
    epNode.changes.push(ac);
    if (ac.breaking) epNode.breaking = true;
    if (ac.severity === "critical") epNode.severity = "critical";
    else if (ac.severity === "high" && epNode.severity !== "critical") epNode.severity = "high";
    else if (ac.severity === "warning" && epNode.severity === "info") epNode.severity = "warning";
  }

  for (const epNode of endpointNodes.values()) {
    addNode(epNode);
  }

  // Link SQL changes -> Endpoint nodes with verified confidence
  for (const sc of sqlDiff.changes) {
    for (const ac of openApiChanges) {
      const epNodeId = `endpoint:${ac.endpoint}`;
      const matchedConfig = configBindings.find(
        (b) =>
          b.column === sc.column &&
          b.property === ac.property &&
          (!b.table || b.table === sc.table) &&
          (!b.schema || b.schema === ac.schema),
      );
      const matchedCode = codeBindings.find(
        (b) => b.column === sc.column && b.property === ac.property,
      );

      let edgeEvidence = null;
      if (matchedCode) {
        edgeEvidence = matchedCode.evidence;
      } else if (matchedConfig) {
        edgeEvidence = matchedConfig.evidence;
      } else if (sc.column === ac.property) {
        edgeEvidence = {
          file: ac.evidence.file,
          line: ac.evidence.line,
          column: ac.evidence.column,
          sourceDigest: ac.evidence.sourceDigest,
          relation: "name_match_unverified",
          confidence: "inferred",
        };
      }

      if (edgeEvidence) {
        const edgeId = `edge:${sc.id}->${epNodeId}:${ac.property}`;
        if (!edges.some((e) => e.id === edgeId)) {
          edges.push({
            id: edgeId,
            from: sc.id,
            to: epNodeId,
            property: ac.property,
            kind: ac.kind,
            confidence: edgeEvidence.confidence,
            evidence: edgeEvidence,
          });
        }
      }
    }
  }

  // Link Endpoints -> Downstream Consumer Services scoped per endpoint call
  const impacts = [];
  const confirmedServiceSet = new Set();
  const inferredServiceSet = new Set();

  for (const consumer of consumerScan.consumers) {
    const consumerImpacts = [];

    for (const call of consumer.endpointCalls) {
      const epChanges = openApiChanges.filter((c) => c.endpoint === call.endpoint);
      if (epChanges.length === 0) continue;

      for (const ch of epChanges) {
        if (ch.kind === "OPENAPI_ENDPOINT_REMOVED" || ch.kind === "OPENAPI_RESPONSE_SCHEMA_REMOVED") {
          consumerImpacts.push({
            id: `impact:${consumer.service}:${ch.endpoint}:${ch.kind}:L${call.evidence.line}`,
            service: consumer.service,
            file: consumer.file,
            language: consumer.language,
            endpoint: ch.endpoint,
            property: "*",
            direction: "response",
            changeKind: ch.kind,
            optionalAccess: false,
            expected: ch.kind === "OPENAPI_ENDPOINT_REMOVED" ? `Endpoint ${ch.endpoint} exists` : `2xx JSON response schema on ${ch.endpoint}`,
            received: ch.kind === "OPENAPI_ENDPOINT_REMOVED" ? "404 Not Found" : "Missing response schema",
            code: `Calls ${ch.endpoint}`,
            confidence: call.matched ? "confirmed" : "inferred",
            evidence: call.evidence,
            change: ch,
          });
        } else if (
          ch.kind === "OPENAPI_RESPONSE_PROPERTY_REMOVED" ||
          ch.kind === "OPENAPI_RESPONSE_REQUIRED_REMOVED" ||
          ch.kind === "OPENAPI_RESPONSE_TYPE_CHANGED"
        ) {
          const hits = consumer.responseReads.filter(
            (r) => r.property === ch.property && (!r.endpoint || r.endpoint === call.endpoint),
          );
          for (const hit of hits) {
            consumerImpacts.push({
              id: `impact:${consumer.service}:${ch.endpoint}:${ch.property}:L${hit.evidence.line}`,
              service: consumer.service,
              file: consumer.file,
              language: consumer.language,
              endpoint: ch.endpoint,
              property: ch.property,
              direction: "response",
              changeKind: ch.kind,
              optionalAccess: hit.optional,
              expected: `Response contains '${ch.property}'`,
              received: ch.kind === "OPENAPI_RESPONSE_PROPERTY_REMOVED" ? "undefined / KeyError" : "incompatible type/null",
              code: hit.code,
              confidence: call.matched ? "confirmed" : "inferred",
              evidence: hit.evidence,
              change: ch,
            });
          }
        } else if (ch.kind === "OPENAPI_REQUEST_REQUIRED_ADDED" || ch.kind === "OPENAPI_REQUEST_SCHEMA_ADDED") {
          const sent = consumer.requestKeys.some((k) => k.endpoint === ch.endpoint && k.key === ch.property);
          if (!sent) {
            consumerImpacts.push({
              id: `impact:${consumer.service}:${ch.endpoint}:missing-req-${ch.property}:L${call.evidence.line}`,
              service: consumer.service,
              file: consumer.file,
              language: consumer.language,
              endpoint: ch.endpoint,
              property: ch.property,
              direction: "request",
              changeKind: ch.kind,
              optionalAccess: false,
              expected: `Request includes required '${ch.property}'`,
              received: "400 / 422 missing required field",
              code: `Calling ${ch.endpoint} without '${ch.property}'`,
              confidence: call.matched ? "confirmed" : "inferred",
              evidence: call.evidence,
              change: ch,
            });
          }
        } else if (ch.kind === "OPENAPI_REQUEST_PROPERTY_REMOVED" || ch.kind === "OPENAPI_REQUEST_TYPE_NARROWED") {
          const sentKey = consumer.requestKeys.find((k) => k.endpoint === ch.endpoint && k.key === ch.property);
          if (sentKey) {
            consumerImpacts.push({
              id: `impact:${consumer.service}:${ch.endpoint}:req-${ch.property}:L${sentKey.evidence.line}`,
              service: consumer.service,
              file: consumer.file,
              language: consumer.language,
              endpoint: ch.endpoint,
              property: ch.property,
              direction: "request",
              changeKind: ch.kind,
              optionalAccess: false,
              expected: `Request accepts baseline '${ch.property}'`,
              received: ch.kind === "OPENAPI_REQUEST_TYPE_NARROWED" ? "400 narrowed type/nullability rejected" : "400 unknown/removed field",
              code: `Sends request field '${ch.property}'`,
              confidence: call.matched ? "confirmed" : "inferred",
              evidence: sentKey.evidence,
              change: ch,
            });
          }
        } else if (ch.kind === "OPENAPI_RESPONSE_ENUM_EXPANDED") {
          const guard = consumer.exhaustiveChecks.find(
            (g) => g.property === ch.property && (!g.endpoint || g.endpoint === call.endpoint),
          );
          if (guard) {
            const unhandled = (ch.addedValues || []).filter((v) => !guard.allowedValues.includes(v));
            if (unhandled.length > 0) {
              consumerImpacts.push({
                id: `impact:${consumer.service}:${ch.endpoint}:enum-${ch.property}:L${guard.evidence.line}`,
                service: consumer.service,
                file: consumer.file,
                language: consumer.language,
                endpoint: ch.endpoint,
                property: ch.property,
                direction: "response",
                changeKind: ch.kind,
                optionalAccess: false,
                expected: `Enum '${ch.property}' in [${guard.allowedValues.join(", ")}]`,
                received: `Unhandled value '${unhandled[0]}' triggers throw`,
                code: guard.code,
                confidence: call.matched ? "confirmed" : "inferred",
                evidence: guard.evidence,
                change: ch,
              });
            }
          }
        }
      }
    }

    if (consumerImpacts.length > 0) {
      const hasConfirmed = consumerImpacts.some((i) => i.confidence === "confirmed");
      if (hasConfirmed) confirmedServiceSet.add(consumer.service);
      else inferredServiceSet.add(consumer.service);

      const serviceNodeId = `service:${consumer.service}`;
      addNode({
        id: serviceNodeId,
        layer: "service",
        label: consumer.service,
        sublabel: `${consumer.file} (${consumer.language})`,
        breaking: true,
        severity: "critical",
        confidence: hasConfirmed ? "confirmed" : "inferred",
        impacts: consumerImpacts,
        evidence: consumerImpacts[0].evidence,
      });

      const endpointsHit = Array.from(new Set(consumerImpacts.map((i) => i.endpoint)));
      for (const ep of endpointsHit) {
        const epNodeId = `endpoint:${ep}`;
        const epImps = consumerImpacts.filter((i) => i.endpoint === ep);
        edges.push({
          id: `edge:${epNodeId}->${serviceNodeId}`,
          from: epNodeId,
          to: serviceNodeId,
          properties: Array.from(new Set(epImps.map((i) => i.property))),
          confidence: epImps.some((i) => i.confidence === "confirmed") ? "confirmed" : "inferred",
          evidence: epImps[0].evidence,
        });
      }
      impacts.push(...consumerImpacts);
    }
  }

  const schemaDigest = sha256Prefixed(
    JSON.stringify({
      sqlChanges: sqlDiff.changes.map((c) => [c.id, c.kind, c.reversibility, c.oldType || null]),
      openApiChanges: openApiChanges.map((c) => [c.id, c.kind]),
      coverageGaps: coverageGaps.map((g) => [g.layer, g.file, g.line, g.reason]),
    }),
  );

  const hasBreaking =
    sqlDiff.changes.some((c) => c.breaking) ||
    openApiChanges.some((c) => c.breaking) ||
    impacts.length > 0;

  let initialDecision = "NO_CHANGE";
  if (hasBreaking) {
    initialDecision = "BLOCKED";
  } else if (coverageGaps.length > 0) {
    initialDecision = "INCOMPLETE";
  } else {
    // Non-breaking additive changes with zero breaking contract impacts do not claim READY_FOR_APPROVAL (P1-R2-07)
    initialDecision = "NO_CHANGE";
  }

  const contractSamples = loadContractSamples(snapshot);

  return {
    snapshotId: snapshot.id,
    title: snapshot.config.title || `Workspace audit · ${snapshot.id}`,
    summary: snapshot.config.summary || "Cross-layer SQL, OpenAPI, and consumer contract audit.",
    repository: snapshot.config.repository || snapshot.id,
    prNumber: snapshot.config.prNumber || null,
    attemptedCommand: snapshot.config.attemptedCommand || null,
    decision: initialDecision,
    contractSamples,
    sqlChanges: sqlDiff.changes,
    openApiChanges,
    consumers: consumerScan.consumers,
    impacts,
    confirmedAffectedServices: Array.from(confirmedServiceSet).sort(),
    inferredAffectedServices: Array.from(inferredServiceSet).sort(),
    coverageGaps,
    graph: {
      nodes,
      edges,
    },
    baselineOperations,
    candidateOperations,
    digests: {
      ...snapshot.digests,
      schema: schemaDigest,
    },
  };
}
