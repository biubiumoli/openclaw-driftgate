import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadWorkspaceSnapshot,
  buildSnapshotFromFiles,
  applyFileOverrides,
  analyzeWorkspace,
  buildExpandContractPlan,
  runCompatibilityAssertions,
  applyResponseShim,
  compareSqlTypes,
  parseSqlType,
  tokenizeSql,
  parseYamlSubset,
  parseOpenApiDocument,
  diffOpenApi,
} from "../src/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(__dirname, "../fixtures");
const REPO_ROOT = path.resolve(__dirname, "..");

test("Billing fixture computes 4 confirmed services, 11/11 provenance-backed checks, zero fabricated defaults, and non-mutating enum adapter", () => {
  const snap = loadWorkspaceSnapshot(path.join(FIXTURES, "billing"));
  const analysis = analyzeWorkspace(snap);
  const plan = buildExpandContractPlan(analysis);
  const assertions = runCompatibilityAssertions(analysis, plan);

  assert.equal(analysis.decision, "BLOCKED");
  assert.deepEqual(analysis.confirmedAffectedServices, [
    "checkout-web",
    "erp-sync",
    "finance-reports",
    "refunds-worker",
  ]);
  assert.equal(analysis.coverageGaps.length, 0);
  assert.equal(assertions.raw.total, 11);
  assert.equal(assertions.raw.failed, 11);
  assert.equal(assertions.expandShim.passed, 11);
  assert.equal(assertions.expandShim.failed, 0);
  assert.equal(assertions.signEligible, true);

  // P1-04 & P1-R2-03: Expand SQL preserves exact VARCHAR(3) type with creation ownership; bulk UPDATE lives in Phase 2 Backfill
  assert.ok(plan.phases[0].sql.some((line) => line.includes("ADD COLUMN currency varchar(3);")));
  assert.equal(plan.phases[0].sql.some((line) => /^\s*UPDATE\b/i.test(line)), false);
  assert.ok(plan.phases[1].steps.some((step) => /Phase 2 batched backfill: UPDATE/i.test(step)));

  // P0-R2-01: Response adapter NEVER rewrites an already-emitted 'disputed' status to 'open'!
  const directEmitted = applyResponseShim(
    "GET /v2/invoices/{id}",
    { id: "inv_1", currency: "USD", amount_cents: 4900, status: "disputed" },
    { data: analysis.contractSamples.endpoints["GET /v2/invoices/{id}"].response, file: "baseline/contract_samples.json" },
    plan.shimTransforms,
  );
  assert.equal(directEmitted.payload.status, "disputed", "Adapter MUST NOT silently rewrite emitted 'disputed' to 'open'!");
  assert.equal(directEmitted.payload.currency_code, "USD");
  assert.equal(directEmitted.payload.legacy_tax_rate, 0.075);

  // P0-R2-01: Removing baseline/contract_samples.json causes retained-column assertions to FAIL (zero hardcoded 0.075 fallback!)
  const noSamplesSnap = applyFileOverrides(snap, { "baseline/contract_samples.json": null });
  const noSamplesAn = analyzeWorkspace(noSamplesSnap);
  const noSamplesPlan = buildExpandContractPlan(noSamplesAn);
  const noSamplesAs = runCompatibilityAssertions(noSamplesAn, noSamplesPlan);
  assert.equal(noSamplesAs.signEligible, false);
  assert.ok(noSamplesAs.expandShim.failed > 0);
  const missingTax = noSamplesAs.expandShim.results.find((r) => r.service === "refunds-worker" && r.property === "legacy_tax_rate");
  assert.equal(missingTax.passed, false);
  assert.equal(missingTax.actual, "undefined");

  // Deleting a consumer file changes live blast radius
  const mutatedSnap = applyFileOverrides(snap, {
    "services/finance-reports/export_invoices.py": null,
  });
  const mutatedAnalysis = analyzeWorkspace(mutatedSnap);
  assert.deepEqual(mutatedAnalysis.confirmedAffectedServices, ["checkout-web", "erp-sync", "refunds-worker"]);
  assert.equal(mutatedAnalysis.impacts.length, 9);
});

