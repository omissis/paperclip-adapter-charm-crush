import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  AdapterInvocationMeta,
} from "@paperclipai/adapter-utils";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  asString,
  joinPromptSections,
  parseObject,
  renderTemplate,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "@paperclipai/adapter-utils/server-utils";
import { ensureCrushSkillsLinked } from "./skills.js";
import {
  ensureCrushHomeDir,
  readCrushSessionState,
  resolveCrushCommand,
  resolveCrushHome,
  resolveRunCwd,
  writeCrushSessionState,
} from "./config.js";

// ---------------------------------------------------------------------------
// Argument builder
// ---------------------------------------------------------------------------

export interface CrushRunArgsInput {
  /** Run working directory (passed with -c). */
  cwd: string;
  /** Per-agent state home used as crush's data directory (-D). */
  crushHome: string;
  /** Model override in provider/model form, or empty for crush's default. */
  model: string;
  /** Crush session id to resume, or null for a fresh session. */
  resumeSessionId: string | null;
  /** The rendered run prompt (trailing positional argument). */
  prompt: string;
}

/**
 * Above this size a prompt travels via a file and shell redirection instead
 * of argv: a single argv entry is capped well below ARG_MAX on Linux
 * (MAX_ARG_STRLEN, typically 128 KiB) and E2BIG would kill the run.
 */
export const PROMPT_ARGV_LIMIT = 100_000;

export function isAuthMissingCrushError(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return AUTH_MISSING_MARKERS.some((marker) => normalized.includes(marker));
}

export function isStaleSessionCrushError(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return [
    "session not found",
    "session does not exist",
    "no such session",
    "unknown session",
    "invalid session",
  ].some((marker) => normalized.includes(marker));
}

/**
 * Build the `crush run` argument vector. The prompt is the trailing
 * positional argument, -q keeps only the final answer on stdout, -D points
 * crush's data directory at the agent's own state home, and permissions are
 * auto-approved by `run` itself (never pass -y/--yolo/--sysadmin).
 */
export function buildCrushRunArgs(input: CrushRunArgsInput): string[] {
  const args = [
    "run",
    "-q",
    "-c",
    input.cwd,
    "-D",
    input.crushHome,
  ];
  if (input.model) {
    args.push("-m", input.model);
  }
  if (input.resumeSessionId) {
    args.push("-s", input.resumeSessionId);
  }
  args.push(input.prompt);
  return args;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell command for the oversized-prompt path: the prompt file is fed to
 * crush with `<` redirection, avoiding argv size limits.
 */
export function buildCrushRunShellCommand(
  input: CrushRunArgsInput & { command: string; promptFilePath: string },
): string {
  const parts = [
    shellQuote(input.command),
    "run",
    "-q",
    "-c",
    shellQuote(input.cwd),
    "-D",
    shellQuote(input.crushHome),
  ];
  if (input.model) {
    parts.push("-m", shellQuote(input.model));
  }
  if (input.resumeSessionId) {
    parts.push("-s", shellQuote(input.resumeSessionId));
  }
  parts.push("<", shellQuote(input.promptFilePath));
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

export interface CrushPromptInput {
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  agent: { id: string; companyId: string; name?: unknown };
  runId: string;
  resumedSession: boolean;
  instructions: string | null;
}

/**
 * Assemble the run prompt the same way the other CLI lanes do: template
 * (config override or Paperclip default), wake sections, communication
 * guidance on fresh sessions, and the agent instructions bundle. On a
 * resumed session with a wake payload the template is skipped (wake delta).
 */
export function buildCrushPrompt(input: CrushPromptInput): string {
  const { config, context, agent, runId, resumedSession, instructions } = input;
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
    resumedSession,
    includeCommunicationGuidance: false,
  });
  const shouldUseResumeDeltaPrompt = resumedSession && wakePrompt.length > 0;
  return joinPromptSections([
    instructions,
    shouldUseResumeDeltaPrompt ? "" : renderTemplate(promptTemplate, templateData),
    shouldUseResumeDeltaPrompt
      ? ""
      : selectInitialCommunicationGuidance(context, { resumedSession }),
    wakePrompt,
    taskContextNote,
  ]);
}

