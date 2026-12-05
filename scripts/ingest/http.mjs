import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const USER_AGENT = "ModelCraft-Ingest/1.0 (+https://modelcraft.dev; independent community project)";
const DEFAULT_TIMEOUT_MS = 12000;

export async function loadHttpCache(cacheFile) {
  try {
    const raw = await readFile(cacheFile, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function saveHttpCache(cacheFile, cache) {
  await mkdir(path.dirname(cacheFile), { recursive: true });
  await writeFile(cacheFile, JSON.stringify(cache, null, 2) + "\n", "utf8");
}

/**
 * Conditional fetch with ETag / If-Modified-Since caching and timeout.
 * Never throws; returns a structured result object.
 */
export async function fetchWithCache(url, cache, options = {}) {
  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const entry = cache[url] ?? {};
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: options.accept ?? "*/*",
    ...(options.headers ?? {})
  };

  if (method === "GET") {
    if (entry.etag) headers["If-None-Match"] = entry.etag;
    if (entry.lastModified) headers["If-Modified-Since"] = entry.lastModified;
  }

  const checkedAt = new Date().toISOString();
  try {
    const response = await fetch(url, {
      method,
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs)
    });

    const etag = response.headers.get("etag") ?? entry.etag ?? null;
    const lastModified = response.headers.get("last-modified") ?? entry.lastModified ?? null;

    if (response.status === 304 && entry.body !== undefined) {
      return {
        ok: true,
        status: 304,
        notModified: true,
        etag,
        lastModified,
        body: entry.body,
        checkedAt,
        error: null
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        notModified: false,
        etag,
        lastModified,
        body: entry.body ?? null,
        checkedAt,
        error: `HTTP ${response.status} ${response.statusText}`
      };
    }

    const body = method === "HEAD" ? "" : await response.text();
    cache[url] = {
      etag,
      lastModified,
      body: options.cacheBody === false ? undefined : body,
      updatedAt: checkedAt
    };

    return {
      ok: true,
      status: response.status,
      notModified: false,
      etag,
      lastModified,
      body,
      checkedAt,
      error: null
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      notModified: false,
      etag: entry.etag ?? null,
      lastModified: entry.lastModified ?? null,
      body: entry.body ?? null,
      checkedAt,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
