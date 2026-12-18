#!/usr/bin/env node
// Mock crush binary for executor integration tests.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const scenario = process.env.MOCK_CRUSH_SCENARIO ?? "";

if (args[0] === "--version") {
  console.log(scenario === "old-version" ? "crush version v0.90.0" : "crush version v1.1.0");
  process.exit(0);
}

function dataHome() {
  const dIndex = args.indexOf("-D");
  return dIndex >= 0 ? args[dIndex + 1] : ".";
}

function logArgs() {
  const logFile = process.env.MOCK_CRUSH_ARGS_LOG;
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, JSON.stringify(args) + "\n");
}

if (args[0] === "session") {
  if (scenario === "sleep-session-list") {
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  if (scenario === "fail-session-list") {
    console.error("session list unavailable");
    process.exit(1);
  }
  const home = dataHome();
  let rows = [];
  try {
    const db = new DatabaseSync(path.join(home, "crush.db"), { readOnly: true });
    rows = db
      .prepare("SELECT id, uuid FROM sessions")
      .all()
      .map((row) => ({
        id: row.id,
        uuid: row.uuid,
        title: "Mock session",
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      }));
    db.close();
  } catch {
    rows = [];
  }
  console.log(JSON.stringify(rows));
  process.exit(0);
}

logArgs();

function runPrompt(argv) {
  let index = 1;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === "-q" || arg === "-v" || arg === "-d") {
      index += 1;
    } else if (arg === "-c" || arg === "-D" || arg === "-m" || arg === "-s") {
      index += 2;
    } else {
      return arg;
    }
  }
  return "";
}

let prompt = runPrompt(args);
if (args[0] === "run" && !prompt) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) prompt += chunk;
}

const home = dataHome();
const sIndex = args.indexOf("-s");
const resumeId = sIndex >= 0 ? args[sIndex + 1] : null;

if (scenario === "fail-on-resume" && resumeId) {
  console.error("ERROR\n\nSession not found.");
  process.exit(1);
}
if (scenario === "fail-generic") {
  console.error("provider overloaded");
  process.exit(1);
}
if (scenario === "auth-error") {
  console.error("No provider(s) configured");
  process.exit(1);
}
if (scenario === "sleep") {
  setInterval(() => {}, 60_000);
}

const sessionId = resumeId ? resumeId : `mock-${process.pid}`;
const db = new DatabaseSync(path.join(home, "crush.db"));
db.exec(
  "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, uuid TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cost REAL);" +
    "CREATE TABLE IF NOT EXISTS messages (id TEXT, session_id TEXT, role TEXT, model TEXT, provider TEXT, created_at INTEGER);",
);
db.prepare("INSERT OR REPLACE INTO sessions (id, uuid, prompt_tokens, completion_tokens, cost) VALUES (?, ?, ?, ?, ?)").run(
  sessionId,
  sessionId,
  100,
  20,
  0.01,
);
db.prepare("INSERT INTO messages (id, session_id, role, model, provider, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
  "m1",
  sessionId,
  "assistant",
  "mock-model",
  "mock-provider",
  1,
);
db.close();

if (scenario === "echo-args") {
  console.log(`PROMPT: ${prompt.trim().slice(0, 40)}`);
  console.log(`ARGS: ${args.join(" ")}`);
} else if (scenario === "multiline") {
  console.log("ANSWER_LINE_ONE\n\nANSWER_LINE_TWO\n");
} else {
  console.log("MOCK ANSWER");
}
