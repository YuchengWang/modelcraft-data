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
  if (provider === "openai") {
    if (lower.includes("codex")) return "GPT Codex";
    const gptm = lower.match(/gpt-(\d+(?:\.\d+)?)/);
    if (gptm) return `GPT-${gptm[1]}`;
    const om = lower.match(/\b(o\d+)\b/);
    if (om) return om[1].toUpperCase();
    return "OpenAI";
  }
  const gm = lower.match(/gemini-(\d+)/);
  if (gm) return `Gemini ${gm[1]}`;
  if (lower.startsWith("gemma-")) return "Gemma";
  if (lower.startsWith("genie-")) return "Genie";
  return "Gemini";
}

function lookupLitellmPrice(candidates, litellmPrices) {
  if (!litellmPrices || typeof litellmPrices !== "object") return null;
  for (const raw of candidates) {
    if (!raw) continue;
    const key = String(raw).trim().toLowerCase();
    if (litellmPrices[key]) return litellmPrices[key];
  }
  return null;
}

function inferEstimatedPricing(apiModelId, family, existingModels, fallbackRules, litellmPrice = null) {
  const lower = apiModelId.toLowerCase();

  // 0. Prefer community-maintained LiteLLM price table when available (still marked estimated pending review)
  if (litellmPrice && typeof litellmPrice.input_per_1m_usd === "number" && typeof litellmPrice.output_per_1m_usd === "number") {
    return {
      input_per_1m_usd: litellmPrice.input_per_1m_usd,
      output_per_1m_usd: litellmPrice.output_per_1m_usd,
      cached_input_per_1m_usd:
        typeof litellmPrice.cached_input_per_1m_usd === "number"
          ? litellmPrice.cached_input_per_1m_usd
          : Number((litellmPrice.input_per_1m_usd * 0.25).toFixed(4)),
      thinking_billed_as_output: !lower.includes("claude"),
      currency: "USD",
      pricing_source: "estimated",
      notes: "Pre-filled from LiteLLM community price table. Pending manual pricing verification."
    };
  }

  // 1. Check same-family peer with matching tier keyword
  const tierKeywords = ["flash-lite", "lite", "flash", "hydrogen", "neon", "carbon", "pro", "opus", "haiku", "sonnet", "codex", "mini"];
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

function buildNewModelEntry(candidate, provider, existingModels, fallbackRules, now, litellmPrices = {}) {
  const apiModelId = candidate.api_model_id;
  const id = normalizeIdForCatalog(apiModelId, provider);
  const family = inferFamily(apiModelId, provider);
  const lower = apiModelId.toLowerCase();
  const isPreview = /(?:preview|exp|experimental|beta)/i.test(lower);
  const isLite = /(?:flash-lite|lite|haiku|mini|nano)/i.test(lower);
  const isFast = isLite || /(?:flash|hydrogen)/i.test(lower);
  const isFrontier = /(?:opus|carbon|neon|pro|o3|gpt-5|codex)/i.test(lower) && !isLite;
  const litellmHint = lookupLitellmPrice([apiModelId, id], litellmPrices);
  const pricing = inferEstimatedPricing(apiModelId, family, existingModels, fallbackRules, litellmHint);
  const dateStr = now.slice(0, 10);

  const aliases = new Set();
  if (apiModelId !== id) aliases.add(apiModelId);
  const hyphenAlias = id.replace(/\./g, "-");
  if (hyphenAlias !== id) aliases.add(hyphenAlias);

  const docsUrl =
    provider === "anthropic"
      ? "https://docs.anthropic.com/en/docs/about-claude/models"
      : provider === "openai"
        ? "https://platform.openai.com/docs/models"
        : "https://ai.google.dev/gemini-api/docs/models";

  const defaultCtx = provider === "anthropic" ? 200000 : provider === "openai" ? 200000 : 1048576;
  const defaultOut = provider === "anthropic" ? 16384 : provider === "openai" ? 32768 : 65536;
  const bucketName =
    provider === "anthropic"
      ? "anthropic-api"
      : provider === "openai"
        ? "openai-api"
        : "shared-5h-7d-standard";
  const products =
    provider === "anthropic"
      ? ["anthropic-api"]
      : provider === "openai"
        ? ["openai-api"]
        : ["ai-studio"];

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
      context_window_tokens: Number(candidate.input_token_limit) > 0 ? Number(candidate.input_token_limit) : (litellmHint?.max_input_tokens ?? defaultCtx),
      max_output_tokens: Number(candidate.output_token_limit) > 0 ? Number(candidate.output_token_limit) : (litellmHint?.max_output_tokens ?? defaultOut),
      supports_thinking: !isLite,
      thinking_levels: isLite ? ["off"] : ["low", "medium", "high"],
      implicit_cache_min_tokens: provider === "anthropic" || provider === "openai" ? 1024 : 4096,
      speed_tier: isLite ? "ultra-fast" : isFast ? "fast" : isFrontier ? "deliberate" : "balanced",
      reasoning_tier: isLite ? "lightweight" : isFrontier ? "frontier" : isFast ? "standard" : "high",
      modalities_in: ["text", "image"],
      modalities_out: ["text", "code"]
    },
    pricing,
    quota_profile: {
      shared_bucket_cost_tier: isLite ? "minimal" : isFast ? "low" : isFrontier ? "high" : "medium",
      relative_weight: isLite ? 0.25 : isFast ? 0.5 : isFrontier ? 3.0 : 1.5,
      bucket_name: bucketName,
      notes: "Auto-initialized quota profile pending manual review."
    },
    availability: {
      products,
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

function discoverProviderModels({
  candidates,
  provider,
  nextCurated,
  nextState,
  index,
  fallbackRules,
  litellmPrices,
  changes,
  now
}) {
  let changed = false;
  for (const candidate of candidates) {
    const key = String(candidate.api_model_id || "").toLowerCase();
    if (!key || index.has(key)) continue;
    const normalizedKey = normalizeIdForCatalog(key, provider);
    if (index.has(normalizedKey)) continue;
    const newEntry = buildNewModelEntry(candidate, provider, nextCurated.models, fallbackRules, now, litellmPrices);
    if (index.has(newEntry.id.toLowerCase())) continue;
    nextCurated.models.push(newEntry);
    index.set(key, newEntry);
    index.set(newEntry.id.toLowerCase(), newEntry);
    nextState.models[newEntry.id] = {
      missing_streak: 0,
      last_seen_in_api_at: now
    };
    changes.added.push({
      id: newEntry.id,
      provider,
      api_model_id: newEntry.api_model_id,
      pricing_notes: newEntry.pricing?.notes ?? ""
    });
    changed = true;
  }
  return changed;
}

function reconcileSimpleProviderLifecycle({
  models,
  provider,
  apiModelSet,
  nextState,
  changes,
  sourceLabel,
  officialDocsUrl,
  now
}) {
  let changed = false;
  const dateStr = now.slice(0, 10);
  for (const model of models) {
    if (model.provider !== provider) continue;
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

    const isPresent = candidateKeys.some((k) => apiModelSet.has(k));
    const stateEntry = nextState.models[model.id] || {
      missing_streak: Number(model.missing_streak ?? 0),
      last_seen_in_api_at: model.last_seen_in_api_at ?? null
    };

    if (isPresent) {
      if (stateEntry.missing_streak > 0) {
        changes.recovered.push({ id: model.id, provider, prev_streak: stateEntry.missing_streak });
      }
      stateEntry.missing_streak = 0;
      stateEntry.last_seen_in_api_at = now;
      model.missing_streak = 0;
      model.last_seen_in_api_at = now;
      nextState.models[model.id] = stateEntry;
      continue;
    }

    const nextStreak = Number(stateEntry.missing_streak ?? 0) + 1;
    stateEntry.missing_streak = nextStreak;
    nextState.models[model.id] = stateEntry;

    if (nextStreak >= 3) {
      if (model.lifecycle === "active" || model.lifecycle === "preview") {
        model.lifecycle = "deprecated";
        model.deprecated_date = model.deprecated_date || dateStr;
        model.missing_streak = nextStreak;
        model.history = Array.isArray(model.history) ? model.history : [];
        model.history.unshift({
          date: dateStr,
          change_type: "deprecated",
          summary: `No longer listed in ${sourceLabel} (missing_streak >= 3).`,
          official_source_url: officialDocsUrl
        });
        changes.deprecated.push({ id: model.id, provider, missing_streak: nextStreak });
        changed = true;
      } else if (model.lifecycle === "deprecated" && nextStreak >= 6 && !model.removed_date) {
        model.lifecycle = "removed";
        model.removed_date = dateStr;
        model.missing_streak = nextStreak;
        model.history = Array.isArray(model.history) ? model.history : [];
        model.history.unshift({
          date: dateStr,
          change_type: "removed",
          summary: `Confirmed removed from ${sourceLabel}; historical pricing preserved.`,
          official_source_url: officialDocsUrl
        });
        changes.removed.push({ id: model.id, provider, missing_streak: nextStreak });
        changed = true;
      }
    }
  }
  return changed;
}

export function detectPricingAlerts(models, litellmPrices = {}) {
  const needsReview = [];
  const pricingDrifts = [];
  const eps = 0.0001;

  for (const model of models) {
    if (model.lifecycle !== "active" && model.lifecycle !== "preview") continue;
    if (model.needs_review === true) {
      needsReview.push({
        id: model.id,
        provider: model.provider,
        input: model.pricing?.input_per_1m_usd ?? null,
        output: model.pricing?.output_per_1m_usd ?? null
      });
    }

    const ref = lookupLitellmPrice(
      [model.api_model_id, model.id, ...(Array.isArray(model.aliases) ? model.aliases : [])],
      litellmPrices
    );
    if (!ref || !model.pricing) continue;
    const localIn = model.pricing.input_per_1m_usd;
    const localOut = model.pricing.output_per_1m_usd;
    if (typeof localIn !== "number" || typeof localOut !== "number") continue;

    const inDiff = Math.abs(localIn - ref.input_per_1m_usd) > eps;
    const outDiff = Math.abs(localOut - ref.output_per_1m_usd) > eps;
    if (inDiff || outDiff) {
      pricingDrifts.push({
        id: model.id,
        provider: model.provider,
        local: { input: localIn, output: localOut },
        litellm: { input: ref.input_per_1m_usd, output: ref.output_per_1m_usd }
      });
    }
  }

  return { needsReview, pricingDrifts };
}

export function syncCatalog({
  curatedModels,
  catalogState = { version: 1, updated_at: null, models: {} },
  apiModelsDiff = [],
  anthropicApiModels = [],
  openaiApiModels = [],
  litellmPrices = {},
  agyDocsMatrix = [],
  claudeCodeSubIds = [],
  codexSubIds = [],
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

  // 1. Discover new Google, Anthropic & OpenAI models
  const googleHealthy = Boolean(
    apiCatalogHealth?.google?.ok &&
    apiCatalogHealth.google.status === 200 &&
    apiModelsDiff.length >= 10
  );
  const anthropicHealthy = Boolean(
    apiCatalogHealth?.anthropic?.ok &&
    apiCatalogHealth.anthropic.status === 200 &&
    anthropicApiModels.length >= 2
  );
  const openaiHealthy = Boolean(
    apiCatalogHealth?.openai?.ok &&
    apiCatalogHealth.openai.status === 200 &&
    openaiApiModels.length >= 2
  );

  const googleApiSet = new Set(apiModelsDiff.map((m) => String(m.api_model_id).toLowerCase()));
  const anthropicApiSet = new Set(anthropicApiModels.map((m) => String(m.api_model_id).toLowerCase()));
  const openaiApiSet = new Set(openaiApiModels.map((m) => String(m.api_model_id).toLowerCase()));

  if (apiModelsDiff.length > 0) {
    if (discoverProviderModels({ candidates: apiModelsDiff, provider: "google", nextCurated, nextState, index, fallbackRules, litellmPrices, changes, now })) {
      curatedChanged = true;
    }
  }
  if (anthropicApiModels.length > 0) {
    if (discoverProviderModels({ candidates: anthropicApiModels, provider: "anthropic", nextCurated, nextState, index, fallbackRules, litellmPrices, changes, now })) {
      curatedChanged = true;
    }
  }
  if (openaiApiModels.length > 0) {
    if (discoverProviderModels({ candidates: openaiApiModels, provider: "openai", nextCurated, nextState, index, fallbackRules, litellmPrices, changes, now })) {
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

  // 3b. Debounced lifecycle transition for Anthropic & OpenAI models
  if (anthropicHealthy) {
    if (
      reconcileSimpleProviderLifecycle({
        models: nextCurated.models,
        provider: "anthropic",
        apiModelSet: anthropicApiSet,
        nextState,
        changes,
        sourceLabel: "Anthropic API /v1/models",
        officialDocsUrl: "https://docs.anthropic.com/en/docs/about-claude/models",
        now
      })
    ) {
      curatedChanged = true;
    }
  }
  if (openaiHealthy) {
    if (
      reconcileSimpleProviderLifecycle({
        models: nextCurated.models,
        provider: "openai",
        apiModelSet: openaiApiSet,
        nextState,
        changes,
        sourceLabel: "OpenAI API /v1/models",
        officialDocsUrl: "https://platform.openai.com/docs/models",
        now
      })
    ) {
      curatedChanged = true;
    }
  }

  // 4. Sync Antigravity consumer plan availability from official docs matrix (models.md)
  // Guarded with missing_streak debounce and bulk-removal circuit breaker so doc wording
  // changes (e.g. "Gemini 4 Hydrogen" -> "Gemini Hydrogen") never strip live models in one run.
  const AGY_REMOVE_THRESHOLD = 3;
  if (Array.isArray(agyDocsMatrix) && agyDocsMatrix.length >= 4) {
    const agyMap = new Map();
    for (const row of agyDocsMatrix) {
      const rowKeys = [row.id, ...(Array.isArray(row.aliases) ? row.aliases : [])].filter(Boolean);
      for (const rk of rowKeys) {
        const lower = String(rk).toLowerCase();
        agyMap.set(lower, row);
        agyMap.set(lower.replace(/\./g, "-"), row);
      }
    }
    const missingAgyCandidates = [];
    for (const model of nextCurated.models) {
      const keySet = new Set(
        [model.id, model.api_model_id, ...(Array.isArray(model.aliases) ? model.aliases : [])]
          .filter(Boolean)
          .map((k) => String(k).toLowerCase())
      );
      if (model.provider === "google" && model.codename) {
        keySet.add(`gemini-${String(model.codename).toLowerCase().replace(/[^a-z0-9.]+/g, "-")}`);
      }
      const row = Array.from(keySet).map((k) => agyMap.get(k)).find(Boolean);
      const products = Array.isArray(model.availability?.products) ? [...model.availability.products] : [];
      const hasAgy = products.includes("agy");
      const consumerAvailable = Boolean(row && (row.free || row.pro || row.ultra));

      const stateEntry = nextState.models[model.id] || {
        missing_streak: Number(model.missing_streak ?? 0),
        last_seen_in_api_at: model.last_seen_in_api_at ?? null,
        channels: {}
      };
      if (!stateEntry.channels || typeof stateEntry.channels !== "object") {
        stateEntry.channels = {};
      }
      const oauthState = stateEntry.channels.google_oauth || {
        missing_streak: Number(model.channels?.google_oauth?.missing_streak ?? 0),
        last_seen_at: model.channels?.google_oauth?.last_seen_at ?? null
      };

      if (consumerAvailable) {
        if (!hasAgy) {
          model.availability.products = [...products, "agy"];
          curatedChanged = true;
        }
        const plans = new Set(Array.isArray(model.availability?.plans) ? model.availability.plans : []);
        row.free ? plans.add("free") : plans.delete("free");
        row.pro ? plans.add("pro") : plans.delete("pro");
        row.ultra ? plans.add("ultra") : plans.delete("ultra");
        const nextPlans = Array.from(plans);
        if (JSON.stringify(nextPlans) !== JSON.stringify(model.availability?.plans || [])) {
          model.availability.plans = nextPlans;
          curatedChanged = true;
        }
        if (oauthState.missing_streak > 0) {
          changes.recovered.push({ id: model.id, channel: "google_oauth", prev_streak: oauthState.missing_streak });
        }
        oauthState.missing_streak = 0;
        oauthState.last_seen_at = now;
        stateEntry.channels.google_oauth = oauthState;
        nextState.models[model.id] = stateEntry;
        model.channels = model.channels || {};
        if (!model.channels.google_oauth || model.channels.google_oauth.available !== true || model.channels.google_oauth.lifecycle !== "active" || model.channels.google_oauth.missing_streak !== 0) {
          model.channels.google_oauth = {
            ...(model.channels.google_oauth || {}),
            available: true,
            lifecycle: "active",
            last_seen_at: now,
            missing_streak: 0
          };
          curatedChanged = true;
        }
      } else if (hasAgy) {
        missingAgyCandidates.push({ model, products, stateEntry, oauthState });
      }
    }

    // Circuit breaker: refuse bulk removal when 2+ active agy models vanish in a single sync
    if (missingAgyCandidates.length >= 2) {
      console.warn(
        `[catalog-sync] AGY circuit breaker tripped: ${missingAgyCandidates.length} active agy models unmatched in docs matrix (${missingAgyCandidates.map((c) => c.model.id).join(", ")}); skipping removal.`
      );
    } else {
      for (const { model, products, stateEntry, oauthState } of missingAgyCandidates) {
        const nextStreak = Number(oauthState.missing_streak ?? 0) + 1;
        oauthState.missing_streak = nextStreak;
        stateEntry.channels.google_oauth = oauthState;
        nextState.models[model.id] = stateEntry;
        model.channels = model.channels || {};
        model.channels.google_oauth = {
          ...(model.channels.google_oauth || {}),
          missing_streak: nextStreak
        };
        if (nextStreak >= AGY_REMOVE_THRESHOLD) {
          model.availability.products = products.filter((p) => p !== "agy");
          model.channels.google_oauth.available = false;
          model.channels.google_oauth.lifecycle = "removed";
          changes.removed.push({ id: model.id, channel: "google_oauth", missing_streak: nextStreak });
          curatedChanged = true;
        }
      }
    }
  }

  // 4b. Sync Claude Code & Codex CLI subscription products from official docs
  const syncDocProductSet = (provider, productTag, liveIds) => {
    if (!Array.isArray(liveIds) || liveIds.length < 2) return;
    const liveSet = new Set(liveIds.map((s) => s.toLowerCase()));
    for (const model of nextCurated.models) {
      if (model.provider !== provider) continue;
      const keys = [model.id, model.api_model_id, ...(Array.isArray(model.aliases) ? model.aliases : [])]
        .filter(Boolean)
        .map((k) => String(k).toLowerCase());
      const isSupported = keys.some((k) => liveSet.has(k));
      const products = Array.isArray(model.availability?.products) ? [...model.availability.products] : [];
      const hasTag = products.includes(productTag);
      if (isSupported && !hasTag) {
        model.availability.products = [...products, productTag];
        const plans = new Set(Array.isArray(model.availability?.plans) ? model.availability.plans : []);
        plans.add("pro");
        plans.add("ultra");
        model.availability.plans = Array.from(plans);
        curatedChanged = true;
      } else if (!isSupported && hasTag) {
        model.availability.products = products.filter((p) => p !== productTag);
        curatedChanged = true;
      }
    }
  };
  syncDocProductSet("anthropic", "claude-code", claudeCodeSubIds);
  syncDocProductSet("openai", "codex-cli", codexSubIds);

  // 5. Price comparison & needs_review alerts (deduplicated via catalogState digest)
  const pricingAlerts = detectPricingAlerts(nextCurated.models, litellmPrices);
  const alertDigest = JSON.stringify({
    needsReview: pricingAlerts.needsReview.map((m) => m.id),
    drifts: pricingAlerts.pricingDrifts.map((d) => `${d.id}:${d.local.input}/${d.local.output}->${d.litellm.input}/${d.litellm.output}`)
  });
  const hasPricingPayload = pricingAlerts.needsReview.length > 0 || pricingAlerts.pricingDrifts.length > 0;
  const shouldAlertPricing = hasPricingPayload && nextState.last_pricing_alert_digest !== alertDigest;
  if (shouldAlertPricing) {
    nextState.last_pricing_alert_digest = alertDigest;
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
    changes,
    pricingAlerts,
    shouldAlertPricing
  };
}

export function formatTelegramCatalogSummary(changes, revision, pricingAlerts = null, includePricingAlerts = false) {
  const hasCatalogChanges = changes.added.length + changes.deprecated.length + changes.removed.length > 0;
  const needsReview = includePricingAlerts && pricingAlerts?.needsReview ? pricingAlerts.needsReview : [];
  const drifts = includePricingAlerts && pricingAlerts?.pricingDrifts ? pricingAlerts.pricingDrifts : [];
  if (!hasCatalogChanges && needsReview.length === 0 && drifts.length === 0) return null;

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
  if (needsReview.length > 0) {
    lines.push(
      `📝 Pricing Review Needed (${needsReview.length}): ${needsReview
        .slice(0, 8)
        .map((m) => `${m.id} ($${m.input ?? "?"}/$${m.output ?? "?"})`)
        .join(", ")}`
    );
  }
  if (drifts.length > 0) {
    lines.push(
      `💲 LiteLLM Price Drift (${drifts.length}):\n` +
        drifts
          .slice(0, 6)
          .map((d) => `  • ${d.id}: $${d.local.input}/$${d.local.output} → $${d.litellm.input}/$${d.litellm.output}`)
          .join("\n")
    );
  }
  lines.push("SSOT: https://modelcraft.dev/data/v1/models.json");
  return lines.join("\n");
}
