import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { AuditLedger } from "./core/ledger.mjs";
import { createDriftGateTools, createRuntimeState } from "./tools.mjs";
import { createBeforeToolCallHandler, createAfterToolCallHandler } from "./hooks.mjs";

export default definePluginEntry({
  id: "driftgate",
  name: "DriftGate",
  description:
    "Cross-layer SQL and OpenAPI contract blast-radius analysis, Expand-Contract planning, and pre-execution release policy gates.",
  register(api) {
    const pluginConfig =
      api?.pluginConfig && typeof api.pluginConfig === "object"
        ? api.pluginConfig
        : {};
    const ledger = new AuditLedger({
      filePath: pluginConfig.ledgerPath || null,
    });
    const runtimeState = createRuntimeState(pluginConfig, ledger);

    const tools = createDriftGateTools(runtimeState);
    for (const tool of tools) {
      api.registerTool(tool);
    }

    api.on("before_tool_call", createBeforeToolCallHandler(runtimeState), {
      matcher: ["exec", "apply_patch"],
      priority: 90,
      registrationId: "driftgate-policy-gate",
    });

    api.on("after_tool_call", createAfterToolCallHandler(runtimeState), {
      matcher: ["exec", "apply_patch"],
      priority: 0,
      registrationId: "driftgate-execution-observer",
    });
  },
});
