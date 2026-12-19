/**
 * OpenAPI 3.0 / 3.1 parser (full JSON + strict documented YAML subset)
 * with local $ref resolution, cycle detection, OpenAPI 3.0 nullable & 3.1 type array support,
 * and explicit coverage gaps for unsupported YAML/OpenAPI features.
 */

function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)) return Number(s);
  if ((s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1).replaceAll("''", "'");
  }
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2)) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseYamlScalar(part));
  }
  return s;
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parses a documented block-style YAML subset (mappings, sequences, scalars, inline arrays).
 * Rejects anchors (&), aliases (*), merge keys (<<:), tags (!), multi-doc (---), and block scalars (|/>)
 * with explicit line-numbered diagnostics so DriftGate never silently misreads complex YAML.
 */
export function parseYamlSubset(text, file, sourceDigest) {
  const rawLines = text.split(/\r?\n/);
  const lines = [];
  const lineMap = new Map();
  const coverageGaps = [];

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNo = idx + 1;
    const raw = rawLines[idx];
    if (raw.includes("\t")) {
      coverageGaps.push({
        layer: "openapi",
        file,
        line: lineNo,
        column: raw.indexOf("\t") + 1,
        sourceDigest,
        reason: "Tab indentation in YAML is outside supported YAML subset.",
      });
      return { doc: null, lineMap, coverageGaps };
    }
    const stripped = stripYamlComment(raw).replace(/\s+$/, "");
    if (!stripped.trim()) continue;
    const indent = stripped.length - stripped.trimStart().length;
    const content = stripped.trimStart();

    if (content === "---" || content === "...") {
      coverageGaps.push({
        layer: "openapi",
        file,
        line: lineNo,
        column: indent + 1,
        sourceDigest,
        reason: "Multi-document YAML markers (---/...) are outside supported YAML subset.",
      });
      return { doc: null, lineMap, coverageGaps };
    }
    if (/^(?:<<\s*:|&\S|\*\S|!\S)/.test(content) || /(?:^|\s)[&*!][A-Za-z0-9_-]+/.test(content.replace(/'[^']*'|"[^"]*"/g, ""))) {
      coverageGaps.push({
        layer: "openapi",
        file,
        line: lineNo,
        column: indent + 1,
        sourceDigest,
        reason: "YAML anchors (&), aliases (*), tags (!), or merge keys (<<:) are outside supported YAML subset.",
      });
      return { doc: null, lineMap, coverageGaps };
    }
    if (/:[ \t]*[|>][-+]?$/.test(content)) {
      coverageGaps.push({
        layer: "openapi",
        file,
        line: lineNo,
        column: indent + 1,
        sourceDigest,
        reason: "YAML block scalars (| / >) are outside supported YAML subset.",
      });
      return { doc: null, lineMap, coverageGaps };
    }

    lines.push({ indent, content, lineNo });
  }

  if (lines.length === 0) {
    return { doc: {}, lineMap, coverageGaps };
  }

  let cursor = 0;

  function parseBlock(minIndent, pathPrefix) {
    if (cursor >= lines.length) return {};
    const first = lines[cursor];
    if (first.content.startsWith("- ") || first.content === "-") {
      const arr = [];
      const seqIndent = first.indent;
      while (cursor < lines.length) {
        const cur = lines[cursor];
        if (cur.indent < seqIndent) break;
        if (cur.indent !== seqIndent || !(cur.content.startsWith("- ") || cur.content === "-")) break;
        const rest = cur.content === "-" ? "" : cur.content.slice(2).trim();
        cursor += 1;
        if (!rest) {
          if (cursor < lines.length && lines[cursor].indent > seqIndent) {
            arr.push(parseBlock(lines[cursor].indent, `${pathPrefix}[${arr.length}]`));
          } else {
            arr.push(null);
          }
        } else {
          arr.push(parseYamlScalar(rest));
        }
      }
      return arr;
    }

    const obj = {};
    const mapIndent = first.indent;
    while (cursor < lines.length) {
      const cur = lines[cursor];
      if (cur.indent < mapIndent) break;
      if (cur.indent !== mapIndent) {
        coverageGaps.push({
          layer: "openapi",
          file,
          line: cur.lineNo,
          column: cur.indent + 1,
          sourceDigest,
          reason: `Unexpected YAML indentation at line ${cur.lineNo}.`,
        });
        return obj;
      }
      const colonIdx = findMappingColon(cur.content);
      if (colonIdx === -1) {
        coverageGaps.push({
          layer: "openapi",
          file,
          line: cur.lineNo,
          column: cur.indent + 1,
          sourceDigest,
          reason: `Expected YAML key: value pair at line ${cur.lineNo}.`,
        });
        cursor += 1;
        continue;
      }
      const rawKey = cur.content.slice(0, colonIdx).trim();
      const key = String(parseYamlScalar(rawKey));
      const valPart = cur.content.slice(colonIdx + 1).trim();
      const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      lineMap.set(nextPath, cur.lineNo);
      cursor += 1;

      if (valPart === "") {
        if (cursor < lines.length && lines[cursor].indent > mapIndent) {
          obj[key] = parseBlock(lines[cursor].indent, nextPath);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseYamlScalar(valPart);
      }
    }
    return obj;
  }

  const doc = parseBlock(lines[0].indent, "");
  return { doc, lineMap, coverageGaps };
}

function findMappingColon(content) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && content[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      if (i === content.length - 1 || /\s/.test(content[i + 1])) {
        return i;
      }
    }
  }
  return -1;
}

