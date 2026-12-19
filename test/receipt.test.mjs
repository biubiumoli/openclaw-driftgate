import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadWorkspaceSnapshot,
  applyFileOverrides,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  canonicalizeJcs,
  parseStrictJson,
  generateSigningIdentity,
  signReleaseReceipt,
  verifyReleaseReceipt,
} from "../src/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BILLING_DIR = path.resolve(__dirname, "../fixtures/billing");

function makeFixtureReceipt() {
  const snapshot = loadWorkspaceSnapshot(BILLING_DIR);
  const analysis = analyzeWorkspace(snapshot);
  const plan = buildExpandContractPlan(analysis);
  const assertions = runCompatibilityAssertions(analysis, plan);
  const identity = generateSigningIdentity({ issuer: "staff-reviewer", trustMode: "TRUSTED_ROOT" });
  const trustedKeys = [{ keyId: identity.keyId, publicJwk: identity.publicJwk, trustMode: "TRUSTED_ROOT" }];
  const now = new Date("2026-12-18T12:00:00.000Z");
  const receipt = signReleaseReceipt({
    identity,
    snapshot,
    analysis,
    plan,
    assertions,
    environment: "staging",
    targetCommand: "prisma migrate deploy --schema=expand",
    now,
    ttlSeconds: 600,
    nonce: "fixed-nonce-0123456789abcdef",
  });
  return { snapshot, analysis, plan, assertions, identity, trustedKeys, now, receipt };
}

test("RFC 8785 JCS canonicalization and strict duplicate-key JSON rejection", () => {
  assert.equal(canonicalizeJcs({ b: 1, a: -0, c: [true, null, "hi"] }), '{"a":0,"b":1,"c":[true,null,"hi"]}');
  assert.throws(() => canonicalizeJcs({ x: Number.NaN }), /NaN/);
  assert.throws(() => parseStrictJson('{"a":1,"a":2}'), /Duplicate JSON key/);
  assert.deepEqual(parseStrictJson('{"a":1,"b":{"c":2}}'), { a: 1, b: { c: 2 } });
});

test("Receipt enforces external trust root, DEMO_TRUST env isolation, complete snapshot/config binding, expiry & replay", () => {
  const ctx = makeFixtureReceipt();

  const ok = verifyReleaseReceipt({
    receipt: ctx.receipt,
    trustedKeys: ctx.trustedKeys,
    expectedSnapshot: ctx.snapshot,
    expectedAnalysis: ctx.analysis,
    expectedPlan: ctx.plan,
    expectedAssertions: ctx.assertions,
    expectedEnvironment: "staging",
    expectedPhase: "expand",
    now: new Date("2026-12-18T12:05:00.000Z"),
  });
  assert.equal(ok.valid, true);

  // DEMO_TRUST forbidden outside sandbox!
  const demoId = generateSigningIdentity({ issuer: "demo", trustMode: "DEMO_TRUST" });
  assert.throws(
    () =>
      signReleaseReceipt({
        identity: demoId,
        snapshot: ctx.snapshot,
        analysis: ctx.analysis,
        plan: ctx.plan,
        assertions: ctx.assertions,
        environment: "production",
      }),
    /DEMO_TRUST/,
  );

  // Untrusted self-signed key MUST FAIL!
  const untrusted = verifyReleaseReceipt({
    receipt: ctx.receipt,
    trustedKeys: [],
    now: new Date("2026-12-18T12:05:00.000Z"),
  });
  assert.equal(untrusted.valid, false);
  assert.equal(untrusted.code, "UNTRUSTED_ISSUER");

  // Expired, replayed, wrong env
  assert.equal(verifyReleaseReceipt({ receipt: ctx.receipt, trustedKeys: ctx.trustedKeys, now: new Date("2026-12-18T12:15:00.000Z") }).code, "RECEIPT_EXPIRED");
  assert.equal(verifyReleaseReceipt({ receipt: ctx.receipt, trustedKeys: ctx.trustedKeys, now: new Date("2026-12-18T12:05:00.000Z"), usedNonces: new Set([ctx.receipt.payload.nonce]) }).code, "NONCE_REPLAYED");
  assert.equal(verifyReleaseReceipt({ receipt: ctx.receipt, trustedKeys: ctx.trustedKeys, expectedEnvironment: "production", now: new Date("2026-12-18T12:05:00.000Z") }).code, "ENVIRONMENT_MISMATCH");

  // Mutating driftgate.config.json invalidates snapshot digest!
  const cfgMutated = applyFileOverrides(ctx.snapshot, {
    "driftgate.config.json": ctx.snapshot.files["driftgate.config.json"].replace("acme/billing-platform", "acme/other"),
  });
  assert.equal(
    verifyReleaseReceipt({
      receipt: ctx.receipt,
      trustedKeys: ctx.trustedKeys,
      expectedSnapshot: cfgMutated,
      now: new Date("2026-12-18T12:05:00.000Z"),
    }).code,
    "RECEIPT_CONTENT_MISMATCH",
  );

  // Duplicate JSON key injected into raw JSON fails
  const dupRaw = JSON.stringify(ctx.receipt).replace('"version":1', '"version":1,"version":2');
  assert.equal(verifyReleaseReceipt({ rawJson: dupRaw, trustedKeys: ctx.trustedKeys, now: new Date("2026-12-18T12:05:00.000Z") }).code, "INVALID_JSON");
});