test("Auth (OpenAPI 3.1 JSON) and Webhook (OpenAPI 3.0 YAML) pass with verified line-bound bindings and provenance samples", () => {
  const authSnap = loadWorkspaceSnapshot(path.join(FIXTURES, "auth"));
  const authAnalysis = analyzeWorkspace(authSnap);
  const authPlan = buildExpandContractPlan(authAnalysis);
  const authAssertions = runCompatibilityAssertions(authAnalysis, authPlan);
  assert.equal(authAnalysis.decision, "BLOCKED");
  assert.equal(authAnalysis.confirmedAffectedServices.length, 3);
  assert.equal(authAssertions.raw.failed, 6);
  assert.equal(authAssertions.expandShim.passed, 6);
  assert.equal(authAssertions.signEligible, true);
  assert.ok(authAnalysis.graph.edges.some((e) => e.property === "legacy_refresh_token" && e.confidence === "confirmed"));

  const whSnap = loadWorkspaceSnapshot(path.join(FIXTURES, "webhook"));
  const whAnalysis = analyzeWorkspace(whSnap);
  const whPlan = buildExpandContractPlan(whAnalysis);
  const whAssertions = runCompatibilityAssertions(whAnalysis, whPlan);
  assert.equal(whAnalysis.decision, "BLOCKED");
  assert.equal(whAnalysis.confirmedAffectedServices.length, 3);
  assert.equal(whAssertions.raw.failed, 4);
  assert.equal(whAssertions.expandShim.passed, 4);
  assert.equal(whAssertions.signEligible, true);
  assert.ok(whAnalysis.graph.edges.some((e) => e.property === "payload_version" && e.confidence === "confirmed"));
});

test("P0-R2-02 & P0-04: Required-to-optional response field, zero-check repo root, additive SQL, removed endpoint, removed schema, SET NOT NULL, and unmapped integer NEVER become signEligible", () => {
  // 1. Required-to-optional response property (P0-R2-02): Python p["code"] fails missing-property witness!
  const optResSnap = buildSnapshotFromFiles({
    "baseline/schema.sql": "CREATE TABLE public.codes (id UUID PRIMARY KEY, code VARCHAR(16) NOT NULL);",
    "candidate/migrations/001.sql": "-- api-only optional relaxation",
    "baseline/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: {
        "/v1/codes": {
          get: {
            responses: {
              200: {
                content: {
                  "application/json": {
                    schema: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      },
    }),
    "candidate/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: {
        "/v1/codes": {
          get: {
            responses: {
              200: {
                content: {
                  "application/json": {
                    schema: { type: "object", required: [], properties: { code: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      },
    }),
    "services/py-reader/read.py": 'import requests\ndef go():\n    p = requests.get("/v1/codes").json()\n    return p["code"]\n',
  });
  const optAn = analyzeWorkspace(optResSnap);
  const optPlan = buildExpandContractPlan(optAn);
  const optAs = runCompatibilityAssertions(optAn, optPlan);
  assert.equal(optAn.decision, "BLOCKED");
  assert.equal(optAs.raw.failed, 1);
  assert.equal(optAs.expandShim.failed, 1);
  assert.equal(optAs.signEligible, false);

  // 2. Scanning repo root lacking baseline/candidate -> INCOMPLETE, signEligible=false
  const rootSnap = loadWorkspaceSnapshot(REPO_ROOT);
  const rootAn = analyzeWorkspace(rootSnap);
  const rootAs = runCompatibilityAssertions(rootAn, buildExpandContractPlan(rootAn));
  assert.equal(rootAn.decision, "INCOMPLETE");
  assert.equal(rootAs.signEligible, false);

  // 3. Pure additive nullable SQL change (P1-R2-07) -> NO_CHANGE, signEligible=false (not READY_FOR_APPROVAL with 0/0!)
  const addSqlSnap = buildSnapshotFromFiles({
    "baseline/schema.sql": "CREATE TABLE public.items (id UUID PRIMARY KEY);",
    "candidate/migrations/001.sql": "ALTER TABLE public.items ADD COLUMN notes TEXT;",
  });
  const addAn = analyzeWorkspace(addSqlSnap);
  const addAs = runCompatibilityAssertions(addAn, buildExpandContractPlan(addAn));
  assert.equal(addAn.decision, "NO_CHANGE");
  assert.equal(addAs.signEligible, false);

  // 4. Removed endpoint with active consumer -> BLOCKED, signEligible=false
  const delEpSnap = buildSnapshotFromFiles({
    "baseline/schema.sql": "CREATE TABLE public.items (id UUID PRIMARY KEY);",
    "candidate/migrations/001.sql": "-- no sql change",
    "baseline/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/v1/items": { get: { responses: { 200: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } } } } } },
    }),
    "candidate/openapi.json": JSON.stringify({ openapi: "3.0.4", paths: {} }),
    "services/web/items.ts": 'export async function load() { const r = await fetch("/v1/items"); return r.json(); }',
  });
  const delEpAn = analyzeWorkspace(delEpSnap);
  const delEpAs = runCompatibilityAssertions(delEpAn, buildExpandContractPlan(delEpAn));
  assert.equal(delEpAs.signEligible, false);
  assert.ok(delEpAs.expandShim.failed >= 1);

  // 5. Removed 2xx response schema -> BLOCKED, signEligible=false
  const delResSnap = buildSnapshotFromFiles({
    "baseline/schema.sql": "CREATE TABLE public.items (id UUID PRIMARY KEY);",
    "candidate/migrations/001.sql": "-- no sql",
    "baseline/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/v1/items": { get: { responses: { 200: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } } } } } },
    }),
    "candidate/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/v1/items": { get: { responses: { 204: { description: "No content" } } } } },
    }),
    "services/web/items.ts": 'export async function load() { const r = await fetch("/v1/items"); return r.json(); }',
  });
  const delResAn = analyzeWorkspace(delResSnap);
  assert.equal(runCompatibilityAssertions(delResAn, buildExpandContractPlan(delResAn)).signEligible, false);

  // 6. SQL SET NOT NULL -> unshimmable, signEligible=false
  const setNnSnap = buildSnapshotFromFiles({
    "baseline/schema.sql": "CREATE TABLE public.users (id UUID PRIMARY KEY, phone VARCHAR(32));",
    "candidate/migrations/001.sql": "ALTER TABLE public.users ALTER COLUMN phone SET NOT NULL;",
  });
  const setNnAn = analyzeWorkspace(setNnSnap);
  const setNnPlan = buildExpandContractPlan(setNnAn);
  assert.equal(runCompatibilityAssertions(setNnAn, setNnPlan).signEligible, false);
  assert.ok(setNnPlan.phases[0].sql.some((l) => l.includes("NOT VALID")));

  // 7. New required integer request field without nullable Expand column -> signEligible=false
  const intReqSnap = buildSnapshotFromFiles({
    "baseline/schema.sql": "CREATE TABLE public.orders (id UUID PRIMARY KEY);",
    "candidate/migrations/001.sql": "-- api-only breaking change",
    "baseline/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/v1/orders": { post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } } }, responses: { 200: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } } } } } },
    }),
    "candidate/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/v1/orders": { post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["id", "quantity"], properties: { id: { type: "string" }, quantity: { type: "integer" } } } } } }, responses: { 200: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } } } } } },
    }),
    "services/web/orders.ts": 'export async function create() { const r = await fetch("/v1/orders", { method: "POST", body: JSON.stringify({ id: "1" }) }); return r.json(); }',
  });
  const intAn = analyzeWorkspace(intReqSnap);
  const intAs = runCompatibilityAssertions(intAn, buildExpandContractPlan(intAn));
  assert.equal(intAs.signEligible, false);
  assert.equal(intAs.expandShim.failed, 1);
});