function buildJsonLineMap(text) {
  const map = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/"([^"]+)"\s*:/);
    if (m && !map.has(m[1])) {
      map.set(m[1], i + 1);
    }
  }
  return map;
}

export function parseOpenApiDocument(file, content, sourceDigest) {
  const lower = file.toLowerCase();
  if (lower.endsWith(".json")) {
    try {
      const doc = JSON.parse(content);
      return {
        doc,
        lineMap: buildJsonLineMap(content),
        coverageGaps: [],
        file,
        sourceDigest,
      };
    } catch (err) {
      return {
        doc: null,
        lineMap: new Map(),
        coverageGaps: [
          {
            layer: "openapi",
            file,
            line: 1,
            column: 1,
            sourceDigest,
            reason: `Invalid OpenAPI JSON: ${err.message}`,
          },
        ],
        file,
        sourceDigest,
      };
    }
  }
  const parsed = parseYamlSubset(content, file, sourceDigest);
  return { ...parsed, file, sourceDigest };
}

function resolveSchema(doc, schema, ctx, seenRefs = new Set()) {
  if (!schema || typeof schema !== "object") return { resolved: null, refName: null };
  if (schema.$ref) {
    const ref = String(schema.$ref);
    if (!ref.startsWith("#/")) {
      ctx.coverageGaps.push({
        layer: "openapi",
        file: ctx.file,
        line: ctx.findLine(ref) || 1,
        column: 1,
        sourceDigest: ctx.sourceDigest,
        reason: `External OpenAPI $ref '${ref}' is not resolved locally; contract coverage is incomplete.`,
      });
      return { resolved: null, refName: ref };
    }
    if (seenRefs.has(ref)) {
      ctx.coverageGaps.push({
        layer: "openapi",
        file: ctx.file,
        line: ctx.findLine(ref) || 1,
        column: 1,
        sourceDigest: ctx.sourceDigest,
        reason: `Circular OpenAPI $ref detected at '${ref}'.`,
      });
      return { resolved: null, refName: ref };
    }
    const nextSeen = new Set(seenRefs);
    nextSeen.add(ref);
    const parts = ref.slice(2).split("/").map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
    let cur = doc;
    for (const part of parts) {
      cur = cur && typeof cur === "object" ? cur[part] : undefined;
    }
    if (!cur) {
      ctx.coverageGaps.push({
        layer: "openapi",
        file: ctx.file,
        line: 1,
        column: 1,
        sourceDigest: ctx.sourceDigest,
        reason: `Unresolved local OpenAPI $ref '${ref}'.`,
      });
      return { resolved: null, refName: ref };
    }
    const refName = parts[parts.length - 1];
    const nested = resolveSchema(doc, cur, ctx, nextSeen);
    return { resolved: nested.resolved || cur, refName: nested.refName || refName };
  }

  for (const composite of ["oneOf", "anyOf", "allOf"]) {
    if (schema[composite]) {
      ctx.coverageGaps.push({
        layer: "openapi",
        file: ctx.file,
        line: 1,
        column: 1,
        sourceDigest: ctx.sourceDigest,
        reason: `Composite OpenAPI schema keyword '${composite}' requires manual verification.`,
      });
    }
  }

  // Recursively inspect nested property and array-item schemas for external/circular $ref or composites (P1-03)
  if (schema.properties && typeof schema.properties === "object") {
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      if (propSchema && typeof propSchema === "object") {
        if (propSchema.$ref || propSchema.properties || propSchema.items || propSchema.oneOf || propSchema.anyOf || propSchema.allOf) {
          resolveSchema(doc, propSchema, ctx, seenRefs);
        }
      }
    }
  }
  if (schema.items && typeof schema.items === "object") {
    resolveSchema(doc, schema.items, ctx, seenRefs);
  }
  return { resolved: schema, refName: null };
}

