import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export async function loadCatalogState(stateFile) {
  try {
    const raw = await readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.models && typeof parsed.models === "object") {
      return parsed;
    }
  } catch {
    // Missing or invalid cache state starts fresh
  }
  return { version: 1, updated_at: null, models: {} };
}

export async function saveCatalogState(stateFile, state) {
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function normalizeIdForCatalog(rawId, provider) {
  let clean = String(rawId || "")
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (provider === "anthropic") {
    clean = clean.replace(/(\d+)\.(\d+)/g, "$1-$2");
  }
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(clean)) {
    clean = `model-${clean.replace(/^[^a-z0-9]+/, "") || "unknown"}`;
  }
  return clean;
}

function inferFamily(apiModelId, provider) {
  const lower = apiModelId.toLowerCase();
  if (provider === "anthropic") {
    const m = lower.match(/claude-(?:[a-z]+-)?(\d+)/);
    if (m) return `Claude ${m[1]}`;
    return "Claude";
  }
  const gm = lower.match(/gemini-(\d+)/);
  if (gm) return `Gemini ${gm[1]}`;
  if (lower.startsWith("gemma-")) return "Gemma";
  if (lower.startsWith("genie-")) return "Genie";
  return "Gemini";
}

function inferEstimatedPricing(apiModelId, family, existingModels, fallbackRules) {
  const lower = apiModelId.toLowerCase();

  // 1. Check same-family peer with matching tier keyword
  const tierKeywords = ["flash-lite", "lite", "flash", "hydrogen", "neon", "carbon", "pro", "opus", "haiku", "sonnet"];
  const matchedKeyword = tierKeywords.find((kw) => lower.includes(kw));
  if (matchedKeyword) {
    const peer = existingModels.find(
      (m) =>
        m.family === family &&
        m.id.toLowerCase().includes(matchedKeyword) &&
        m.pricing &&
        typeof m.pricing.input_per_1m_usd === "number" &&
        typeof m.pricing.output_per_1m_usd === "number"
    );
    if (peer) {
      return {
        input_per_1m_usd: peer.pricing.input_per_1m_usd,
        output_per_1m_usd: peer.pricing.output_per_1m_usd,
        cached_input_per_1m_usd: peer.pricing.cached_input_per_1m_usd ?? Number((peer.pricing.input_per_1m_usd * 0.25).toFixed(4)),
        thinking_billed_as_output: Boolean(peer.pricing.thinking_billed_as_output),
        currency: "USD",
        pricing_source: "estimated",
        notes: `Estimated from same-family peer ${peer.id}. Pending manual pricing verification.`
      };
    }
  }

  // 2. Fallback to normalization_rules.fallback_pricing
  const rules = Array.isArray(fallbackRules?.rules) ? fallbackRules.rules : [];
  for (const rule of rules) {
    const tokens = Array.isArray(rule.match_any) ? rule.match_any : [];
    if (tokens.some((t) => lower.includes(String(t).toLowerCase()))) {
      const input = Number(rule.input_per_1m_usd ?? 1.25);
      const output = Number(rule.output_per_1m_usd ?? 10.0);
      const ratio = Number(rule.cached_ratio ?? 0.25);
      return {
        input_per_1m_usd: input,
        output_per_1m_usd: output,
        cached_input_per_1m_usd: Number((input * ratio).toFixed(4)),
        thinking_billed_as_output: !lower.includes("claude"),
        currency: "USD",
        pricing_source: "estimated",
        notes: `Estimated via fallback pricing rule (${tokens.join("/")}). Pending manual pricing verification.`
      };
    }
  }

  // 3. Default fallback
  const def = fallbackRules?.default ?? { input_per_1m_usd: 1.25, cached_ratio: 0.25, output_per_1m_usd: 10.0 };
  const input = Number(def.input_per_1m_usd ?? 1.25);
  const output = Number(def.output_per_1m_usd ?? 10.0);
  const ratio = Number(def.cached_ratio ?? 0.25);
  return {
    input_per_1m_usd: input,
    output_per_1m_usd: output,
    cached_input_per_1m_usd: Number((input * ratio).toFixed(4)),
    thinking_billed_as_output: !lower.includes("claude"),
    currency: "USD",
    pricing_source: "estimated",
    notes: "Estimated default fallback pricing. Pending manual pricing verification."
  };
}

