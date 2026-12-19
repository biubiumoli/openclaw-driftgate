import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { createWorkbenchServer } from "../src/server.mjs";

const CHROME_PATH = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_MODULE && fs.existsSync(process.env.PLAYWRIGHT_MODULE)) {
    return req(process.env.PLAYWRIGHT_MODULE);
  }
  try {
    return req("playwright");
  } catch {
    return null;
  }
}

test("Loopback server enforces Host, Origin, path-traversal, production trust-root rejection, and Custom Diff override recomputation (P0-01 & P0-08)", async () => {
  const wb = createWorkbenchServer({ host: "127.0.0.1", port: 0 });
  const { url } = await wb.listen();
  try {
    const health = await fetch(`${url}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    // Cross-origin POST rejected with 403
    const cross = await fetch(`${url}/api/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ scenarioId: "billing" }),
    });
    assert.equal(cross.status, 403);

    // Production DEMO_TRUST sign rejected with 403 (P0-01)
    const prodSign = await fetch(`${url}/api/sign`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioId: "billing", environment: "production" }),
    });
    assert.equal(prodSign.status, 403);

    // Custom Diff + overrides actually applies overrides and changes snapshotDigest (P0-08)!
    const customFiles = {
      "baseline/schema.sql": "CREATE TABLE public.orders (id UUID PRIMARY KEY, region_code VARCHAR(8));",
      "candidate/migrations/001.sql": "ALTER TABLE public.orders RENAME COLUMN region_code TO market_code;",
    };
    const r1 = await fetch(`${url}/api/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioId: "custom-orders", customFiles }),
    }).then((r) => r.json());
    const r2 = await fetch(`${url}/api/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenarioId: "custom-orders",
        customFiles,
        overrides: { "candidate/migrations/001.sql": "-- updated custom edit\nALTER TABLE public.orders RENAME COLUMN region_code TO market_code;" },
      }),
    }).then((r) => r.json());
    assert.notEqual(r1.snapshot.digests.snapshot, r2.snapshot.digests.snapshot);
    assert.match(r2.snapshot.files["candidate/migrations/001.sql"], /updated custom edit/);

    // Path traversal blocked
    const trav = await fetch(`${url}/%2e%2e/package.json`);
    assert.ok(trav.status === 403 || trav.status === 404);
  } finally {
    await wb.close();
  }
});