function normalizeSchemaType(propSchema) {
  if (!propSchema || typeof propSchema !== "object") {
    return { types: ["unknown"], nullable: false };
  }
  // OpenAPI 3.1 type array e.g. ["string", "null"]
  if (Array.isArray(propSchema.type)) {
    const nullable = propSchema.type.includes("null");
    const types = propSchema.type.filter((t) => t !== "null").sort();
    return { types: types.length ? types : ["null"], nullable };
  }
  // OpenAPI 3.0 nullable: true
  const nullable = Boolean(propSchema.nullable);
  return { types: [String(propSchema.type || "unknown")], nullable };
}

function extractOperations(parsed) {
  const ops = new Map();
  const { doc, lineMap, file, sourceDigest } = parsed;
  const coverageGaps = [...parsed.coverageGaps];
  if (!doc || typeof doc !== "object" || !doc.paths) {
    return { ops, coverageGaps };
  }

  const ctx = {
    file,
    sourceDigest,
    coverageGaps,
    findLine: (key) => {
      if (lineMap.has(key)) return lineMap.get(key);
      for (const [k, ln] of lineMap.entries()) {
        if (k.endsWith(`.${key}`) || k === key) return ln;
      }
      return 1;
    },
  };

  for (const [apiPath, pathItem] of Object.entries(doc.paths || {})) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const op = pathItem[method];
      if (!op || typeof op !== "object") continue;
      const endpointKey = `${method.toUpperCase()} ${apiPath}`;

      const reqRaw = op.requestBody?.content?.["application/json"]?.schema || null;
      const reqResolved = reqRaw ? resolveSchema(doc, reqRaw, ctx) : { resolved: null, refName: null };

      const successCode = Object.keys(op.responses || {}).find((code) => /^2\d\d$/.test(code)) || null;
      const resRaw = successCode
        ? op.responses[successCode]?.content?.["application/json"]?.schema || null
        : null;
      const resResolved = resRaw ? resolveSchema(doc, resRaw, ctx) : { resolved: null, refName: null };

      ops.set(endpointKey, {
        endpoint: endpointKey,
        method: method.toUpperCase(),
        path: apiPath,
        operationId: op.operationId || endpointKey,
        requestSchemaName: reqResolved.refName,
        requestSchema: reqResolved.resolved,
        responseSchemaName: resResolved.refName,
        responseSchema: resResolved.resolved,
        line: ctx.findLine(`paths.${apiPath}.${method}`) || ctx.findLine(apiPath) || 1,
        file,
        sourceDigest,
      });
    }
  }
  return { ops, coverageGaps };
}

function resolveRefForDiff(doc, schema, seen = new Set()) {
  if (!schema || typeof schema !== "object") return schema;
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
    if (seen.has(schema.$ref)) return null;
    const next = new Set(seen);
    next.add(schema.$ref);
    const parts = schema.$ref.slice(2).split("/").map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
    let cur = doc;
    for (const part of parts) {
      cur = cur && typeof cur === "object" ? cur[part] : undefined;
    }
    return cur ? resolveRefForDiff(doc, cur, next) : null;
  }
  return schema;
}

