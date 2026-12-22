import { isIP } from "node:net";
import { isPublicIpAddress, parseHttpUrl } from "./transport.ts";
import type { McpCallResult } from "./mcp.ts";
import type { WebSearchProvider } from "./search.ts";

interface Citation {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
}

export class SearchResultsError extends Error {
  constructor() {
    super("Search provider returned unrecognized results");
  }
}

function publicUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = parseHttpUrl(value);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost")) return undefined;
    if (isIP(host) && !isPublicIpAddress(host)) return undefined;
    return url.toString();
  } catch { return undefined; }
}

function short(value: unknown, limit: number): string | undefined {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) || undefined : undefined;
}

function formatCitations(citations: Citation[], maxResults: number): string {
  if (!citations.length) return "No search results found. Please try a different query.";
  return citations.slice(0, maxResults).map((item, index) => [
    `${index + 1}. ${item.title}`,
    `   URL: ${item.url}`,
    ...(item.published ? [`   Published: ${item.published}`] : []),
    ...(item.snippet ? [`   Snippet: ${item.snippet}`] : []),
  ].join("\n")).join("\n\n");
}

function parallelResults(payload: unknown): Citation[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new SearchResultsError();
  const results = (payload as Record<string, unknown>).results;
  if (!Array.isArray(results)) throw new SearchResultsError();
  const citations: Citation[] = [];
  for (const entry of results) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const url = publicUrl(item.url);
    if (!url) continue;
    const excerpts = item.excerpts;
    citations.push({
      title: short(item.title, 300) ?? url,
      url,
      snippet: Array.isArray(excerpts) ? short(excerpts.filter((part): part is string => typeof part === "string").join(" "), 280) : undefined,
      published: short(item.publish_date, 80),
    });
  }
  if (results.length && !citations.length) throw new SearchResultsError();
  return citations;
}

function exaResults(text: string): Citation[] {
  if (!text.trim() || /^no (?:relevant )?results?\b/i.test(text.trim())) return [];
  const citations: Citation[] = [];
  for (const section of text.split(/(?=^Title: )/m)) {
    const lines = section.split(/\r?\n/);
    const url = publicUrl(lines.find(line => line.startsWith("URL: "))?.slice(5).trim());
    if (!url) continue;
    const title = short(lines.find(line => line.startsWith("Title: "))?.slice(7), 300) ?? url;
    const published = short(lines.find(line => /^(?:Published Date|Published): /.test(line))?.replace(/^[^:]+: /, ""), 80);
    const start = lines.findIndex(line => /^(?:Text|Highlights):/.test(line));
    const snippet = start < 0 ? undefined : short(lines.slice(start).join(" ").replace(/^(?:Text|Highlights):\s*/, ""), 280);
    citations.push({ title, url, published, snippet });
  }
  if (!citations.length) throw new SearchResultsError();
  return citations;
}

export function formatProviderResults(provider: WebSearchProvider, result: McpCallResult, maxResults: number): string {
  if (provider === "exa") {
    if (!result.text?.trim()) throw new SearchResultsError();
    return formatCitations(exaResults(result.text), maxResults);
  }
  const payload = result.structuredContent ?? (() => {
    if (!result.text) throw new SearchResultsError();
    try { return JSON.parse(result.text); } catch { throw new SearchResultsError(); }
  })();
  return formatCitations(parallelResults(payload), maxResults);
}
