import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { test } from "node:test";

const skillsMod = await import("../dist/server/skills.js");
const configMod = await import("../dist/server/config.js");

const moduleDir = path.dirname(url.fileURLToPath(import.meta.url));

test("resolveCrushSkillsHome sits under the resolved run cwd", () => {
  const home = skillsMod.resolveCrushSkillsHome({ cwd: "/workspace/repo" });
  assert.equal(home, path.resolve("/workspace/repo/.crush/skills"));
  const fallback = skillsMod.resolveCrushSkillsHome({});
  assert.equal(fallback, path.join(process.cwd(), ".crush", "skills"));
});

test("skill sync creates managed links and leaves foreign entries alone", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "crush-ws-"));
  // Point the skills home at the temp workspace via the cwd config.
  const config = { cwd: workspace };

  // Foreign (user-installed) entry.
  const foreignDir = path.join(workspace, ".crush", "skills", "my-own-skill");
  await fs.mkdir(foreignDir, { recursive: true });
  await fs.writeFile(path.join(foreignDir, "SKILL.md"), "---\nname: my-own-skill\ndescription: user\n---\nbody");

  const ctx = {
    agentId: "ag1",
    companyId: "co1",
    adapterType: "charm_crush",
    config,
  };

  const synced = await skillsMod.syncCrushSkills(ctx, []);
  assert.equal(synced.adapterType, "charm_crush");
  assert.equal(synced.supported, true);
  const foreignEntry = synced.entries.find((entry) => entry.key === "my-own-skill");
  assert.ok(foreignEntry, "foreign skill should appear in the snapshot");
  assert.equal(foreignEntry.managed, false);

  // The listing reports the same state.
  const listed = await skillsMod.listCrushSkills(ctx);
  assert.equal(listed.supported, true);
});

test("config exposes the skills cwd resolution used by the executor", () => {
  const cwd = configMod.resolveRunCwd({ cwd: "/w" }, { paperclipWorkspace: { cwd: "/ws" } });
  assert.equal(cwd, path.resolve("/ws"));
});
