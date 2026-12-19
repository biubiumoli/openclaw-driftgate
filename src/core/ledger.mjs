import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalizeJcs } from "./receipt.mjs";
import { sha256Prefixed } from "./snapshot.mjs";

export const LEDGER_EVENT_TYPES = new Set([
  "POLICY_EVALUATED",
  "BLOCKED",
  "APPROVAL_REQUESTED",
  "APPROVAL_RESOLVED",
  "EXECUTION_OBSERVED",
]);

const GENESIS_HASH = sha256Prefixed("driftgate:ledger:genesis:v1");

/**
 * Serialized, hash-chained audit ledger with optional signed prefix checkpoints
 * and fail-closed write semantics. Preserves absent host runId/toolCallId as null
 * instead of fabricating OpenClaw correlation IDs.
 */
export class AuditLedger {
  constructor({ filePath = null, signingIdentity = null } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.signingIdentity = signingIdentity;
    this.entries = [];
    this.tailHash = GENESIS_HASH;
    this._writeQueue = Promise.resolve();

    if (this.filePath && fs.existsSync(this.filePath)) {
      this._loadExisting();
    }
  }

  _loadExisting() {
    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let prev = GENESIS_HASH;
    const loaded = [];
    for (const line of lines) {
      const entry = JSON.parse(line);
      const { entryHash, ...body } = entry;
      const expected = sha256Prefixed(canonicalizeJcs({ ...body, prevHash: prev }));
      if (entry.prevHash !== prev || entryHash !== expected) {
        throw new Error(`Audit ledger hash chain integrity failure at sequence ${loaded.length + 1}.`);
      }
      loaded.push(entry);
      prev = entryHash;
    }
    this.entries = loaded;
    this.tailHash = prev;
  }

  append(event) {
    if (!LEDGER_EVENT_TYPES.has(event?.type)) {
      throw new Error(`Unsupported ledger event type: ${event?.type}`);
    }

    const op = this._writeQueue.then(() => {
      const seq = this.entries.length + 1;
      const body = {
        seq,
        eventId: `evt_${crypto.randomBytes(8).toString("hex")}`,
        timestamp: event.timestamp || new Date().toISOString(),
        type: event.type,
        source: event.source || "standalone", // "openclaw_host" | "standalone"
        toolName: event.toolName || null,
        ruleId: event.ruleId || null,
        decision: event.decision || null,
        operationDigest: event.operationDigest || null,
        snapshotDigest: event.snapshotDigest || null,
        hostRunId: event.hostRunId ?? null,
        hostToolCallId: event.hostToolCallId ?? null,
        localCorrelationId: event.localCorrelationId || `loc_${seq}`,
        summary: String(event.summary || ""),
        prevHash: this.tailHash,
      };
      const entryHash = sha256Prefixed(canonicalizeJcs(body));
      const record = { ...body, entryHash };

      if (this.filePath) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
      }

      this.entries.push(record);
      this.tailHash = entryHash;
      return record;
    });

    // Keep queue alive after error while still rejecting caller (fail-closed)
    this._writeQueue = op.catch(() => {});
    return op;
  }

  getCheckpointDigest() {
    return this.tailHash;
  }

  signCheckpoint(identity = this.signingIdentity) {
    const checkpoint = {
      seq: this.entries.length,
      tailHash: this.tailHash,
      timestamp: new Date().toISOString(),
    };
    if (!identity?.privateKey) {
      return { checkpoint, signature: null };
    }
    const sig = crypto
      .sign(null, Buffer.from(canonicalizeJcs(checkpoint), "utf8"), identity.privateKey)
      .toString("base64url");
    return { checkpoint, signature: sig, keyId: identity.keyId };
  }

  verifyChain() {
    let prev = GENESIS_HASH;
    for (let i = 0; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      const { entryHash, ...body } = entry;
      if (entry.seq !== i + 1 || entry.prevHash !== prev) {
        return { valid: false, brokenAtSeq: i + 1, reason: "Sequence or prevHash mismatch." };
      }
      const expected = sha256Prefixed(canonicalizeJcs(body));
      if (entryHash !== expected) {
        return { valid: false, brokenAtSeq: i + 1, reason: "Entry hash mismatch (tampered record)." };
      }
      prev = entryHash;
    }
    return { valid: true, count: this.entries.length, tailHash: prev };
  }

  getSnapshot() {
    return structuredClone(this.entries);
  }
}