test("P1-R2-02 & P1-R2-03: PostgreSQL TIMESTAMP(3) WITH TIME ZONE, schema-qualified/quoted types, NUMERIC(p,s), and rollback ownership collision guard", () => {
  const t = (s) => parseSqlType(tokenizeSql(s), 0);
  assert.equal(compareSqlTypes(t("NUMERIC(10, 2)"), t("NUMERIC(10, 4)")).status, "breaking");
  assert.equal(compareSqlTypes(t("NUMERIC(10, 4)"), t("NUMERIC(10, 2)")).status, "breaking");
  assert.equal(compareSqlTypes(t("NUMERIC(10, 2)"), t("NUMERIC(12, 2)")).status, "widened_lock_risk");

  assert.equal(t("TIMESTAMP(3) WITH TIME ZONE").raw, "timestamp(3) with time zone");
  assert.equal(t("TIMESTAMP(3) WITH TIME ZONE").base, "timestamptz");
  assert.equal(t('billing."CurrencyCode"').raw, 'billing."CurrencyCode"');

  const snap = buildSnapshotFromFiles({
    "baseline/schema.sql": `
      /* outer /* nested comment */ still comment */
      CREATE TABLE public."MixedTable" (
        "ExactUuid" UUID NOT NULL,
        "EventTs" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
        "Currency" billing."CurrencyCode" NOT NULL,
        "ExistingCol" TEXT NOT NULL
      );
    `,
    "candidate/migrations/001.sql": `
      ALTER TABLE public."MixedTable" RENAME COLUMN "ExactUuid" TO "NewUuid";
      ALTER TABLE public."MixedTable" RENAME COLUMN "EventTs" TO "EventTsV2";
      ALTER TABLE public."MixedTable" RENAME COLUMN "Currency" TO "ExistingCol";
      DO $$ BEGIN EXECUTE 'ALTER TABLE public."MixedTable" DROP COLUMN x'; END $$;
    `,
  });
  const analysis = analyzeWorkspace(snap);
  const plan = buildExpandContractPlan(analysis);
  assert.ok(plan.phases[0].sql.some((l) => l.includes('ADD COLUMN "NewUuid" uuid;')));
  assert.ok(plan.phases[0].sql.some((l) => l.includes('ADD COLUMN "EventTsV2" timestamp(3) with time zone;')));
  // Collision with pre-existing "ExistingCol" MUST be marked unshimmable and NEVER generate DROP COLUMN rollback!
  assert.ok(plan.unshimmableChanges.some((u) => /ExistingCol.*already exists/i.test(u.reason)));
  assert.equal(plan.phases[0].rollbackSql.some((l) => l.includes("ExistingCol")), false);
  assert.equal(analysis.coverageGaps.some((g) => g.layer === "sql" && /Dynamic SQL|DO block/i.test(g.reason)), true);
});