// ---------------------------------------------------------------------------
// Post-run bookkeeping (session discovery + usage from crush.db)
// ---------------------------------------------------------------------------

export interface CrushSessionRow {
  /** Short session id as accepted by `-s` (from `session list --json`). */
  sessionId: string;
  uuid: string;
}

export interface CrushRunSummary {
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
  model: string | null;
  provider: string | null;
}

function firstJsonArray(raw: string): Array<Record<string, unknown>> {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

/**
 * Read the latest session of the agent's data directory via
 * `crush session list --json`. The list is scoped with -D so it only sees
 * this agent's sessions.
 */
export function pickLatestSessionRow(
  listOutput: string,
): CrushSessionRow | null {
  const rows = firstJsonArray(listOutput);
  let best: { sessionId: string; uuid: string; modified: string } | null = null;
  for (const row of rows) {
    const sessionId = typeof row.id === "string" ? row.id : "";
    const uuid = typeof row.uuid === "string" ? row.uuid : "";
    const modified = typeof row.modified === "string" ? row.modified : "";
    if (!sessionId || !uuid) continue;
    if (!best || modified > best.modified) {
      best = { sessionId, uuid, modified };
    }
  }
  if (!best) return null;
  return { sessionId: best.sessionId, uuid: best.uuid };
}

/**
 * Read usage and the last assistant model/provider for one session from the
 * agent's own crush.db. Best-effort: an unreadable or differently-shaped
 * database (version-dependent layout) yields null instead of failing the run.
 */
export function readCrushRunSummary(
  crushHome: string,
  sessionUuid: string,
): CrushRunSummary | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path.join(crushHome, "crush.db"), { readOnly: true });
  } catch {
    return null;
  }
  try {
    const row = db
      .prepare(
        "SELECT prompt_tokens, completion_tokens, cost FROM sessions WHERE id = ?",
      )
      .get(sessionUuid) as
      | { prompt_tokens: number | null; completion_tokens: number | null; cost: number | null }
      | undefined;
    if (!row) return null;
    const message = db
      .prepare(
        "SELECT model, provider FROM messages WHERE session_id = ? AND role = 'assistant' AND model != '' ORDER BY created_at DESC LIMIT 1",
      )
      .get(sessionUuid) as { model: string | null; provider: string | null } | undefined;
    return {
      promptTokens: typeof row.prompt_tokens === "number" ? row.prompt_tokens : 0,
      completionTokens: typeof row.completion_tokens === "number" ? row.completion_tokens : 0,
      costUsd: typeof row.cost === "number" ? row.cost : null,
      model: message?.model ?? null,
      provider: message?.provider ?? null,
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

const STDERR_TAIL_CHARS = 2000;
const STDOUT_TAIL_CHARS = 8000;

/** stderr markers that mean crush itself is not authenticated/configured. */
const AUTH_MISSING_MARKERS = [
  "no model configured",
  "no provider(s) configured",
  "no authentication information found",
];

interface CrushAttemptOutcome {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  errorMessage: string | null;
  stdoutTail: string;
  stderrTail: string;
  killed: boolean;
  spawnError: string | null;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already gone.
    }
  }
}

