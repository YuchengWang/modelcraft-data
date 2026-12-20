import { createHash } from "node:crypto";
import { fetchWithCache } from "./http.mjs";
import { parseFeedXml, stripHtml } from "./xml.mjs";

const AI_KEYWORDS = /\b(gemini|vertex|antigravity|agy|ai studio|generative|genai|flash|neon|hydrogen|carbon|argon|mcp|cli)\b/i;

function stableId(prefix, key) {
  const hash = createHash("sha256").update(String(key)).digest("hex").slice(0, 12);
  return `${prefix}-${hash}`;
}

export async function collectOfficialSources(cache, options = {}) {
  const offline = Boolean(options.offline);
  const sourcesChecked = [];
  const updateItems = [];
  const activeIncidents = [];

  const latestVersions = {
    gemini_cli: {
      latest: null,
      preview: null,
      nightly: null,
      source_url: "https://registry.npmjs.org/-/package/@google/gemini-cli/dist-tags"
    },
    google_genai_pypi: {
      latest: null,
      published_at: null,
      source_url: "https://pypi.org/rss/project/google-genai/releases.xml"
    },
    agy_cli_script: {
      etag: null,
      last_modified: null,
      version_hint: null,
      source_url: "https://antigravity.google/cli/install.sh"
    },
    codex_cli: {
      latest: null,
      published_at: null,
      source_url: "https://github.com/openai/codex/releases.atom"
    },
    claude_code: {
      latest: null,
      published_at: null,
      source_url: "https://github.com/anthropics/claude-code/releases.atom"
    },
    agycraft_mcp: null
  };

  const subscriptionSignals = {
    agyDocsHash: null,
    claudeDocsHash: null,
    codexLatest: null,
    claudeCodeLatest: null
  };
  const agyDocsMatrix = [];
  const claudeCodeSubIds = [];
  const codexSubIds = [];

  if (offline) {
    return {
      sourcesChecked,
      updateItems,
      activeIncidents,
      latestVersions,
      subscriptionSignals,
      agyDocsMatrix,
      claudeCodeSubIds,
      codexSubIds,
      apiModelsDiff: [],
      anthropicApiModels: [],
      openaiApiModels: [],
      litellmPrices: {},
      providerStatuses: { anthropic: null, openai: null },
      apiCatalogHealth: {
        google: { ok: false, status: 0, totalCount: 0, chatCount: 0 },
        anthropic: { ok: false, status: 0, count: 0 },
        openai: { ok: false, status: 0, count: 0 },
        litellm: { ok: false, status: 0, count: 0 }
      }
    };
  }

  const recordCheck = (id, url, res) => {
    sourcesChecked.push({
      id,
      url,
      ok: res.ok,
      http_status: res.status,
      not_modified: res.notModified,
      checked_at: res.checkedAt,
      error: res.error
    });
  };

  const tasks = [
    // 1. Google Cloud Service Health incidents.json
    (async () => {
      const url = "https://status.cloud.google.com/incidents.json";
      const res = await fetchWithCache(url, cache, { accept: "application/json" });
      recordCheck("cloud-status", url, res);
      if (!res.body) return;
      try {
        const incidents = JSON.parse(res.body);
        if (!Array.isArray(incidents)) return;
        const relevant = incidents.filter((inc) => {
          const text = [
            inc.external_desc,
            inc.service_name,
            ...(inc.affected_products ?? []).map((p) => p.title)
          ].join(" ");
          return AI_KEYWORDS.test(text);
        });

        for (const inc of relevant.slice(0, 8)) {
          const isOpen = !inc.end;
          const incUrl = inc.uri ? `https://status.cloud.google.com/${String(inc.uri).replace(/^\//, "")}` : "https://status.cloud.google.com/";
          const severity = inc.severity === "high" ? "critical" : inc.severity === "medium" ? "high" : "normal";
          if (isOpen) {
            activeIncidents.push({
              id: String(inc.id ?? stableId("gcp", incUrl)),
              provider: "google",
              title: stripHtml(inc.external_desc || inc.service_name || "Google Cloud AI Incident", 160),
              severity: severity === "normal" ? "medium" : severity,
              status: String(inc.status_impact ?? "investigating"),
              started_at: inc.begin ?? res.checkedAt,
              updated_at: inc.modified ?? res.checkedAt,
              source_url: incUrl,
              trust_level: "official"
            });
          }
          updateItems.push({
            id: stableId("gcp-inc", inc.id ?? incUrl),
            provider: "google",
            product: "vertex-ai",
            category: "incident",
            severity,
            trust_level: "official",
            title: stripHtml(inc.external_desc || inc.service_name || "Google Cloud Status Update", 160),
            summary: stripHtml(inc.most_recent_update?.text || inc.external_desc || "Official Google Cloud Service Health update.", 220),
            url: incUrl,
            published_at: inc.modified || inc.begin || res.checkedAt,
            source: "Google Cloud Service Health"
          });
        }
      } catch {
        // Ignore malformed upstream JSON
      }
    })(),

    // 2. npm @google/gemini-cli dist-tags
    (async () => {
      const url = "https://registry.npmjs.org/-/package/@google/gemini-cli/dist-tags";
      const res = await fetchWithCache(url, cache, { accept: "application/json" });
      recordCheck("npm-gemini-cli", url, res);
      if (!res.body) return;
      try {
        const tags = JSON.parse(res.body);
        latestVersions.gemini_cli.latest = tags.latest ?? null;
        latestVersions.gemini_cli.preview = tags.preview ?? null;
        latestVersions.gemini_cli.nightly = tags.nightly ?? null;

        if (tags.latest) {
          updateItems.push({
            id: stableId("npm-cli", `latest-${tags.latest}`),
            provider: "google",
            product: "gemini-cli",
            category: "release",
            severity: "normal",
            trust_level: "official",
            title: `@google/gemini-cli v${tags.latest} (npm latest)`,
            summary: `Current npm dist-tags: latest=${tags.latest}${tags.preview ? `, preview=${tags.preview}` : ""}${tags.nightly ? `, nightly=${tags.nightly}` : ""}.`,
            url: `https://www.npmjs.com/package/@google/gemini-cli/v/${tags.latest}`,
            published_at: res.checkedAt,
            source: "npm Registry"
          });
        }
      } catch {
        // Ignore parse error
      }
    })(),

    // 2b. npm agycraft-mcp dist-tags
    (async () => {
      const url = "https://registry.npmjs.org/-/package/agycraft-mcp/dist-tags";
      const res = await fetchWithCache(url, cache, { accept: "application/json" });
      recordCheck("npm-agycraft-mcp", url, res);
      if (!res.body) return;
      try {
        const tags = JSON.parse(res.body);
        latestVersions.agycraft_mcp = tags.latest ?? null;
      } catch {
        // Ignore parse error
      }
    })(),

    // 3. PyPI google-genai RSS
    (async () => {
      const url = "https://pypi.org/rss/project/google-genai/releases.xml";
      const res = await fetchWithCache(url, cache, { accept: "application/rss+xml, application/xml" });
      recordCheck("pypi-google-genai", url, res);
      if (!res.body) return;
      const entries = parseFeedXml(res.body, 4);
      if (entries[0]) {
        latestVersions.google_genai_pypi.latest = entries[0].title;
        latestVersions.google_genai_pypi.published_at = entries[0].publishedAt;
      }
      for (const e of entries) {
        updateItems.push({
          id: stableId("pypi", e.url),
          provider: "google",
          product: "sdk",
          category: "release",
          severity: "info",
          trust_level: "official",
          title: `google-genai Python SDK ${e.title}`,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "PyPI"
        });
      }
    })(),

    // 4. Vertex AI Release Notes XML
    (async () => {
      const url = "https://docs.cloud.google.com/feeds/vertex-ai-product-group-release-notes.xml";
      const res = await fetchWithCache(url, cache, { accept: "application/atom+xml, application/xml" });
      recordCheck("vertex-ai-xml", url, res);
      if (!res.body) return;
      for (const e of parseFeedXml(res.body, 5)) {
        updateItems.push({
          id: stableId("vertex", e.url + e.title),
          provider: "google",
          product: "vertex-ai",
          category: "model",
          severity: "normal",
          trust_level: "official",
          title: e.title,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "Vertex AI Release Notes"
        });
      }
    })(),

    // 5. Gemini Enterprise Release Notes XML
    (async () => {
      const url = "https://docs.cloud.google.com/feeds/gemini-enterprise-release-notes.xml";
      const res = await fetchWithCache(url, cache, { accept: "application/atom+xml, application/xml" });
      recordCheck("gemini-enterprise-xml", url, res);
      if (!res.body) return;
      for (const e of parseFeedXml(res.body, 4)) {
        updateItems.push({
          id: stableId("gem-ent", e.url + e.title),
          provider: "google",
          product: "ecosystem",
          category: "release",
          severity: "info",
          trust_level: "official",
          title: e.title,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "Gemini Enterprise Release Notes"
        });
      }
    })(),

    // 6. Google Developers Blog RSS
    (async () => {
      const url = "https://developers.googleblog.com/feeds/posts/default?alt=rss";
      const res = await fetchWithCache(url, cache, { accept: "application/rss+xml, application/xml" });
      recordCheck("google-devs-blog", url, res);
      if (!res.body) return;
      const entries = parseFeedXml(res.body, 12).filter((e) => AI_KEYWORDS.test(`${e.title} ${e.summary}`));
      for (const e of entries.slice(0, 5)) {
        updateItems.push({
          id: stableId("devblog", e.url),
          provider: "google",
          product: "gemini-api",
          category: "blog",
          severity: "info",
          trust_level: "official",
          title: e.title,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "Google Developers Blog"
        });
      }
    })(),

    // 7. Google AI Blog RSS
    (async () => {
      const url = "https://blog.google/technology/ai/rss/";
      const res = await fetchWithCache(url, cache, { accept: "application/rss+xml, application/xml" });
      recordCheck("google-ai-blog", url, res);
      if (!res.body) return;
      const entries = parseFeedXml(res.body, 10).filter((e) => AI_KEYWORDS.test(`${e.title} ${e.summary}`));
      for (const e of entries.slice(0, 5)) {
        updateItems.push({
          id: stableId("aiblog", e.url),
          provider: "google",
          product: "ecosystem",
          category: "blog",
          severity: "info",
          trust_level: "official",
          title: e.title,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "Google AI Blog"
        });
      }
    })(),

    // 8. Official Discourse Antigravity Forum RSS
    (async () => {
      const url = "https://discuss.ai.google.dev/c/antigravity.rss";
      const res = await fetchWithCache(url, cache, { accept: "application/rss+xml, application/xml" });
      recordCheck("discourse-antigravity", url, res);
      if (!res.body) return;
      for (const e of parseFeedXml(res.body, 6)) {
        updateItems.push({
          id: stableId("forum-agy", e.url),
          provider: "antigravity",
          product: "agy",
          category: "forum",
          severity: "info",
          trust_level: "community",
          title: e.title,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "Google AI Developers Forum (Antigravity)"
        });
      }
    })(),

    // 9. Antigravity CLI install script ETag/version check
    (async () => {
      const url = "https://antigravity.google/cli/install.sh";
      const res = await fetchWithCache(url, cache, { accept: "text/plain" });
      recordCheck("agy-cli-install", url, res);
      latestVersions.agy_cli_script.etag = res.etag;
      latestVersions.agy_cli_script.last_modified = res.lastModified;
      if (res.body) {
        const versionMatch = res.body.match(/\b(?:VERSION|AGY_VERSION|RELEASE)[=:\s"']+([0-9]+\.[0-9]+\.[0-9a-zA-Z.-]+)/);
        if (versionMatch) {
          latestVersions.agy_cli_script.version_hint = versionMatch[1];
        }
      }
    })()
  ];

  // 10. GitHub google-gemini/gemini-cli releases.atom
  tasks.push(
    (async () => {
      const url = "https://github.com/google-gemini/gemini-cli/releases.atom";
      const res = await fetchWithCache(url, cache, { accept: "application/atom+xml, application/xml" });
      recordCheck("github-gemini-cli", url, res);
      if (!res.body) return;
      for (const e of parseFeedXml(res.body, 5)) {
        updateItems.push({
          id: stableId("gh-cli", e.url),
          provider: "google",
          product: "gemini-cli",
          category: "release",
          severity: /preview|nightly/i.test(e.title) ? "info" : "normal",
          trust_level: "official",
          title: `gemini-cli ${e.title}`,
          summary: e.summary,
          url: e.url,
          published_at: e.publishedAt,
          source: "GitHub Releases (google-gemini/gemini-cli)"
        });
      }
    })(),

    // 11. Antigravity official changelog (extract latest App/model versions + hash diff)
    (async () => {
      const url = "https://antigravity.google/docs/changelog";
      const res = await fetchWithCache(url, cache, { accept: "text/html" });
      recordCheck("agy-changelog", url, res);
      if (!res.body) return;
      const anchorMatches = Array.from(
        res.body.matchAll(/href="#(rel-hub-[0-9.]+)"[^>]*><span[^>]*>(v[0-9.]+)<\/span>/gi)
      );
      const seenAnchors = new Set();
      for (const m of anchorMatches) {
        const anchor = m[1];
        const ver = m[2];
        if (seenAnchors.has(anchor)) continue;
        seenAnchors.add(anchor);
        if (seenAnchors.size > 4) break;
        updateItems.push({
          id: stableId("agy-changelog", anchor),
          provider: "antigravity",
          product: "agy",
          category: "release",
          severity: "normal",
          trust_level: "official",
          title: `Antigravity App ${ver} official release`,
          summary: `Official Antigravity changelog entry for ${ver}. See full release notes at antigravity.google/docs/changelog.`,
          url: `https://antigravity.google/docs/changelog#${anchor}`,
          published_at: res.checkedAt,
          source: "Google Antigravity Changelog"
        });
      }
    })(),

    // 12. AI Studio / Gemini API changelog (text/markdown native!)
    (async () => {
      const url = "https://aistudio.google.com/docs/changelog";
      const res = await fetchWithCache(url, cache, { accept: "text/markdown, text/plain, */*" });
      recordCheck("aistudio-changelog", url, res);
      if (!res.body) return;
      const sections = res.body.split(/^##\s+/m).slice(1, 5);
      for (const sec of sections) {
        const headerMatch = sec.match(/^([A-Za-z]+\s+\d+,\s+\d{4})(?:\s*\{%\s*id="([^"]+)"\s*%\})?/);
        if (!headerMatch) continue;
        const dateStr = headerMatch[1];
        const anchorId = headerMatch[2] || "";
        const parsedTime = Date.parse(dateStr);
        const publishedAt = Number.isNaN(parsedTime) ? res.checkedAt : new Date(parsedTime).toISOString();
        const bulletMatch = sec.match(/^\*\s+\*\*([^*]+)\*\*[:\s]*([^\n]+)/m);
        const headline = bulletMatch ? stripHtml(bulletMatch[1], 120) : `Gemini API Changelog (${dateStr})`;
        const summary = bulletMatch
          ? stripHtml(bulletMatch[2], 220)
          : stripHtml(sec.replace(/^[^\n]+\n/, ""), 220);
        const targetUrl = anchorId
          ? `https://aistudio.google.com/docs/changelog#${anchorId}`
          : "https://aistudio.google.com/docs/changelog";
        updateItems.push({
          id: stableId("aistudio-cl", `${dateStr}-${headline}`),
          provider: "google",
          product: "gemini-api",
          category: "model",
          severity: "normal",
          trust_level: "official",
          title: `${headline} (${dateStr})`,
          summary,
          url: targetUrl,
          published_at: publishedAt,
          source: "Google AI Studio Changelog"
        });
      }
    })(),

    // 13. Google Workspace Status incidents.json (Gemini consumer web/app)
    (async () => {
      const url = "https://www.google.com/appsstatus/dashboard/incidents.json";
      const res = await fetchWithCache(url, cache, { accept: "application/json" });
      recordCheck("workspace-status", url, res);
      if (!res.body) return;
      try {
        const incidents = JSON.parse(res.body);
        if (!Array.isArray(incidents)) return;
        const geminiIncs = incidents.filter((inc) =>
          AI_KEYWORDS.test(`${inc.service_name ?? ""} ${inc.external_desc ?? ""}`)
        );
        for (const inc of geminiIncs.slice(-5)) {
          const isOpen = !inc.end;
          const incUrl = inc.uri
            ? `https://www.google.com/appsstatus/dashboard/${String(inc.uri).replace(/^\//, "")}`
            : "https://www.google.com/appsstatus/dashboard/";
          if (isOpen) {
            activeIncidents.push({
              id: String(inc.id ?? stableId("gws", incUrl)),
              provider: "google",
              title: stripHtml(inc.external_desc || inc.service_name || "Google Workspace Gemini Incident", 160),
              severity: inc.severity === "high" ? "critical" : "medium",
              status: String(inc.status_impact ?? "investigating"),
              started_at: inc.begin ?? res.checkedAt,
              updated_at: inc.modified ?? res.checkedAt,
              source_url: incUrl,
              trust_level: "official"
            });
          }
          updateItems.push({
            id: stableId("gws-inc", inc.id ?? incUrl),
            provider: "google",
            product: "gemini-web",
            category: "incident",
            severity: inc.severity === "high" ? "critical" : "normal",
            trust_level: "official",
            title: stripHtml(inc.external_desc || inc.service_name || "Google Workspace Status", 160),
            summary: stripHtml(inc.most_recent_update?.text || inc.external_desc || "Google Workspace Status update.", 220),
            url: incUrl,
            published_at: inc.modified || inc.begin || res.checkedAt,
            source: "Google Workspace Status"
          });
        }
      } catch {
        // Ignore parse error
      }
    })(),

    // 19. Public Codex CLI & Claude Code GitHub Releases Atom feeds
    ...(() => {
      const specs = [
        {
          checkId: "codex-cli-releases",
          versionKey: "codex_cli",
          signalKey: "codexLatest",
          provider: "openai",
          product: "codex-cli",
          url: "https://github.com/openai/codex/releases.atom",
          sourceName: "OpenAI Codex Releases"
        },
        {
          checkId: "claude-code-releases",
          versionKey: "claude_code",
          signalKey: "claudeCodeLatest",
          provider: "anthropic",
          product: "claude-code",
          url: "https://github.com/anthropics/claude-code/releases.atom",
          sourceName: "Anthropic Claude Code Releases"
        }
      ];
      return specs.map((spec) =>
        (async () => {
          const res = await fetchWithCache(spec.url, cache, { accept: "application/atom+xml, application/xml" });
          recordCheck(spec.checkId, spec.url, res);
          if (!res.ok || !res.body) return;
          try {
            const entries = parseFeedXml(res.body);
            if (entries.length > 0) {
              const first = entries[0];
              const versionTitle = stripHtml(first.title || "", 80) || null;
              latestVersions[spec.versionKey].latest = versionTitle;
              latestVersions[spec.versionKey].published_at = first.published_at || null;
              subscriptionSignals[spec.signalKey] = versionTitle;
            }
            for (const entry of entries.slice(0, 5)) {
              const title = stripHtml(entry.title || `${spec.sourceName} Update`, 160);
              const link = entry.link || spec.url;
              updateItems.push({
                id: stableId(spec.checkId, link),
                provider: spec.provider,
                product: spec.product,
                category: "release",
                severity: "normal",
                trust_level: "official",
                title: `${spec.sourceName}: ${title}`,
                summary: stripHtml(entry.summary || title, 220),
                url: link,
                published_at: entry.published_at || res.checkedAt,
                source: spec.sourceName
              });
            }
          } catch {
            // Ignore malformed Atom XML
          }
        })()
      );
    })(),

    // 20. Public subscription model docs (Antigravity, Claude Code & OpenAI Codex)
    ...(() => {
      const docSpecs = [
        {
          checkId: "agy-models-docs",
          signalKey: "agyDocsHash",
          url: "https://antigravity.google/docs/models.md",
          kind: "agy"
        },
        {
          checkId: "claude-code-model-docs",
          signalKey: "claudeDocsHash",
          url: "https://code.claude.com/docs/en/model-config.md",
          kind: "claude-code"
        },
        {
          checkId: "codex-models-docs",
          signalKey: "codexDocsHash",
          url: "https://developers.openai.com/codex/models.md",
          kind: "codex-cli"
        }
      ];
      return docSpecs.map((spec) =>
        (async () => {
          const res = await fetchWithCache(spec.url, cache, { accept: "text/markdown, text/plain, text/html" });
          recordCheck(spec.checkId, spec.url, res);
          if (!res.ok || !res.body) return;
          const normalizedText = stripHtml(res.body, 50000).replace(/\s+/g, " ").trim();
          if (normalizedText) {
            subscriptionSignals[spec.signalKey] = createHash("sha256").update(normalizedText).digest("hex").slice(0, 16);
          }
          if (spec.kind === "agy") {
            for (const line of res.body.split("\n")) {
              if (!line.startsWith("|")) continue;
              const cols = line.split("|").map((c) => c.trim()).filter((_, i, a) => i > 0 && i < a.length - 1);
              if (cols.length < 5) continue;
              if (/^Model$/i.test(cols[0]) || /^-+$/.test(cols[0])) continue;
              const blogSlugMatch = cols[0].match(/\]\(\/blog\/([a-z0-9.-]+)-in-google-antigravity\b/i);
              const urlSlug = blogSlugMatch ? blogSlugMatch[1].toLowerCase() : null;
              const rawName = cols[0]
                .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
                .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
                .replace(/\\?\*/g, "")
                .replace(/\([^)]*\)/g, "")
                .trim();
              if (!rawName || /^Orchestrator$/i.test(rawName)) continue;
              const displaySlug = rawName.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
              const slug = urlSlug || displaySlug;
              const aliases = urlSlug && urlSlug !== displaySlug ? [displaySlug] : [];
              agyDocsMatrix.push({
                id: slug,
                aliases,
                name: rawName,
                free: cols[1].includes("✅"),
                pro: cols[2].includes("✅"),
                ultra: cols[3].includes("✅"),
                enterprise: cols[4].includes("✅")
              });
            }
          } else if (spec.kind === "claude-code") {
            const found = new Set();
            const apiRowMatch = res.body.match(/\|\s*Anthropic API\s*\|([^|]+)\|([^|]+)\|([^|]+)\|/i);
            if (apiRowMatch) {
              for (const cell of [apiRowMatch[1], apiRowMatch[2], apiRowMatch[3]]) {
                const m = cell.trim().match(/^(Opus|Sonnet|Haiku)\s+(\d+)(?:\.(\d+))?/i);
                if (m) {
                  found.add(`claude-${m[1].toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ""}`);
                }
              }
            }
            for (const fm of res.body.matchAll(/\b(claude-fable-\d+(?:-\d+)?)\b/gi)) {
              found.add(fm[1].toLowerCase());
            }
            claudeCodeSubIds.push(...found);
          } else if (spec.kind === "codex-cli") {
            const recStart = res.body.indexOf("## Recommended models");
            const retStart = res.body.search(/##\s+(?:GPT-[\d.]+.*retirement|Deprecated Codex models)/i);
            const slice = recStart >= 0 ? res.body.slice(recStart, retStart > recStart ? retStart : undefined) : res.body;
            const found = new Set();
            for (const sm of slice.matchAll(/slug="([a-z0-9][a-z0-9.-]*)"/gi)) {
              found.add(sm[1].toLowerCase());
            }
            codexSubIds.push(...found);
          }
        })()
      );
    })(),

    // 18. Anthropic & OpenAI public Statuspage v2 summaries
    ...(() => {
      const mapIndicator = (ind) => {
        const v = String(ind || "").toLowerCase();
        if (v === "none") return "operational";
        if (v === "minor") return "degraded";
        if (v === "major" || v === "critical") return "outage";
        return "unknown";
      };
      const mapSeverity = (impact) => {
        const v = String(impact || "").toLowerCase();
        if (v === "critical") return "critical";
        if (v === "major") return "high";
        if (v === "minor") return "medium";
        return "low";
      };
      const specs = [
        {
          checkId: "anthropic-status",
          provider: "anthropic",
          product: "anthropic-api",
          url: "https://status.claude.com/api/v2/summary.json",
          pageUrl: "https://status.claude.com/",
          sourceName: "Anthropic Status"
        },
        {
          checkId: "openai-status",
          provider: "openai",
          product: "openai-api",
          url: "https://status.openai.com/api/v2/summary.json",
          pageUrl: "https://status.openai.com/",
          sourceName: "OpenAI Status"
        }
      ];
      return specs.map((spec) =>
        (async () => {
          const res = await fetchWithCache(spec.url, cache, { accept: "application/json" });
          recordCheck(spec.checkId, spec.url, res);
          if (!res.ok || !res.body) return;
          try {
            const data = JSON.parse(res.body);
            const surfaceStatus = mapIndicator(data?.status?.indicator);
            const desc = stripHtml(data?.status?.description || "All Systems Operational", 160);
            const updatedAt = data?.page?.updated_at || res.checkedAt;
            providerStatuses[spec.provider] = {
              status: surfaceStatus,
              description: desc,
              source_url: spec.pageUrl,
              updated_at: updatedAt
            };
            const incidents = Array.isArray(data?.incidents) ? data.incidents : [];
            for (const inc of incidents.slice(0, 6)) {
              const incStatus = String(inc?.status || "investigating").toLowerCase();
              const isOpen = incStatus !== "resolved" && incStatus !== "postmortem";
              const incUrl = inc?.shortlink || spec.pageUrl;
              const sev = mapSeverity(inc?.impact);
              const title = stripHtml(inc?.name || `${spec.sourceName} Incident`, 160);
              const latestUpdate = Array.isArray(inc?.incident_updates) && inc.incident_updates[0]
                ? stripHtml(inc.incident_updates[0].body || title, 220)
                : title;
              if (isOpen) {
                activeIncidents.push({
                  id: String(inc?.id ?? stableId(spec.provider, incUrl)),
                  provider: spec.provider,
                  title,
                  severity: sev,
                  status: incStatus,
                  started_at: inc?.started_at || inc?.created_at || res.checkedAt,
                  updated_at: inc?.updated_at || res.checkedAt,
                  source_url: incUrl,
                  trust_level: "official"
                });
              }
              updateItems.push({
                id: stableId(`${spec.provider}-inc`, inc?.id ?? incUrl),
                provider: spec.provider,
                product: spec.product,
                category: "incident",
                severity: sev === "low" ? "info" : sev === "medium" ? "normal" : sev,
                trust_level: "official",
                title,
                summary: latestUpdate,
                url: incUrl,
                published_at: inc?.updated_at || inc?.created_at || res.checkedAt,
                source: spec.sourceName
              });
            }
          } catch {
            // Ignore malformed Statuspage JSON
          }
        })()
      );
    })()
  );

  // 14. Optional GEMINI_API_KEY v1beta/models catalog check
  const apiModelsDiff = [];
  const anthropicApiModels = [];
  const openaiApiModels = [];
  const litellmPrices = {};
  const providerStatuses = { anthropic: null, openai: null };
  const apiCatalogHealth = {
    google: { ok: false, status: 0, totalCount: 0, chatCount: 0 },
    anthropic: { ok: false, status: 0, count: 0 },
    openai: { ok: false, status: 0, count: 0 },
    litellm: { ok: false, status: 0, count: 0 }
  };
  const AUXILIARY_MODEL_RE = /(?:embedding|aqa|imagen|veo|chirp|tts|robotics|lyria|bisociative)/i;
  const OPENAI_CODING_MODEL_RE = /^(?:gpt-4\.1|gpt-4o|gpt-5|gpt-6|o1|o3|o4|codex)/i;
  const OPENAI_EXCLUDE_RE = /(?:audio|realtime|transcribe|tts|search|image|dall-e|whisper|embedding|moderation|sora)/i;

  if (process.env.GEMINI_API_KEY) {
    tasks.push(
      (async () => {
        const displayUrl = "https://generativelanguage.googleapis.com/v1beta/models";
        const authUrl = `${displayUrl}?pageSize=100`;
        const res = await fetchWithCache(authUrl, cache, {
          accept: "application/json",
          headers: { "x-goog-api-key": process.env.GEMINI_API_KEY },
          cacheBody: false
        });
        recordCheck("gemini-api-models", displayUrl, res);
        apiCatalogHealth.google.ok = res.ok;
        apiCatalogHealth.google.status = res.status;
        if (!res.ok || !res.body) return;
        try {
          const payload = JSON.parse(res.body);
          const rawModels = payload.models ?? [];
          apiCatalogHealth.google.totalCount = rawModels.length;
          for (const m of rawModels) {
            const cleanId = String(m.name ?? "").replace(/^models\//, "");
            if (!cleanId) continue;
            const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
            const supportsChat = methods.length === 0 || methods.includes("generateContent");
            if (!supportsChat || AUXILIARY_MODEL_RE.test(cleanId)) continue;
            apiModelsDiff.push({
              api_model_id: cleanId,
              display_name: m.displayName ?? cleanId,
              version: m.version ?? null,
              supported_generation_methods: methods,
              input_token_limit: m.inputTokenLimit ?? null,
              output_token_limit: m.outputTokenLimit ?? null,
              description: m.description ?? null
            });
          }
          apiCatalogHealth.google.chatCount = apiModelsDiff.length;
        } catch {
          // Ignore parse errors
        }
      })()
    );
  }

  // 15. Optional ANTHROPIC_API_KEY /v1/models catalog check
  if (process.env.ANTHROPIC_API_KEY) {
    tasks.push(
      (async () => {
        const url = "https://api.anthropic.com/v1/models";
        const res = await fetchWithCache(url, cache, {
          accept: "application/json",
          headers: {
            "x-api-key": process.env.ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01"
          },
          cacheBody: false
        });
        recordCheck("anthropic-api-models", url, res);
        apiCatalogHealth.anthropic.ok = res.ok;
        apiCatalogHealth.anthropic.status = res.status;
        if (!res.ok || !res.body) return;
        try {
          const payload = JSON.parse(res.body);
          const rawModels = Array.isArray(payload.data) ? payload.data : [];
          for (const m of rawModels) {
            const cleanId = String(m.id ?? "").trim();
            if (!cleanId) continue;
            anthropicApiModels.push({
              api_model_id: cleanId,
              display_name: m.display_name ?? cleanId,
              created_at: m.created_at ?? null
            });
          }
          apiCatalogHealth.anthropic.count = anthropicApiModels.length;
        } catch {
          // Ignore parse errors
        }
      })()
    );
  }

  // 16. Optional OPENAI_API_KEY /v1/models catalog check (Codex / coding models)
  if (process.env.OPENAI_API_KEY) {
    tasks.push(
      (async () => {
        const url = "https://api.openai.com/v1/models";
        const res = await fetchWithCache(url, cache, {
          accept: "application/json",
          headers: {
            Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
          },
          cacheBody: false
        });
        recordCheck("openai-api-models", url, res);
        apiCatalogHealth.openai.ok = res.ok;
        apiCatalogHealth.openai.status = res.status;
        if (!res.ok || !res.body) return;
        try {
          const payload = JSON.parse(res.body);
          const rawModels = Array.isArray(payload.data) ? payload.data : [];
          for (const m of rawModels) {
            const cleanId = String(m.id ?? "").trim();
            if (!cleanId) continue;
            if (!OPENAI_CODING_MODEL_RE.test(cleanId) || OPENAI_EXCLUDE_RE.test(cleanId)) {
              continue;
            }
            openaiApiModels.push({
              api_model_id: cleanId,
              display_name: cleanId,
              created_at: typeof m.created === "number" ? new Date(m.created * 1000).toISOString() : null
            });
          }
          apiCatalogHealth.openai.count = openaiApiModels.length;
        } catch {
          // Ignore parse errors
        }
      })()
    );
  }

  // 17. Public LiteLLM community price table for drift comparison & new-model pricing hints
  tasks.push(
    (async () => {
      const url = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
      const res = await fetchWithCache(url, cache, { accept: "application/json" });
      recordCheck("litellm-prices", url, res);
      apiCatalogHealth.litellm.ok = res.ok;
      apiCatalogHealth.litellm.status = res.status;
      if (!res.ok || !res.body) return;
      try {
        const payload = JSON.parse(res.body);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
        const toPer1M = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Number((v * 1_000_000).toFixed(4)) : null);
        let count = 0;
        for (const [rawKey, entry] of Object.entries(payload)) {
          if (!entry || typeof entry !== "object") continue;
          if (entry.mode && entry.mode !== "chat" && entry.mode !== "responses") continue;
          const inPer1M = toPer1M(entry.input_cost_per_token);
          const outPer1M = toPer1M(entry.output_cost_per_token);
          if (inPer1M === null || outPer1M === null) continue;
          const cachedPer1M = toPer1M(entry.cache_read_input_token_cost);
          const priceObj = {
            input_per_1m_usd: inPer1M,
            output_per_1m_usd: outPer1M,
            cached_input_per_1m_usd: cachedPer1M,
            max_input_tokens: typeof entry.max_input_tokens === "number" ? entry.max_input_tokens : null,
            max_output_tokens: typeof entry.max_output_tokens === "number" ? entry.max_output_tokens : null,
            litellm_provider: typeof entry.litellm_provider === "string" ? entry.litellm_provider : null
          };
          const lowerKey = rawKey.toLowerCase();
          litellmPrices[lowerKey] = priceObj;
          const stripped = lowerKey.replace(/^(?:openai|anthropic|gemini|google)\//, "");
          if (stripped !== lowerKey && !litellmPrices[stripped]) {
            litellmPrices[stripped] = priceObj;
          }
          count += 1;
        }
        apiCatalogHealth.litellm.count = count;
      } catch {
        // Ignore parse errors
      }
    })()
  );

  await Promise.all(tasks);

  // Deduplicate by id and sort newest first
  const seen = new Set();
  const deduped = [];
  for (const item of updateItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    deduped.push(item);
  }
  deduped.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));

  return {
    sourcesChecked,
    updateItems: deduped,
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
  };
}
