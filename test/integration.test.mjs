import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const { createCrushExecutor } = await import("../dist/server/execute.js");
const configMod = await import("../dist/server/config.js");

const fixturesDir = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const mockCrush = path.join(fixturesDir, "mock-crush.mjs");

async function makeContext(overrides = {}) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "crush-ws-"));
  const companyId = `co-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const agentId = `agent-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const base = {
    runId: "run-test",
    agent: { id: agentId, companyId, name: "Crushy", adapterType: "charm_crush", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      crushCliPath: mockCrush,
      cwd: workspace,
    },
    context: {},
    signal: undefined,
    onLog: async () => {},
    onMeta: async () => {},
    onDispatch: () => {},
    onSpawn: async () => {},
  };
  const ctx = { ...base, ...overrides };
  ctx.config = { ...base.config, ...(overrides.config ?? {}) };
  return { ctx, workspace };
}

function chmodX(p) {
  return fs.chmod(p, 0o755);
}

test("executor happy path: runs, extracts answer, session and usage", async () => {
  await chmodX(mockCrush);
  const { ctx, workspace } = await makeContext();
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.summary, "MOCK ANSWER");
  assert.ok(result.sessionId, "session id should be discovered");
  assert.equal(result.model, "mock-model");
  assert.equal(result.provider, "mock-provider");
  assert.equal(result.billingType, "api");
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20 });
  assert.equal(result.usageBasis, "per_run");
  assert.equal(result.costUsd, 0.01);
  assert.equal(result.costStatus, "reported");

  // Session id persisted for the next run's resume.
  const crushHome = configMod.resolveCrushHome(ctx.config, ctx.agent.companyId, ctx.agent.id);
  const state = await configMod.readCrushSessionState(crushHome);
  assert.equal(state.sessionId, result.sessionId);

  await fs.rm(workspace, { recursive: true, force: true });
});

test("executor resume passes -s with the stored session id", async () => {
  await chmodX(mockCrush);
  const argsLog = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "crush-log-")), "args.log");
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_ARGS_LOG: argsLog } },
  });

  // First run stores the session.
  const first = await createCrushExecutor()(ctx);
  assert.equal(first.exitCode, 0);
  // Second run should resume it.
  const second = await createCrushExecutor()(ctx);
  assert.equal(second.exitCode, 0);
  assert.equal(second.sessionId, first.sessionId);

  const lines = (await fs.readFile(argsLog, "utf8")).trim().split("\n");
  const runArgs = lines.map((line) => JSON.parse(line)).filter((args) => args[0] === "run");
  assert.equal(runArgs.length, 2);
  assert.ok(!runArgs[0].includes("-s"), "first run must be fresh");
  const sIndex = runArgs[1].indexOf("-s");
  assert.ok(sIndex >= 0, "second run must pass -s");
  assert.equal(runArgs[1][sIndex + 1], first.sessionId);

  await fs.rm(workspace, { recursive: true, force: true });
});

test("executor falls back to a fresh session when the resume fails", async () => {
  await chmodX(mockCrush);
  const argsLog = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "crush-log-")), "args.log");
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_ARGS_LOG: argsLog, MOCK_CRUSH_SCENARIO: "fail-on-resume" } },
  });

  // Prime a stored session with a successful (no-scenario) run.
  delete process.env.MOCK_CRUSH_SCENARIO;
  const primingCtx = {
    ...ctx,
    config: { ...ctx.config, env: { MOCK_CRUSH_ARGS_LOG: argsLog } },
  };
  const primed = await createCrushExecutor()(primingCtx);
  assert.equal(primed.exitCode, 0);

  // Now make resumes fail: the stale resume must fall back to a fresh run.
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 0, "the fresh-session retry must succeed");

  const lines = (await fs.readFile(argsLog, "utf8")).trim().split("\n");
  const runArgs = lines.map((line) => JSON.parse(line)).filter((args) => args[0] === "run");
  assert.equal(runArgs.length, 3, "one priming run, one failed resume attempt, one fresh retry");
  const resumeCalls = runArgs.filter((args) => args.includes("-s"));
  assert.equal(resumeCalls.length, 1, "only the failed attempt resumed");
  const failedCall = runArgs.find((args) => args.includes("-s"));
  assert.equal(failedCall?.[failedCall.indexOf("-s") + 1], primed.sessionId, "the failed attempt resumed the stored session");

  await fs.rm(workspace, { recursive: true, force: true });
});

test("executor surfaces timeouts and kills the process group", async () => {
  await chmodX(mockCrush);
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_SCENARIO: "sleep" }, timeoutSec: 1, graceSec: 1 },
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.timedOut, true);
  assert.ok(result.errorMessage?.includes("timed out"));
  assert.ok(result.exitCode !== 0 || result.killed === true || result.signal !== null);

  await fs.rm(workspace, { recursive: true, force: true });
});

test("executor passes model and prompt through and never yolo flags", async () => {
  await chmodX(mockCrush);
  const logs = [];
  const { ctx, workspace } = await makeContext({
    config: { model: "anthropic/claude-sonnet-4-6", env: { MOCK_CRUSH_SCENARIO: "echo-args" } },
    context: {},
  });
  const ctxWithLogs = {
    ...ctx,
    onLog: async (stream, chunk) => {
      logs.push(`${stream}:${chunk}`);
    },
  };
  const result = await createCrushExecutor()(ctxWithLogs);
  assert.equal(result.exitCode, 0);
  // The prompt travels as the trailing run argument; the echo contains the
  // full args (including the multi-line prompt), so inspect the logged stdout.
  const stdout = logs.filter((line) => line.startsWith("stdout:")).join("");
  assert.ok(stdout.includes("PROMPT:"), "prompt must be delivered to the run");
  assert.ok(stdout.includes("ARGS: run -q"), "run args must be visible in the transcript");
  assert.ok(stdout.includes("-m anthropic/claude-sonnet-4-6"), "model override must be passed");
  assert.ok(!stdout.includes("--yolo"));
  assert.ok(!stdout.includes(" -y "));
  assert.ok(result.summary, "a summary line must be extracted");

  await fs.rm(workspace, { recursive: true, force: true });
});

