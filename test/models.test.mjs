import assert from "node:assert/strict";
import { test } from "node:test";

const executeMod = await import("../dist/server/execute.js");
const modelsMod = await import("../dist/server/models.js");
const uiParser = await import("../dist/ui-parser.js");
const fs = await import("node:fs/promises");
const os = await import("node:os");
const path = await import("node:path");
const { DatabaseSync } = await import("node:sqlite");
const { spawnSync } = await import("node:child_process");
const pkg = await import("../dist/index.js");

test("readCrushRunSummary extracts usage and model from a crush.db", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "crush-db-"));
  const db = new DatabaseSync(path.join(home, "crush.db"));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT,
    message_count INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER, cost REAL,
    updated_at INTEGER, created_at INTEGER, summary_message_id TEXT, todos TEXT);
    CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT, parts TEXT, model TEXT,
    created_at INTEGER, updated_at INTEGER, finished_at INTEGER, provider TEXT);`);
  db.prepare(
    "INSERT INTO sessions (id, prompt_tokens, completion_tokens, cost) VALUES (?, ?, ?, ?)",
  ).run("uuid-1", 40925, 231, 0.3687);
  db.prepare(
    "INSERT INTO messages (id, session_id, role, model, provider, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("m1", "uuid-1", "assistant", "claude-sonnet-4-5", "anthropic", 1);
  db.close();

  const summary = executeMod.readCrushRunSummary(home, "uuid-1");
  assert.deepEqual(summary, {
    promptTokens: 40925,
    completionTokens: 231,
    costUsd: 0.3687,
    model: "claude-sonnet-4-5",
    provider: "anthropic",
  });

  assert.equal(executeMod.readCrushRunSummary(home, "missing-uuid"), null);
});

test("readCrushRunSummary returns null for a missing or unreadable db", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "crush-empty-"));
  assert.equal(executeMod.readCrushRunSummary(home, "uuid-1"), null);
});

test("model discovery falls back to the static list when crush is unavailable", async () => {
  modelsMod.clearModelDiscoveryCacheForTests();
  const list = await modelsMod.loadCrushModelsForTests({ command: "/definitely/missing/crush" });
  assert.deepEqual(list, pkg.models);
});

test("model output parsing dedupes and labels static entries", () => {
  const parsed = modelsMod.parseCrushModelsOutput(
    "test/model-a\nnoise\ntest/model-a\n anthropic/claude-sonnet-4-6 \n",
  );
  assert.deepEqual(parsed.map((model) => model.id), ["test/model-a", "anthropic/claude-sonnet-4-6"]);
  assert.ok(parsed[1].label.startsWith("Claude Sonnet 4.6"));
});

test("model-discovery cache is keyed by command", async () => {
  modelsMod.clearModelDiscoveryCacheForTests();
  const fixtureDir = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
  const catalogA = path.join(fixtureDir, "mock-catalog-a.mjs");
  const catalogB = path.join(fixtureDir, "mock-catalog-b.mjs");
  await fs.chmod(catalogA, 0o755);
  await fs.chmod(catalogB, 0o755);

  const firstA = await modelsMod.loadCrushModelsForTests({ command: catalogA });
  const secondA = await modelsMod.loadCrushModelsForTests({ command: catalogA });
  const firstB = await modelsMod.loadCrushModelsForTests({ command: catalogB });
  assert.ok(firstA.some((model) => model.id === "test/model-a"));
  assert.ok(secondA.some((model) => model.id === "test/model-a"));
  assert.ok(firstB.some((model) => model.id === "test/model-b"));
});

test("curated static model ids exist in the live catalog", (t) => {
  const result = spawnSync("crush", ["models"], { encoding: "utf8", maxBuffer: 8_000_000 });
  if (result.error || result.status !== 0) {
    t.skip("crush CLI is unavailable");
    return;
  }
  const ids = new Set(modelsMod.parseCrushModelsOutput(result.stdout).map((model) => model.id));
  const missing = pkg.models.filter((model) => !ids.has(model.id)).map((model) => model.id);
  assert.deepEqual(missing, []);
});

test("detectModel reads the latest model from the default project database", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "crush-detect-"));
  await fs.mkdir(path.join(workspace, ".crush"));
  const db = new DatabaseSync(path.join(workspace, ".crush", "crush.db"));
  db.exec("CREATE TABLE messages (session_id TEXT, role TEXT, model TEXT, provider TEXT, created_at INTEGER)");
  db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)").run("s1", "assistant", "model-a", "provider-a", 1);
  db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)").run("s1", "assistant", "model-b", "provider-b", 2);
  db.close();

  const previousCwd = process.cwd();
  try {
    process.chdir(workspace);
    assert.deepEqual(await modelsMod.detectCrushModel(), {
      model: "model-b",
      provider: "provider-b",
      source: path.join(workspace, ".crush", "crush.db"),
    });
  } finally {
    process.chdir(previousCwd);
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("ui-parser maps plain text and paperclip notes", () => {
  const entries = uiParser.parseStdoutLine("Hello, I fixed the bug.", "2026-01-01T00:00:00Z");
  assert.deepEqual(entries, [
    { kind: "assistant", ts: "2026-01-01T00:00:00Z", text: "Hello, I fixed the bug." },
  ]);

  const note = uiParser.parseStdoutLine("[paperclip] Repaired crush skill \"go\"", "2026-01-01T00:00:01Z");
  assert.equal(note.length, 1);
  assert.equal(note[0].kind, "system");

  assert.deepEqual(uiParser.parseStdoutLine("", "2026-01-01T00:00:02Z"), []);
  assert.deepEqual(uiParser.parseStdoutLine("   ", "2026-01-01T00:00:03Z"), []);
});

test("ui-parser module is dependency-free", async () => {
  const source = await fs.readFile(
    path.join(path.dirname(new URL(import.meta.url).pathname), "..", "dist", "ui-parser.js"),
    "utf8",
  );
  assert.ok(!/^\s*import\s/m.test(source), "ui-parser must not contain import statements");
  assert.ok(!/require\(/.test(source), "ui-parser must not use require()");
});