function diffNestedSchema({
  direction,
  endpointKey,
  schemaName,
  prefix,
  baseSchema,
  candSchema,
  baseDoc,
  candDoc,
  candidateParsed,
  candOp,
  findPropLine,
  changes,
  depth = 0,
}) {
  if (depth > 8) return;
  const b = resolveRefForDiff(baseDoc, baseSchema);
  const c = resolveRefForDiff(candDoc, candSchema);
  if (!b || !c || typeof b !== "object" || typeof c !== "object") return;

  // Compare nested array items recursively
  if (b.items && c.items) {
    const bt = normalizeSchemaType(resolveRefForDiff(baseDoc, b.items));
    const ct = normalizeSchemaType(resolveRefForDiff(candDoc, c.items));
    const itemPath = `${prefix}[]`;
    if (direction === "request" && ((bt.nullable && !ct.nullable) || bt.types.join("|") !== ct.types.join("|"))) {
      changes.push({
        id: `openapi:req-type:${endpointKey}:${itemPath}`,
        kind: "OPENAPI_REQUEST_TYPE_NARROWED",
        direction: "request",
        breaking: true,
        severity: "high",
        endpoint: endpointKey,
        schema: schemaName,
        property: itemPath,
        nullabilityNarrowedOnly: bt.types.join("|") === ct.types.join("|") && bt.nullable && !ct.nullable,
        summary: `${endpointKey} nested request item '${itemPath}' narrowed from ${bt.types.join("|")} to ${ct.types.join("|")}.`,
        evidence: {
          file: candidateParsed.file,
          line: findPropLine(candidateParsed, schemaName, prefix.split(".")[0], candOp.line),
          column: 1,
          sourceDigest: candidateParsed.sourceDigest,
          relation: "openapi_request_type_narrowed",
          confidence: "confirmed",
        },
      });
    } else if (direction === "response" && ((!bt.nullable && ct.nullable) || bt.types.join("|") !== ct.types.join("|"))) {
      changes.push({
        id: `openapi:res-type:${endpointKey}:${itemPath}`,
        kind: "OPENAPI_RESPONSE_TYPE_CHANGED",
        direction: "response",
        breaking: true,
        severity: "high",
        endpoint: endpointKey,
        schema: schemaName,
        property: itemPath,
        summary: `${endpointKey} nested response item '${itemPath}' changed from ${bt.types.join("|")} to ${ct.types.join("|")}.`,
        evidence: {
          file: candidateParsed.file,
          line: findPropLine(candidateParsed, schemaName, prefix.split(".")[0], candOp.line),
          column: 1,
          sourceDigest: candidateParsed.sourceDigest,
          relation: "openapi_response_type_changed",
          confidence: "confirmed",
        },
      });
    }
    diffNestedSchema({
      direction,
      endpointKey,
      schemaName,
      prefix: itemPath,
      baseSchema: b.items,
      candSchema: c.items,
      baseDoc,
      candDoc,
      candidateParsed,
      candOp,
      findPropLine,
      changes,
      depth: depth + 1,
    });
  }

  // Compare nested object properties recursively
  const baseProps = b.properties || null;
  const candProps = c.properties || null;
  if (!baseProps && !candProps) return;
  const bProps = baseProps || {};
  const cProps = candProps || {};
  const bReq = new Set(b.required || []);
  const cReq = new Set(c.required || []);

  if (direction === "request") {
    for (const reqProp of cReq) {
      if (!bReq.has(reqProp)) {
        const propPath = `${prefix}.${reqProp}`;
        changes.push({
          id: `openapi:req-required:${endpointKey}:${propPath}`,
          kind: "OPENAPI_REQUEST_REQUIRED_ADDED",
          direction: "request",
          breaking: true,
          severity: "critical",
          endpoint: endpointKey,
          schema: schemaName,
          property: propPath,
          summary: `${endpointKey} nested request property '${propPath}' is now required.`,
          evidence: {
            file: candidateParsed.file,
            line: findPropLine(candidateParsed, schemaName, reqProp, candOp.line),
            column: 1,
            sourceDigest: candidateParsed.sourceDigest,
            relation: "openapi_request_required_added",
            confidence: "confirmed",
          },
        });
      }
    }
    for (const [subName, subBase] of Object.entries(bProps)) {
      const propPath = `${prefix}.${subName}`;
      const subCand = cProps[subName];
      if (!subCand) {
        changes.push({
          id: `openapi:req-removed:${endpointKey}:${propPath}`,
          kind: "OPENAPI_REQUEST_PROPERTY_REMOVED",
          direction: "request",
          breaking: true,
          severity: "high",
          endpoint: endpointKey,
          schema: schemaName,
          property: propPath,
          summary: `${endpointKey} nested request removed property '${propPath}'.`,
          evidence: {
            file: candidateParsed.file,
            line: candOp.line,
            column: 1,
            sourceDigest: candidateParsed.sourceDigest,
            relation: "openapi_request_property_removed",
            confidence: "confirmed",
          },
        });
        continue;
      }
      const rSubBase = resolveRefForDiff(baseDoc, subBase);
      const rSubCand = resolveRefForDiff(candDoc, subCand);
      const bt = normalizeSchemaType(rSubBase);
      const ct = normalizeSchemaType(rSubCand);
      if ((bt.nullable && !ct.nullable) || bt.types.join("|") !== ct.types.join("|")) {
        changes.push({
          id: `openapi:req-type:${endpointKey}:${propPath}`,
          kind: "OPENAPI_REQUEST_TYPE_NARROWED",
          direction: "request",
          breaking: true,
          severity: "high",
          endpoint: endpointKey,
          schema: schemaName,
          property: propPath,
          nullabilityNarrowedOnly: bt.types.join("|") === ct.types.join("|") && bt.nullable && !ct.nullable,
          summary: `${endpointKey} nested request property '${propPath}' narrowed from ${bt.types.join("|")}${bt.nullable ? "|null" : ""} to ${ct.types.join("|")}${ct.nullable ? "|null" : ""}.`,
          evidence: {
            file: candidateParsed.file,
            line: findPropLine(candidateParsed, schemaName, subName, candOp.line),
            column: 1,
            sourceDigest: candidateParsed.sourceDigest,
            relation: "openapi_request_type_narrowed",
            confidence: "confirmed",
          },
        });
      }
      diffNestedSchema({
        direction,
        endpointKey,
        schemaName,
        prefix: propPath,
        baseSchema: rSubBase,
        candSchema: rSubCand,
        baseDoc,
        candDoc,
        candidateParsed,
        candOp,
        findPropLine,
        changes,
        depth: depth + 1,
      });
    }
  } else {
    for (const [subName, subBase] of Object.entries(bProps)) {
      const propPath = `${prefix}.${subName}`;
      const subCand = cProps[subName];
      if (!subCand) {
        changes.push({
          id: `openapi:res-removed:${endpointKey}:${propPath}`,
          kind: "OPENAPI_RESPONSE_PROPERTY_REMOVED",
          direction: "response",
          breaking: true,
          severity: "critical",
          endpoint: endpointKey,
          schema: schemaName,
          property: propPath,
          wasRequired: bReq.has(subName),
          summary: `${endpointKey} nested response removed property '${propPath}'.`,
          evidence: {
            file: candidateParsed.file,
            line: candOp.line,
            column: 1,
            sourceDigest: candidateParsed.sourceDigest,
            relation: "openapi_response_property_removed",
            confidence: "confirmed",
          },
        });
        continue;
      }
      if (bReq.has(subName) && !cReq.has(subName)) {
        changes.push({
          id: `openapi:res-optional:${endpointKey}:${propPath}`,
          kind: "OPENAPI_RESPONSE_REQUIRED_REMOVED",
          direction: "response",
          breaking: true,
          severity: "high",
          endpoint: endpointKey,
          schema: schemaName,
          property: propPath,
          summary: `${endpointKey} nested response property '${propPath}' is no longer required.`,
          evidence: {
            file: candidateParsed.file,
            line: findPropLine(candidateParsed, schemaName, subName, candOp.line),
            column: 1,
            sourceDigest: candidateParsed.sourceDigest,
            relation: "openapi_response_required_removed",
            confidence: "confirmed",
          },
        });
      }
      const rSubBase = resolveRefForDiff(baseDoc, subBase);
      const rSubCand = resolveRefForDiff(candDoc, subCand);
      const bt = normalizeSchemaType(rSubBase);
      const ct = normalizeSchemaType(rSubCand);
      if ((!bt.nullable && ct.nullable) || bt.types.join("|") !== ct.types.join("|")) {
        changes.push({
          id: `openapi:res-type:${endpointKey}:${propPath}`,
          kind: "OPENAPI_RESPONSE_TYPE_CHANGED",
          direction: "response",
          breaking: true,
          severity: "high",
          endpoint: endpointKey,
          schema: schemaName,
          property: propPath,
          summary: `${endpointKey} nested response property '${propPath}' changed from ${bt.types.join("|")}${bt.nullable ? "|null" : ""} to ${ct.types.join("|")}${ct.nullable ? "|null" : ""}.`,
          evidence: {
            file: candidateParsed.file,
            line: findPropLine(candidateParsed, schemaName, subName, candOp.line),
            column: 1,
            sourceDigest: candidateParsed.sourceDigest,
            relation: "openapi_response_type_changed",
            confidence: "confirmed",
          },
        });
      }
      if (Array.isArray(rSubBase?.enum) && Array.isArray(rSubCand?.enum)) {
        const baseSet = new Set(rSubBase.enum.map(String));
        const addedValues = rSubCand.enum.map(String).filter((v) => !baseSet.has(v));
        if (addedValues.length > 0) {
          changes.push({
            id: `openapi:res-enum:${endpointKey}:${propPath}`,
            kind: "OPENAPI_RESPONSE_ENUM_EXPANDED",
            direction: "response",
            breaking: true,
            severity: "warning",
            endpoint: endpointKey,
            schema: schemaName,
            property: propPath,
            baselineEnum: rSubBase.enum.map(String),
            addedValues,
            summary: `${endpointKey} nested response enum '${propPath}' added ${addedValues.map((v) => `'${v}'`).join(", ")}.`,
            evidence: {
              file: candidateParsed.file,
              line: findPropLine(candidateParsed, schemaName, subName, candOp.line),
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_response_enum_expanded",
              confidence: "confirmed",
            },
          });
        }
      }
      diffNestedSchema({
        direction,
        endpointKey,
        schemaName,
        prefix: propPath,
        baseSchema: rSubBase,
        candSchema: rSubCand,
        baseDoc,
        candDoc,
        candidateParsed,
        candOp,
        findPropLine,
        changes,
        depth: depth + 1,
      });
    }
  }
}