async function runCrushAttempt(input: {
  ctx: AdapterExecutionContext;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  timeoutSec: number;
  graceSec: number;
  commandNotes?: string[];
}): Promise<CrushAttemptOutcome> {
  const { ctx, command, args, env, cwd, timeoutSec, graceSec } = input;
  let stdoutTail = "";
  let stderrTail = "";
  let timedOut = false;
  let killed = false;
  let spawnError: string | null = null;

  const promptMetrics: AdapterInvocationMeta = {
    adapterType: "charm_crush",
    command,
    commandArgs: args,
    commandNotes: input.commandNotes ?? ["prompt delivered as the trailing run argument"],
    cwd,
    env,
  };
  await ctx.onMeta?.(promptMetrics);
  await ctx.onDispatch?.();

  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await ctx.onSpawn?.({
    pid: child.pid ?? -1,
    processGroupId: child.pid ?? null,
    startedAt: new Date().toISOString(),
  });

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutTail = (stdoutTail + chunk).slice(-STDOUT_TAIL_CHARS);
    void ctx.onLog("stdout", chunk).catch(() => {});
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    void ctx.onLog("stderr", chunk).catch(() => {});
  });

  let timeoutTimer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  const stop = (): void => {
    if (killed) return;
    killed = true;
    killProcessGroup(child, "SIGTERM");
    graceTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), Math.max(graceSec, 0) * 1000);
  };
  if (timeoutSec > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutSec * 1000);
  }
  const abortListener = (): void => stop();
  ctx.signal?.addEventListener("abort", abortListener, { once: true });

  const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => {
      spawnError = error instanceof Error ? error.message : String(error);
      resolve({ code: null, signal: null });
    });
  });

  if (timeoutTimer) clearTimeout(timeoutTimer);
  if (graceTimer) clearTimeout(graceTimer);
  ctx.signal?.removeEventListener("abort", abortListener);

  const stderrTrimmed = stderrTail.trim();
  const errorMessage =
    timedOut
      ? `crush run timed out after ${timeoutSec}s.`
      : spawnError
        ? `Failed to start crush run: ${spawnError}`
        : exitInfo.code !== 0 && exitInfo.code !== null
          ? stderrTrimmed.slice(-STDERR_TAIL_CHARS) || `crush run exited with code ${exitInfo.code}.`
          : exitInfo.code === null && killed
            ? "crush run was stopped before completion."
            : null;

  return {
    exitCode: exitInfo.code,
    signal: exitInfo.signal ?? (killed ? "SIGTERM" : null),
    timedOut,
    errorMessage,
    stdoutTail,
    stderrTail,
    killed,
    spawnError,
  };
}

/** Quiet-mode stdout is the final assistant answer, which may span multiple lines. */
export function extractRunSummaryText(stdoutTail: string): string | null {
  const summary = stdoutTail.trim();
  return summary.length > 0 ? summary : null;
}

/**
 * Execute one Paperclip run with `crush run`. Per-agent state lives in the
 * agent's own data directory (-D); the resume id is persisted there, and a
 * failed resume falls back to a fresh session once.
 */
