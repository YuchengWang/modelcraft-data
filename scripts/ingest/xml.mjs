export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function decodeEntities(value) {
  return String(value ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/g, "&");
}

export function stripHtml(value, maxLen = 240) {
  const text = decodeEntities(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractTag(block, tagNames) {
  for (const tag of tagNames) {
    const regex = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
    const match = block.match(regex);
    if (match) return match[1].trim();
  }
  return "";
}

function extractAtomLink(block) {
  const alternate = block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i)
    ?? block.match(/<link[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*\/?>/i);
  if (alternate) return decodeEntities(alternate[1]);

  const anyHref = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (anyHref) return decodeEntities(anyHref[1]);

  const textLink = extractTag(block, ["link", "guid"]);
  return decodeEntities(textLink);
}

/**
 * Zero-dependency RSS 2.0 & Atom 1.0 feed parser.
 * Extracts only title, concise summary, link, and published timestamp (never mirrors full articles).
 */
export function parseFeedXml(xmlText, limit = 10) {
  if (!xmlText || typeof xmlText !== "string") return [];
  const items = [];

  const isAtom = /<feed[\s>]/i.test(xmlText) && /<entry[\s>]/i.test(xmlText);
  const blockRegex = isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi;
  const blocks = xmlText.match(blockRegex) ?? [];

  for (const block of blocks.slice(0, limit)) {
    const rawTitle = extractTag(block, ["title"]);
    const rawSummary = extractTag(block, ["summary", "description", "content"]);
    const rawDate = extractTag(block, ["updated", "published", "pubDate", "dc:date"]);
    const link = extractAtomLink(block);

    const title = stripHtml(rawTitle, 180);
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;

    let publishedAt = new Date().toISOString();
    if (rawDate) {
      const parsed = Date.parse(decodeEntities(rawDate));
      if (!Number.isNaN(parsed)) {
        publishedAt = new Date(parsed).toISOString();
      }
    }

    items.push({
      title,
      summary: stripHtml(rawSummary, 220) || title,
      url: link.trim(),
      publishedAt
    });
  }

  return items;
}

/**
 * Generates a valid Atom 1.0 XML feed for ModelCraft updates & chronicle.
 */
export function buildAtomFeed({ id, title, subtitle, siteUrl, feedUrl, updatedAt, entries }) {
  const entryXml = entries
    .map((entry) => {
      const safeUpdated = Number.isNaN(Date.parse(entry.published_at))
        ? updatedAt
        : new Date(entry.published_at).toISOString();
      const summaryText = `[${entry.provider} · ${entry.category} · ${entry.trust_level}] ${entry.summary}`;
      return [
        "  <entry>",
        `    <id>${escapeXml(`${siteUrl}/updates#${entry.id}`)}</id>`,
        `    <title>${escapeXml(entry.title)}</title>`,
        `    <link href="${escapeXml(entry.url)}" rel="alternate" />`,
        `    <updated>${escapeXml(safeUpdated)}</updated>`,
        `    <category term="${escapeXml(entry.category)}" />`,
        `    <summary type="text">${escapeXml(summaryText)}</summary>`,
        "  </entry>"
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(id)}</id>`,
    `  <title>${escapeXml(title)}</title>`,
    `  <subtitle>${escapeXml(subtitle)}</subtitle>`,
    `  <link href="${escapeXml(feedUrl)}" rel="self" type="application/atom+xml" />`,
    `  <link href="${escapeXml(siteUrl)}" rel="alternate" type="text/html" />`,
    `  <updated>${escapeXml(updatedAt)}</updated>`,
    "  <author>",
    "    <name>ModelCraft Community (Independent, not affiliated with Google)</name>",
    "  </author>",
    entryXml,
    "</feed>",
    ""
  ].join("\n");
}
