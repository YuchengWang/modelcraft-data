import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadHttpCache, saveHttpCache } from "./http.mjs";
import { collectOfficialSources } from "./sources.mjs";
import { validateAll } from "./validate.mjs";
import { buildAtomFeed } from "./xml.mjs";
import {
  formatTelegramCatalogSummary,
  loadCatalogState,
  saveCatalogState,
  syncCatalog
} from "./catalog-sync.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const CURATED_DIR = path.join(REPO_ROOT, "data/curated");
const CACHE_FILE = path.join(REPO_ROOT, "data/.cache/etags.json");
const CATALOG_STATE_FILE = path.join(REPO_ROOT, "data/.cache/catalog-state.json");
const PENDING_ALERT_FILE = path.join(REPO_ROOT, "data/.cache/pending-review-alert.md");
const OUT_V1_DIR = path.join(REPO_ROOT, "data/v1");
const OUT_GOOGLE_DIR = path.join(OUT_V1_DIR, "providers/google");
const OUT_ATOM = path.join(REPO_ROOT, "feed.atom");

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function writeJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function buildStatusPayload({ now, activeIncidents, latestVersions, sourcesChecked, providerStatuses = {} }) {
  const googleIncidents = activeIncidents.filter((i) => i.provider === "google" || i.provider === "antigravity");
  const hasGoogleCritical = googleIncidents.some((i) => i.severity === "critical");
  const hasGoogleIncident = googleIncidents.length > 0;
  const googleStatus = hasGoogleCritical ? "outage" : hasGoogleIncident ? "degraded" : "operational";

  const anthropicSnap = providerStatuses?.anthropic;
  const openaiSnap = providerStatuses?.openai;

  const surfaces = [
    {
      id: "gemini-web",
      provider: "google",
      name: "Gemini Web",
      status: hasGoogleCritical ? "degraded" : "operational",
      summary: hasGoogleCritical
        ? "Upstream Google AI incident detected; check Cloud Status."
        : "No active official outages reported.",
      source_url: "https://www.google.com/appsstatus/dashboard/",
      trust_level: "official",
      updated_at: now
    },
    {
      id: "gemini-cli",
      provider: "google",
      name: "Gemini CLI",
      status: hasGoogleCritical ? "degraded" : "operational",
      summary: latestVersions.gemini_cli.latest
        ? `Operational · npm latest v${latestVersions.gemini_cli.latest}`
        : "Operational · monitoring npm @google/gemini-cli dist-tags.",
      source_url: "https://github.com/google-gemini/gemini-cli",
      trust_level: "official",
      updated_at: now
    },
    {
      id: "agy",
      provider: "antigravity",
      name: "Antigravity (AGY)",
      status: hasGoogleCritical ? "degraded" : "operational",
      summary: latestVersions.agy_cli_script.version_hint
        ? `Operational · CLI script v${latestVersions.agy_cli_script.version_hint}`
        : "Operational · monitoring official AGY docs, CLI script, and forum.",
      source_url: "https://antigravity.google/",
      trust_level: "official",
      updated_at: now
    },
    {
      id: "gemini-api",
      provider: "google",
      name: "Gemini API / AI Studio",
      status: googleStatus,
      summary: hasGoogleIncident
        ? `${googleIncidents.length} active Google Cloud AI incident(s) detected.`
        : "Operational · no active Google Cloud AI incidents.",
      source_url: "https://status.cloud.google.com/",
      trust_level: "official",
      updated_at: now
    },
    {
      id: "anthropic-api",
      provider: "anthropic",
      name: "Anthropic / Claude API",
      status: anthropicSnap?.status ?? "unknown",
      summary: anthropicSnap?.description ?? "Status unavailable (Anthropic Statuspage fetch failed).",
      source_url: anthropicSnap?.source_url ?? "https://status.claude.com/",
      trust_level: "official",
      updated_at: anthropicSnap?.updated_at ?? now
    },
    {
      id: "openai-api",
      provider: "openai",
      name: "OpenAI / Codex API",
      status: openaiSnap?.status ?? "unknown",
      summary: openaiSnap?.description ?? "Status unavailable (OpenAI Statuspage fetch failed).",
      source_url: openaiSnap?.source_url ?? "https://status.openai.com/",
      trust_level: "official",
      updated_at: openaiSnap?.updated_at ?? now
    }
  ];

  const hasCritical =
    activeIncidents.some((i) => i.severity === "critical") ||
    surfaces.some((s) => s.status === "outage");
  const hasDegraded =
    activeIncidents.length > 0 ||
    surfaces.some((s) => s.status === "degraded");
  const overallStatus = hasCritical ? "outage" : hasDegraded ? "degraded" : "operational";

  return {
    schema_version: "1.0.0",
    generated_at: now,
    overall_status: overallStatus,
    surfaces,
    active_incidents: activeIncidents,
    latest_versions: latestVersions,
    sources_checked: sourcesChecked
  };
}

