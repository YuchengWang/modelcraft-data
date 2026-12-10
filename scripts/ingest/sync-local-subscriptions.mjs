import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateAll } from "./validate.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const CURATED_MODELS_FILE = path.join(REPO_ROOT, "data/curated/models.json");

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\r/g;
const TIER_SUFFIX_RE = /-(?:low|medium|high|xhigh)$/i;

export function parseAgyModelsOutput(rawOutput) {
  const clean = String(rawOutput || "").replace(ANSI_RE, "\n");
  const ids = new Set();

  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching")) continue;
    const match = line.match(/^([a-z0-9][a-z0-9.-]*)\s+/i);
    if (!match) continue;
    let modelId = match[1].toLowerCase();
    if (modelId.startsWith("gemini-pro-orchestrator")) continue;
    modelId = modelId.replace(TIER_SUFFIX_RE, "");
    ids.add(modelId);
  }

  return Array.from(ids).sort();
}

export function reconcileAgyModels(curatedModels, liveAgyIds, now = new Date().toISOString()) {
  const next = JSON.parse(JSON.stringify(curatedModels));
  const liveSet = new Set(liveAgyIds.map((id) => id.toLowerCase()));
  const added = [];
  const removed = [];
  const unmatchedLive = new Set(liveSet);

  for (const model of next.models) {
    const candidates = [model.id, model.api_model_id, ...(Array.isArray(model.aliases) ? model.aliases : [])]
      .filter(Boolean)
      .map((k) => String(k).toLowerCase());

    const matchedKey = candidates.find((k) => liveSet.has(k));
    const products = Array.isArray(model.availability?.products) ? [...model.availability.products] : [];
    const hasAgyProduct = products.includes("agy");

    if (matchedKey) {
      unmatchedLive.delete(matchedKey);
      if (!hasAgyProduct) {
        model.availability.products = [...products, "agy"];
        added.push(model.id);
      }
      model.channels = model.channels || {};
      const prevCh = model.channels.google_oauth;
      if (!prevCh || prevCh.available !== true || prevCh.lifecycle !== "active") {
        model.channels.google_oauth = {
          ...(prevCh || {}),
          available: true,
          lifecycle: "active",
          last_seen_at: now,
          missing_streak: 0
        };
        if (!added.includes(model.id)) added.push(model.id);
      }
    } else if (hasAgyProduct) {
      model.availability.products = products.filter((p) => p !== "agy");
      model.channels = model.channels || {};
      model.channels.google_oauth = {
        ...(model.channels.google_oauth || {}),
        available: false,
        lifecycle: "removed"
      };
      removed.push(model.id);
    }
  }

  return {
    curatedModels: next,
    changed: added.length > 0 || removed.length > 0,
    added,
    removed,
    unmatchedLive: Array.from(unmatchedLive)
  };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const { stdout, stderr } = await execFileAsync("agy", ["models"], { timeout: 20000 });
  const liveAgyIds = parseAgyModelsOutput(`${stdout}\n${stderr}`);

  if (liveAgyIds.length === 0) {
    console.error("[sync:agy] Failed to parse any models from `agy models`.");
    process.exit(1);
  }

  const curated = JSON.parse(await readFile(CURATED_MODELS_FILE, "utf8"));
  const result = reconcileAgyModels(curated, liveAgyIds);

  console.log(`[sync:agy] Live AGY models (${liveAgyIds.length}): ${liveAgyIds.join(", ")}`);
  console.log(`[sync:agy] Added to AGY: ${result.added.length ? result.added.join(", ") : "none"}`);
  console.log(`[sync:agy] Removed from AGY: ${result.removed.length ? result.removed.join(", ") : "none"}`);
  if (result.unmatchedLive.length > 0) {
    console.log(`[sync:agy] Unmatched live IDs (not yet in curated): ${result.unmatchedLive.join(", ")}`);
  }

  if (result.changed && !dryRun) {
    await writeFile(CURATED_MODELS_FILE, JSON.stringify(result.curatedModels, null, 2) + "\n", "utf8");
    const errors = await validateAll({ target: "curated" });
    if (errors.length > 0) {
      console.error("[sync:agy] Curated validation failed:\n" + errors.join("\n"));
      process.exit(1);
    }
    console.log("[sync:agy] Updated data/curated/models.json and passed schema validation.");
  } else if (dryRun) {
    console.log("[sync:agy] Dry-run mode; no files written.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[sync:agy] Error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
