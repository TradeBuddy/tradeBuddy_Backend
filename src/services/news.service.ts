import axios from "axios";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

/**
 * News reaction (audit §26): polls configured RSS feeds (default: NSE
 * corporate announcements), matches each new item to tracked underlyings by
 * symbol or company name, and for a match (a) pauses that symbol's setups
 * for NEWS_PAUSE_MINUTES and (b) triggers an immediate revalidation.
 *
 * It never infers WHAT the news means for price - it only says "something
 * material was published about this symbol at T". A fast move with no
 * matched news or event stays "cause: UNKNOWN".
 */
export interface NewsItem {
  title: string;
  link: string;
  publishedAt: string | null;
  source: string;
  symbols: string[];
  seenAt: string;
}

type NewsListener = (item: NewsItem) => void;

const listeners = new Set<NewsListener>();
const seen = new Set<string>();
const recentBySymbol = new Map<string, NewsItem[]>();
const health = { lastPollAt: null as string | null, lastSuccessAt: null as string | null, lastError: null as string | null, itemsSeen: 0, itemsMatched: 0 };
let matchers: Array<{ symbol: string; patterns: RegExp[] }> = [];
let timer: NodeJS.Timeout | null = null;
let primed = false;
const MAX_PER_SYMBOL = 50;

export function onNews(listener: NewsListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const decode = (text: string) =>
  text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, "")
    .trim();

/** Minimal RSS 2.0 / Atom item parser - no dependency, tolerant of CDATA. */
export function parseFeed(xml: string): Array<{ title: string; link: string; description: string; publishedAt: string | null }> {
  const items: Array<{ title: string; link: string; description: string; publishedAt: string | null }> = [];
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  for (const block of blocks) {
    const tag = (name: string) => {
      const match = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i"));
      return match ? decode(match[1]) : "";
    };
    const hrefLink = block.match(/<link\b[^>]*href="([^"]+)"/i)?.[1] ?? "";
    const title = tag("title");
    const link = tag("link") || hrefLink || tag("guid");
    const date = tag("pubDate") || tag("updated") || tag("published");
    if (!title) continue;
    const parsed = date ? new Date(date) : null;
    items.push({ title, link: link || title, description: tag("description") || tag("summary"), publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null });
  }
  return items;
}

/**
 * Matchers from tracked instruments: the trading symbol as a whole word,
 * plus the company name minus corporate suffixes ("RELIANCE INDUSTRIES").
 */
export function buildMatchers(instruments: Array<{ symbol: string; name: string | null }>): Array<{ symbol: string; patterns: RegExp[] }> {
  return instruments.map(({ symbol, name }) => {
    const patterns = [new RegExp(`\\b${escape(symbol)}\\b`, "i")];
    const cleaned = (name ?? "")
      .toUpperCase()
      .replace(/\b(LIMITED|LTD|LTD\.|INDIA|THE|CORPORATION|CORP|COMPANY|CO)\b\.?/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length >= 5 && cleaned !== symbol.toUpperCase()) patterns.push(new RegExp(`\\b${escape(cleaned)}\\b`, "i"));
    return { symbol, patterns };
  });
}

export function matchSymbols(text: string, symbolMatchers = matchers): string[] {
  return symbolMatchers.filter((matcher) => matcher.patterns.some((pattern) => pattern.test(text))).map((matcher) => matcher.symbol);
}

export function setMatchers(instruments: Array<{ symbol: string; name: string | null }>): void {
  matchers = buildMatchers(instruments);
}

/** Processes a fetched feed; returns the NEW matched items. The first poll only primes (old items don't pause anything). */
export function ingest(xml: string, source: string, now = new Date()): NewsItem[] {
  const fresh: NewsItem[] = [];
  for (const raw of parseFeed(xml)) {
    const key = raw.link || raw.title;
    if (seen.has(key)) continue;
    seen.add(key);
    health.itemsSeen++;
    const symbols = matchSymbols(`${raw.title} ${raw.description}`);
    if (!symbols.length || !primed) continue;
    const item: NewsItem = { title: raw.title, link: raw.link, publishedAt: raw.publishedAt, source, symbols, seenAt: now.toISOString() };
    health.itemsMatched++;
    for (const symbol of symbols) {
      const list = recentBySymbol.get(symbol) ?? [];
      list.push(item);
      recentBySymbol.set(symbol, list);
    }
    fresh.push(item);
  }
  // Prune once per poll (not per item - a flood of announcements was quadratic): last 24h, at most MAX_PER_SYMBOL each.
  for (const [symbol, list] of recentBySymbol) {
    const kept = list.filter((old) => now.getTime() - new Date(old.seenAt).getTime() < 24 * 3600_000).slice(-MAX_PER_SYMBOL);
    if (kept.length) recentBySymbol.set(symbol, kept);
    else recentBySymbol.delete(symbol);
  }
  if (seen.size > 20_000) seen.clear();
  return fresh;
}

/** A news item for this symbol within the pause window - setups are held while it's revalidated. */
export function getActiveNews(symbol: string, now = Date.now()): NewsItem | null {
  const windowMs = env.news.pauseMinutes * 60_000;
  const list = recentBySymbol.get(symbol) ?? [];
  for (let i = list.length - 1; i >= 0; i--) if (now - new Date(list[i].seenAt).getTime() <= windowMs) return list[i];
  return null;
}

export function getRecentNews(symbol: string): NewsItem[] {
  return [...(recentBySymbol.get(symbol) ?? [])].reverse();
}

export function getNewsHealth() {
  return { ...health, feeds: env.news.feedUrls, pauseMinutes: env.news.pauseMinutes };
}

export async function pollOnce(now = new Date()): Promise<NewsItem[]> {
  health.lastPollAt = now.toISOString();
  const fresh: NewsItem[] = [];
  let anySuccess = false;
  for (const url of env.news.feedUrls) {
    try {
      const response = await axios.get<string>(url, { timeout: 10_000, responseType: "text", headers: { "User-Agent": "Mozilla/5.0 TradeBuddy/1.0", Accept: "application/rss+xml, application/xml, text/xml" } });
      fresh.push(...ingest(response.data, url, now));
      anySuccess = true;
    } catch (error) {
      health.lastError = `${url}: ${error instanceof Error ? error.message : String(error)}`;
      logger.warn({ url, error: health.lastError }, "News feed poll failed");
    }
  }
  if (anySuccess) {
    health.lastSuccessAt = now.toISOString();
    primed = true;
  }
  for (const item of fresh) {
    for (const listener of listeners) {
      try {
        listener(item);
      } catch (error) {
        logger.warn({ error }, "News listener failed");
      }
    }
  }
  return fresh;
}

export function startNewsPolling(): void {
  if (timer || env.news.feedUrls.length === 0) return;
  void pollOnce();
  timer = setInterval(() => void pollOnce(), env.news.pollMs);
}

export function stopNewsPolling(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Test hook. */
export function resetNewsState(isPrimed = true): void {
  seen.clear();
  recentBySymbol.clear();
  primed = isPrimed;
}
