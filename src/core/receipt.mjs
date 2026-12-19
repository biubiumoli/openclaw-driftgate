import crypto from "node:crypto";
import { sha256Prefixed } from "./snapshot.mjs";

const ALLOWED_TOP_KEYS = new Set(["payload", "signature"]);
const ALLOWED_PAYLOAD_KEYS = new Set([
  "version",
  "purpose",
  "issuer",
  "trustMode",
  "keyId",
  "publicJwk",
  "scope",
  "digests",
  "decision",
  "issuedAt",
  "expiresAt",
  "nonce",
]);
const ALLOWED_JWK_KEYS = new Set(["kty", "crv", "x"]);
const ALLOWED_SCOPE_KEYS = new Set(["repository", "environment", "phase", "operationDigest"]);
const ALLOWED_DIGEST_KEYS = new Set([
  "snapshot",
  "baseline",
  "candidate",
  "diff",
  "schema",
  "consumers",
  "plan",
  "assertions",
  "policy",
  "auditCheckpoint",
]);

/**
 * RFC 8785 (JCS) canonical JSON serializer.
 */
export function canonicalizeJcs(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("RFC 8785 JCS rejects NaN and Infinity.");
    }
    if (Object.is(value, -0)) return "0";
    return JSON.stringify(value);
  }
  if (t === "string") {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) {
          throw new Error("Invalid lone high surrogate in string.");
        }
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        throw new Error("Invalid lone low surrogate in string.");
      }
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJcs(item)).join(",")}]`;
  }
  if (t === "object") {
    const keys = Object.keys(value).sort((a, b) => {
      const len = Math.min(a.length, b.length);
      for (let i = 0; i < len; i += 1) {
        const diff = a.charCodeAt(i) - b.charCodeAt(i);
        if (diff !== 0) return diff;
      }
      return a.length - b.length;
    });
    const parts = [];
    for (const k of keys) {
      const v = value[k];
      if (v === undefined) {
        throw new Error(`Undefined value not permitted in JCS object key '${k}'.`);
      }
      parts.push(`${canonicalizeJcs(k)}:${canonicalizeJcs(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`Unsupported value type in JCS: ${t}`);
}

export function parseStrictJson(rawText) {
  if (typeof rawText !== "string") {
    throw new Error("Receipt JSON input must be a string.");
  }
  let idx = 0;
  const n = rawText.length;

  const skipWs = () => {
    while (idx < n && (rawText[idx] === " " || rawText[idx] === "\t" || rawText[idx] === "\n" || rawText[idx] === "\r")) {
      idx += 1;
    }
  };

  const parseString = () => {
    const start = idx;
    idx += 1;
    while (idx < n) {
      const ch = rawText[idx];
      if (ch === "\\") {
        idx += 2;
      } else if (ch === '"') {
        idx += 1;
        return JSON.parse(rawText.slice(start, idx));
      } else {
        idx += 1;
      }
    }
    throw new Error("Unterminated JSON string.");
  };

  const parseValue = () => {
    skipWs();
    if (idx >= n) throw new Error("Unexpected end of JSON.");
    const ch = rawText[idx];
    if (ch === "{") {
      idx += 1;
      skipWs();
      const obj = {};
      const seen = new Set();
      if (rawText[idx] === "}") {
        idx += 1;
        return obj;
      }
      while (idx < n) {
        skipWs();
        if (rawText[idx] !== '"') throw new Error("Expected object key string.");
        const key = parseString();
        if (seen.has(key)) {
          throw new Error(`Duplicate JSON key rejected: '${key}'.`);
        }
        seen.add(key);
        skipWs();
        if (rawText[idx] !== ":") throw new Error("Expected ':' after JSON key.");
        idx += 1;
        obj[key] = parseValue();
        skipWs();
        if (rawText[idx] === ",") {
          idx += 1;
          continue;
        }
        if (rawText[idx] === "}") {
          idx += 1;
          return obj;
        }
        throw new Error("Expected ',' or '}' in JSON object.");
      }
      throw new Error("Unterminated JSON object.");
    }
    if (ch === "[") {
      idx += 1;
      skipWs();
      const arr = [];
      if (rawText[idx] === "]") {
        idx += 1;
        return arr;
      }
      while (idx < n) {
        arr.push(parseValue());
        skipWs();
        if (rawText[idx] === ",") {
          idx += 1;
          continue;
        }
        if (rawText[idx] === "]") {
          idx += 1;
          return arr;
        }
        throw new Error("Expected ',' or ']' in JSON array.");
      }
      throw new Error("Unterminated JSON array.");
    }
    if (ch === '"') return parseString();
    const rest = rawText.slice(idx);
    const prim = rest.match(/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/);
    if (!prim) throw new Error(`Invalid JSON token at offset ${idx}.`);
    idx += prim[0].length;
    return JSON.parse(prim[0]);
  };

  const result = parseValue();
  skipWs();
  if (idx !== n) throw new Error("Trailing characters after JSON document.");
  return result;
}