test("RSI-009 Exhaustive Adversarial Tamper Matrix: every top-level field, nested digest, JWK x char, and 86 Base64URL signature chars", () => {
  const ctx = makeFixtureReceipt();
  const baseCheck = (doc) =>
    verifyReleaseReceipt({
      receipt: doc,
      trustedKeys: ctx.trustedKeys,
      expectedSnapshot: ctx.snapshot,
      expectedEnvironment: "staging",
      now: new Date("2026-12-18T12:05:00.000Z"),
    });

  const topMutations = [
    (d) => { d.payload.version = 2; },
    (d) => { d.payload.purpose = "driftgate.other"; },
    (d) => { d.payload.issuer = "spoofed-reviewer"; },
    (d) => { d.payload.trustMode = "DEMO_TRUST"; },
    (d) => { d.payload.keyId = "sha256:" + "0".repeat(64); },
    (d) => { d.payload.decision = "APPROVED"; },
    (d) => { d.payload.issuedAt = "2026-12-18T12:00:01.000Z"; },
    (d) => { d.payload.expiresAt = "2026-12-18T12:10:01.000Z"; },
    (d) => { d.payload.nonce = "fixed-nonce-0123456789abcde0"; },
    (d) => { d.payload.extraField = "injected"; },
    (d) => { d.extraTop = true; },
  ];
  for (let i = 0; i < topMutations.length; i += 1) {
    const clone = structuredClone(ctx.receipt);
    topMutations[i](clone);
    assert.equal(baseCheck(clone).valid, false, `Top-level mutation #${i} unexpectedly passed!`);
  }

  for (const key of Object.keys(ctx.receipt.payload.scope)) {
    const clone = structuredClone(ctx.receipt);
    clone.payload.scope[key] = key === "operationDigest" ? "sha256:" + "f".repeat(64) : `${clone.payload.scope[key]}-tampered`;
    assert.equal(baseCheck(clone).valid, false, `Scope mutation '${key}' unexpectedly passed!`);
  }

  for (const key of Object.keys(ctx.receipt.payload.digests)) {
    const clone = structuredClone(ctx.receipt);
    const orig = clone.payload.digests[key];
    clone.payload.digests[key] = orig.slice(0, -1) + (orig.endsWith("0") ? "1" : "0");
    assert.equal(baseCheck(clone).valid, false, `Digest mutation '${key}' unexpectedly passed!`);
  }

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // Mutate every single character of the 43-char publicJwk.x coordinate!
  const jwkX = ctx.receipt.payload.publicJwk.x;
  assert.equal(jwkX.length, 43);
  for (let pos = 0; pos < jwkX.length; pos += 1) {
    const clone = structuredClone(ctx.receipt);
    const cur = jwkX[pos];
    clone.payload.publicJwk.x = jwkX.slice(0, pos) + alphabet[(alphabet.indexOf(cur) + 1) % alphabet.length] + jwkX.slice(pos + 1);
    assert.equal(baseCheck(clone).valid, false, `JWK x mutation at ${pos} unexpectedly passed!`);
  }

  // Mutate every single character of the 86-char Base64URL signature!
  const sig = ctx.receipt.signature;
  assert.equal(sig.length, 86);
  for (let pos = 0; pos < sig.length; pos += 1) {
    const clone = structuredClone(ctx.receipt);
    const cur = sig[pos];
    clone.signature = sig.slice(0, pos) + alphabet[(alphabet.indexOf(cur) + 1) % alphabet.length] + sig.slice(pos + 1);
    assert.equal(baseCheck(clone).valid, false, `Signature mutation at ${pos} unexpectedly passed!`);
  }

  const padded = structuredClone(ctx.receipt);
  padded.signature = `${sig}==`;
  assert.equal(baseCheck(padded).valid, false);
});
