import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildPersistentSkillSnapshot,
  ensurePaperclipSkillSymlink,
  isPaperclipSkillSourceMissing,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import { resolveRunCwd } from "./config.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

const SKILLS_LOCATION_LABEL = "the run workspace's .crush/skills directory";

/**
 * Where Paperclip-managed skills land for this agent: `<run cwd>/.crush/skills`.
 * Crush discovers project skills from `<cwd>/.crush/skills/<name>/SKILL.md`.
 * Skills are scoped to the workspace, not to the agent: agents sharing a
 * workspace share the mounted skill set, and user-installed skills in the
 * same directory are never touched.
 */
export function resolveCrushSkillsHome(
  config: Record<string, unknown>,
): string {
  const cwd = resolveRunCwd(config, {});
  return path.join(cwd, ".crush", "skills");
}

interface CrushSkillSyncInput {
  config: Record<string, unknown>;
}

/** Desired skill keys for this agent, including the operational paperclip skill. */
async function resolveDesiredSkills(
  config: Record<string, unknown>,
): Promise<{ availableEntries: Awaited<ReturnType<typeof readPaperclipRuntimeSkillEntries>>; desiredKeys: string[] }> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, moduleDir);
  const desiredKeys = resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
  return { availableEntries, desiredKeys };
}

async function buildCrushSkillSnapshot(
  input: CrushSkillSyncInput,
  availableEntries: Awaited<ReturnType<typeof readPaperclipRuntimeSkillEntries>>,
  desiredKeys: string[],
): Promise<AdapterSkillSnapshot> {
  const { config } = input;
  const skillsHome = resolveCrushSkillsHome(config);
  const installed = await readInstalledSkillTargets(skillsHome);
  return buildPersistentSkillSnapshot({
    adapterType: "charm_crush",
    availableEntries,
    desiredSkills: desiredKeys,
    installed,
    skillsHome,
    locationLabel: SKILLS_LOCATION_LABEL,
    installedDetail: "Installed in the run workspace's .crush/skills directory.",
    missingDetail:
      "Configured but not currently linked into the workspace's .crush/skills directory.",
    externalConflictDetail:
      "Skill name is occupied by an entry Paperclip did not install in the workspace's skills directory.",
    externalDetail: "Installed outside Paperclip management in the workspace's skills directory.",
  });
}

/** Report the current skill state of the workspace's crush skills directory. */
export async function listCrushSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  const { availableEntries, desiredKeys } = await resolveDesiredSkills(ctx.config);
  return buildCrushSkillSnapshot({ config: ctx.config }, availableEntries, desiredKeys);
}

/**
 * Apply a desired skill set to the workspace's crush skills directory: link
 * every desired available skill, drop stale Paperclip-managed links, and
 * never touch user-installed entries. Returns the resulting snapshot.
 */
export async function syncCrushSkills(
  ctx: AdapterSkillContext,
  desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  const { config } = ctx;
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, moduleDir);
  // Operational/feedback skills stay mounted regardless of the assignment the
  // server is applying; the agent needs the paperclip skill to report progress.
  const legacyKeys = resolveLegacyPaperclipDesiredSkillNames({}, availableEntries);
  const desiredSet = new Set([...legacyKeys, ...desiredSkills]);
  const skillsHome = resolveCrushSkillsHome(config);
  await fs.mkdir(skillsHome, { recursive: true });
  const installed = await readInstalledSkillTargets(skillsHome);
  const availableByRuntimeName = new Map(availableEntries.map((entry) => [entry.runtimeName, entry]));

  for (const available of availableEntries) {
    if (!desiredSet.has(available.key) || isPaperclipSkillSourceMissing(available)) continue;
    await ensurePaperclipSkillSymlink(available.source, path.join(skillsHome, available.runtimeName));
  }

  for (const [name, installedEntry] of installed.entries()) {
    const available = availableByRuntimeName.get(name);
    if (!available) continue;
    if (desiredSet.has(available.key)) continue;
    if (installedEntry.targetPath !== available.source) continue;
    await fs.unlink(path.join(skillsHome, name)).catch(() => {});
  }

  return buildCrushSkillSnapshot({ config }, availableEntries, Array.from(desiredSet));
}

/**
 * Executor-time self-healing: (re-)link the desired skills into the workspace's
 * crush skills directory before a run. Repairs links deleted on disk and
 * applies skill version updates whose materialized source moved. Never
 * throws: a skill sync failure must not fail the run; problems are reported
 * to onLog when provided.
 */
export async function ensureCrushSkillsLinked(
  config: Record<string, unknown>,
  companyId: string,
  agentId: string,
  runCwd: string,
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> | void,
): Promise<void> {
  void companyId;
  void agentId;
  let availableEntries;
  let desiredKeys: string[];
  try {
    ({ availableEntries, desiredKeys } = await resolveDesiredSkills(config));
  } catch {
    return;
  }
  if (desiredKeys.length === 0) return;
  const desiredSet = new Set(desiredKeys);
  const skillsHome = path.join(runCwd, ".crush", "skills");
  try {
    await fs.mkdir(skillsHome, { recursive: true });
  } catch {
    return;
  }
  for (const available of availableEntries) {
    if (!desiredSet.has(available.key) || isPaperclipSkillSourceMissing(available)) continue;
    try {
      const result = await ensurePaperclipSkillSymlink(
        available.source,
        path.join(skillsHome, available.runtimeName),
      );
      if (result === "repaired" && onLog) {
        await onLog(
          "stdout",
          `[paperclip] Repaired crush skill "${available.key}" in ${skillsHome}\n`,
        );
      }
    } catch (err) {
      if (onLog) {
        await onLog(
          "stdout",
          `[paperclip] Failed to link crush skill "${available.key}": ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
      }
    }
  }
}