export function decodeStrictBase64Url(value, expectedBytes) {
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, reason: "Missing or non-string Base64URL value." };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return { ok: false, reason: "Base64URL contains invalid characters or padding." };
  }
  const buf = Buffer.from(value, "base64url");
  if (buf.length !== expectedBytes) {
    return { ok: false, reason: `Decoded byte length ${buf.length} does not match expected ${expectedBytes}.` };
  }
  if (buf.toString("base64url") !== value) {
    return { ok: false, reason: "Non-canonical Base64URL encoding (dirty trailing bits)." };
  }
  return { ok: true, buffer: buf };
}

export function computeKeyId(publicJwk) {
  const clean = { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x };
  return sha256Prefixed(canonicalizeJcs(clean));
}

export function generateSigningIdentity({ issuer = "local-reviewer", trustMode = "DEMO_TRUST" } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const exportedPub = publicKey.export({ format: "jwk" });
  const publicJwk = {
    kty: exportedPub.kty,
    crv: exportedPub.crv,
    x: exportedPub.x,
  };
  const keyId = computeKeyId(publicJwk);
  return {
    issuer,
    trustMode: trustMode === "TRUSTED_ROOT" ? "TRUSTED_ROOT" : "DEMO_TRUST",
    keyId,
    publicJwk,
    privateKey,
    publicKey,
  };
}

export function computeExecOperationDigest(command, execContext = null) {
  if (!execContext) {
    return sha256Prefixed(`exec\n${String(command)}`);
  }
  return sha256Prefixed(
    canonicalizeJcs({
      tool: "exec",
      command: String(command),
      cwd: execContext.cwd ? String(execContext.cwd) : null,
      repository: execContext.repository ? String(execContext.repository) : null,
      environment: String(execContext.environment || "sandbox"),
    }),
  );
}

function assertExactKeys(obj, allowedSet, label) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return `${label} must be a plain object.`;
  }
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!allowedSet.has(k)) return `${label} contains unknown field '${k}'.`;
  }
  for (const req of allowedSet) {
    if (!Object.prototype.hasOwnProperty.call(obj, req)) {
      return `${label} is missing required field '${req}'.`;
    }
  }
  return null;
}

function isSha256Ref(val) {
  return typeof val === "string" && /^sha256:[0-9a-f]{64}$/.test(val);
}

/**
 * Mints a content-bound Ed25519 Expand-phase release receipt strictly from verified
 * computation results. Rejects NO_CHANGE, 0/0 checks, unshimmable changes, coverage gaps,
 * and DEMO_TRUST outside explicit 'sandbox' environment (P0-01, P0-02, P0-04).
 */