async function sendTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId || !text) return;

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true
      }),
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    console.warn("[ingest] Telegram alert failed:", err instanceof Error ? err.message : String(err));
  }
}

async function sendTelegramCriticalAlert(activeIncidents) {
  const critical = activeIncidents.filter(
    (inc) => inc.severity === "critical" && (inc.trust_level === "official" || inc.trust_level === "official-staff")
  );
  if (critical.length === 0) return;

  const lines = [
    "🚨 ModelCraft Official Critical Alert",
    ...critical.slice(0, 3).map((inc) => `• [${inc.provider}] ${inc.title}\n  ${inc.source_url}`),
    "Details: https://modelcraft.dev/"
  ];

  await sendTelegramMessage(lines.join("\n"));
}

async function main() {
  const offline = process.argv.includes("--offline");
  const now = new Date().toISOString();

  const [curatedModels, curatedChronicle, curatedDiagnosis, curatedQuotas, curatedChannels, httpCache] = await Promise.all([
    readJson(path.join(CURATED_DIR, "models.json")),
    readJson(path.join(CURATED_DIR, "chronicle.json")),
    readJson(path.join(CURATED_DIR, "diagnosis.json")),
    readJson(path.join(CURATED_DIR, "quotas.json")),
    readJson(path.join(CURATED_DIR, "channels.json")),
    loadHttpCache(CACHE_FILE)
  ]);

  const {
    sourcesChecked,
    updateItems,
    activeIncidents,
    latestVersions,
    subscriptionSignals,
    agyDocsMatrix,
    claudeCodeSubIds,
    codexSubIds,
    apiModelsDiff,
    anthropicApiModels,
    openaiApiModels,
    litellmPrices,
    providerStatuses,
    apiCatalogHealth
  } = await collectOfficialSources(httpCache, { offline });

  let activeCuratedModels = curatedModels;
  let catalogSyncResult = {
    curatedChanged: false,
    shouldAlertPricing: false,
    pricingAlerts: { needsReview: [], pricingDrifts: [] },
    changes: { added: [], deprecated: [], removed: [], recovered: [] }
  };
  let agyCliAlertText = null;
  const subscriptionChangeLines = [];

  if (!offline) {
    await saveHttpCache(CACHE_FILE, httpCache);
    const catalogState = await loadCatalogState(CATALOG_STATE_FILE);
    const currentAgyHint = latestVersions?.agy_cli_script?.version_hint || latestVersions?.agy_cli_script?.etag || null;
    const prevAgyHint = catalogState?.last_agy_cli_hint ?? null;
    if (currentAgyHint && prevAgyHint && currentAgyHint !== prevAgyHint) {
      agyCliAlertText = `Antigravity CLI updated (${prevAgyHint} -> ${currentAgyHint}). Run \`npm run sync:agy\` in modelcraft-data to calibrate AGY subscription models.`;
      subscriptionChangeLines.push(`- **Antigravity CLI**: \`${prevAgyHint}\` → \`${currentAgyHint}\` (run \`npm run sync:agy\` locally to refresh AGY subscription tags)`);
    }

    const checks = [
      { key: "last_agy_docs_hash", val: subscriptionSignals?.agyDocsHash, label: "Antigravity Models Docs (`antigravity.google/docs/models`)" },
      { key: "last_claude_docs_hash", val: subscriptionSignals?.claudeDocsHash, label: "Claude Code Model Config Docs (`code.claude.com/docs/en/model-config`)" },
      { key: "last_codex_latest", val: subscriptionSignals?.codexLatest, label: "OpenAI Codex CLI Release (`openai/codex`)" },
      { key: "last_claude_code_latest", val: subscriptionSignals?.claudeCodeLatest, label: "Claude Code Release (`anthropics/claude-code`)" }
    ];
    const nextStatePatch = { ...(currentAgyHint ? { last_agy_cli_hint: currentAgyHint } : {}) };
    for (const chk of checks) {
      if (!chk.val) continue;
      const prev = catalogState?.[chk.key] ?? null;
      if (prev && prev !== chk.val) {
        subscriptionChangeLines.push(`- **${chk.label}**: updated (\`${prev}\` → \`${chk.val}\`)`);
      }
      nextStatePatch[chk.key] = chk.val;
    }

    catalogSyncResult = syncCatalog({
      curatedModels,
      catalogState: {
        ...catalogState,
        ...nextStatePatch
      },
      apiModelsDiff,
      anthropicApiModels,
      openaiApiModels,
      litellmPrices,
      agyDocsMatrix,
      claudeCodeSubIds,
      codexSubIds,
      apiCatalogHealth,
      now
    });
    await saveCatalogState(CATALOG_STATE_FILE, catalogSyncResult.catalogState);

    if (catalogSyncResult.curatedChanged) {
      activeCuratedModels = catalogSyncResult.curatedModels;
      await writeJson(path.join(CURATED_DIR, "models.json"), activeCuratedModels);
      const curatedErrors = await validateAll({ target: "curated" });
      if (curatedErrors.length > 0) {
        console.error(`[ingest] Curated schema validation FAILED after catalog-sync:\n` + curatedErrors.map((e) => `  - ${e}`).join("\n"));
        process.exit(1);
      }
    }
  }

  // Merge chronicle milestones into updates stream so feed is rich even when external sources return few items
  const chronicleUpdates = curatedChronicle.entries.slice(0, 6).map((entry) => ({
    id: `chronicle-${entry.id}`,
    provider: entry.provider,
    product: entry.product,
    category: entry.scope === "quota" || entry.scope === "reset" ? "quota" : "model",
    severity: entry.change_type === "deprecated" || entry.change_type === "removed" ? "high" : "normal",
    trust_level: entry.trust_level,
    title: entry.title,
    summary: `${entry.before} -> ${entry.after}`,
    url: entry.official_source_url,
    published_at: `${entry.date}T00:00:00.000Z`,
    source: "ModelCraft Curated Chronicle"
  }));

  // Optional v1beta/models new-model diff notices (all chat/reasoning models, no gemini-(3|4) restriction)
  const knownApiIds = new Set(
    curatedModels.models.flatMap((m) => [m.id, m.api_model_id, ...(m.aliases ?? [])]).filter(Boolean)
  );
  const apiDiffUpdates = apiModelsDiff
    .filter((m) => !knownApiIds.has(m.api_model_id))
    .slice(0, 8)
    .map((m) => ({
      id: `api-model-${m.api_model_id.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`,
      provider: "google",
      product: "gemini-api",
      category: "model",
      severity: "normal",
      trust_level: "official",
      title: `Gemini API catalog lists ${m.display_name} (${m.api_model_id})`,
      summary: `Detected via /v1beta/models: input=${m.input_token_limit ?? "n/a"}, output=${m.output_token_limit ?? "n/a"}.`,
      url: "https://ai.google.dev/gemini-api/docs/models",
      published_at: now,
      source: "Gemini API /v1beta/models"
    }));

  const mergedUpdatesMap = new Map();
  for (const item of [...updateItems, ...apiDiffUpdates, ...chronicleUpdates]) {
    if (!mergedUpdatesMap.has(item.id)) {
      mergedUpdatesMap.set(item.id, item);
    }
  }
  const mergedUpdates = Array.from(mergedUpdatesMap.values())
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
    .slice(0, 60);

  const modelsOut = { ...activeCuratedModels, generated_at: now };
  const googleModelsOut = {
    schema_version: "1.0.0",
    generated_at: now,
    providers: activeCuratedModels.providers.filter((p) => p.id === "google"),
    models: activeCuratedModels.models.filter((m) => m.provider === "google"),
    orchestrator_recipes: activeCuratedModels.orchestrator_recipes.filter((r) => r.provider === "google" || r.provider === "antigravity")
  };
  const chronicleOut = { ...curatedChronicle, generated_at: now };
  const diagnosisOut = { ...curatedDiagnosis, generated_at: now };
  const quotasOut = { ...curatedQuotas, generated_at: now };
  const channelsOut = { ...curatedChannels, generated_at: now };
  const statusOut = buildStatusPayload({ now, activeIncidents, latestVersions, sourcesChecked, providerStatuses });
  const updatesOut = {
    schema_version: "1.0.0",
    generated_at: now,
    total_count: mergedUpdates.length,
    items: mergedUpdates
  };

  const atomXml = buildAtomFeed({
    id: "https://modelcraft.dev/feed.atom",
    title: "ModelCraft — Official Gemini & Antigravity Updates",
    subtitle: "Independent community tracker for model specs, chronicle diffs, quotas, and official releases.",
    siteUrl: "https://modelcraft.dev",
    feedUrl: "https://modelcraft.dev/feed.atom",
    updatedAt: now,
    entries: mergedUpdates.slice(0, 30)
  });

  await mkdir(path.dirname(OUT_ATOM), { recursive: true });
  await Promise.all([
    writeJson(path.join(OUT_V1_DIR, "models.json"), modelsOut),
    writeJson(path.join(OUT_GOOGLE_DIR, "models.json"), googleModelsOut),
    writeJson(path.join(OUT_V1_DIR, "chronicle.json"), chronicleOut),
    writeJson(path.join(OUT_V1_DIR, "diagnosis.json"), diagnosisOut),
    writeJson(path.join(OUT_V1_DIR, "quotas.json"), quotasOut),
    writeJson(path.join(OUT_V1_DIR, "channels.json"), channelsOut),
    writeJson(path.join(OUT_V1_DIR, "status.json"), statusOut),
    writeJson(path.join(OUT_V1_DIR, "updates.json"), updatesOut),
    writeFile(OUT_ATOM, atomXml, "utf8")
  ]);

  const errors = await validateAll({ target: "public" });
  if (errors.length > 0) {
    console.error(`[ingest] Schema validation FAILED:\n` + errors.map((e) => `  - ${e}`).join("\n"));
    process.exit(1);
  }

  await sendTelegramCriticalAlert(activeIncidents);
  if (agyCliAlertText) {
    await sendTelegramMessage(`🔔 ${agyCliAlertText}`);
  }
  if (catalogSyncResult.curatedChanged || catalogSyncResult.shouldAlertPricing) {
    const summaryText = formatTelegramCatalogSummary(
      catalogSyncResult.changes,
      activeCuratedModels.catalog_revision,
      catalogSyncResult.pricingAlerts,
      catalogSyncResult.shouldAlertPricing
    );
    await sendTelegramMessage(summaryText);
  }

  // Write pending GitHub Issue alert summary when catalog, pricing, or public subscription docs change
  const alertSections = [];
  if (catalogSyncResult.changes.added.length > 0) {
    alertSections.push(`### New Models Discovered (${catalogSyncResult.changes.added.length})\n` +
      catalogSyncResult.changes.added.map((m) => `- \`${m.id}\` (${m.provider}) — ${m.pricing_notes || "needs review"}`).join("\n"));
  }
  if (catalogSyncResult.changes.deprecated.length > 0) {
    alertSections.push(`### Deprecated Models (${catalogSyncResult.changes.deprecated.length})\n` +
      catalogSyncResult.changes.deprecated.map((m) => `- \`${m.id}\``).join("\n"));
  }
  if (catalogSyncResult.changes.removed.length > 0) {
    alertSections.push(`### Removed Models (${catalogSyncResult.changes.removed.length})\n` +
      catalogSyncResult.changes.removed.map((m) => `- \`${m.id}\``).join("\n"));
  }
  if (catalogSyncResult.shouldAlertPricing && catalogSyncResult.pricingAlerts?.pricingDrifts?.length > 0) {
    alertSections.push(`### LiteLLM Price Drifts (${catalogSyncResult.pricingAlerts.pricingDrifts.length})\n` +
      catalogSyncResult.pricingAlerts.pricingDrifts.slice(0, 12).map((d) => `- \`${d.id}\`: $${d.local.input}/$${d.local.output} → $${d.litellm.input}/$${d.litellm.output}`).join("\n"));
  }
  if (subscriptionChangeLines.length > 0) {
    alertSections.push(`### Public Subscription Docs / CLI Changes\n` + subscriptionChangeLines.join("\n"));
  }
  if (alertSections.length > 0) {
    await mkdir(path.dirname(PENDING_ALERT_FILE), { recursive: true });
    await writeFile(
      PENDING_ALERT_FILE,
      `## Automated Sync Summary (${now})\n\n${alertSections.join("\n\n")}\n`,
      "utf8"
    );
  } else {
    await rm(PENDING_ALERT_FILE, { force: true });
  }

  const okCount = sourcesChecked.filter((s) => s.ok).length;
  console.log(
    `[ingest] OK | sources=${okCount}/${sourcesChecked.length} | models=${activeCuratedModels.models.length} | catalogChanged=${catalogSyncResult.curatedChanged} | updates=${mergedUpdates.length} | incidents=${activeIncidents.length} | overall=${statusOut.overall_status}`
  );
}

main().catch((err) => {
  console.error("[ingest] Fatal error:", err);
  process.exit(1);
});
