/**
 * Deterministic JS/TS and Python consumer call-site & field-access extractor.
 * Scopes response variable reads to the originating endpoint call (P1-05)
 * and flags dynamic JS/TS/Python URLs and bracket lookups as explicit coverageGaps (P1-03).
 */

function normalizeEndpointTemplate(rawPath) {
  let clean = rawPath.trim();
  clean = clean.replace(/^https?:\/\/[^/]+/, "");
  clean = clean.replace(/^(?:\$\{[^}]+\}|\{[^}]+\})/, "");
  const qIdx = clean.indexOf("?");
  if (qIdx !== -1) clean = clean.slice(0, qIdx);
  clean = clean.replace(/\$\{[^}]+\}/g, "{param}").replace(/\{[^}]+\}/g, "{param}");
  return clean;
}

export function matchEndpointTemplate(callPath, specPath) {
  const a = normalizeEndpointTemplate(callPath).split("/").filter(Boolean);
  const b = normalizeEndpointTemplate(specPath).split("/").filter(Boolean);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === "{param}" || b[i] === "{param}") continue;
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function inferServiceName(filePath) {
  const parts = filePath.split("/");
  if ((parts[0] === "services" || parts[0] === "consumers" || parts[0] === "clients") && parts[1]) {
    return parts[1];
  }
  return parts[0] || "consumer";
}

function isProducerSerializerFile(filePath) {
  return /(?:^|\/)serializer\.(?:ts|js|mjs|py)$/i.test(filePath);
}

function findMatchingEndpoint(method, rawUrl, knownEndpoints) {
  for (const ep of knownEndpoints) {
    const [epMethod, epPath] = ep.split(" ", 2);
    if (epMethod === method && matchEndpointTemplate(rawUrl, epPath)) {
      return ep;
    }
  }
  return null;
}