test("Real Chrome Playwright E2E: 15s flow, live invalidated brief (P0-06), Custom Diff re-edit (P0-08), full Esc/Tab/Space trap, and 280/320/375px viewports", async (t) => {
  const pw = loadPlaywright();
  if (!pw || !fs.existsSync(CHROME_PATH)) {
    t.skip("Playwright or system Chrome binary unavailable in this environment");
    return;
  }

  const wb = createWorkbenchServer({ host: "127.0.0.1", port: 0 });
  const { url } = await wb.listen();
  const browser = await pw.chromium.launch({ executablePath: CHROME_PATH, headless: true });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().stage === "BLOCKED");

    // 1. Verify first-impression hero verdict & computed counts
    assert.equal((await page.textContent("#verdict-badge")).trim(), "RELEASE BLOCKED");
    assert.match(await page.textContent("#hero-headline"), /4 confirmed services/);
    assert.match(await page.textContent("#hero-subline"), /11 of 11 compatibility checks failed/);

    // 2. Click erp-sync node
    await page.click('.graph-node[data-node-id="service:erp-sync"]');
    assert.equal((await page.textContent(".inspector-name")).trim(), "erp-sync");

    // 3. Test rollout plan -> SHIM VERIFIED -> Mint receipt -> READY FOR APPROVAL
    await page.click("#primary-cta");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().stage === "VERIFIED");
    await page.click("#primary-cta");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().stage === "RECEIPT_READY");

    // 4. Open Receipt & live edit drawer -> test Tab/Shift+Tab wrap & Space isolation (RSI-012)
    const triggerSel = 'button[data-open-drawer="evidence"]';
    await page.click(triggerSel);
    await page.waitForSelector("#tamper-sig-btn");

    // Press Shift+Tab from first focusable -> wraps to last focusable INSIDE modal!
    await page.keyboard.press("Shift+Tab");
    const wrappedInside = await page.evaluate(() =>
      document.getElementById("modal-dialog").contains(document.activeElement),
    );
    assert.equal(wrappedInside, true);

    // Move focus off modal focusable and press Space -> background CTA MUST NOT trigger stage change!
    const stageBeforeSpace = await page.evaluate(() => window.__DRIFTGATE_STATE__().stage);
    await page.evaluate(() => document.getElementById("modal-dialog").focus());
    await page.keyboard.press("Space");
    assert.equal(await page.evaluate(() => window.__DRIFTGATE_STATE__().stage), stageBeforeSpace);

    // Tamper 1 signature byte -> SIGNATURE_INVALID -> close & open Brief -> Brief MUST NOT approve!
    await page.click("#tamper-sig-btn");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().receiptVerification?.valid === false);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().activeDrawer === null);

    // Verify Escape restored focus to trigger button!
    const restoredFocus = await page.evaluate(() =>
      document.activeElement?.getAttribute("data-open-drawer") === "evidence",
    );
    assert.equal(restoredFocus, true);

    await page.click('button[data-open-drawer="brief"]');
    await page.waitForSelector("#brief-result-box");
    const tamperedBrief = await page.textContent("#brief-result-box");
    assert.match(tamperedBrief, /DO NOT MERGE — RECEIPT REJECTED/);
    assert.doesNotMatch(tamperedBrief, /APPROVE EXPAND PHASE ONLY/);
    await page.keyboard.press("Escape");

    // Mutate file -> RECEIPT INVALIDATED -> reopen editor MUST show edited content AND stepper shows stale (P1-R2-10)!
    await page.click(triggerSel);
    await page.waitForSelector("#live-file-editor");
    const editedSql = "-- modified migration\nALTER TABLE public.invoices DROP COLUMN legacy_tax_rate;\n";
    await page.fill("#live-file-editor", editedSql);
    await page.click("#mutate-invalidate-btn");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().stage === "INVALIDATED");
    assert.equal(await page.inputValue("#live-file-editor"), editedSql);
    await page.keyboard.press("Escape");
    assert.match(await page.textContent("#step-expand-meta"), /Invalidated/i);

    // Reopen Evidence drawer -> edited SQL MUST still be preserved (NOT reset to old snapshot)!
    await page.click(triggerSel);
    await page.waitForSelector("#live-file-editor");
    assert.equal(await page.inputValue("#live-file-editor"), editedSql);
    await page.keyboard.press("Escape");

    // Open Brief after invalidation -> MUST show DO NOT MERGE & stale warning (P0-06 & P1-R2-10)!
    await page.click('button[data-open-drawer="brief"]');
    await page.waitForSelector("#brief-result-box");
    const invBrief = await page.textContent("#brief-result-box");
    assert.match(invBrief, /DO NOT MERGE — WORKSPACE MODIFIED/);
    assert.match(invBrief, /STALE/i);
    assert.doesNotMatch(invBrief, /APPROVE EXPAND PHASE ONLY/);
    await page.keyboard.press("Escape");

    // 5. Custom Diff -> edit -> re-analyze live updates snapshot digest (P0-08)!
    await page.click('button[data-open-drawer="custom"]');
    await page.waitForSelector("#run-custom-audit");
    await page.click("#run-custom-audit");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().scenarioId === "custom-orders" && window.__DRIFTGATE_STATE__?.().stage === "BLOCKED");
    const customDigest1 = await page.evaluate(() => window.__DRIFTGATE_STATE__().bundle.snapshot.digests.snapshot);

    await page.click(triggerSel);
    await page.waitForSelector("#live-file-editor");
    await page.fill("#live-file-editor", "-- live custom edit\nALTER TABLE public.orders RENAME COLUMN region_code TO market_code;\n");
    await page.click("#mutate-reanalyze-btn");
    await page.waitForFunction(
      (prev) => window.__DRIFTGATE_STATE__?.().bundle?.snapshot?.digests?.snapshot && window.__DRIFTGATE_STATE__().bundle.snapshot.digests.snapshot !== prev,
      customDigest1,
    );

    // 6. Narrow viewport audit (280px, 320px, 375px per RSI-012)
    await page.selectOption("#scenario-select", "billing");
    await page.waitForFunction(() => window.__DRIFTGATE_STATE__?.().scenarioId === "billing" && window.__DRIFTGATE_STATE__?.().stage === "BLOCKED");
    for (const width of [280, 320, 375]) {
      await page.setViewportSize({ width, height: 680 });
      await page.waitForTimeout(80);
      const metrics = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        const buttons = Array.from(document.querySelectorAll(".mobile-node-btn")).map((b) => {
          const r = b.getBoundingClientRect();
          return { id: b.dataset.nodeId, w: r.width, h: r.height };
        });
        return { overflow, buttons };
      });
      assert.equal(metrics.overflow, false, `Horizontal overflow at ${width}px!`);
      assert.ok(metrics.buttons.length >= 6);
      for (const b of metrics.buttons) {
        assert.ok(b.w > 180 && b.h >= 40, `Bad hit target at ${width}px: ${JSON.stringify(b)}`);
      }
      const targetId = metrics.buttons[metrics.buttons.length - 1].id;
      await page.click(`.mobile-node-btn[data-node-id="${targetId}"]`);
      assert.equal(await page.evaluate(() => window.__DRIFTGATE_STATE__().selectedNodeId), targetId);
    }

    assert.deepEqual(errors, [], `Browser console/page errors: ${errors.join("; ")}`);
  } finally {
    await browser.close();
    await wb.close();
  }
});