function buildNewModelEntry(candidate, provider, existingModels, fallbackRules, now) {
  const apiModelId = candidate.api_model_id;
  const id = normalizeIdForCatalog(apiModelId, provider);
  const family = inferFamily(apiModelId, provider);
  const lower = apiModelId.toLowerCase();
  const isPreview = /(?:preview|exp|experimental|beta)/i.test(lower);
  const isLite = /(?:flash-lite|lite|haiku)/i.test(lower);
  const isFast = isLite || /(?:flash|hydrogen)/i.test(lower);
  const isFrontier = /(?:opus|carbon|neon|pro)/i.test(lower);
  const pricing = inferEstimatedPricing(apiModelId, family, existingModels, fallbackRules);
  const dateStr = now.slice(0, 10);

  const aliases = new Set();
  if (apiModelId !== id) aliases.add(apiModelId);
  const hyphenAlias = id.replace(/\./g, "-");
  if (hyphenAlias !== id) aliases.add(hyphenAlias);

  const docsUrl =
    provider === "anthropic"
      ? "https://docs.anthropic.com/en/docs/about-claude/models"
      : "https://ai.google.dev/gemini-api/docs/models";

  return {
    id,
    provider,
    api_model_id: apiModelId,
    aliases: Array.from(aliases),
    display_name: candidate.display_name || apiModelId,
    family,
    codename: null,
    lifecycle: isPreview ? "preview" : "active",
    deprecated_date: null,
    replacement_model_id: null,
    featured: false,
    needs_review: true,
    pricing_source: "estimated",
    first_seen_at: now,
    last_seen_in_api_at: now,
    missing_streak: 0,
    summary: candidate.description || `Auto-discovered ${provider} model (${apiModelId}) from official API catalog.`,
    specs: {
      context_window_tokens: Number(candidate.input_token_limit) > 0 ? Number(candidate.input_token_limit) : provider === "anthropic" ? 200000 : 1048576,
      max_output_tokens: Number(candidate.output_token_limit) > 0 ? Number(candidate.output_token_limit) : provider === "anthropic" ? 16384 : 65536,
      supports_thinking: !isLite,
      thinking_levels: isLite ? ["off"] : ["low", "medium", "high"],
      implicit_cache_min_tokens: provider === "anthropic" ? 1024 : 4096,
      speed_tier: isLite ? "ultra-fast" : isFast ? "fast" : isFrontier ? "deliberate" : "balanced",
      reasoning_tier: isLite ? "lightweight" : isFrontier ? "frontier" : isFast ? "standard" : "high",
      modalities_in: ["text", "image"],
      modalities_out: ["text", "code"]
    },
    pricing,
    quota_profile: {
      shared_bucket_cost_tier: isLite ? "minimal" : isFast ? "low" : isFrontier ? "high" : "medium",
      relative_weight: isLite ? 0.25 : isFast ? 0.5 : isFrontier ? 3.0 : 1.5,
      bucket_name: provider === "anthropic" ? "anthropic-api" : "shared-5h-7d-standard",
      notes: "Auto-initialized quota profile pending manual review."
    },
    availability: {
      products: provider === "anthropic" ? ["vertex-ai"] : ["ai-studio"],
      plans: ["api"]
    },
    task_fit: {
      architecture: isFrontier ? 4 : 2,
      multi_file_execution: isFrontier ? 4 : 3,
      long_context: 4,
      batch_api: isFast ? 5 : 3,
      quick_qa: isFast ? 5 : 3
    },
    best_for: [
      `Auto-detected ${family} workloads pending manual curation`
    ],
    not_recommended_for: [
      "Unverified production billing until pricing is manually confirmed"
    ],
    orchestrator_pairings: [],
    history: [
      {
        date: dateStr,
        change_type: "added",
        summary: `Auto-discovered ${apiModelId} via official API catalog sync.`,
        official_source_url: docsUrl
      }
    ],
    official_source_urls: [docsUrl],
    ...(provider === "google"
      ? {
          channels: {
            gemini_api_key: {
              available: true,
              lifecycle: isPreview ? "preview" : "active",
              billing_mode: "tiered_api_key",
              missing_streak: 0,
              last_seen_at: now
            }
          }
        }
      : {}),
    verified_at: now
  };
}

function buildLookupIndex(models) {
  const index = new Map();
  for (const m of models) {
    const keys = [m.id, m.api_model_id, ...(Array.isArray(m.aliases) ? m.aliases : [])];
    for (const k of keys) {
      if (k) index.set(String(k).toLowerCase(), m);
    }
  }
  return index;
}