test("P1-R2-01 & P1-R2-04: Nested OpenAPI type diffs, Python keyword-arg dynamic URLs, and strict serializer line validation (0, negative, fractional, comment-only)", () => {
  const yamlWithAnchor = "openapi: 3.0.4\ndefaults: &def\n  type: string\npaths: {}\n";
  assert.equal(parseYamlSubset(yamlWithAnchor, "candidate/openapi.yaml", "sha256:00").doc, null);

  // Nested property string -> integer change MUST be detected (NEVER NO_CHANGE!)
  const baseNested = JSON.stringify({
    openapi: "3.0.4",
    paths: {
      "/items": {
        get: {
          responses: {
            200: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      meta: { type: "object", properties: { version: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  const candNested = JSON.stringify({
    openapi: "3.0.4",
    paths: {
      "/items": {
        get: {
          responses: {
            200: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      meta: { type: "object", properties: { version: { type: "integer" } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  const nestedDiff = diffOpenApi(
    parseOpenApiDocument("baseline/openapi.json", baseNested, "sha256:aa"),
    parseOpenApiDocument("candidate/openapi.json", candNested, "sha256:bb"),
  );
  assert.ok(
    nestedDiff.changes.some((c) => c.kind === "OPENAPI_RESPONSE_TYPE_CHANGED" && c.property === "meta.version"),
    "Nested string->integer change MUST be detected!",
  );

  // Serializer line validation matrix: 0, -1, 2.5 (fractional), 999, comment-only -> ALL 'declared', NEVER crash or 'confirmed'!
  // Plus Python keyword-arg dynamic URL `requests.get(url=target_url)` -> coverageGap!
  const snap = buildSnapshotFromFiles({
    "driftgate.config.json": JSON.stringify({
      serializerBindings: [
        { table: "orders", column: "c0", schema: "Order", property: "c0", sourceFile: "services/api/serializer.ts", line: 0 },
        { table: "orders", column: "cneg", schema: "Order", property: "cneg", sourceFile: "services/api/serializer.ts", line: -2 },
        { table: "orders", column: "cfrac", schema: "Order", property: "cfrac", sourceFile: "services/api/serializer.ts", line: 2.5 },
        { table: "orders", column: "coob", schema: "Order", property: "coob", sourceFile: "services/api/serializer.ts", line: 999 },
        { table: "orders", column: "ccomment", schema: "Order", property: "ccomment", sourceFile: "services/api/serializer.ts", line: 1 },
      ],
    }),
    "baseline/schema.sql":
      "CREATE TABLE public.orders (id UUID PRIMARY KEY, c0 TEXT, cneg TEXT, cfrac TEXT, coob TEXT, ccomment TEXT);",
    "candidate/migrations/001.sql":
      "ALTER TABLE public.orders DROP COLUMN c0, DROP COLUMN cneg, DROP COLUMN cfrac, DROP COLUMN coob, DROP COLUMN ccomment;",
    "baseline/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/orders": { get: { responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } } } } },
      components: {
        schemas: {
          Order: {
            type: "object",
            properties: {
              c0: { type: "string" },
              cneg: { type: "string" },
              cfrac: { type: "string" },
              coob: { type: "string" },
              ccomment: { type: "string" },
            },
          },
        },
      },
    }),
    "candidate/openapi.json": JSON.stringify({
      openapi: "3.0.4",
      paths: { "/orders": { get: { responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } } } } },
      components: { schemas: { Order: { type: "object", properties: {} } } },
    }),
    "services/api/serializer.ts": "// ccomment: row.ccomment (comment only)\nexport const s = 1;\n",
    "services/py-dyn/worker.py": "import requests\ndef go(target_url):\n    return requests.get(url=target_url).json()\n",
  });

  const analysis = analyzeWorkspace(snap);
  for (const col of ["c0", "cneg", "cfrac", "coob", "ccomment"]) {
    const edge = analysis.graph.edges.find((e) => e.property === col);
    assert.equal(edge?.confidence, "declared", `Invalid/comment binding '${col}' MUST downgrade to 'declared'`);
  }
  assert.equal(
    analysis.coverageGaps.some((g) => g.layer === "consumer" && /Dynamic Python HTTP URL/.test(g.reason)),
    true,
  );
});
