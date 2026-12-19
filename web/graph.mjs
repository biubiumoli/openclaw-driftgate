/**
 * Stable-coordinate interactive SVG dependency topology (desktop)
 * and responsive vertical dependency chain (narrow viewports <= 640px).
 * Zero geographic maps (RSI-015) and zero layout jumping across Raw vs Expand+Shim toggles.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

export function computeGraphLayout(graph, width = 820, height = 430) {
  const sqlNodes = graph.nodes.filter((n) => n.layer === "sql");
  const epNodes = graph.nodes.filter((n) => n.layer === "endpoint");
  const svcNodes = graph.nodes.filter((n) => n.layer === "service");

  const nodeW = 222;
  const nodeH = 66;
  const colX = {
    sql: 18,
    endpoint: Math.round((width - nodeW) / 2),
    service: width - nodeW - 18,
  };

  const placeColumn = (list, x) => {
    const count = Math.max(list.length, 1);
    const usableH = height - 62;
    const step = usableH / count;
    return list.map((n, idx) => {
      const cy = 46 + step * idx + step / 2;
      const y = Math.round(cy - nodeH / 2);
      return {
        ...n,
        x,
        y,
        w: nodeW,
        h: nodeH,
        cx: x + nodeW / 2,
        cy: y + nodeH / 2,
      };
    });
  };

  const placed = [
    ...placeColumn(sqlNodes, colX.sql),
    ...placeColumn(epNodes, colX.endpoint),
    ...placeColumn(svcNodes, colX.service),
  ];
  const byId = new Map(placed.map((p) => [p.id, p]));
  return { placed, byId, width, height };
}

function getConnectedIds(selectedId, edges) {
  if (!selectedId) return new Set();
  const connected = new Set([selectedId]);
  for (let pass = 0; pass < 2; pass += 1) {
    for (const e of edges) {
      if (connected.has(e.from)) connected.add(e.to);
      if (connected.has(e.to)) connected.add(e.from);
    }
  }
  return connected;
}

export function findNearestNodeAtPoint(placedNodes, px, py) {
  let best = null;
  let bestDist = Infinity;
  for (const n of placedNodes) {
    const inside = px >= n.x && px <= n.x + n.w && py >= n.y && py <= n.y + n.h;
    const dist = Math.hypot(px - n.cx, py - n.cy);
    if (inside && dist < bestDist) {
      best = n;
      bestDist = dist;
    }
  }
  return best;
}

export function renderTopology(container, { analysis, assertions, viewMode, selectedNodeId, onSelect }) {
  container.innerHTML = "";
  const graph = analysis.graph;
  const isShim = viewMode === "expand_shim";

  const suite = isShim ? assertions.expandShim : assertions.raw;
  const serviceStatus = new Map();
  for (const svc of analysis.confirmedAffectedServices.concat(analysis.inferredAffectedServices)) {
    const rows = suite.results.filter((r) => r.service === svc);
    const failed = rows.filter((r) => !r.passed).length;
    serviceStatus.set(`service:${svc}`, {
      total: rows.length,
      failed,
      passed: rows.length - failed,
      ok: failed === 0,
    });
  }

  // Desktop SVG Topology
  const svgWrap = document.createElement("div");
  svgWrap.className = "topology-svg-wrap";

  const maxRows = Math.max(
    graph.nodes.filter((n) => n.layer === "sql").length,
    graph.nodes.filter((n) => n.layer === "endpoint").length,
    graph.nodes.filter((n) => n.layer === "service").length,
    3,
  );
  const svgH = Math.max(380, maxRows * 90 + 62);
  const layout = computeGraphLayout(graph, 820, svgH);
  const connected = getConnectedIds(selectedNodeId, graph.edges);

  const svg = el("svg", {
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    class: "topology-svg",
    role: "img",
    "aria-label": "SQL to OpenAPI to downstream service blast-radius dependency graph",
  });

  // Column Headers
  const headers = [
    { x: 18, label: "DATABASE MIGRATION" },
    { x: Math.round((layout.width - 222) / 2), label: "OPENAPI CONTRACT" },
    { x: layout.width - 222 - 18, label: "DOWNSTREAM SERVICES" },
  ];
  for (const h of headers) {
    svg.appendChild(el("text", { x: h.x, y: 24, class: "graph-col-title" }, h.label));
  }

  // Edges
  for (const edge of graph.edges) {
    const src = layout.byId.get(edge.from);
    const dst = layout.byId.get(edge.to);
    if (!src || !dst) continue;
    const x1 = src.x + src.w;
    const y1 = src.cy;
    const x2 = dst.x;
    const y2 = dst.cy;
    const dx = Math.max(34, (x2 - x1) * 0.45);
    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    const isHighlighted = connected.size === 0 || (connected.has(edge.from) && connected.has(edge.to));
    const isSafe =
      isShim &&
      ((dst.layer === "service" && serviceStatus.get(dst.id)?.ok) ||
        (dst.layer === "endpoint" && assertions.expandShim.allPassed));
    const cls = [
      "graph-edge",
      isSafe ? "edge-safe" : "edge-breaking",
      edge.confidence === "inferred" ? "edge-inferred" : "edge-confirmed",
      isHighlighted ? "edge-active" : "edge-dim",
    ].join(" ");
    svg.appendChild(el("path", { d, class: cls }));
  }

  // Nodes (2-row layout: Row 1 = left metadata + right pill, Row 2 = full-width crisp identifier -> ZERO overlap!)
  for (const node of layout.placed) {
    const isSelected = node.id === selectedNodeId;
    const isHighlighted = connected.size === 0 || connected.has(node.id);
    const svcStat = serviceStatus.get(node.id);
    let tone = "node-breaking";
    let statusPill = "BREAKING";
    let kicker = "";

    if (node.layer === "service" && svcStat) {
      tone = svcStat.ok ? "node-safe" : "node-breaking";
      statusPill = svcStat.ok ? `${svcStat.passed}/${svcStat.total} PASS` : `${svcStat.failed} FAIL`;
      kicker = `${node.impacts?.[0]?.language || "service"} · L${node.evidence?.line || 1}`;
    } else if (node.layer === "endpoint") {
      tone = isShim ? "node-shimmed" : "node-breaking";
      statusPill = isShim ? "SHIMMED" : `${node.changes?.length || 1} DRIFT`;
      kicker = node.sublabel || "OpenAPI";
    } else if (node.layer === "sql") {
      tone = isShim ? "node-expand" : "node-breaking";
      statusPill = isShim ? "EXPAND" : node.reversibility === "RESTORE_REQUIRED" ? "DROP" : "DDL";
      kicker = node.sublabel || "migration";
    }

    const g = el("g", {
      class: `graph-node ${tone} ${isSelected ? "is-selected" : ""} ${isHighlighted ? "" : "is-dim"}`,
      tabindex: "0",
      role: "button",
      "data-node-id": node.id,
      "aria-pressed": isSelected ? "true" : "false",
      "aria-label": `${node.label} — ${statusPill}`,
    });

    g.appendChild(
      el("rect", {
        x: node.x,
        y: node.y,
        width: node.w,
        height: node.h,
        rx: 8,
        class: "graph-node-rect",
      }),
    );

    // Row 1 Right: status pill
    const pillW = Math.max(48, statusPill.length * 6.2 + 14);
    g.appendChild(
      el("rect", {
        x: node.x + node.w - pillW - 10,
        y: node.y + 9,
        width: pillW,
        height: 17,
        rx: 4,
        class: "graph-node-pill",
      }),
    );
    g.appendChild(
      el(
        "text",
        {
          x: node.x + node.w - pillW / 2 - 10,
          y: node.y + 20.5,
          "text-anchor": "middle",
          class: "graph-node-pill-text",
        },
        statusPill,
      ),
    );

    // Row 1 Left: muted kicker (trimmed strictly to avoid pill)
    const maxKickerChars = Math.max(10, Math.floor((node.w - pillW - 28) / 6.1));
    const shortKicker = kicker.length > maxKickerChars ? `${kicker.slice(0, maxKickerChars - 1)}…` : kicker;
    g.appendChild(
      el("text", { x: node.x + 12, y: node.y + 21, class: "graph-node-sub" }, shortKicker),
    );

    // Row 2 Full Width: bold monospace identifier (up to 27 chars comfortably inside 222px box!)
    const shortLabel = node.label.length > 26 ? `${node.label.slice(0, 25)}…` : node.label;
    g.appendChild(
      el("text", { x: node.x + 12, y: node.y + 48, class: "graph-node-title" }, shortLabel),
    );

    g.addEventListener("click", () => onSelect(node.id));
    g.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        onSelect(node.id);
      }
    });
    svg.appendChild(g);
  }

  svgWrap.appendChild(svg);
  container.appendChild(svgWrap);

  // Mobile / Narrow Viewport Vertical Dependency Chain (RSI-012: 280/320/375px positive hit targets)
  const mobileWrap = document.createElement("div");
  mobileWrap.className = "topology-mobile";

  const sections = [
    { key: "sql", title: "1. Database Migration" },
    { key: "endpoint", title: "2. OpenAPI Contract" },
    { key: "service", title: "3. Affected Services" },
  ];

  for (const sec of sections) {
    const items = graph.nodes.filter((n) => n.layer === sec.key);
    if (items.length === 0) continue;
    const group = document.createElement("div");
    group.className = "mobile-chain-group";
    const heading = document.createElement("div");
    heading.className = "mobile-chain-heading";
    heading.textContent = sec.title;
    group.appendChild(heading);

    for (const node of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      const svcStat = serviceStatus.get(node.id);
      const isOk = node.layer === "service" ? Boolean(svcStat?.ok) : isShim;
      btn.className = `mobile-node-btn ${isOk ? "is-safe" : "is-breaking"} ${node.id === selectedNodeId ? "is-selected" : ""}`;
      btn.dataset.nodeId = node.id;
      btn.setAttribute("aria-pressed", node.id === selectedNodeId ? "true" : "false");

      const left = document.createElement("span");
      left.className = "mobile-node-label";
      left.textContent = node.label;

      const badge = document.createElement("span");
      badge.className = "mobile-node-badge";
      badge.textContent =
        node.layer === "service" && svcStat
          ? svcStat.ok
            ? `${svcStat.passed}/${svcStat.total} PASS`
            : `${svcStat.failed} FAIL`
          : isShim
            ? "SHIM"
            : "BREAK";

      btn.append(left, badge);
      btn.addEventListener("click", () => onSelect(node.id));
      group.appendChild(btn);
    }
    mobileWrap.appendChild(group);
  }

  container.appendChild(mobileWrap);
  return layout;
}