test("spawn failure produces an actionable error", async () => {
  const { ctx, workspace } = await makeContext({
    config: { crushCliPath: "/definitely/missing/crush" },
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, null);
  assert.equal(result.errorCode, "crush_cli_spawn");
  assert.ok(result.errorMessage?.includes("Failed to start crush run"));
  assert.ok(result.errorMeta?.spawnError);

  await fs.rm(workspace, { recursive: true, force: true });
});

test("already-cancelled runs never spawn or retry", async () => {
  let spawns = 0;
  const controller = new AbortController();
  controller.abort();
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_SCENARIO: "sleep" } },
    signal: controller.signal,
    onSpawn: async () => {
      spawns += 1;
    },
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.errorCode, "crush_cancelled");
  assert.equal(result.exitCode, null);
  assert.equal(spawns, 0);

  await fs.rm(workspace, { recursive: true, force: true });
});

test("non-stale resume failures do not trigger a fresh-session retry", async () => {
  await chmodX(mockCrush);
  const argsLog = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "crush-log-")), "args.log");
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_ARGS_LOG: argsLog, MOCK_CRUSH_SCENARIO: "fail-generic" } },
  });
  const primed = await createCrushExecutor()({
    ...ctx,
    config: { ...ctx.config, env: { MOCK_CRUSH_ARGS_LOG: argsLog } },
  });
  assert.equal(primed.exitCode, 0);

  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 1);
  assert.equal(result.errorCode, "crush_cli_exit");
  const lines = (await fs.readFile(argsLog, "utf8")).trim().split("\n");
  const runs = lines.map((line) => JSON.parse(line)).filter((args) => args[0] === "run");
  assert.equal(runs.length, 2, "one priming run and one failed resume, without a retry");

  await fs.rm(workspace, { recursive: true, force: true });
});

test("authentication failures are classified as configuration errors", async () => {
  await chmodX(mockCrush);
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_SCENARIO: "auth-error" } },
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 1);
  assert.equal(result.errorCode, "crush_auth_missing");
  assert.equal(result.errorFamily, "configuration");

  await fs.rm(workspace, { recursive: true, force: true });
});

test("summary preserves the complete multi-line response", async () => {
  await chmodX(mockCrush);
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_SCENARIO: "multiline" } },
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary, "ANSWER_LINE_ONE\n\nANSWER_LINE_TWO");

  await fs.rm(workspace, { recursive: true, force: true });
});

test("oversized prompts use file redirection and sanitized filenames", async () => {
  await chmodX(mockCrush);
  const metas = [];
  const { ctx, workspace } = await makeContext({
    runId: "../unsafe/run",
    config: { promptTemplate: "X".repeat(100_001) },
    onMeta: async (meta) => metas.push(meta),
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary, "MOCK ANSWER");
  assert.equal(metas[0].command, "sh");
  assert.deepEqual(metas[0].commandNotes, [
    "prompt delivered via a redirected prompt file",
    `crush command: ${mockCrush}`,
  ]);
  assert.ok(metas[0].commandArgs[1].includes("crush-prompt-___unsafe_run"));
  assert.ok(!metas[0].commandArgs[1].includes("crush-prompt-../unsafe"));

  await fs.rm(workspace, { recursive: true, force: true });
});

test("failed session discovery preserves the successful run", async () => {
  await chmodX(mockCrush);
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_SCENARIO: "fail-session-list" } },
  });
  const result = await createCrushExecutor()(ctx);
  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, null);
  assert.equal(result.usage, undefined);

  await fs.rm(workspace, { recursive: true, force: true });
});

test("timeouts during a resumed run never retry", async () => {
  await chmodX(mockCrush);
  const argsLog = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "crush-log-")), "args.log");
  const { ctx, workspace } = await makeContext({
    config: { env: { MOCK_CRUSH_ARGS_LOG: argsLog } },
  });
  const primed = await createCrushExecutor()(ctx);
  assert.equal(primed.exitCode, 0);

  const result = await createCrushExecutor()({
    ...ctx,
    config: { ...ctx.config, timeoutSec: 1, graceSec: 1, env: { MOCK_CRUSH_ARGS_LOG: argsLog, MOCK_CRUSH_SCENARIO: "sleep" } },
  });
  assert.equal(result.timedOut, true);
  const lines = (await fs.readFile(argsLog, "utf8")).trim().split("\n");
  const runs = lines.map((line) => JSON.parse(line)).filter((args) => args[0] === "run");
  assert.equal(runs.length, 2, "one priming run and one timed-out resume, without a retry");

  await fs.rm(workspace, { recursive: true, force: true });
});

test("session-list discovery is bounded", async () => {  await chmodX(mockCrush);
  const executeMod = await import("../dist/server/execute.js");
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "crush-ws-"));
  await assert.rejects(
    executeMod.listCrushSessions(
      mockCrush,
      workspace,
      workspace,
      { ...process.env, MOCK_CRUSH_SCENARIO: "sleep-session-list" },
      50,
    ),
    /session list exited with code/,
  );
  await fs.rm(workspace, { recursive: true, force: true });
});
