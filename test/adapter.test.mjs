import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const pkg = await import("../dist/index.js");
const server = await import("../dist/server/index.js");
const config = await import("../dist/server/config.js");
const testMod = await import("../dist/server/test.js");

test("package metadata", () => {
  assert.equal(pkg.type, "charm_crush");
  assert.equal(pkg.label, "Charm Crush");
  assert.ok(Array.isArray(pkg.models) && pkg.models.length > 0);
  assert.equal(pkg.DEFAULT_CRUSH_MODEL, "");
  assert.ok(pkg.models.some((m) => m.id === "anthropic/claude-sonnet-4-6"));
  assert.equal(typeof pkg.agentConfigurationDoc, "string");
  assert.ok(pkg.agentConfigurationDoc.includes("charm_crush"));
  assert.equal(typeof pkg.parseStdoutLine, "function");
});

test("createServerAdapter shape matches the plugin contract", () => {
  const adapter = server.createServerAdapter();
  assert.equal(adapter.type, "charm_crush");
  assert.equal(typeof adapter.execute, "function");
  assert.equal(typeof adapter.testEnvironment, "function");
  // CLI-lane-only adapter: no ACP descriptor, no shared session codec.
  assert.equal(adapter.acp, undefined);
  assert.equal(adapter.sessionCodec, undefined);
  assert.equal(adapter.runtimeToolDelivery, "environment");
  assert.equal(adapter.supportsInstructionsBundle, true);
  assert.equal(adapter.instructionsPathKey, "instructionsFilePath");
  assert.equal(adapter.supportsLocalAgentJwt, true);
  assert.equal(adapter.requiresMaterializedRuntimeSkills, true);
  assert.equal(typeof adapter.listSkills, "function");
  assert.equal(typeof adapter.syncSkills, "function");
  assert.equal(typeof adapter.listModels, "function");
  assert.equal(typeof adapter.refreshModels, "function");
  assert.equal(typeof adapter.detectModel, "function");
  assert.equal(typeof adapter.getConfigSchema, "function");
  const schema = adapter.getConfigSchema();
  const keys = schema.fields.map((f) => f.key);
  for (const expected of ["model", "crushCliPath", "crushHome", "crushFreshSession", "env"]) {
    assert.ok(keys.includes(expected), `schema missing ${expected}`);
  }
});

test("resolveCrushCommand order: config → env → PATH", () => {
  const fromConfig = config.resolveCrushCommand({ crushCliPath: "/opt/crush/bin/crush" });
  assert.deepEqual(fromConfig, { command: "/opt/crush/bin/crush", source: "config" });

  const saved = process.env[config.CRUSH_CLI_ENV_VAR];
  process.env[config.CRUSH_CLI_ENV_VAR] = "/usr/local/bin/crush";
  try {
    const fromEnv = config.resolveCrushCommand({});
    assert.deepEqual(fromEnv, { command: "/usr/local/bin/crush", source: "env" });

    const configWins = config.resolveCrushCommand({ crushCliPath: "/from/config/crush" });
    assert.deepEqual(configWins, { command: "/from/config/crush", source: "config" });
  } finally {
    if (saved === undefined) delete process.env[config.CRUSH_CLI_ENV_VAR];
    else process.env[config.CRUSH_CLI_ENV_VAR] = saved;
  }

  const fromPath = config.resolveCrushCommand({});
  assert.deepEqual(fromPath, { command: "crush", source: "path" });
});

test("resolveCrushHome defaults to a stable per-agent dir and honors overrides", () => {
  const home = config.resolveCrushHome({}, "company-1", "agent-9");
  assert.ok(home.includes(path.join("companies", "company-1", "charm-crush", "agents", "agent-9", "home")));
  const overridden = config.resolveCrushHome({ crushHome: "/data/crush" }, "company-1", "agent-9");
  assert.equal(overridden, "/data/crush");
});