export function diffOpenApi(baselineParsed, candidateParsed) {
  const base = extractOperations(baselineParsed);
  const cand = extractOperations(candidateParsed);
  const changes = [];
  const coverageGaps = [...base.coverageGaps, ...cand.coverageGaps];

  const findPropLine = (parsed, schemaName, propName, fallbackLine) => {
    const exact = schemaName ? parsed.lineMap.get(`components.schemas.${schemaName}.properties.${propName}`) : null;
    if (exact) return exact;
    if (parsed.lineMap.has(propName)) return parsed.lineMap.get(propName);
    for (const [k, ln] of parsed.lineMap.entries()) {
      if (k.endsWith(`.${propName}`)) return ln;
    }
    return fallbackLine || 1;
  };

  for (const [endpointKey, baseOp] of base.ops.entries()) {
    const candOp = cand.ops.get(endpointKey);
    if (!candOp) {
      changes.push({
        id: `openapi:endpoint-removed:${endpointKey}`,
        kind: "OPENAPI_ENDPOINT_REMOVED",
        direction: "endpoint",
        breaking: true,
        severity: "critical",
        endpoint: endpointKey,
        schema: baseOp.responseSchemaName || baseOp.requestSchemaName || endpointKey,
        property: "*",
        summary: `Removed endpoint ${endpointKey}.`,
        evidence: {
          file: candidateParsed.file,
          line: 1,
          column: 1,
          sourceDigest: candidateParsed.sourceDigest,
          relation: "openapi_endpoint_removed",
          confidence: "confirmed",
        },
      });
      continue;
    }

    // Detect whole request or response schema removal/addition (P0-04 / P1-03)
    if (!baseOp.requestSchema && candOp.requestSchema && (candOp.requestSchema.required || []).length > 0) {
      changes.push({
        id: `openapi:req-schema-added:${endpointKey}`,
        kind: "OPENAPI_REQUEST_SCHEMA_ADDED",
        direction: "request",
        breaking: true,
        severity: "critical",
        endpoint: endpointKey,
        schema: candOp.requestSchemaName || endpointKey,
        property: "*",
        summary: `${endpointKey} added a required request body schema that did not exist in baseline.`,
        evidence: {
          file: candidateParsed.file,
          line: candOp.line,
          column: 1,
          sourceDigest: candidateParsed.sourceDigest,
          relation: "openapi_request_schema_added",
          confidence: "confirmed",
        },
      });
    }

    if (baseOp.responseSchema && !candOp.responseSchema) {
      changes.push({
        id: `openapi:res-schema-removed:${endpointKey}`,
        kind: "OPENAPI_RESPONSE_SCHEMA_REMOVED",
        direction: "response",
        breaking: true,
        severity: "critical",
        endpoint: endpointKey,
        schema: baseOp.responseSchemaName || endpointKey,
        property: "*",
        summary: `${endpointKey} removed its declared 2xx JSON response schema.`,
        evidence: {
          file: candidateParsed.file,
          line: candOp.line,
          column: 1,
          sourceDigest: candidateParsed.sourceDigest,
          relation: "openapi_response_schema_removed",
          confidence: "confirmed",
        },
      });
    }

    // Request schema diff (tightening breaks old clients!)
    if (baseOp.requestSchema && candOp.requestSchema) {
      const baseProps = baseOp.requestSchema.properties || {};
      const candProps = candOp.requestSchema.properties || {};
      const baseReq = new Set(baseOp.requestSchema.required || []);
      const candReq = new Set(candOp.requestSchema.required || []);

      for (const reqProp of candReq) {
        if (!baseReq.has(reqProp)) {
          changes.push({
            id: `openapi:req-required:${endpointKey}:${reqProp}`,
            kind: "OPENAPI_REQUEST_REQUIRED_ADDED",
            direction: "request",
            breaking: true,
            severity: "critical",
            endpoint: endpointKey,
            schema: candOp.requestSchemaName || endpointKey,
            property: reqProp,
            summary: `${endpointKey} request now requires '${reqProp}', breaking existing callers that omit it.`,
            evidence: {
              file: candidateParsed.file,
              line: findPropLine(candidateParsed, candOp.requestSchemaName, reqProp, candOp.line),
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_request_required_added",
              confidence: "confirmed",
            },
          });
        }
      }

      for (const [propName, baseProp] of Object.entries(baseProps)) {
        const candProp = candProps[propName];
        if (!candProp) {
          changes.push({
            id: `openapi:req-removed:${endpointKey}:${propName}`,
            kind: "OPENAPI_REQUEST_PROPERTY_REMOVED",
            direction: "request",
            breaking: true,
            severity: "high",
            endpoint: endpointKey,
            schema: baseOp.requestSchemaName || endpointKey,
            property: propName,
            summary: `${endpointKey} request removed property '${propName}'.`,
            evidence: {
              file: candidateParsed.file,
              line: candOp.line,
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_request_property_removed",
              confidence: "confirmed",
            },
          });
          continue;
        }
        const rBaseProp = resolveRefForDiff(baselineParsed.doc, baseProp);
        const rCandProp = resolveRefForDiff(candidateParsed.doc, candProp);
        const bt = normalizeSchemaType(rBaseProp);
        const ct = normalizeSchemaType(rCandProp);
        if ((bt.nullable && !ct.nullable) || bt.types.join("|") !== ct.types.join("|")) {
          changes.push({
            id: `openapi:req-type:${endpointKey}:${propName}`,
            kind: "OPENAPI_REQUEST_TYPE_NARROWED",
            direction: "request",
            breaking: true,
            severity: "high",
            endpoint: endpointKey,
            schema: candOp.requestSchemaName || endpointKey,
            property: propName,
            nullabilityNarrowedOnly: bt.types.join("|") === ct.types.join("|") && bt.nullable && !ct.nullable,
            summary: `${endpointKey} request property '${propName}' narrowed from ${bt.types.join("|")}${bt.nullable ? "|null" : ""} to ${ct.types.join("|")}${ct.nullable ? "|null" : ""}.`,
            evidence: {
              file: candidateParsed.file,
              line: findPropLine(candidateParsed, candOp.requestSchemaName, propName, candOp.line),
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_request_type_narrowed",
              confidence: "confirmed",
            },
          });
        }
        diffNestedSchema({
          direction: "request",
          endpointKey,
          schemaName: candOp.requestSchemaName || endpointKey,
          prefix: propName,
          baseSchema: rBaseProp,
          candSchema: rCandProp,
          baseDoc: baselineParsed.doc,
          candDoc: candidateParsed.doc,
          candidateParsed,
          candOp,
          findPropLine,
          changes,
        });
      }
    }

    // Response schema diff (removing properties or expanding enum breaks callers!)
    if (baseOp.responseSchema && candOp.responseSchema) {
      const baseProps = baseOp.responseSchema.properties || {};
      const candProps = candOp.responseSchema.properties || {};
      const baseReq = new Set(baseOp.responseSchema.required || []);
      const candReq = new Set(candOp.responseSchema.required || []);

      for (const [propName, baseProp] of Object.entries(baseProps)) {
        const candProp = candProps[propName];
        if (!candProp) {
          // Detect likely rename if candidate added a new property of same type
          const addedCandidateProps = Object.keys(candProps).filter((p) => !baseProps[p]);
          changes.push({
            id: `openapi:res-removed:${endpointKey}:${propName}`,
            kind: "OPENAPI_RESPONSE_PROPERTY_REMOVED",
            direction: "response",
            breaking: true,
            severity: "critical",
            endpoint: endpointKey,
            schema: baseOp.responseSchemaName || endpointKey,
            property: propName,
            wasRequired: baseReq.has(propName),
            addedAlternatives: addedCandidateProps,
            summary: `${endpointKey} response removed property '${propName}'${baseReq.has(propName) ? " (previously required)" : ""}.`,
            evidence: {
              file: candidateParsed.file,
              line: candOp.line,
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_response_property_removed",
              confidence: "confirmed",
            },
          });
          continue;
        }

        if (baseReq.has(propName) && !candReq.has(propName)) {
          changes.push({
            id: `openapi:res-optional:${endpointKey}:${propName}`,
            kind: "OPENAPI_RESPONSE_REQUIRED_REMOVED",
            direction: "response",
            breaking: true,
            severity: "high",
            endpoint: endpointKey,
            schema: candOp.responseSchemaName || endpointKey,
            property: propName,
            summary: `${endpointKey} response property '${propName}' is no longer guaranteed required.`,
            evidence: {
              file: candidateParsed.file,
              line: findPropLine(candidateParsed, candOp.responseSchemaName, propName, candOp.line),
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_response_required_removed",
              confidence: "confirmed",
            },
          });
        }

        const rBaseProp = resolveRefForDiff(baselineParsed.doc, baseProp);
        const rCandProp = resolveRefForDiff(candidateParsed.doc, candProp);
        const bt = normalizeSchemaType(rBaseProp);
        const ct = normalizeSchemaType(rCandProp);
        if ((!bt.nullable && ct.nullable) || bt.types.join("|") !== ct.types.join("|")) {
          changes.push({
            id: `openapi:res-type:${endpointKey}:${propName}`,
            kind: "OPENAPI_RESPONSE_TYPE_CHANGED",
            direction: "response",
            breaking: true,
            severity: "high",
            endpoint: endpointKey,
            schema: candOp.responseSchemaName || endpointKey,
            property: propName,
            summary: `${endpointKey} response property '${propName}' changed from ${bt.types.join("|")}${bt.nullable ? "|null" : ""} to ${ct.types.join("|")}${ct.nullable ? "|null" : ""}.`,
            evidence: {
              file: candidateParsed.file,
              line: findPropLine(candidateParsed, candOp.responseSchemaName, propName, candOp.line),
              column: 1,
              sourceDigest: candidateParsed.sourceDigest,
              relation: "openapi_response_type_changed",
              confidence: "confirmed",
            },
          });
        }
        diffNestedSchema({
          direction: "response",
          endpointKey,
          schemaName: candOp.responseSchemaName || endpointKey,
          prefix: propName,
          baseSchema: rBaseProp,
          candSchema: rCandProp,
          baseDoc: baselineParsed.doc,
          candDoc: candidateParsed.doc,
          candidateParsed,
          candOp,
          findPropLine,
          changes,
        });

        if (Array.isArray(baseProp.enum) && Array.isArray(candProp.enum)) {
          const baseSet = new Set(baseProp.enum.map(String));
          const addedValues = candProp.enum.map(String).filter((v) => !baseSet.has(v));
          if (addedValues.length > 0) {
            changes.push({
              id: `openapi:res-enum:${endpointKey}:${propName}`,
              kind: "OPENAPI_RESPONSE_ENUM_EXPANDED",
              direction: "response",
              breaking: true,
              severity: "warning",
              endpoint: endpointKey,
              schema: candOp.responseSchemaName || endpointKey,
              property: propName,
              baselineEnum: baseProp.enum.map(String),
              addedValues,
              summary: `${endpointKey} response enum '${propName}' added ${addedValues.map((v) => `'${v}'`).join(", ")}, risking exhaustive consumer checks.`,
              evidence: {
                file: candidateParsed.file,
                line: findPropLine(candidateParsed, candOp.responseSchemaName, propName, candOp.line),
                column: 1,
                sourceDigest: candidateParsed.sourceDigest,
                relation: "openapi_response_enum_expanded",
                confidence: "confirmed",
              },
            });
          }
        }
      }
    }
  }

  return {
    changes,
    coverageGaps,
    baselineOperations: Object.fromEntries(base.ops),
    candidateOperations: Object.fromEntries(cand.ops),
  };
}
