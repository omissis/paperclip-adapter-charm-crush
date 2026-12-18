import type {
  AdapterConfigSchema,
  AdapterExecutionContext,
  AdapterModel,
  ServerAdapterModule,
} from "@paperclipai/adapter-utils";
import {
  DEFAULT_CRUSH_MODEL,
  agentConfigurationDoc,
  models,
  type,
} from "../index.js";
import { createCrushExecutor } from "./execute.js";
import { detectCrushModel, listCrushModels, refreshCrushModels } from "./models.js";
import { listCrushSkills, syncCrushSkills } from "./skills.js";
import { testEnvironment } from "./test.js";

const execute = createCrushExecutor();

export function createServerAdapter(): ServerAdapterModule {
  return {
    type,
    execute,
    testEnvironment,
    models,
    agentConfigurationDoc,
    listSkills: listCrushSkills,
    syncSkills: syncCrushSkills,
    requiresMaterializedRuntimeSkills: true,
    listModels: listCrushModels,
    refreshModels: refreshCrushModels,
    detectModel: detectCrushModel,
    runtimeToolDelivery: "environment",
    supportsInstructionsBundle: true,
    instructionsPathKey: "instructionsFilePath",
    supportsLocalAgentJwt: true,
    getConfigSchema(): AdapterConfigSchema {
      return {
        fields: [
          {
            key: "model",
            label: "Model",
            type: "combobox",
            default: DEFAULT_CRUSH_MODEL,
            options: (models as AdapterModel[]).map((model) => ({
              label: model.label,
              value: model.id,
            })),
            hint: "Model id in provider/model form as listed by `crush models`. Empty = crush's configured default model.",
            group: "Agent",
          },
          {
            key: "crushCliPath",
            label: "crush binary path",
            type: "text",
            hint: "Absolute path to the crush binary. Falls back to PAPERCLIP_CRUSH_CLI_PATH, then crush on PATH.",
            group: "Runtime",
          },
          {
            key: "crushHome",
            label: "crush state home override",
            type: "text",
            hint: "Optional absolute directory for this agent's crush data (-D data directory). Defaults to a per-agent directory under the Paperclip instance root.",
            group: "Runtime",
          },
          {
            key: "crushFreshSession",
            label: "Start a fresh session",
            type: "toggle",
            default: false,
            hint: "Skip the stored resume id and start a new crush session on the next run.",
            group: "Runtime",
          },
          {
            key: "cwd",
            label: "Working directory",
            type: "text",
            hint: "Default absolute working directory fallback when the run has no workspace.",
            group: "Agent",
          },
          {
            key: "timeoutSec",
            label: "Run timeout (seconds)",
            type: "number",
            hint: "0 = no timeout. SIGTERM to the crush process group, SIGKILL after the grace period.",
            group: "Runtime",
          },
          {
            key: "graceSec",
            label: "Stop grace period (seconds)",
            type: "number",
            default: 5,
            hint: "Seconds between SIGTERM and SIGKILL when a run is stopped or times out.",
            group: "Runtime",
          },
          {
            key: "env",
            label: "Environment variables",
            type: "textarea",
            hint: "KEY=VALUE lines. Put the provider API key for this agent's model here (a Paperclip secret reference is supported).",
            group: "Runtime",
          },
        ],
      };
    },
  };
}

export { execute };
export { testEnvironment };