export function signReleaseReceipt({
  identity,
  snapshot,
  analysis,
  plan,
  assertions,
  policyDigest,
  auditCheckpoint,
  environment = "sandbox",
  phase = "expand",
  operationDigest = null,
  targetCommand = null,
  targetCwd = null,
  now = new Date(),
  ttlSeconds = 900,
  nonce = null,
}) {
  if (!identity?.privateKey || !identity?.publicJwk) {
    throw new Error("Valid Ed25519 signing identity is required.");
  }
  const trustMode = identity.trustMode === "TRUSTED_ROOT" ? "TRUSTED_ROOT" : "DEMO_TRUST";
  if (trustMode === "DEMO_TRUST" && environment !== "sandbox") {
    throw new Error(`DEMO_TRUST identity cannot sign receipts for environment '${environment}'; configure an external trusted root.`);
  }
  if (!assertions?.signEligible) {
    throw new Error(
      `Workspace is not eligible for Expand receipt signing (decision=${assertions?.simulatedDecision || analysis?.decision}, passed=${assertions?.expandShim?.passed ?? 0}/${assertions?.expandShim?.total ?? 0}, gaps=${analysis?.coverageGaps?.length ?? 0}).`,
    );
  }
  if (phase !== "expand") {
    throw new Error(`Unsupported or blocked receipt phase '${phase}'; only 'expand' receipts may be minted.`);
  }

  const issuedMs = now instanceof Date ? now.getTime() : Number(now);
  const issuedAt = new Date(issuedMs).toISOString();
  const expiresAt = new Date(issuedMs + ttlSeconds * 1000).toISOString();
  const cleanJwk = {
    kty: identity.publicJwk.kty,
    crv: identity.publicJwk.crv,
    x: identity.publicJwk.x,
  };
  const keyId = computeKeyId(cleanJwk);

  const boundOperationDigest =
    operationDigest ||
    (targetCommand
      ? computeExecOperationDigest(targetCommand, {
          cwd: targetCwd || snapshot.rootPath || snapshot.id,
          repository: String(analysis.repository || snapshot.id),
          environment: String(environment),
        })
      : sha256Prefixed(`review-only\n${snapshot.digests.snapshot}`));

  const payload = {
    version: 1,
    purpose: "driftgate.release-readiness",
    issuer: String(identity.issuer || "local-reviewer"),
    trustMode,
    keyId,
    publicJwk: cleanJwk,
    scope: {
      repository: String(analysis.repository || snapshot.id),
      environment: String(environment),
      phase: "expand",
      operationDigest: boundOperationDigest,
    },
    digests: {
      snapshot: snapshot.digests.snapshot,
      baseline: snapshot.digests.baseline,
      candidate: snapshot.digests.candidate,
      diff: snapshot.digests.diff,
      schema: analysis.digests.schema,
      consumers: snapshot.digests.consumers,
      plan: plan.planDigest,
      assertions: assertions.assertionsDigest,
      policy: policyDigest || sha256Prefixed("driftgate-policy/1.0"),
      auditCheckpoint: auditCheckpoint || sha256Prefixed("audit:genesis"),
    },
    decision: "READY_FOR_APPROVAL",
    issuedAt,
    expiresAt,
    nonce: nonce || crypto.randomBytes(16).toString("base64url"),
  };

  const canonicalBytes = Buffer.from(canonicalizeJcs(payload), "utf8");
  const sigBuf = crypto.sign(null, canonicalBytes, identity.privateKey);
  const signature = sigBuf.toString("base64url");

  return {
    payload,
    signature,
  };
}

