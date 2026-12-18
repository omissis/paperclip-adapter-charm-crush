import fs from "node:fs/promises";
import path from "node:path";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import { ADAPTER_AUTH_MISSING_CHECK_CODE } from "@paperclipai/shared";
import {
  ensureAdapterExecutionTargetCommandResolvable,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import { asString, parseObject } from "@paperclipai/adapter-utils/server-utils";
import {
  CRUSH_CLI_ENV_VAR,
  MIN_CRUSH_VERSION,
  crushVersionMeetsMinimum,
  ensureCrushHomeDir,
  resolveCrushCommand,
  resolveCrushHome,
} from "./config.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function hasPathSeparator(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function firstShellToken(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("'") || trimmed.startsWith("\"")) return null;
  return trimmed.split(/\s+/, 1)[0] ?? null;
}

function resolveConfigPath(config: Record<string, unknown>): string {
  const envConfig = parseObject(config.env);
  const configured = asString(envConfig.PATH, "").trim();
  return configured.length > 0 ? configured : process.env.PATH ?? "";
}

async function probeVersion(
  ctx: AdapterEnvironmentTestContext,
  command: string,
): Promise<{ version: string | null; detail?: string }> {
  const target = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: undefined,
  });
  const token = firstShellToken(command);
  if (!token) return { version: null, detail: "Empty command." };
  try {
    const result = await runAdapterExecutionTargetProcess("adapter-env-test", target, token, ["--version"], {
      cwd: resolveAdapterExecutionTargetCwd(target, asString(ctx.config.cwd, ""), process.cwd()),
      env: process.env as Record<string, string>,
      timeoutSec: 15,
      graceSec: 2,
      onLog: async () => {},
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const match = output.match(/v?(\d+\.\d+\.\d+)/);
    if (result.exitCode === 0 && match) {
      return { version: match[1] };
    }
    return {
      version: null,
      detail: `Exit code ${result.exitCode ?? "unknown"}: ${output.trim().slice(0, 300)}`,
    };
  } catch (err) {
    return { version: null, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function resolveProviderEnvKeys(config: Record<string, unknown>): {
  agent: string[];
  server: string[];
} {
  const agent: string[] = [];
  for (const key of Object.keys(parseObject(config.env))) {
    if (key.endsWith("_API_KEY") || key === "API_KEY") agent.push(key);
  }
  const server = Object.keys(process.env).filter((key) => key.endsWith("_API_KEY"));
  return { agent: agent.sort(), server: server.sort() };
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";
  const envLabel = ctx.environmentName ? ` (${ctx.environmentName})` : "";

  checks.push({
    code: "charm_crush_lane_selected",
    level: "info",
    message: `Execution lane: headless crush run (one process per run; sessions resume via -s; permissions auto-approved by run)${envLabel}.`,
  });

  // Agent binary resolvable.
  const resolved = resolveCrushCommand(config);
  const installHint = `Install the crush CLI (brew install charmbracelet/tap/crush, npm i -g @charmland/crush, winget install charmbracelet.crush, or go install github.com/charmbracelet/crush@latest) and set crushCliPath in the agent config or ${CRUSH_CLI_ENV_VAR} in the server environment.`;
  const token = firstShellToken(resolved.command);
  let commandResolvable = true;
  if (token) {
    const executionTarget = readAdapterExecutionTarget({
      executionTarget: ctx.executionTarget,
      legacyRemoteExecution: undefined,
    });
    if (executionTarget?.kind === "remote") {
      try {
        await ensureAdapterExecutionTargetCommandResolvable(
          token,
          executionTarget,
          resolveAdapterExecutionTargetCwd(executionTarget, asString(ctx.config.cwd, ""), process.cwd()),
          process.env,
        );
      } catch {
        commandResolvable = false;
      }
    } else if (path.isAbsolute(token) || hasPathSeparator(token)) {
      try {
        await fs.access(token, fs.constants.X_OK);
      } catch {
        commandResolvable = false;
      }
    } else {
      const found = await findOnPath(token, resolveConfigPath(config));
      commandResolvable = found !== null;
    }
  }
  checks.push({
    code: commandResolvable ? "charm_crush_binary_resolvable" : "charm_crush_binary_missing",
    level: commandResolvable ? "info" : "error",
    message: commandResolvable
      ? `crush command is available: ${resolved.command} (source: ${resolved.source})`
      : `crush command is not available: ${resolved.command} (source: ${resolved.source})`,
    hint: commandResolvable ? undefined : installHint,
  });

  // Version probe with the headless-run minimum.
  if (commandResolvable && !targetIsRemote) {
    const version = await probeVersion(ctx, resolved.command);
    const meets = version.version ? crushVersionMeetsMinimum(version.version) : false;
    if (version.version && meets) {
      checks.push({
        code: "charm_crush_binary_version",
        level: "info",
        message: `crush version reported: ${version.version} (minimum for headless runs: ${MIN_CRUSH_VERSION}).`,
      });
    } else if (version.version) {
      checks.push({
        code: "charm_crush_binary_version_too_old",
        level: "warn",
        message: `crush version reported: ${version.version}, but headless runs need >= ${MIN_CRUSH_VERSION} (older versions hang sub-agents on permission prompts).`,
        hint: `Upgrade crush (brew upgrade crush / npm i -g @charmland/crush / go install github.com/charmbracelet/crush@latest).`,
      });
    } else {
      checks.push({
        code: "charm_crush_binary_version_failed",
        level: "warn",
        message: "crush did not report a version with --version.",
        detail: version.detail ?? undefined,
        hint: "Verify the command is the real crush CLI (not a wrapper script).",
      });
    }
  }

  // State home resolvable and writable.
  const crushHome = resolveCrushHome(config, ctx.companyId, "env-test");
  try {
    await ensureCrushHomeDir(crushHome);
    const probeFile = path.join(crushHome, ".paperclip-write-probe");
    await fs.writeFile(probeFile, "ok", "utf8");
    await fs.rm(probeFile, { force: true });
    checks.push({
      code: "charm_crush_home_writable",
      level: "info",
      message: `crush state home is writable: ${crushHome}`,
    });
  } catch (err) {
    checks.push({
      code: "charm_crush_home_not_writable",
      level: "error",
      message: `crush state home is not writable: ${crushHome}`,
      detail: err instanceof Error ? err.message : String(err),
      hint: "Set crushHome in the agent config to a writable absolute directory, or fix permissions on the default per-agent directory.",
    });
  }

  // Credential presence (never the value). Crush runs on whatever provider
  // credentials its environment carries, so this checks for any API-key-shaped
  // variable rather than one vendor's key.
  const providerEnvKeys = resolveProviderEnvKeys(config);
  if (providerEnvKeys.agent.length > 0) {
    checks.push({
      code: "charm_crush_provider_env_present",
      level: "info",
      message: `Provider credential env keys present in the agent config: ${providerEnvKeys.agent.join(", ")}.`,
    });
  } else if (providerEnvKeys.server.length > 0) {
    checks.push({
      code: "charm_crush_provider_env_host_only",
      level: "warn",
      message: "Provider credentials exist on the host process, but none are declared in this agent's adapter env.",
      hint: "Verify the host credentials are appropriate for this agent's selected model; add a separate key in the agent env for per-agent isolation.",
    });
  } else {
    checks.push({
      code: ADAPTER_AUTH_MISSING_CHECK_CODE,
      level: "error",
      message: "No provider API key found for this agent.",
      hint: "Add the provider API key (e.g. ANTHROPIC_API_KEY) to the agent's adapter env (a Paperclip secret reference is supported), or authenticate crush on the host (crush login).",
    });
  }

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}

async function findOnPath(binName: string, pathValue: string): Promise<string | null> {
  for (const segment of pathValue.split(path.delimiter)) {
    if (!segment) continue;
    const candidate = path.join(segment, binName);
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}
