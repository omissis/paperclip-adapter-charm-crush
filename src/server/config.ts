import fs from "node:fs/promises";
import path from "node:path";
import { asString, parseObject, resolvePaperclipInstanceRootForAdapter } from "@paperclipai/adapter-utils/server-utils";

export const CRUSH_CLI_ENV_VAR = "PAPERCLIP_CRUSH_CLI_PATH";

/** Crush versions older than this hang sub-agents on permission prompts in headless runs. */
export const MIN_CRUSH_VERSION = "0.101.0";

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

export type CrushCommandSource = "config" | "env" | "path";

/**
 * Resolve the crush command and where it came from. Order:
 * config.crushCliPath -> env PAPERCLIP_CRUSH_CLI_PATH -> `crush` on PATH.
 */
export function resolveCrushCommand(config: Record<string, unknown>): {
  command: string;
  source: CrushCommandSource;
} {
  const fromConfig = firstNonEmptyString(config.crushCliPath);
  if (fromConfig) return { command: fromConfig, source: "config" };
  const fromEnv = firstNonEmptyString(process.env[CRUSH_CLI_ENV_VAR]);
  if (fromEnv) return { command: fromEnv, source: "env" };
  return { command: "crush", source: "path" };
}

/**
 * Default per-agent state home: a stable directory under the Paperclip
 * instance root, keyed by company id and agent id, so agent state survives
 * server restarts and concurrent agents never share a directory.
 */
export function resolveDefaultCrushHome(companyId: string, agentId: string): string {
  const instanceRoot = resolvePaperclipInstanceRootForAdapter();
  return path.join(instanceRoot, "companies", companyId, "charm-crush", "agents", agentId, "home");
}

export function resolveCrushHome(
  config: Record<string, unknown>,
  companyId: string,
  agentId: string,
): string {
  const configured = firstNonEmptyString(config.crushHome);
  return path.resolve(configured ?? resolveDefaultCrushHome(companyId, agentId));
}

export async function ensureCrushHomeDir(crushHome: string): Promise<void> {
  await fs.mkdir(crushHome, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(crushHome, 0o700);
  } catch {
    // Best effort: some filesystems (e.g. mounted volumes) reject chmod.
  }
}

/** Run working directory: the Paperclip workspace cwd when present, else the configured cwd, else the process cwd. */
export function resolveRunCwd(config: Record<string, unknown>, context: Record<string, unknown>): string {
  const workspace = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspace.cwd, "").trim();
  if (workspaceCwd) return path.resolve(workspaceCwd);
  const configuredCwd = asString(config.cwd, "").trim();
  if (configuredCwd) return path.resolve(configuredCwd);
  return process.cwd();
}

// ---------------------------------------------------------------------------
// Per-agent session state (resume id store)
// ---------------------------------------------------------------------------

const SESSION_STATE_FILE = "paperclip-cli-session.json";

/**
 * The crush session id this agent should resume with `-s`. Stored inside the
 * agent's own state home so isolation matches the run data directory.
 */
export async function readCrushSessionState(
  crushHome: string,
): Promise<{ sessionId: string | null }> {
  try {
    const raw = await fs.readFile(path.join(crushHome, SESSION_STATE_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const sessionId =
      typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>).sessionId === "string"
        ? ((parsed as Record<string, unknown>).sessionId as string)
        : null;
    return { sessionId: sessionId && sessionId.length > 0 ? sessionId : null };
  } catch {
    return { sessionId: null };
  }
}

/** Persist (or, with null, clear) the resume id. */
export async function writeCrushSessionState(
  crushHome: string,
  sessionId: string | null,
): Promise<void> {
  const statePath = path.join(crushHome, SESSION_STATE_FILE);
  if (sessionId === null) {
    await fs.rm(statePath, { force: true });
    return;
  }
  await fs.writeFile(statePath, JSON.stringify({ sessionId }, null, 2), { encoding: "utf8", mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Version floor
// ---------------------------------------------------------------------------

export function parseCrushVersion(version: string): [number, number, number] {
  const match = version.match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function crushVersionMeetsMinimum(version: string, minimum = MIN_CRUSH_VERSION): boolean {
  const [major, minor, patch] = parseCrushVersion(version);
  const [minMajor, minMinor, minPatch] = parseCrushVersion(minimum);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}