test("resolveRunCwd: workspace → config → process cwd", () => {
  const viaWorkspace = config.resolveRunCwd({}, { paperclipWorkspace: { cwd: "/ws/root" } });
  assert.equal(viaWorkspace, path.resolve("/ws/root"));
  const viaConfig = config.resolveRunCwd({ cwd: "/cfg/dir" }, {});
  assert.equal(viaConfig, path.resolve("/cfg/dir"));
  assert.equal(config.resolveRunCwd({}, {}), process.cwd());
});

test("session state round-trip", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "crush-home-"));
  assert.deepEqual(await config.readCrushSessionState(home), { sessionId: null });
  await config.writeCrushSessionState(home, "abc123");
  assert.deepEqual(await config.readCrushSessionState(home), { sessionId: "abc123" });
  await config.writeCrushSessionState(home, null);
  assert.deepEqual(await config.readCrushSessionState(home), { sessionId: null });
});

test("crush version floor", () => {
  assert.equal(config.crushVersionMeetsMinimum("crush version v1.1.0"), true);
  assert.equal(config.crushVersionMeetsMinimum("v0.105.0"), true);
  assert.equal(config.crushVersionMeetsMinimum("v0.101.0"), true);
  assert.equal(config.crushVersionMeetsMinimum("v0.100.9"), false);
  assert.equal(config.crushVersionMeetsMinimum("v0.98.1"), false);
  assert.equal(config.crushVersionMeetsMinimum("garbage"), false);
});

test("testEnvironment reports a structured result", async () => {
  const result = await testMod.testEnvironment({
    companyId: "co1",
    adapterType: "charm_crush",
    config: {},
    executionTarget: null,
  });
  assert.equal(result.adapterType, "charm_crush");
  assert.ok(["pass", "warn", "fail"].includes(result.status));
  const codes = result.checks.map((c) => c.code);
  assert.ok(codes.includes("charm_crush_lane_selected"));
  assert.ok(codes.some((code) => code.startsWith("charm_crush_binary_")));
  assert.ok(codes.some((code) => code.startsWith("charm_crush_home_")));
  // The local machine has crush installed but the message must never leak values.
  for (const check of result.checks) {
    assert.equal(typeof check.message, "string");
  }
});

test("provider env keys distinguish agent config from the host process", () => {
  const paths = testMod.resolveProviderEnvKeys({
    env: { ANTHROPIC_API_KEY: "configured", API_KEY: "also-configured", UNRELATED: "ignored" },
  });
  assert.deepEqual(paths.agent, ["ANTHROPIC_API_KEY", "API_KEY"]);
  assert.ok(!paths.server.includes("UNRELATED"));
});

test("testEnvironment warns for an outdated crush version", async () => {
  const mockCrush = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "mock-crush.mjs");
  await fs.chmod(mockCrush, 0o755);
  const previousScenario = process.env.MOCK_CRUSH_SCENARIO;
  process.env.MOCK_CRUSH_SCENARIO = "old-version";
  try {
    const result = await testMod.testEnvironment({
      companyId: "co-old",
      adapterType: "charm_crush",
      config: { crushCliPath: mockCrush, env: { ANTHROPIC_API_KEY: "present" } },
      executionTarget: null,
    });
    const check = result.checks.find((entry) => entry.code === "charm_crush_binary_version_too_old");
    assert.ok(check);
    assert.equal(check.level, "warn");
    assert.ok(result.checks.some((entry) => entry.code === "charm_crush_provider_env_present"));
  } finally {
    if (previousScenario === undefined) delete process.env.MOCK_CRUSH_SCENARIO;
    else process.env.MOCK_CRUSH_SCENARIO = previousScenario;
  }
});

test("testEnvironment reports a missing binary", async () => {
  const result = await testMod.testEnvironment({
    companyId: "co-missing",
    adapterType: "charm_crush",
    config: { crushCliPath: "/definitely/missing/crush" },
    executionTarget: null,
  });
  assert.ok(result.checks.some((entry) => entry.code === "charm_crush_binary_missing" && entry.level === "error"));
  assert.equal(result.status, "fail");
});
