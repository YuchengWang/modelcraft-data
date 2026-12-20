import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatTelegramCatalogSummary,
  loadCatalogState,
  saveCatalogState,
  syncCatalog
} from "./catalog-sync.mjs";
import { parseAgyModelsOutput, reconcileAgyModels } from "./sync-local-subscriptions.mjs";
import { validateAgainstSchema } from "./validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

async function loadFixtures() {
  const [rawCurated, rawSchema] = await Promise.all([
    readFile(path.join(REPO_ROOT, "data/curated/models.json"), "utf8"),
    readFile(path.join(REPO_ROOT, "data/schemas/v1/models.schema.json"), "utf8")
  ]);
  return {
    curated: JSON.parse(rawCurated),
    schema: JSON.parse(rawSchema)
  };
}

function buildHealthyGoogleCatalog(curated, omitIds = new Set()) {
  const list = curated.models
    .filter((m) => m.provider === "google" && m.availability?.products?.includes("ai-studio"))
    .filter((m) => !omitIds.has(m.id))
    .map((m) => ({
      api_model_id: m.api_model_id,
      display_name: m.display_name,
      input_token_limit: m.specs.context_window_tokens,
      output_token_limit: m.specs.max_output_tokens
    }));

  // Ensure >= 10 models so health check passes
  let pad = 1;
  while (list.length < 10) {
    const base = curated.models[0];
    list.push({
      api_model_id: `${base.api_model_id}`,
      display_name: `${base.display_name} (${pad++})`,
      input_token_limit: 1048576,
      output_token_limit: 65536
    });
  }
  return list;
}

test("auto-discovers new Google & Anthropic models with heuristic pricing and passes schema", async () => {
  const { curated, schema } = await loadFixtures();
  const apiModelsDiff = [
    ...buildHealthyGoogleCatalog(curated),
    {
      api_model_id: "gemini-4.2-flash-preview",
      display_name: "Gemini 4.2 Flash Preview",
      input_token_limit: 1048576,
      output_token_limit: 65536
    }
  ];
  const anthropicApiModels = [
    {
      api_model_id: "claude-sonnet-6.0",
      display_name: "Claude Sonnet 6.0"
    }
  ];

  const res = syncCatalog({
    curatedModels: curated,
    catalogState: { version: 1, updated_at: null, models: {} },
    apiModelsDiff,
    anthropicApiModels,
    apiCatalogHealth: {
      google: { ok: true, status: 200, totalCount: apiModelsDiff.length, chatCount: apiModelsDiff.length },
      anthropic: { ok: true, status: 200, count: 1 }
    },
    now: "2026-12-02T05:00:00.000Z"
  });

  assert.equal(res.curatedChanged, true);
  assert.equal(res.changes.added.length, 2);

  const newGoogle = res.curatedModels.models.find((m) => m.id === "gemini-4.2-flash-preview");
  assert.ok(newGoogle);
  assert.equal(newGoogle.lifecycle, "preview");
  assert.equal(newGoogle.needs_review, true);
  assert.equal(newGoogle.pricing_source, "estimated");
  assert.equal(newGoogle.pricing.pricing_source, "estimated");
  assert.equal(newGoogle.pricing.input_per_1m_usd, 0.3); // matched fallback_pricing rule for flash
  assert.ok(newGoogle.aliases.includes("gemini-4-2-flash-preview"));

  const newClaude = res.curatedModels.models.find((m) => m.id === "claude-sonnet-6-0");
  assert.ok(newClaude);
  assert.equal(newClaude.provider, "anthropic");
  assert.equal(newClaude.lifecycle, "active");
  assert.equal(newClaude.pricing_source, "estimated");
  assert.equal(newClaude.pricing.input_per_1m_usd, 3);

  const schemaErrors = validateAgainstSchema(res.curatedModels, schema);
  assert.deepEqual(schemaErrors, []);

  const tgText = formatTelegramCatalogSummary(res.changes, res.curatedModels.catalog_revision);
  assert.match(tgText, /Added \(2\)/);
});

