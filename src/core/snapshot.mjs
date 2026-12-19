import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_FILES = 200;

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function sha256Prefixed(input) {
  return `sha256:${sha256Hex(input)}`;
}

export function normalizeRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("Invalid relative path: must be a non-empty string.");
  }
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    normalized.split("/").some((seg) => seg === ".." || seg === "." || seg === "")
  ) {
    throw new Error(`Unsafe relative path rejected: ${relPath}`);
  }
  return normalized;
}

function walkFiles(rootDir, currentDir, out) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (
      entry.name === ".git" ||
      entry.name === "node_modules" ||
      entry.name === ".DS_Store" ||
      entry.name.startsWith(".driftgate")
    ) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      walkFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      if (out.length >= MAX_FILES) {
        throw new Error(`Workspace exceeds maximum supported file limit (${MAX_FILES}).`);
      }
      const stat = fs.statSync(fullPath);
      if (stat.size > MAX_FILE_BYTES) {
        throw new Error(`File exceeds maximum size (${MAX_FILE_BYTES} bytes): ${path.relative(rootDir, fullPath)}`);
      }
      const rel = normalizeRelPath(path.relative(rootDir, fullPath));
      const content = fs.readFileSync(fullPath, "utf8");
      out.push({ path: rel, content });
    }
  }
}

export function buildSnapshotFromFiles(fileMap, meta = {}) {
  const entries = Array.isArray(fileMap)
    ? fileMap.map((item) => [normalizeRelPath(item.path), String(item.content ?? "")])
    : Object.entries(fileMap).map(([k, v]) => [normalizeRelPath(k), String(v ?? "")]);

  if (entries.length > MAX_FILES) {
    throw new Error(`Snapshot exceeds maximum file count (${MAX_FILES}).`);
  }

  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const files = {};
  const fileDigests = {};
  const seen = new Set();

  for (const [relPath, content] of entries) {
    if (seen.has(relPath)) {
      throw new Error(`Duplicate file path in snapshot: ${relPath}`);
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new Error(`File exceeds maximum size (${MAX_FILE_BYTES} bytes): ${relPath}`);
    }
    seen.add(relPath);
    files[relPath] = content;
    fileDigests[relPath] = sha256Prefixed(content);
  }

  let config = {};
  if (files["driftgate.config.json"]) {
    try {
      const parsed = JSON.parse(files["driftgate.config.json"]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        config = parsed;
      }
    } catch (err) {
      throw new Error(`Invalid driftgate.config.json: ${err.message}`);
    }
  }

  const digestSubset = (predicate) => {
    const lines = Object.keys(fileDigests)
      .filter(predicate)
      .sort()
      .map((p) => `${p}\t${fileDigests[p]}`);
    return sha256Prefixed(lines.join("\n"));
  };

  const baselineDigest = digestSubset((p) => p.startsWith("baseline/"));
  const candidateDigest = digestSubset((p) => p.startsWith("candidate/"));
  const consumersDigest = digestSubset(
    (p) =>
      p.startsWith("services/") ||
      p.startsWith("consumers/") ||
      p.startsWith("clients/"),
  );
  const diffDigest = sha256Prefixed(`${baselineDigest}\n${candidateDigest}`);
  const snapshotDigest = digestSubset(() => true);

  return {
    id: meta.id || config.id || "custom",
    rootPath: meta.rootPath || null,
    config,
    files,
    fileDigests,
    digests: {
      baseline: baselineDigest,
      candidate: candidateDigest,
      diff: diffDigest,
      consumers: consumersDigest,
      snapshot: snapshotDigest,
    },
  };
}

export function loadWorkspaceSnapshot(rootDir, meta = {}) {
  const resolved = path.resolve(rootDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Workspace directory not found: ${resolved}`);
  }
  const collected = [];
  walkFiles(resolved, resolved, collected);
  return buildSnapshotFromFiles(collected, {
    ...meta,
    rootPath: resolved,
  });
}

export function applyFileOverrides(snapshot, overrides) {
  const nextFiles = { ...snapshot.files };
  for (const [rawPath, value] of Object.entries(overrides || {})) {
    const rel = normalizeRelPath(rawPath);
    if (value === null || value === undefined) {
      delete nextFiles[rel];
    } else {
      nextFiles[rel] = String(value);
    }
  }
  return buildSnapshotFromFiles(nextFiles, {
    id: snapshot.id,
    rootPath: snapshot.rootPath,
  });
}