export function scanConsumerFiles(snapshot, knownEndpoints) {
  const consumers = [];
  const coverageGaps = [];
  const consumerPaths = Object.keys(snapshot.files)
    .filter(
      (p) =>
        (p.startsWith("services/") || p.startsWith("consumers/") || p.startsWith("clients/")) &&
        /\.(?:ts|tsx|js|mjs|cjs|py)$/i.test(p) &&
        !isProducerSerializerFile(p),
    )
    .sort();

  for (const file of consumerPaths) {
    const content = snapshot.files[file];
    const sourceDigest = snapshot.fileDigests[file];
    const service = inferServiceName(file);
    const isPy = file.endsWith(".py");
    const lines = content.split(/\r?\n/);

    const endpointCalls = [];
    const responseReads = [];
    const requestKeys = [];
    const exhaustiveChecks = [];

    // Bind response variables strictly to their originating endpoint call
    const responseVars = new Map();
    let currentEndpoint = null;

    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNo = idx + 1;
      const line = lines[idx];

      if (!isPy) {
        const dynFetch = line.match(/\bfetch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*[,)]/);
        if (dynFetch) {
          coverageGaps.push({
            layer: "consumer",
            file,
            line: lineNo,
            column: line.indexOf(dynFetch[0]) + 1,
            sourceDigest,
            reason: `Dynamic fetch URL '${dynFetch[1]}' in ${service} cannot be statically resolved to an OpenAPI endpoint.`,
          });
        }

        const fetchMatch = line.match(/\bfetch\s*\(\s*([`'"][^`'"]+[`'"])/);
        if (fetchMatch) {
          const rawUrl = fetchMatch[1].slice(1, -1);
          const windowText = lines.slice(idx, Math.min(lines.length, idx + 8)).join("\n");
          const methodMatch = windowText.match(/method\s*:\s*['"]([A-Za-z]+)['"]/i);
          const method = methodMatch ? methodMatch[1].toUpperCase() : "GET";
          const matchedEndpoint = findMatchingEndpoint(method, rawUrl, knownEndpoints);
          currentEndpoint = matchedEndpoint || `${method} ${normalizeEndpointTemplate(rawUrl)}`;
          endpointCalls.push({
            method,
            rawUrl,
            endpoint: currentEndpoint,
            matched: Boolean(matchedEndpoint),
            evidence: {
              file,
              line: lineNo,
              column: line.indexOf(fetchMatch[0]) + 1,
              sourceDigest,
              relation: "consumer_endpoint_call",
              confidence: matchedEndpoint ? "confirmed" : "inferred",
            },
          });

          const bodyIdx = windowText.indexOf("JSON.stringify");
          if (bodyIdx !== -1) {
            const braceStart = windowText.indexOf("{", bodyIdx);
            const braceEnd = windowText.indexOf("}", braceStart);
            if (braceStart !== -1 && braceEnd !== -1) {
              const objBody = windowText.slice(braceStart + 1, braceEnd);
              const keyRe = /([A-Za-z_][A-Za-z0-9_]*)\s*:/g;
              let km;
              while ((km = keyRe.exec(objBody)) !== null) {
                const keyLineOffset = windowText.slice(0, braceStart + 1 + km.index).split("\n").length - 1;
                requestKeys.push({
                  key: km[1],
                  endpoint: currentEndpoint,
                  evidence: {
                    file,
                    line: lineNo + keyLineOffset,
                    column: 1,
                    sourceDigest,
                    relation: "consumer_request_key",
                    confidence: "confirmed",
                  },
                });
              }
            }
          }
        }

        const varJson = line.match(
          /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+[A-Za-z_$][A-Za-z0-9_$.]*\.json\s*\(\s*\)/,
        );
        if (varJson) {
          responseVars.set(varJson[1], currentEndpoint);
        }

        const destrMatch = line.match(
          /(?:const|let|var)\s*\{\s*([^}]+)\}\s*=\s*(?:await\s+[A-Za-z_$][A-Za-z0-9_$.]*\.json\s*\(\s*\)|([A-Za-z_$][A-Za-z0-9_$]*))/,
        );
        if (destrMatch) {
          const targetVar = destrMatch[2];
          if (!targetVar || responseVars.has(targetVar)) {
            const boundEp = targetVar ? responseVars.get(targetVar) : currentEndpoint;
            const rawProps = destrMatch[1].split(",");
            for (const rp of rawProps) {
              const prop = rp.trim().split(/[:=\s]/)[0].trim();
              if (!prop) continue;
              responseReads.push({
                property: prop,
                endpoint: boundEp,
                optional: rp.includes("="),
                accessKind: "destructure",
                code: line.trim(),
                evidence: {
                  file,
                  line: lineNo,
                  column: line.indexOf(prop) + 1,
                  sourceDigest,
                  relation: "consumer_response_read",
                  confidence: "confirmed",
                },
              });
            }
          }
        }

        for (const [rv, boundEp] of responseVars.entries()) {
          const propRe = new RegExp(`\\b${rv}(\\?\\.|\\.)([A-Za-z_][A-Za-z0-9_]*)`, "g");
          let pm;
          while ((pm = propRe.exec(line)) !== null) {
            if (pm[2] === "json") continue;
            responseReads.push({
              property: pm[2],
              endpoint: boundEp,
              optional: pm[1] === "?.",
              accessKind: pm[1] === "?." ? "optional_chain" : "dot_access",
              code: line.trim(),
              evidence: {
                file,
                line: lineNo,
                column: pm.index + 1,
                sourceDigest,
                relation: "consumer_response_read",
                confidence: "confirmed",
              },
            });
          }

          const dynIdxRe = new RegExp(`\\b${rv}\\[\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\]`, "g");
          let dm;
          while ((dm = dynIdxRe.exec(line)) !== null) {
            coverageGaps.push({
              layer: "consumer",
              file,
              line: lineNo,
              column: dm.index + 1,
              sourceDigest,
              reason: `Dynamic bracket access '${rv}[${dm[1]}]' in ${service} cannot be statically mapped to a schema field.`,
            });
          }
        }

        const guardRe = /([A-Za-z_][A-Za-z0-9_]*)\s*!==\s*['"]([^'"]+)['"]/g;
        const guardHits = [];
        let gm;
        while ((gm = guardRe.exec(line)) !== null) {
          guardHits.push({ prop: gm[1], val: gm[2] });
        }
        if (guardHits.length >= 2) {
          const prop = guardHits[0].prop;
          if (guardHits.every((g) => g.prop === prop)) {
            exhaustiveChecks.push({
              property: prop,
              endpoint: currentEndpoint,
              allowedValues: guardHits.map((g) => g.val),
              code: line.trim(),
              evidence: {
                file,
                line: lineNo,
                column: line.indexOf(prop) + 1,
                sourceDigest,
                relation: "consumer_exhaustive_enum_guard",
                confidence: "confirmed",
              },
            });
          }
        }
      } else {
        // Detect Python dynamic request URL (positional or keyword url=...) (P1-R2-01)
        const pyCallAny = line.match(
          /\b(?:requests|httpx|client)\.(get|post|put|patch|delete)\s*\(([^)]*)\)/,
        );
        const pyCall = line.match(
          /\b(?:requests|httpx|client)\.(get|post|put|patch|delete)\s*\(\s*(?:url\s*=\s*)?f?(['"])([^'"]+)\2/,
        );
        if (pyCallAny) {
          const innerArgs = pyCallAny[2] || "";
          const staticUrl = pyCall ? pyCall[3] : null;
          // Dynamic if no string literal URL OR f-string has no static path segment (e.g. f"{target_url}")
          const lacksStaticPath = Boolean(staticUrl && !staticUrl.includes("/"));
          if (!pyCall || lacksStaticPath) {
            coverageGaps.push({
              layer: "consumer",
              file,
              line: lineNo,
              column: line.indexOf(pyCallAny[0]) + 1,
              sourceDigest,
              reason: `Dynamic Python HTTP URL (${innerArgs.trim().slice(0, 60)}) in ${service} cannot be statically resolved to an OpenAPI endpoint.`,
            });
          }
        }
        if (pyCall && pyCall[3].includes("/")) {
          const method = pyCall[1].toUpperCase();
          const rawUrl = pyCall[3];
          const matchedEndpoint = findMatchingEndpoint(method, rawUrl, knownEndpoints);
          currentEndpoint = matchedEndpoint || `${method} ${normalizeEndpointTemplate(rawUrl)}`;
          endpointCalls.push({
            method,
            rawUrl,
            endpoint: currentEndpoint,
            matched: Boolean(matchedEndpoint),
            evidence: {
              file,
              line: lineNo,
              column: line.indexOf(pyCall[0]) + 1,
              sourceDigest,
              relation: "consumer_endpoint_call",
              confidence: matchedEndpoint ? "confirmed" : "inferred",
            },
          });

          const jsonArg = line.match(/json\s*=\s*\{([^}]+)\}/);
          if (jsonArg) {
            const kRe = /['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*:/g;
            let km;
            while ((km = kRe.exec(jsonArg[1])) !== null) {
              requestKeys.push({
                key: km[1],
                endpoint: currentEndpoint,
                evidence: {
                  file,
                  line: lineNo,
                  column: line.indexOf(km[0]) + 1,
                  sourceDigest,
                  relation: "consumer_request_key",
                  confidence: "confirmed",
                },
              });
            }
          }
        }

        const pyVar = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*.*\.json\s*\(\s*\)/);
        if (pyVar) {
          responseVars.set(pyVar[1], currentEndpoint);
        }

        for (const [rv, boundEp] of responseVars.entries()) {
          const bracketRe = new RegExp(`\\b${rv}\\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\\]`, "g");
          let bm;
          while ((bm = bracketRe.exec(line)) !== null) {
            responseReads.push({
              property: bm[1],
              endpoint: boundEp,
              optional: false,
              accessKind: "py_dict_index",
              code: line.trim(),
              evidence: {
                file,
                line: lineNo,
                column: bm.index + 1,
                sourceDigest,
                relation: "consumer_response_read",
                confidence: "confirmed",
              },
            });
          }

          const getRe = new RegExp(`\\b${rv}\\.get\\s*\\(\\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]`, "g");
          let gm;
          while ((gm = getRe.exec(line)) !== null) {
            responseReads.push({
              property: gm[1],
              endpoint: boundEp,
              optional: true,
              accessKind: "py_dict_get",
              code: line.trim(),
              evidence: {
                file,
                line: lineNo,
                column: gm.index + 1,
                sourceDigest,
                relation: "consumer_response_read",
                confidence: "confirmed",
              },
            });
          }

          const dynPyRe = new RegExp(`\\b${rv}\\[\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\]`, "g");
          let dm;
          while ((dm = dynPyRe.exec(line)) !== null) {
            coverageGaps.push({
              layer: "consumer",
              file,
              line: lineNo,
              column: dm.index + 1,
              sourceDigest,
              reason: `Dynamic Python key lookup '${rv}[${dm[1]}]' in ${service} cannot be statically verified.`,
            });
          }
        }
      }
    }

    if (endpointCalls.length > 0 || responseReads.length > 0 || requestKeys.length > 0) {
      consumers.push({
        service,
        file,
        language: isPy ? "python" : "typescript",
        sourceDigest,
        endpointCalls,
        responseReads,
        requestKeys,
        exhaustiveChecks,
      });
    }
  }

  return { consumers, coverageGaps };
}
