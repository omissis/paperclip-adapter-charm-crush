import assert from "node:assert/strict";
import { test } from "node:test";

const executeMod = await import("../dist/server/execute.js");
const configMod = await import("../dist/server/config.js");

test("buildCrushRunArgs fresh session", () => {
  const args = executeMod.buildCrushRunArgs({
    cwd: "/workspace/repo",
    crushHome: "/state/agent1",
    model: "",
    resumeSessionId: null,
    prompt: "do the thing",
  });
  assert.deepEqual(args, ["run", "-q", "-c", "/workspace/repo", "-D", "/state/agent1", "do the thing"]);
});

test("buildCrushRunArgs with model and resume", () => {
  const args = executeMod.buildCrushRunArgs({
    cwd: "/workspace/repo",
    crushHome: "/state/agent1",
    model: "anthropic/claude-sonnet-4-6",
    resumeSessionId: "3088813ff24fbb9c",
    prompt: "do the thing",
  });
  assert.deepEqual(args, [
    "run",
    "-q",
    "-c",
    "/workspace/repo",
    "-D",
    "/state/agent1",
    "-m",
    "anthropic/claude-sonnet-4-6",
    "-s",
    "3088813ff24fbb9c",
    "do the thing",
  ]);
});

test("buildCrushRunArgs never passes yolo flags", () => {
  const args = executeMod.buildCrushRunArgs({
    cwd: "/w",
    crushHome: "/s",
    model: "openai/gpt-5.2",
    resumeSessionId: "abc",
    prompt: "p",
  });
  for (const forbidden of ["-y", "--yolo", "--sysadmin"]) {
    assert.ok(!args.includes(forbidden), `run args must not contain ${forbidden}`);
  }
});

test("buildCrushRunShellCommand quotes and redirects the prompt file", () => {
  const shell = executeMod.buildCrushRunShellCommand({
    command: "/opt/crush bin/crush",
    cwd: "/workspace/repo",
    crushHome: "/state/agent1",
    model: "anthropic/claude-sonnet-4-6",
    resumeSessionId: "abc",
    prompt: "p",
    promptFilePath: "/tmp/prompt dir/p.md",
  });
  assert.ok(shell.includes("'/opt/crush bin/crush' run -q"));
  assert.ok(shell.includes("-m 'anthropic/claude-sonnet-4-6'"));
  assert.ok(shell.includes("-s 'abc'"));
  assert.ok(shell.endsWith("< '/tmp/prompt dir/p.md'"));
});

test("buildCrushPrompt assembles instructions, template and wake sections", () => {
  const prompt = executeMod.buildCrushPrompt({
    config: {},
    context: {},
    agent: { id: "ag1", companyId: "co1", name: "Crushy" },
    runId: "run-1",
    resumedSession: false,
    instructions: "# Agent instructions\nBe brief.",
  });
  assert.ok(prompt.includes("# Agent instructions"));
  assert.ok(prompt.includes("Be brief."));
  assert.ok(prompt.length > 20);
});

test("buildCrushPrompt works on fresh and resumed sessions", () => {
  const fresh = executeMod.buildCrushPrompt({
    config: {},
    context: {},
    agent: { id: "ag1", companyId: "co1" },
    runId: "run-2",
    resumedSession: false,
    instructions: null,
  });
  const resumed = executeMod.buildCrushPrompt({
    config: {},
    context: {},
    agent: { id: "ag1", companyId: "co1" },
    runId: "run-2",
    resumedSession: true,
    instructions: null,
  });
  // Without a server-attested wake payload the resumed session still gets the
  // full template (the wake-delta path only activates on real wake payloads).
  assert.ok(fresh.length > 20);
  assert.ok(resumed.length > 20);
});

test("pickLatestSessionRow picks the most recently modified session", () => {
  const list = JSON.stringify([
    { id: "older1", uuid: "uuid-1", title: "Old", created: "2026-12-18T10:00:00Z", modified: "2026-12-18T10:00:00Z" },
    { id: "newer2", uuid: "uuid-2", title: "New", created: "2026-12-18T11:00:00Z", modified: "2026-12-18T11:00:00Z" },
  ]);
  const row = executeMod.pickLatestSessionRow(list);
  assert.deepEqual(row, { sessionId: "newer2", uuid: "uuid-2" });
});

test("pickLatestSessionRow tolerates prose around the JSON array", () => {
  const list = 'warning spinner noise\n[{"id":"abc","uuid":"u1","modified":"2026-12-18T10:00:00Z"}]\n';
  const row = executeMod.pickLatestSessionRow(list);
  assert.deepEqual(row, { sessionId: "abc", uuid: "u1" });
});

test("pickLatestSessionRow returns null for empty or malformed output", () => {
  assert.equal(executeMod.pickLatestSessionRow(""), null);
  assert.equal(executeMod.pickLatestSessionRow("not json"), null);
  assert.equal(executeMod.pickLatestSessionRow("[]"), null);
  assert.equal(executeMod.pickLatestSessionRow('[{"id":"","uuid":"u1"}]'), null);
});

test("extractRunSummaryText preserves a multi-line final answer", () => {
  assert.equal(executeMod.extractRunSummaryText("OK\n"), "OK");
  assert.equal(executeMod.extractRunSummaryText("\nline1\n\nline2\n\n"), "line1\n\nline2");
  assert.equal(executeMod.extractRunSummaryText(""), null);
});

test("auth and stale-session error classifiers", () => {
  assert.equal(executeMod.isStaleSessionCrushError("Session not found."), true);
  assert.equal(executeMod.isStaleSessionCrushError("unknown session abc"), true);
  assert.equal(executeMod.isStaleSessionCrushError("provider timeout"), false);
  assert.equal(executeMod.isAuthMissingCrushError("No provider(s) configured"), true);
  assert.equal(executeMod.isAuthMissingCrushError("No authentication information found"), true);
  assert.equal(executeMod.isAuthMissingCrushError("connection refused"), false);
});
test("version helpers", () => {
  assert.deepEqual(configMod.parseCrushVersion("crush version v1.1.0"), [1, 1, 0]);
  assert.deepEqual(configMod.parseCrushVersion("v0.101.0"), [0, 101, 0]);
});
