import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadWorkspaceSnapshot,
  buildSnapshotFromFiles,
  applyFileOverrides,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  evaluateToolCallPolicy,
  generateSigningIdentity,
  signReleaseReceipt,
  verifyReleaseReceipt,
  buildReleaseBrief,
  AuditLedger,
  sha256Prefixed,
  POLICY_VERSION,
} from "./core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(REPO_ROOT, "web");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");
const MAX_BODY_BYTES = 512 * 1024;

const SCENARIO_IDS = ["billing", "auth", "webhook"];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function isAllowedLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  const host = hostHeader.split(":")[0].toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function isAllowedOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request payload exceeds 512 KB limit."), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON body: ${err.message}`), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

export function createWorkbenchServer({ host = "127.0.0.1", port = 4180, ledgerPath = null } = {}) {
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error("DriftGate Workbench binds strictly to loopback addresses only.");
  }

  const demoIdentity = generateSigningIdentity({
    issuer: "driftgate-workbench-sandbox",
    trustMode: "DEMO_TRUST",
  });
  // Isolated server-side external trust root (never overridden by request payload! P0-01)
  const serverTrustedKeys = [
    { keyId: demoIdentity.keyId, publicJwk: demoIdentity.publicJwk, trustMode: "DEMO_TRUST" },
  ];
  const ledger = new AuditLedger({ filePath: ledgerPath || null, signingIdentity: demoIdentity });

  const baseFixtures = {};
  for (const id of SCENARIO_IDS) {
    baseFixtures[id] = loadWorkspaceSnapshot(path.join(FIXTURES_DIR, id), { id });
  }

  // Unified snapshot resolver: builds base (customFiles OR fixture) THEN applies overrides (P0-08)
  function resolveSnapshotFromPayload(body) {
    let base;
    if (body?.customFiles && typeof body.customFiles === "object") {
      base = buildSnapshotFromFiles(body.customFiles, { id: body.scenarioId || "custom" });
    } else {
      const id = SCENARIO_IDS.includes(body?.scenarioId) ? body.scenarioId : "billing";
      base = baseFixtures[id];
    }
    if (body?.overrides && typeof body.overrides === "object" && Object.keys(body.overrides).length > 0) {
      return applyFileOverrides(base, body.overrides);
    }
    return base;
  }

  function buildFullAnalysisBundle(snapshot) {
    const analysis = analyzeWorkspace(snapshot);
    const plan = buildExpandContractPlan(analysis);
    const assertions = runCompatibilityAssertions(analysis, plan);
    const defaultCommand =
      analysis.attemptedCommand || 'psql "$DATABASE_URL" -f candidate/migrations/0042_billing_v2.sql';
    const initialPolicy = evaluateToolCallPolicy(
      { toolName: "exec", params: { command: defaultCommand } },
      { snapshot, analysis, plan, assertions, environment: "sandbox" },
    );
    const brief = buildReleaseBrief({ analysis, plan, assertions, hostEnforced: false });
    return {
      snapshot: {
        id: snapshot.id,
        digests: snapshot.digests,
        files: snapshot.files,
        fileDigests: snapshot.fileDigests,
      },
      analysis,
      plan,
      assertions,
      initialPolicy,
      brief,
      policyMode: "SIMULATED_POLICY",
      trustMode: demoIdentity.trustMode,
      trustedKeyId: demoIdentity.keyId,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { error: "Host header rejected (loopback only)." });
        return;
      }
      if (req.method === "POST" && !isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Cross-origin POST rejected." });
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          policyVersion: POLICY_VERSION,
          policyMode: "SIMULATED_POLICY",
          trustMode: demoIdentity.trustMode,
          scenarios: SCENARIO_IDS,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/scenarios") {
        const list = SCENARIO_IDS.map((id) => {
          const snap = baseFixtures[id];
          return {
            id,
            title: snap.config.title || id,
            prNumber: snap.config.prNumber || null,
            repository: snap.config.repository || id,
            summary: snap.config.summary || "",
            diffDigest: snap.digests.diff,
          };
        });
        sendJson(res, 200, { scenarios: list });
        return;
      }

      if (req.method === "POST" && pathname === "/api/analyze") {
        const body = await readJsonBody(req);
        const snapshot = resolveSnapshotFromPayload(body);
        const bundle = buildFullAnalysisBundle(snapshot);
        sendJson(res, 200, bundle);
        return;
      }

      if (req.method === "POST" && pathname === "/api/sign") {
        const body = await readJsonBody(req);
        const snapshot = resolveSnapshotFromPayload(body);
        const analysis = analyzeWorkspace(snapshot);
        const plan = buildExpandContractPlan(analysis);
        const assertions = runCompatibilityAssertions(analysis, plan);
        const environment = body?.environment || "sandbox";

        if (environment !== "sandbox") {
          sendJson(res, 403, {
            error: `Standalone Workbench DEMO_TRUST signing is restricted to 'sandbox' environment (requested '${environment}').`,
          });
          return;
        }

        if (!assertions.signEligible) {
          sendJson(res, 409, {
            error:
              analysis.coverageGaps.length > 0
                ? `Cannot sign release receipt with ${analysis.coverageGaps.length} unresolved coverage gap(s).`
                : plan.unshimmableChanges.length > 0
                  ? `Cannot sign release receipt with ${plan.unshimmableChanges.length} unshimmable breaking change(s).`
                  : `Cannot sign release receipt (decision=${assertions.simulatedDecision}, passed=${assertions.expandShim.passed}/${assertions.expandShim.total}).`,
          });
          return;
        }

        const targetCommand =
          typeof body?.targetCommand === "string" && body.targetCommand.trim()
            ? body.targetCommand.trim()
            : "prisma migrate deploy --schema=expand";

        const receipt = signReleaseReceipt({
          identity: demoIdentity,
          snapshot,
          analysis,
          plan,
          assertions,
          policyDigest: sha256Prefixed(POLICY_VERSION),
          auditCheckpoint: ledger.getCheckpointDigest(),
          environment: "sandbox",
          targetCommand,
          targetCwd: snapshot.rootPath || snapshot.id,
        });
        const verification = verifyReleaseReceipt({
          receipt,
          trustedKeys: serverTrustedKeys,
          expectedSnapshot: snapshot,
          expectedAnalysis: analysis,
          expectedPlan: plan,
          expectedAssertions: assertions,
          expectedPolicyDigest: sha256Prefixed(POLICY_VERSION),
          expectedEnvironment: "sandbox",
          expectedPhase: "expand",
        });
        const brief = buildReleaseBrief({
          analysis,
          plan,
          assertions,
          receipt,
          receiptVerification: verification,
          hostEnforced: false,
        });
        sendJson(res, 200, {
          receipt,
          verification,
          brief,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/verify-receipt") {
        const body = await readJsonBody(req);
        const snapshot = body?.scenarioId || body?.customFiles ? resolveSnapshotFromPayload(body) : null;
        const analysis = snapshot ? analyzeWorkspace(snapshot) : null;
        const plan = analysis ? buildExpandContractPlan(analysis) : null;
        const assertions = analysis && plan ? runCompatibilityAssertions(analysis, plan) : null;

        // Strictly use server's own trusted root — ignore any caller-supplied trustedKeys (P0-01)
        const verification = verifyReleaseReceipt({
          receipt: body?.receipt,
          rawJson: typeof body?.rawJson === "string" ? body.rawJson : null,
          trustedKeys: serverTrustedKeys,
          expectedSnapshot: snapshot,
          expectedAnalysis: analysis,
          expectedPlan: plan,
          expectedAssertions: assertions,
          expectedPolicyDigest: sha256Prefixed(POLICY_VERSION),
          expectedEnvironment: body?.environment || "sandbox",
          expectedPhase: "expand",
        });
        sendJson(res, 200, { verification });
        return;
      }

      if (req.method === "POST" && pathname === "/api/policy-check") {
        const body = await readJsonBody(req);
        const snapshot = resolveSnapshotFromPayload(body);
        const analysis = analyzeWorkspace(snapshot);
        const plan = buildExpandContractPlan(analysis);
        const assertions = runCompatibilityAssertions(analysis, plan);
        const toolName = body?.toolName === "apply_patch" ? "apply_patch" : "exec";
        const params =
          toolName === "apply_patch"
            ? { patch: String(body?.patch || "") }
            : { command: String(body?.command || "") };

        const result = evaluateToolCallPolicy(
          { toolName, params },
          {
            workspaceRoot: snapshot.rootPath,
            cwd: snapshot.rootPath || snapshot.id,
            snapshot,
            analysis,
            plan,
            assertions,
            receipt: body?.receipt || null,
            trustedKeys: serverTrustedKeys,
            environment: body?.environment || "sandbox",
            requireExactOperationMatch: true,
          },
        );

        await ledger.append({
          type: "POLICY_EVALUATED",
          source: "standalone",
          toolName,
          ruleId: result.ruleId,
          decision: result.decision,
          operationDigest: result.operationDigest,
          snapshotDigest: snapshot.digests.snapshot,
          summary: result.reason,
        });
        if (result.decision === "BLOCK") {
          await ledger.append({
            type: "BLOCKED",
            source: "standalone",
            toolName,
            ruleId: result.ruleId,
            decision: "BLOCK",
            operationDigest: result.operationDigest,
            snapshotDigest: snapshot.digests.snapshot,
            summary: result.reason,
          });
        }

        sendJson(res, 200, {
          policyMode: "SIMULATED_POLICY",
          result,
          ledger: ledger.getSnapshot().slice(-15),
          ledgerValid: ledger.verifyChain().valid,
        });
        return;
      }

      if (req.method === "GET") {
        if (pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const resolved = path.resolve(WEB_DIR, rel);
        if (!resolved.startsWith(WEB_DIR + path.sep) && resolved !== path.join(WEB_DIR, "index.html")) {
          sendJson(res, 403, { error: "Forbidden path." });
          return;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          res.writeHead(200, {
            "content-type": MIME_TYPES[ext] || "application/octet-stream",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          fs.createReadStream(resolved).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      const code = err?.statusCode || 500;
      sendJson(res, code, { error: err?.message || "Internal server error." });
    }
  });

  return {
    server,
    demoIdentity,
    trustedKeys: serverTrustedKeys,
    ledger,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({
            host,
            port: typeof addr === "object" && addr ? addr.port : port,
            url: `http://${host}:${typeof addr === "object" && addr ? addr.port : port}`,
          });
        });
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export async function startWorkbenchServer({ host = "127.0.0.1", port = 4180 } = {}) {
  const instance = createWorkbenchServer({ host, port });
  const info = await instance.listen();
  console.log(`DriftGate Workbench listening on ${info.url} (loopback only · DEMO_TRUST · SIMULATED_POLICY)`);
  return { ...instance, ...info };
}