export function createCrushExecutor(): (ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult> {
  return async (ctx) => {
    const { config, agent, runId } = ctx;
    const model = asString(config.model, "").trim();
    if (ctx.signal?.aborted) {
      return {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: false,
        errorMessage: "crush run was cancelled before dispatch.",
        errorCode: "crush_cancelled",
        provider: null,
        biller: null,
        billingType: "api",
        model: model || null,
        sessionId: null,
        summary: null,
      };
    }
    await ctx.onCancellationReady?.();
    const { command } = resolveCrushCommand(config);
    const crushHome = resolveCrushHome(config, agent.companyId, agent.id);
    const cwd = resolveRunCwd(config, ctx.context ?? {});
    try {
      await ensureCrushHomeDir(crushHome);
    } catch {
      // The run itself will surface a useful error if the home is unusable.
    }
    await ensureCrushSkillsLinked(config, agent.companyId, agent.id, cwd, ctx.onLog);

    const configuredEnv = parseObject(config.env) as Record<string, string>;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...configuredEnv,
    };

    const timeoutSec = typeof config.timeoutSec === "number" && config.timeoutSec > 0 ? config.timeoutSec : 0;
    const graceSec = typeof config.graceSec === "number" && config.graceSec >= 0 ? config.graceSec : 5;

    let instructions: string | null = null;
    const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
    if (instructionsFilePath.length > 0) {
      try {
        instructions = await fs.readFile(instructionsFilePath, "utf8");
      } catch (err) {
        await ctx.onLog(
          "stdout",
          `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    const storedSessionId =
      config.crushFreshSession === true ? null : (await readCrushSessionState(crushHome)).sessionId;

    const attempt = async (resumeSessionId: string | null): Promise<CrushAttemptOutcome> => {
      const prompt = buildCrushPrompt({
        config,
        context: ctx.context ?? {},
        agent,
        runId,
        resumedSession: resumeSessionId !== null,
        instructions,
      });
      const argsInput = { cwd, crushHome, model, resumeSessionId, prompt };
      if (prompt.length <= PROMPT_ARGV_LIMIT) {
        const args = buildCrushRunArgs(argsInput);
        return runCrushAttempt({ ctx, command, args, env, cwd, timeoutSec, graceSec });
      }
      // Oversized prompt: deliver via a prompt file and shell redirection.
      const safeRunId = runId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const promptFilePath = path.join(os.tmpdir(), `crush-prompt-${safeRunId}-${Date.now()}.md`);
      await fs.writeFile(promptFilePath, prompt, { encoding: "utf8", mode: 0o600 });
      try {
        const shellCommand = buildCrushRunShellCommand({ ...argsInput, command, promptFilePath });
        return await runCrushAttempt({
          ctx,
          command: "sh",
          args: ["-c", shellCommand],
          env,
          cwd,
          timeoutSec,
          graceSec,
          commandNotes: ["prompt delivered via a redirected prompt file", `crush command: ${command}`],
        });
      } finally {
        await fs.rm(promptFilePath, { force: true }).catch(() => {});
      }
    };

    let outcome = await attempt(storedSessionId);
    if (
      storedSessionId !== null &&
      outcome.exitCode !== 0 &&
      !outcome.killed &&
      !outcome.timedOut &&
      isStaleSessionCrushError(outcome.stderrTail) &&
      !ctx.signal?.aborted
    ) {
      await ctx.onLog(
        "stdout",
        `[paperclip] crush run failed while resuming session ${storedSessionId}; retrying with a fresh session.\n`,
      );
      await writeCrushSessionState(crushHome, null);
      outcome = await attempt(null);
    }

    // Discover the run's session and usage from the agent's own data
    // directory. Both lookups are best-effort and must not fail the run.
    let sessionRow: CrushSessionRow | null = null;
    let runSummary: CrushRunSummary | null = null;
    if (outcome.exitCode === 0) {
      try {
        const list = await listCrushSessions(command, cwd, crushHome, env);
        sessionRow = pickLatestSessionRow(list);
        if (sessionRow) runSummary = readCrushRunSummary(crushHome, sessionRow.uuid);
      } catch {
        // Keep the run result even when session discovery fails.
      }
      if (sessionRow) {
        await writeCrushSessionState(crushHome, sessionRow.sessionId);
      }
    }

    const result: AdapterExecutionResult = {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      errorMessage: outcome.errorMessage,
      errorCode: outcome.spawnError
        ? "crush_cli_spawn"
        : outcome.exitCode !== 0 && outcome.exitCode !== null
          ? isAuthMissingCrushError(outcome.stderrTail)
            ? "crush_auth_missing"
            : "crush_cli_exit"
          : null,
      errorFamily: isAuthMissingCrushError(outcome.stderrTail) ? "configuration" : null,
      errorMeta: outcome.spawnError ? { spawnError: outcome.spawnError } : undefined,
      provider: runSummary?.provider ?? null,
      biller: runSummary?.provider ?? null,
      billingType: "api",
      model: runSummary?.model ?? (model || null),
      sessionId: sessionRow?.sessionId ?? null,
      summary: extractRunSummaryText(outcome.stdoutTail),
    };
    if (runSummary && (runSummary.promptTokens > 0 || runSummary.completionTokens > 0)) {
      result.usage = {
        inputTokens: runSummary.promptTokens,
        outputTokens: runSummary.completionTokens,
      };
      result.usageBasis = "per_run";
      result.costUsd = runSummary.costUsd;
      result.costStatus = runSummary.costUsd !== null ? "reported" : "unpriced";
    }
    return result;
  };
}

export async function listCrushSessions(
  command: string,
  cwd: string,
  crushHome: string,
  env: Record<string, string>,
  timeoutMs = 15_000,
): Promise<string> {
  const child = spawn(command, ["session", "list", "--json", "-c", cwd, "-D", crushHome], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    return await new Promise<string>((resolve, reject) => {
      let data = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        data += chunk;
      });
      child.once("close", (code) => {
        if (code === 0) resolve(data);
        else reject(new Error(`crush session list exited with code ${code}`));
      });
      child.once("error", reject);
    });
  } finally {
    clearTimeout(timeout);
  }
}