test("debounces missing models (streak 1-2 no curated change, streak >=3 transitions & preserves pricing)", async () => {
  const { curated, schema } = await loadFixtures();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modelcraft-sync-test-"));

  try {
    const stateFile = path.join(tmpDir, "catalog-state.json");
    const targetId = "gemini-3.6-flash";
    const originalModel = curated.models.find((m) => m.id === targetId);
    assert.ok(originalModel);
    const originalPricing = JSON.parse(JSON.stringify(originalModel.pricing));

    const catalogWithoutTarget = buildHealthyGoogleCatalog(curated, new Set([targetId]));

    // Unhealthy response (< 10 models) must NOT increment missing_streak
    const unhealthyRes = syncCatalog({
      curatedModels: curated,
      catalogState: await loadCatalogState(stateFile),
      apiModelsDiff: catalogWithoutTarget.slice(0, 3),
      apiCatalogHealth: { google: { ok: true, status: 200, totalCount: 3, chatCount: 3 } },
      now: "2026-12-02T05:00:00.000Z"
    });
    assert.equal(unhealthyRes.curatedChanged, false);
    assert.equal(unhealthyRes.catalogState.models[targetId], undefined);

    // Streak 1 & 2: only updates state cache, curatedChanged remains false
    let state = await loadCatalogState(stateFile);
    for (const step of [1, 2]) {
      const r = syncCatalog({
        curatedModels: curated,
        catalogState: state,
        apiModelsDiff: catalogWithoutTarget,
        apiCatalogHealth: { google: { ok: true, status: 200, totalCount: catalogWithoutTarget.length, chatCount: catalogWithoutTarget.length } },
        now: `2026-12-02T05:${step}0:00.000Z`
      });
      assert.equal(r.curatedChanged, false);
      assert.equal(r.catalogState.models[targetId].missing_streak, step);
      await saveCatalogState(stateFile, r.catalogState);
      state = await loadCatalogState(stateFile);
    }

    // Streak 3: transitions lifecycle to deprecated & preserves pricing
    const r3 = syncCatalog({
      curatedModels: curated,
      catalogState: state,
      apiModelsDiff: catalogWithoutTarget,
      apiCatalogHealth: { google: { ok: true, status: 200, totalCount: catalogWithoutTarget.length, chatCount: catalogWithoutTarget.length } },
      now: "2026-12-02T05:30:00.000Z"
    });
    assert.equal(r3.curatedChanged, true);
    assert.equal(r3.changes.deprecated.length, 1);
    assert.equal(r3.changes.deprecated[0].id, targetId);

    const updatedModel = r3.curatedModels.models.find((m) => m.id === targetId);
    assert.equal(updatedModel.lifecycle, "deprecated");
    assert.equal(updatedModel.deprecated_date, "2026-12-02");
    assert.deepEqual(updatedModel.pricing, originalPricing);

    const schemaErrors = validateAgainstSchema(r3.curatedModels, schema);
    assert.deepEqual(schemaErrors, []);

    // Recovery when model reappears in API
    const fullCatalog = buildHealthyGoogleCatalog(curated);
    const recoveredRes = syncCatalog({
      curatedModels: r3.curatedModels,
      catalogState: r3.catalogState,
      apiModelsDiff: fullCatalog,
      apiCatalogHealth: { google: { ok: true, status: 200, totalCount: fullCatalog.length, chatCount: fullCatalog.length } },
      now: "2026-12-02T06:00:00.000Z"
    });
    assert.equal(recoveredRes.catalogState.models[targetId].missing_streak, 0);
    assert.equal(recoveredRes.catalogState.models[targetId].last_seen_in_api_at, "2026-12-02T06:00:00.000Z");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("isolates /v1beta/models missing_streak to gemini_api_key without degrading gcp_vertex_adc", async () => {
  const { curated, schema } = await loadFixtures();
  const targetId = "gemini-4-hydrogen";
  const catalogWithoutTarget = buildHealthyGoogleCatalog(curated, new Set([targetId]));

  let state = { version: 1, updated_at: null, models: {} };
  let res;
  for (const step of [1, 2, 3]) {
    res = syncCatalog({
      curatedModels: curated,
      catalogState: state,
      apiModelsDiff: catalogWithoutTarget,
      apiCatalogHealth: {
        google: {
          ok: true,
          status: 200,
          totalCount: catalogWithoutTarget.length,
          chatCount: catalogWithoutTarget.length
        }
      },
      now: `2026-12-02T07:${step}0:00.000Z`
    });
    state = res.catalogState;
  }

  assert.equal(res.curatedChanged, true);
  assert.equal(res.catalogState.models[targetId].channels.gemini_api_key.missing_streak, 3);

  const updatedModel = res.curatedModels.models.find((m) => m.id === targetId);
  assert.equal(updatedModel.channels.gemini_api_key.lifecycle, "deprecated");
  assert.equal(updatedModel.channels.gemini_api_key.missing_streak, 3);
  assert.equal(updatedModel.channels.gcp_vertex_adc.lifecycle, "active");
  assert.equal(updatedModel.channels.gcp_vertex_adc.available, true);
  assert.equal(updatedModel.lifecycle, "active");

  const schemaErrors = validateAgainstSchema(res.curatedModels, schema);
  assert.deepEqual(schemaErrors, []);
});

test("discovers OpenAI Codex models with LiteLLM pricing hints, detects drift, and deduplicates Telegram alerts", async () => {
  const { curated, schema } = await loadFixtures();
  const targetClaude = curated.models.find((m) => m.id === "claude-sonnet-4-5" && m.lifecycle === "active")
    || curated.models.find((m) => m.lifecycle === "active" && typeof m.pricing?.input_per_1m_usd === "number");
  assert.ok(targetClaude);
  const litellmPrices = {
    "gpt-9.9-codex-test": {
      input_per_1m_usd: 1.75,
      output_per_1m_usd: 14,
      cached_input_per_1m_usd: 0.175,
      max_input_tokens: 400000,
      max_output_tokens: 128000
    },
    [targetClaude.id]: {
      input_per_1m_usd: targetClaude.pricing.input_per_1m_usd + 0.5,
      output_per_1m_usd: targetClaude.pricing.output_per_1m_usd,
      cached_input_per_1m_usd: targetClaude.pricing.cached_input_per_1m_usd
    }
  };

  const r1 = syncCatalog({
    curatedModels: curated,
    catalogState: { version: 1, updated_at: null, models: {} },
    openaiApiModels: [
      { api_model_id: "gpt-9.9-codex-test", display_name: "gpt-9.9-codex-test" },
      { api_model_id: "gpt-9.9-mini-test", display_name: "gpt-9.9-mini-test" }
    ],
    litellmPrices,
    apiCatalogHealth: {
      openai: { ok: true, status: 200, count: 2 }
    },
    now: "2026-12-11T05:00:00.000Z"
  });

  assert.equal(r1.curatedChanged, true);
  assert.equal(r1.changes.added.length, 2);

  const codex = r1.curatedModels.models.find((m) => m.id === "gpt-9.9-codex-test");
  assert.ok(codex);
  assert.equal(codex.provider, "openai");
  assert.equal(codex.needs_review, true);
  assert.equal(codex.pricing.input_per_1m_usd, 1.75);
  assert.equal(codex.pricing.output_per_1m_usd, 14);
  assert.equal(codex.pricing.cached_input_per_1m_usd, 0.175);
  assert.deepEqual(codex.availability.products, ["openai-api"]);

  assert.equal(r1.shouldAlertPricing, true);
  assert.ok(r1.pricingAlerts.needsReview.some((m) => m.id === "gpt-9.9-codex-test"));
  assert.ok(r1.pricingAlerts.pricingDrifts.some((d) => d.id === targetClaude.id));

  const tgText = formatTelegramCatalogSummary(
    r1.changes,
    r1.curatedModels.catalog_revision,
    r1.pricingAlerts,
    r1.shouldAlertPricing
  );
  assert.match(tgText, /Pricing Review Needed/);
  assert.match(tgText, /LiteLLM Price Drift/);

  const schemaErrors = validateAgainstSchema(r1.curatedModels, schema);
  assert.deepEqual(schemaErrors, []);

  // Second run with identical state & prices should NOT re-alert Telegram
  const r2 = syncCatalog({
    curatedModels: r1.curatedModels,
    catalogState: r1.catalogState,
    openaiApiModels: [
      { api_model_id: "gpt-9.9-codex-test", display_name: "gpt-9.9-codex-test" },
      { api_model_id: "gpt-9.9-mini-test", display_name: "gpt-9.9-mini-test" }
    ],
    litellmPrices,
    apiCatalogHealth: {
      openai: { ok: true, status: 200, count: 2 }
    },
    now: "2026-12-11T05:30:00.000Z"
  });
  assert.equal(r2.curatedChanged, false);
  assert.equal(r2.shouldAlertPricing, false);
});

test("debounces missing Anthropic and OpenAI models (streak >= 3 deprecated, >= 6 removed)", async () => {
  const { curated, schema } = await loadFixtures();
  // Seed one OpenAI model first
  const seeded = syncCatalog({
    curatedModels: curated,
    catalogState: { version: 1, updated_at: null, models: {} },
    openaiApiModels: [
      { api_model_id: "gpt-5.3-codex", display_name: "gpt-5.3-codex" },
      { api_model_id: "gpt-5-mini", display_name: "gpt-5-mini" }
    ],
    apiCatalogHealth: { openai: { ok: true, status: 200, count: 2 } },
    now: "2026-12-11T04:00:00.000Z"
  });

  const activeClaude = seeded.curatedModels.models.filter((m) => m.provider === "anthropic");
  assert.ok(activeClaude.length >= 3);
  const droppedClaudeId = activeClaude[0].id;
  const remainingClaude = activeClaude.slice(1).map((m) => ({
    api_model_id: m.api_model_id,
    display_name: m.display_name
  }));

  let curModels = seeded.curatedModels;
  let curState = seeded.catalogState;
  let lastRes;
  for (let step = 1; step <= 6; step += 1) {
    lastRes = syncCatalog({
      curatedModels: curModels,
      catalogState: curState,
      anthropicApiModels: remainingClaude,
      openaiApiModels: [
        { api_model_id: "gpt-5-mini", display_name: "gpt-5-mini" },
        { api_model_id: "o4-mini", display_name: "o4-mini" }
      ],
      apiCatalogHealth: {
        anthropic: { ok: true, status: 200, count: remainingClaude.length },
        openai: { ok: true, status: 200, count: 2 }
      },
      now: `2026-12-11T05:0${step}:00.000Z`
    });
    curModels = lastRes.curatedModels;
    curState = lastRes.catalogState;
    if (step === 3) {
      assert.equal(curModels.models.find((m) => m.id === droppedClaudeId).lifecycle, "deprecated");
      assert.equal(curModels.models.find((m) => m.id === "gpt-5.3-codex").lifecycle, "deprecated");
    }
  }

  assert.equal(curModels.models.find((m) => m.id === droppedClaudeId).lifecycle, "removed");
  assert.equal(curModels.models.find((m) => m.id === "gpt-5.3-codex").lifecycle, "removed");
  assert.deepEqual(validateAgainstSchema(curModels, schema), []);
});

test("parses `agy models` output and reconciles AGY subscription availability", async () => {
  const { curated, schema } = await loadFixtures();
  const sampleOutput = [
    "\r⠋ Fetching available models...\r⠙ Fetching available models...",
    "gemini-4-neon-high             Gemini 4 Neon (High)",
    "gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)",
    "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
    "claude-opus-5-5-medium         Claude Opus 5.5 (Medium)",
    "claude-sonnet-5-5-high         Claude Sonnet 5.5 (High)"
  ].join("\n");

  const parsed = parseAgyModelsOutput(sampleOutput);
  assert.deepEqual(parsed, [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "gemini-4-hydrogen",
    "gemini-4-neon"
  ]);

  const res = reconcileAgyModels(curated, parsed, "2026-12-11T06:45:00.000Z");
  assert.equal(res.changed, true);
  assert.ok(res.curatedModels.models.find((m) => m.id === "claude-opus-5-5").availability.products.includes("agy"));
  assert.equal(res.curatedModels.models.find((m) => m.id === "gemini-4-carbon").availability.products.includes("agy"), false);
  assert.deepEqual(validateAgainstSchema(res.curatedModels, schema), []);
});

test("syncs Antigravity consumer plan availability from official docs matrix", async () => {
  const { curated, schema } = await loadFixtures();
  const matrix = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", free: false, pro: true, ultra: true, enterprise: true },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", free: false, pro: true, ultra: true, enterprise: true },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", free: true, pro: true, ultra: true, enterprise: true },
    { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash", free: false, pro: false, ultra: false, enterprise: true },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", free: false, pro: true, ultra: true, enterprise: true },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", free: false, pro: true, ultra: true, enterprise: true }
  ];

  const res = syncCatalog({
    curatedModels: curated,
    catalogState: { version: 1, updated_at: null, models: {} },
    agyDocsMatrix: matrix,
    now: "2026-12-11T06:55:00.000Z"
  });

  const hydrogen = res.curatedModels.models.find((m) => m.id === "gemini-4-hydrogen");
  assert.ok(hydrogen.availability.products.includes("agy"));
  assert.ok(hydrogen.availability.plans.includes("free"));
  assert.ok(hydrogen.availability.plans.includes("pro"));

  const flash36 = res.curatedModels.models.find((m) => m.id === "gemini-3.6-flash");
  assert.equal(flash36.availability.products.includes("agy"), false);
  assert.equal(flash36.channels.google_oauth.available, false);

  const opus55 = res.curatedModels.models.find((m) => m.id === "claude-opus-5-5");
  assert.ok(opus55.availability.products.includes("agy"));
  assert.equal(opus55.availability.plans.includes("free"), false);
  assert.ok(opus55.availability.plans.includes("pro"));
  assert.ok(opus55.availability.plans.includes("ultra"));

  assert.deepEqual(validateAgainstSchema(res.curatedModels, schema), []);
});

test("syncs Claude Code and Codex CLI subscription products from official docs", async () => {
  const { curated, schema } = await loadFixtures();
  const res = syncCatalog({
    curatedModels: curated,
    catalogState: { version: 1, updated_at: null, models: {} },
    claudeCodeSubIds: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    codexSubIds: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"],
    now: "2026-12-11T07:20:00.000Z"
  });

  const fable = res.curatedModels.models.find((m) => m.id === "claude-fable-5-2");
  if (fable) {
    assert.ok(fable.availability.products.includes("claude-code"));
    assert.ok(fable.availability.plans.includes("pro"));
  }
  const sol = res.curatedModels.models.find((m) => m.id === "gpt-6.2-sol");
  if (sol) {
    assert.ok(sol.availability.products.includes("codex-cli"));
    assert.ok(sol.availability.plans.includes("pro"));
  }
  assert.deepEqual(validateAgainstSchema(res.curatedModels, schema), []);
});

test("matches AGY docs matrix via aliases/codename and debounces removal with bulk circuit breaker", async () => {
  const { curated, schema } = await loadFixtures();
  // Ensure gemini-4-carbon/neon/hydrogen all start with agy active
  for (const id of ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]) {
    const m = curated.models.find((x) => x.id === id);
    if (!m.availability.products.includes("agy")) m.availability.products.unshift("agy");
    m.channels = m.channels || {};
    m.channels.google_oauth = { available: true, lifecycle: "active", billing_mode: "shared_bucket", missing_streak: 0 };
  }

  // 1. Short display slugs without "-4-" must still match gemini-4-* models
  const shortSlugMatrix = [
    { id: "gemini-4-neon", aliases: ["gemini-neon"], name: "Gemini Neon", free: false, pro: true, ultra: true, enterprise: true },
    { id: "gemini-carbon", name: "Gemini Carbon", free: false, pro: true, ultra: true, enterprise: true },
    { id: "gemini-hydrogen", name: "Gemini Hydrogen", free: true, pro: true, ultra: true, enterprise: true },
    { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash", free: false, pro: false, ultra: false, enterprise: true }
  ];
  const r1 = syncCatalog({
    curatedModels: curated,
    catalogState: { version: 1, updated_at: null, models: {} },
    agyDocsMatrix: shortSlugMatrix,
    now: "2026-12-20T03:00:00.000Z"
  });
  for (const id of ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]) {
    const m = r1.curatedModels.models.find((x) => x.id === id);
    assert.ok(m.availability.products.includes("agy"), `${id} should keep agy tag`);
    assert.equal(m.channels.google_oauth.lifecycle, "active");
    assert.equal(m.channels.google_oauth.missing_streak, 0);
  }

  // 2. Bulk removal (2+ active agy models missing in one sync) trips circuit breaker
  const bulkMissingMatrix = [
    { id: "gemini-4-neon", name: "Gemini Neon", free: false, pro: true, ultra: true, enterprise: true },
    { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash", free: false, pro: false, ultra: false, enterprise: true },
    { id: "gemini-3.7-flash", name: "Gemini 3.7 Flash", free: false, pro: false, ultra: false, enterprise: true },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", free: false, pro: false, ultra: false, enterprise: true }
  ];
  const rBulk = syncCatalog({
    curatedModels: r1.curatedModels,
    catalogState: r1.catalogState,
    agyDocsMatrix: bulkMissingMatrix,
    now: "2026-12-20T04:00:00.000Z"
  });
  assert.ok(rBulk.curatedModels.models.find((x) => x.id === "gemini-4-carbon").availability.products.includes("agy"));
  assert.ok(rBulk.curatedModels.models.find((x) => x.id === "gemini-4-hydrogen").availability.products.includes("agy"));

  // 3. Single missing model debounces for 2 runs and removes agy only on the 3rd consecutive miss
  const singleMissingMatrix = [
    { id: "gemini-4-neon", name: "Gemini Neon", free: false, pro: true, ultra: true, enterprise: true },
    { id: "gemini-4-hydrogen", name: "Gemini Hydrogen", free: true, pro: true, ultra: true, enterprise: true },
    { id: "gemini-helium", name: "Gemini Helium", free: true, pro: true, ultra: true, enterprise: true },
    { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash", free: false, pro: false, ultra: false, enterprise: true },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", free: false, pro: true, ultra: true, enterprise: true },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", free: false, pro: true, ultra: true, enterprise: true }
  ];
  const m1 = syncCatalog({ curatedModels: r1.curatedModels, catalogState: r1.catalogState, agyDocsMatrix: singleMissingMatrix, now: "2026-12-20T05:00:00.000Z" });
  assert.ok(m1.curatedModels.models.find((x) => x.id === "gemini-4-carbon").availability.products.includes("agy"));
  assert.equal(m1.curatedModels.models.find((x) => x.id === "gemini-4-carbon").channels.google_oauth.missing_streak, 1);

  const m2 = syncCatalog({ curatedModels: m1.curatedModels, catalogState: m1.catalogState, agyDocsMatrix: singleMissingMatrix, now: "2026-12-20T06:00:00.000Z" });
  assert.ok(m2.curatedModels.models.find((x) => x.id === "gemini-4-carbon").availability.products.includes("agy"));
  assert.equal(m2.curatedModels.models.find((x) => x.id === "gemini-4-carbon").channels.google_oauth.missing_streak, 2);

  const m3 = syncCatalog({ curatedModels: m2.curatedModels, catalogState: m2.catalogState, agyDocsMatrix: singleMissingMatrix, now: "2026-12-20T07:00:00.000Z" });
  assert.equal(m3.curatedModels.models.find((x) => x.id === "gemini-4-carbon").availability.products.includes("agy"), false);
  assert.equal(m3.curatedModels.models.find((x) => x.id === "gemini-4-carbon").channels.google_oauth.lifecycle, "removed");
  assert.deepEqual(validateAgainstSchema(m3.curatedModels, schema), []);
});