export function syncCatalog({
  curatedModels,
  catalogState = { version: 1, updated_at: null, models: {} },
  apiModelsDiff = [],
  anthropicApiModels = [],
  apiCatalogHealth = {},
  now = new Date().toISOString()
}) {
  const nextCurated = JSON.parse(JSON.stringify(curatedModels));
  const nextState = JSON.parse(JSON.stringify(catalogState || { version: 1, updated_at: null, models: {} }));
  if (!nextState.models || typeof nextState.models !== "object") {
    nextState.models = {};
  }

  const changes = {
    added: [],
    deprecated: [],
    removed: [],
    recovered: []
  };

  let curatedChanged = false;
  const fallbackRules = nextCurated.normalization_rules?.fallback_pricing;
  const index = buildLookupIndex(nextCurated.models);

  // 1. Discover new Google models from /v1beta/models
  const googleHealthy = Boolean(
    apiCatalogHealth?.google?.ok &&
    apiCatalogHealth.google.status === 200 &&
    apiModelsDiff.length >= 10
  );

  const googleApiSet = new Set(apiModelsDiff.map((m) => String(m.api_model_id).toLowerCase()));

  if (apiModelsDiff.length > 0) {
    for (const candidate of apiModelsDiff) {
      const key = String(candidate.api_model_id || "").toLowerCase();
      if (!key || index.has(key)) continue;
      const newEntry = buildNewModelEntry(candidate, "google", nextCurated.models, fallbackRules, now);
      if (index.has(newEntry.id.toLowerCase())) continue;
      nextCurated.models.push(newEntry);
      index.set(key, newEntry);
      index.set(newEntry.id.toLowerCase(), newEntry);
      nextState.models[newEntry.id] = {
        missing_streak: 0,
        last_seen_in_api_at: now
      };
      changes.added.push({ id: newEntry.id, provider: "google", api_model_id: newEntry.api_model_id });
      curatedChanged = true;
    }
  }

  // 2. Discover new Anthropic models from /v1/models (when configured)
  if (anthropicApiModels.length > 0) {
    for (const candidate of anthropicApiModels) {
      const key = String(candidate.api_model_id || "").toLowerCase();
      if (!key || index.has(key)) continue;
      const normalizedKey = normalizeIdForCatalog(key, "anthropic");
      if (index.has(normalizedKey)) continue;
      const newEntry = buildNewModelEntry(candidate, "anthropic", nextCurated.models, fallbackRules, now);
      nextCurated.models.push(newEntry);
      index.set(key, newEntry);
      index.set(newEntry.id.toLowerCase(), newEntry);
      nextState.models[newEntry.id] = {
        missing_streak: 0,
        last_seen_in_api_at: now
      };
      changes.added.push({ id: newEntry.id, provider: "anthropic", api_model_id: newEntry.api_model_id });
      curatedChanged = true;
    }
  }

  // 3. Debounced lifecycle transition for Google AI Studio models when /v1beta/models is healthy
  if (googleHealthy) {
    const dateStr = now.slice(0, 10);
    for (const model of nextCurated.models) {
      if (model.provider !== "google") continue;
      if (!model.availability?.products?.includes("ai-studio")) continue;
      if (model.lifecycle !== "active" && model.lifecycle !== "preview" && model.lifecycle !== "deprecated") {
        continue;
      }

      const candidateKeys = [
        model.api_model_id,
        model.id,
        ...(Array.isArray(model.aliases) ? model.aliases : [])
      ]
        .filter(Boolean)
        .map((k) => String(k).toLowerCase());

      const isPresent = candidateKeys.some((k) => googleApiSet.has(k));
      const stateEntry = nextState.models[model.id] || {
        missing_streak: Number(model.missing_streak ?? 0),
        last_seen_in_api_at: model.last_seen_in_api_at ?? null,
        channels: {}
      };
      if (!stateEntry.channels || typeof stateEntry.channels !== "object") {
        stateEntry.channels = {};
      }
      const chState = stateEntry.channels.gemini_api_key || {
        missing_streak: Number(model.channels?.gemini_api_key?.missing_streak ?? stateEntry.missing_streak ?? 0),
        last_seen_at: model.channels?.gemini_api_key?.last_seen_at ?? stateEntry.last_seen_in_api_at ?? null
      };

      if (isPresent) {
        if (chState.missing_streak > 0 || stateEntry.missing_streak > 0) {
          changes.recovered.push({ id: model.id, channel: "gemini_api_key", prev_streak: Math.max(chState.missing_streak, stateEntry.missing_streak) });
        }
        stateEntry.missing_streak = 0;
        stateEntry.last_seen_in_api_at = now;
        chState.missing_streak = 0;
        chState.last_seen_at = now;
        stateEntry.channels.gemini_api_key = chState;
        if (model.channels?.gemini_api_key) {
          model.channels.gemini_api_key.missing_streak = 0;
          model.channels.gemini_api_key.last_seen_at = now;
        }
        nextState.models[model.id] = stateEntry;
        continue;
      }

      // Missing in healthy /v1beta/models response — update ONLY gemini_api_key channel state
      const nextStreak = Number(chState.missing_streak ?? 0) + 1;
      stateEntry.missing_streak = nextStreak;
      chState.missing_streak = nextStreak;
      stateEntry.channels.gemini_api_key = chState;
      nextState.models[model.id] = stateEntry;

      // Determine whether any other channel (e.g. gcp_vertex_adc, google_oauth) remains active/preview
      const hasOtherActiveChannel = Boolean(
        model.channels &&
          Object.entries(model.channels).some(
            ([chId, ch]) =>
              chId !== "gemini_api_key" &&
              ch?.available !== false &&
              (ch?.lifecycle === "active" || ch?.lifecycle === "preview")
          )
      );

      if (nextStreak >= 3) {
        const chTarget = model.channels?.gemini_api_key;
        const currentChLifecycle = chTarget?.lifecycle ?? model.lifecycle;

        if (currentChLifecycle === "active" || currentChLifecycle === "preview") {
          if (chTarget) {
            chTarget.lifecycle = "deprecated";
            chTarget.missing_streak = nextStreak;
          }
          if (!hasOtherActiveChannel) {
            model.lifecycle = "deprecated";
            model.deprecated_date = model.deprecated_date || dateStr;
            model.missing_streak = nextStreak;
          }
          model.history = Array.isArray(model.history) ? model.history : [];
          model.history.unshift({
            date: dateStr,
            change_type: "deprecated",
            summary: "No longer listed in Gemini API /v1beta/models (gemini_api_key missing_streak >= 3).",
            official_source_url: "https://ai.google.dev/gemini-api/docs/models"
          });
          changes.deprecated.push({ id: model.id, channel: "gemini_api_key", missing_streak: nextStreak });
          curatedChanged = true;
        } else if (currentChLifecycle === "deprecated" && nextStreak >= 6) {
          if (chTarget) {
            chTarget.lifecycle = "removed";
            chTarget.available = false;
            chTarget.missing_streak = nextStreak;
          }
          if (!hasOtherActiveChannel && !model.removed_date) {
            model.lifecycle = "removed";
            model.removed_date = dateStr;
            model.missing_streak = nextStreak;
          }
          model.history = Array.isArray(model.history) ? model.history : [];
          model.history.unshift({
            date: dateStr,
            change_type: "removed",
            summary: "Confirmed removed from Gemini API /v1beta/models (gemini_api_key); historical pricing preserved.",
            official_source_url: "https://ai.google.dev/gemini-api/docs/models"
          });
          changes.removed.push({ id: model.id, channel: "gemini_api_key", missing_streak: nextStreak });
          curatedChanged = true;
        }
      }
    }
  }

  nextState.updated_at = now;
  if (curatedChanged) {
    nextCurated.catalog_revision = Number(nextCurated.catalog_revision ?? 0) + 1;
    nextCurated.generated_at = now;
  }

  return {
    curatedModels: nextCurated,
    catalogState: nextState,
    curatedChanged,
    changes
  };
}

export function formatTelegramCatalogSummary(changes, revision) {
  const total = changes.added.length + changes.deprecated.length + changes.removed.length;
  if (total === 0) return null;

  const lines = [`🔄 ModelCraft Catalog Sync (rev ${revision ?? "?"})`];
  if (changes.added.length > 0) {
    lines.push(`➕ Added (${changes.added.length}): ${changes.added.map((m) => m.id).join(", ")}`);
  }
  if (changes.deprecated.length > 0) {
    lines.push(`⚠️ Deprecated (${changes.deprecated.length}): ${changes.deprecated.map((m) => m.id).join(", ")}`);
  }
  if (changes.removed.length > 0) {
    lines.push(`🗄️ Removed (${changes.removed.length}): ${changes.removed.map((m) => m.id).join(", ")}`);
  }
  lines.push("SSOT: https://modelcraft.dev/data/v1/models.json");
  return lines.join("\n");
}