export function verifyReleaseReceipt({
  receipt,
  rawJson = null,
  trustedKeys = [],
  expectedSnapshot = null,
  expectedAnalysis = null,
  expectedPlan = null,
  expectedAssertions = null,
  expectedPolicyDigest = null,
  expectedEnvironment = null,
  expectedPhase = "expand",
  expectedOperationDigest = null,
  now = new Date(),
  usedNonces = null,
}) {
  let doc = receipt;
  if (rawJson !== null) {
    try {
      doc = parseStrictJson(rawJson);
    } catch (err) {
      return { valid: false, code: "INVALID_JSON", reason: err.message };
    }
  }

  const topErr = assertExactKeys(doc, ALLOWED_TOP_KEYS, "receipt");
  if (topErr) return { valid: false, code: "SCHEMA_ERROR", reason: topErr };

  const { payload, signature } = doc;
  const payloadErr = assertExactKeys(payload, ALLOWED_PAYLOAD_KEYS, "payload");
  if (payloadErr) return { valid: false, code: "SCHEMA_ERROR", reason: payloadErr };

  if (payload.version !== 1) {
    return { valid: false, code: "UNSUPPORTED_VERSION", reason: `Unsupported receipt version: ${payload.version}` };
  }
  if (payload.purpose !== "driftgate.release-readiness") {
    return { valid: false, code: "INVALID_PURPOSE", reason: `Unexpected receipt purpose: ${payload.purpose}` };
  }
  if (payload.decision !== "READY_FOR_APPROVAL") {
    return { valid: false, code: "INVALID_DECISION", reason: "Receipt decision must be READY_FOR_APPROVAL." };
  }
  if (payload.trustMode !== "DEMO_TRUST" && payload.trustMode !== "TRUSTED_ROOT") {
    return { valid: false, code: "INVALID_TRUST_MODE", reason: `Invalid trustMode: ${payload.trustMode}` };
  }
  if (payload.trustMode === "DEMO_TRUST" && expectedEnvironment && expectedEnvironment !== "sandbox") {
    return {
      valid: false,
      code: "DEMO_TRUST_FORBIDDEN_IN_ENV",
      reason: `DEMO_TRUST receipt rejected in '${expectedEnvironment}' environment.`,
    };
  }

  const jwkErr = assertExactKeys(payload.publicJwk, ALLOWED_JWK_KEYS, "publicJwk");
  if (jwkErr) return { valid: false, code: "INVALID_JWK", reason: jwkErr };
  if (payload.publicJwk.kty !== "OKP" || payload.publicJwk.crv !== "Ed25519") {
    return { valid: false, code: "INVALID_JWK", reason: "publicJwk must be OKP / Ed25519." };
  }

  const pubCheck = decodeStrictBase64Url(payload.publicJwk.x, 32);
  if (!pubCheck.ok) {
    return { valid: false, code: "INVALID_JWK_X", reason: `Invalid publicJwk.x: ${pubCheck.reason}` };
  }

  const sigCheck = decodeStrictBase64Url(signature, 64);
  if (!sigCheck.ok) {
    return { valid: false, code: "INVALID_SIGNATURE_ENCODING", reason: `Invalid signature: ${sigCheck.reason}` };
  }

  const scopeErr = assertExactKeys(payload.scope, ALLOWED_SCOPE_KEYS, "scope");
  if (scopeErr) return { valid: false, code: "SCHEMA_ERROR", reason: scopeErr };

  const digErr = assertExactKeys(payload.digests, ALLOWED_DIGEST_KEYS, "digests");
  if (digErr) return { valid: false, code: "SCHEMA_ERROR", reason: digErr };
  for (const [k, v] of Object.entries(payload.digests)) {
    if (!isSha256Ref(v)) {
      return { valid: false, code: "INVALID_DIGEST_FORMAT", reason: `Digest '${k}' is not a valid sha256 hex digest.` };
    }
  }
  if (!isSha256Ref(payload.scope.operationDigest)) {
    return { valid: false, code: "INVALID_DIGEST_FORMAT", reason: "scope.operationDigest must be sha256 hex." };
  }

  let derivedKeyId;
  let canonicalBytes;
  try {
    derivedKeyId = computeKeyId(payload.publicJwk);
    canonicalBytes = Buffer.from(canonicalizeJcs(payload), "utf8");
  } catch (err) {
    return { valid: false, code: "CANONICALIZATION_ERROR", reason: err.message };
  }

  if (payload.keyId !== derivedKeyId) {
    return { valid: false, code: "KEY_ID_MISMATCH", reason: "payload.keyId does not match SHA-256 of embedded publicJwk." };
  }

  const trustList = Array.isArray(trustedKeys) ? trustedKeys : [];
  const trustedEntry = trustList.find(
    (entry) =>
      entry &&
      entry.keyId === payload.keyId &&
      entry.publicJwk &&
      entry.publicJwk.kty === "OKP" &&
      entry.publicJwk.crv === "Ed25519" &&
      entry.publicJwk.x === payload.publicJwk.x &&
      (!entry.trustMode || entry.trustMode === payload.trustMode),
  );
  if (!trustedEntry) {
    return {
      valid: false,
      code: "UNTRUSTED_ISSUER",
      reason: `Signing key ${payload.keyId} (${payload.trustMode}) is not present in the configured external trust root.`,
    };
  }

  let keyObj;
  try {
    keyObj = crypto.createPublicKey({ key: trustedEntry.publicJwk, format: "jwk" });
  } catch (err) {
    return { valid: false, code: "INVALID_TRUSTED_KEY", reason: err.message };
  }

  const sigValid = crypto.verify(null, canonicalBytes, keyObj, sigCheck.buffer);
  if (!sigValid) {
    return { valid: false, code: "SIGNATURE_INVALID", reason: "Ed25519 signature verification failed over canonical JCS payload." };
  }

  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const issuedMs = Date.parse(payload.issuedAt);
  const expiresMs = Date.parse(payload.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return { valid: false, code: "INVALID_TIMESTAMPS", reason: "Receipt issuedAt/expiresAt timestamps are invalid." };
  }
  if (nowMs > expiresMs) {
    return { valid: false, code: "RECEIPT_EXPIRED", reason: `Receipt expired at ${payload.expiresAt}.` };
  }
  if (nowMs + 5000 < issuedMs) {
    return { valid: false, code: "RECEIPT_NOT_YET_VALID", reason: `Receipt issuedAt ${payload.issuedAt} is in the future.` };
  }

  if (typeof payload.nonce !== "string" || payload.nonce.length < 16) {
    return { valid: false, code: "INVALID_NONCE", reason: "Receipt nonce is missing or too short." };
  }
  if (usedNonces) {
    const blockedNonce =
      typeof usedNonces.isUnavailable === "function"
        ? usedNonces.isUnavailable(payload.nonce)
        : usedNonces.has(payload.nonce);
    if (blockedNonce) {
      return { valid: false, code: "NONCE_REPLAYED", reason: `Receipt nonce '${payload.nonce}' is already reserved or consumed.` };
    }
  }

  if (expectedEnvironment && payload.scope.environment !== expectedEnvironment) {
    return {
      valid: false,
      code: "ENVIRONMENT_MISMATCH",
      reason: `Receipt environment '${payload.scope.environment}' does not match '${expectedEnvironment}'.`,
    };
  }
  if (expectedPhase && payload.scope.phase !== expectedPhase) {
    return {
      valid: false,
      code: "PHASE_MISMATCH",
      reason: `Receipt phase '${payload.scope.phase}' does not match '${expectedPhase}'.`,
    };
  }
  // Complete live snapshot, repository, schema, plan, assertions, and policy binding BEFORE operationDigest (P0-02)
  if (expectedSnapshot) {
    const checks = [
      ["snapshot", expectedSnapshot.digests.snapshot],
      ["baseline", expectedSnapshot.digests.baseline],
      ["candidate", expectedSnapshot.digests.candidate],
      ["diff", expectedSnapshot.digests.diff],
      ["consumers", expectedSnapshot.digests.consumers],
    ];
    for (const [name, expectedVal] of checks) {
      if (payload.digests[name] !== expectedVal) {
        return {
          valid: false,
          code: "RECEIPT_CONTENT_MISMATCH",
          reason: `Workspace ${name} digest changed since receipt was issued; re-audit and re-sign required.`,
        };
      }
    }
  }
  if (expectedOperationDigest && payload.scope.operationDigest !== expectedOperationDigest) {
    return {
      valid: false,
      code: "OPERATION_MISMATCH",
      reason: "Receipt operationDigest does not match the attempted command/execution context.",
    };
  }
  if (expectedAnalysis) {
    const expectedRepo = String(expectedAnalysis.repository || expectedSnapshot?.id || "");
    if (expectedRepo && payload.scope.repository !== expectedRepo) {
      return {
        valid: false,
        code: "REPOSITORY_MISMATCH",
        reason: `Receipt repository '${payload.scope.repository}' does not match '${expectedRepo}'.`,
      };
    }
    if (payload.digests.schema !== expectedAnalysis.digests.schema) {
      return {
        valid: false,
        code: "RECEIPT_SCHEMA_MISMATCH",
        reason: "Parsed schema digest changed since receipt was issued.",
      };
    }
  }
  if (expectedPlan && payload.digests.plan !== expectedPlan.planDigest) {
    return {
      valid: false,
      code: "RECEIPT_PLAN_MISMATCH",
      reason: "Expand-Contract plan digest changed since receipt was issued.",
    };
  }
  if (expectedAssertions && payload.digests.assertions !== expectedAssertions.assertionsDigest) {
    return {
      valid: false,
      code: "RECEIPT_ASSERTIONS_MISMATCH",
      reason: "Compatibility assertion digest changed since receipt was issued.",
    };
  }
  if (expectedPolicyDigest && payload.digests.policy !== expectedPolicyDigest) {
    return {
      valid: false,
      code: "RECEIPT_POLICY_MISMATCH",
      reason: "Policy version digest changed since receipt was issued.",
    };
  }

  return {
    valid: true,
    code: "VALID",
    reason: `Verified Ed25519 signature against external trust root (${payload.trustMode}).`,
    keyId: payload.keyId,
    issuer: payload.issuer,
    trustMode: payload.trustMode,
    expiresAt: payload.expiresAt,
  };
}
