import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { AdapterModel } from "@paperclipai/adapter-utils";
import { resolveCrushCommand } from "./config.js";
import { models as staticModels } from "../index.js";

const MODELS_CACHE_TTL_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;

const cache = new Map<string, { expiresAt: number; models: AdapterModel[] }>();

/** Test seam: drop the discovery cache between test cases. */
export function clearModelDiscoveryCacheForTests(): void {
  cache.clear();
}

function knownLabel(id: string): string | null {
  const known = staticModels.find((model) => model.id === id);
  return known ? known.label : null;
}

function dedupeModels(models: AdapterModel[]): AdapterModel[] {
  const seen = new Set<string>();
  const deduped: AdapterModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({ id, label: model.label.trim() || knownLabel(id) || id });
  }
  return deduped;
}

export function parseCrushModelsOutput(stdout: string): AdapterModel[] {
  const discovered: AdapterModel[] = [];
  for (const line of stdout.split("\n")) {
    const id = line.trim();
    if (!id || !id.includes("/")) continue;
    discovered.push({ id, label: knownLabel(id) ?? id });
  }
  return dedupeModels(discovered);
}

function mergedWithFallback(models: AdapterModel[]): AdapterModel[] {
  return dedupeModels([...models, ...staticModels]).sort((a, b) =>
    a.id.localeCompare(b.id, "en", { numeric: true, sensitivity: "base" }),
  );
}

/**
 * Run `crush models` and turn its `provider/model` catalog lines into
 * AdapterModel entries. The catalog is the full Catwalk set (thousands of
 * entries), which is exactly what the picker wants; crush itself validates
 * model overrides at run time.
 */
async function discoverCrushModels(command: string): Promise<AdapterModel[]> {
  const child = spawn(command, ["models"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), MODELS_TIMEOUT_MS);
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      let data = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        data += chunk;
      });
      child.once("close", (code) => {
        if (code === 0) resolve(data);
        else reject(new Error(`crush models exited with code ${code}`));
      });
      child.once("error", reject);
    });
    return parseCrushModelsOutput(stdout);
  } finally {
    clearTimeout(timer);
  }
}

async function loadCrushModels(options?: { forceRefresh?: boolean; command?: string }): Promise<AdapterModel[]> {
  const { command } = resolveCrushCommand({});
  const resolvedCommand = options?.command ?? command;
  const now = Date.now();
  const cached = cache.get(resolvedCommand);
  if (!options?.forceRefresh && cached && cached.expiresAt > now) {
    return cached.models;
  }
  let discovered: AdapterModel[] = [];
  try {
    discovered = await discoverCrushModels(resolvedCommand);
  } catch {
    discovered = [];
  }
  if (discovered.length === 0) {
    cache.delete(resolvedCommand);
    return dedupeModels(staticModels);
  }
  const merged = mergedWithFallback(discovered);
  cache.set(resolvedCommand, { expiresAt: now + MODELS_CACHE_TTL_MS, models: merged });
  return merged;
}

/** Paperclip listModels(): the crush catalog with a short cache. */
export async function discoverCrushModelCatalog(): Promise<AdapterModel[]> {
  return loadCrushModels({ forceRefresh: true });
}

/** Paperclip listModels(): the crush catalog with a short cache. */
export async function listCrushModels(): Promise<AdapterModel[]> {
  return loadCrushModels();
}

/** Paperclip refreshModels(): bypass the cache (UI "refresh models" path). */
export async function refreshCrushModels(): Promise<AdapterModel[]> {
  return loadCrushModels({ forceRefresh: true });
}

export async function loadCrushModelsForTests(options?: {
  forceRefresh?: boolean;
  command?: string;
}): Promise<AdapterModel[]> {
  return loadCrushModels(options);
}

/**
 * Paperclip detectModel(): read the model and provider of the most recent
 * assistant message from the host default project's crush.db (per-agent
 * state homes are not visible here — this detects a default-install setup).
 */
export async function detectCrushModel(): Promise<{
  model: string;
  provider: string;
  source: string;
  candidates?: string[];
} | null> {
  const dbPath = path.join(process.cwd(), ".crush", "crush.db");
  let db: DatabaseSync;
  try {
    await fs.access(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const row = db
      .prepare(
        "SELECT model, provider FROM messages WHERE role = 'assistant' AND model != '' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { model: string | null; provider: string | null } | undefined;
    if (!row?.model) return null;
    return {
      model: row.model,
      provider: row.provider ?? "crush",
      source: dbPath,
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}
