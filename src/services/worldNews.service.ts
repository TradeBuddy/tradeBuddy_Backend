import axios from "axios";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import { previousTradingDay, sessionFor } from "./exchangeCalendar.js";
import { parseFeed } from "./news.service.js";

/**
 * World news (since 30 Dec 2026, after the US strike on Cuba came mid-session and nothing in the app knew of it): polls
 * public headline feeds and, when a NEW market-wide shock breaks, holds every new entry for WORLD_NEWS_HOLD_MINUTES of
 * market time - options and futures READY, Trade Signals BUYs and auto-pilot. Open trades keep their own exits.
 *
 *  - It never says UP or DOWN: a headline does not tell the direction (the Cuba strike: "Markets shrug off U.S. strike").
 *  - New = the place / subject was not already in the news. A conflict in the headlines every day (Iran, Yemen, Ukraine)
 *    must not stop trading every day; a fresh escalation there is left to the VIX-spike and data checks.
 *  - Confirmed = two different headlines within two hours, so one odd headline holds nothing. The Fed's own feed counts alone.
 *  - Not validated: no headline archive exists to test it on. It only ever holds back, never pushes a setup forward.
 */
export type ShockKind = "MILITARY" | "NUCLEAR" | "SHIPPING" | "MARKET_CRASH" | "OIL" | "RATES" | "LEADER" | "TARIFF";
export interface Classified {
  kind: ShockKind;
  /** What the headline is about; an episode is new when one of these is new. */
  topics: string[];
  /** Reports the event itself. False = talk about it (analysis, warnings, reactions): it only marks the topic as known. */
  breaking: boolean;
}
export interface WorldItem extends Classified {
  title: string;
  link: string;
  source: string;
  publishedAt: number;
  seenAt: number;
}
export interface WorldShock {
  key: string;
  kind: ShockKind;
  title: string;
  link: string;
  source: string;
  confirmedAt: string;
  /** New entries are held until then. */
  holdUntil: string;
}

const HOUR = 3_600_000;
const KEEP_MS = 96 * HOUR;
/** A topic already mentioned longer ago than this is an ongoing story, not a new one. */
const NEW_WITHIN_MS = 3 * HOUR;
const CONFIRM_WITHIN_MS = 2 * HOUR;
const MAX_ITEMS = 2_000;

const PLACES: Array<{ key: string; pattern: RegExp; power?: boolean }> = [
  { key: "US", pattern: /\b(US|U\.S\.?|USA|United States|American?|Pentagon|Washington|Trump)\b/, power: true }, // case-sensitive: "us" is a word
  { key: "INDIA", pattern: /\b(india|indian|kashmir|new delhi|mumbai)\b/i, power: true },
  { key: "PAKISTAN", pattern: /\b(pakistan|pakistani|islamabad|karachi)\b/i, power: true },
  { key: "CHINA", pattern: /\b(china|chinese|beijing)\b/i, power: true },
  { key: "TAIWAN", pattern: /\b(taiwan|taiwanese|taipei)\b/i, power: true },
  { key: "RUSSIA", pattern: /\b(russia|russian|moscow|kremlin)\b/i, power: true },
  { key: "NATO", pattern: /\bNATO\b/, power: true },
  { key: "ISRAEL", pattern: /\b(israel|israeli)\b/i, power: true },
  { key: "IRAN", pattern: /\b(iran|iranian|tehran)\b/i, power: true },
  { key: "SAUDI", pattern: /\b(saudi|riyadh|aramco)\b/i, power: true },
  { key: "NORTH_KOREA", pattern: /\b(north korean?|pyongyang)\b/i, power: true },
  { key: "SOUTH_KOREA", pattern: /\b(south korean?|seoul)\b/i },
  { key: "JAPAN", pattern: /\b(japan|japanese|tokyo)\b/i },
  { key: "UKRAINE", pattern: /\b(ukraine|ukrainian|kyiv)\b/i },
  { key: "CUBA", pattern: /\b(cuba|cuban|havana)\b/i },
  { key: "VENEZUELA", pattern: /\b(venezuela|venezuelan|caracas)\b/i },
  { key: "YEMEN", pattern: /\b(yemen|houthis?)\b/i },
  { key: "LEBANON", pattern: /\b(lebanon|lebanese|beirut|hezbollah)\b/i },
  { key: "SYRIA", pattern: /\b(syrian?)\b/i },
  { key: "IRAQ", pattern: /\b(iraqi?|baghdad)\b/i },
  { key: "QATAR", pattern: /\b(qatari?|doha)\b/i },
  { key: "UAE", pattern: /\b(UAE|emirates|dubai|abu dhabi)\b/i },
  { key: "TURKEY", pattern: /\b(turkey|turkish|turkiye|ankara)\b/i },
  { key: "BANGLADESH", pattern: /\b(bangladeshi?|dhaka)\b/i },
];

const POWERS = new Set(PLACES.filter((p) => p.power).map((p) => p.key));

/** "Attack" that is not an attack: hacking, sport, illness, labour strikes, and the like. */
const NOISE = /\b(cyber\w*|hack\w*|malware|ransomware|AI attack|heart attack|shark|dog|leopard|bear|panic attack|premier league|world cup|cricket|football|hunger strike|labou?r strike|union|workers|walkout|strikes? (a |new |trade )?(deal|agreement|pact|chord|balance|gold)|film|movie|book|trailer)\b/i;
/** Talk about an event, not the event. */
const TALK = /\?|\b(why|what|how|who|could|may|might|would|if|fears?|feared|warn(s|ed|ing)?|plan(s|ned|ning)?|threat\w*|condemn\w*|protest\w*|after|since|anniversary|year in review|explained|analysis|opinion|live:|talks?|shrug\w*|disrupted|aftermath|probe|roles?|doctrine|tested|vows?|urges?|calls? for|simulat\w*|drills?|exercises?|ceasefire|truce|averted|denies|denied)\b/i;
const FORCE = /\b(air ?strikes?|strikes?|struck|attack(s|ed|ing)?|bomb(s|ed|ing|ings)?|missiles?|invasion|invade[sd]?|invading|shell(s|ed|ing)|explosions?|blasts?|troops|war)\b/i;
const ACT = /\b(air ?strikes?|strikes?|struck|attack(s|ed|ing)?|bomb(s|ed|ing|ings)|missiles? (hit|hits|strike|strikes|fired)|(launch(es|ed)?|fires?|fired) .*missiles?|invade[sd]?|invading|invasion (begins|started|underway)|declares? war|shell(s|ed|ing)|explosions?|blasts?)\b/i;

/** What a headline is about, or null when it is nothing this service acts on. Pure. */
export function classifyHeadline(raw: string): Classified | null {
  const title = raw.replace(/&(apos|#x27|#39|rsquo);/gi, "'").replace(/[‘’]/g, "'");
  if (NOISE.test(title)) return null;
  const talk = TALK.test(title);
  const about = (kind: ShockKind, topic: string, breaking = !talk): Classified => ({ kind, topics: [topic], breaking });

  if (/\b(emergency|unscheduled|surprise)\b.*\b(rate (cut|hike|increase|rise)|(fomc|fed|rbi|central bank) meeting)\b/i.test(title)) return about("RATES", "RATES");
  if (/\b(stocks?|stock markets?|wall street|dow|nasdaq|s&p 500|nikkei|sensex|nifty|global markets?)\b.*\b(crash(es|ed)?|plung(e|es|ed)|circuit breakers?|trading halted|worst day since)\b/i.test(title)) return about("MARKET_CRASH", "MARKET_CRASH");
  if (/\b(oil|crude|brent)\b.*\b(surg(e|es|ed)|soar(s|ed)?|spik(e|es|ed)|plung(e|es|ed)|crash(es|ed)?)\b/i.test(title) && !/\bstocks?|shares?\b/i.test(title)) return about("OIL", "OIL");
  if (/\bnuclear (weapons? (used|test|strike)|strike|attack|bomb|test|warhead|detonation)\b/i.test(title)) return about("NUCLEAR", "NUCLEAR");
  if (/\b(hormuz|suez|red sea|malacca)\b.*\b(clos(e|es|ed|ure)|block(s|ed|ade)?|shut(s)?|mined)\b|\b(clos(e|es|ed)|blocks?|blockades?|shuts?)\b.*\b(hormuz|suez|red sea|malacca)\b/i.test(title)) return about("SHIPPING", "SHIPPING");

  const places = PLACES.filter((p) => p.pattern.test(title));
  if (/\b(president|prime minister|supreme leader)\b.*\b(assassinated|killed|shot|dead|dies)\b|\bassassinat(ed|ion of)\b/i.test(title) && places.some((p) => p.power)) return about("LEADER", `LEADER:${places[0].key}`);
  if (/\btariffs?\b/i.test(title) && places.some((p) => p.key === "INDIA")) return about("TARIFF", "TARIFF:INDIA", !talk && /\b(impos\w*|hikes?|rais\w*|slaps?|announc\w*|doubles?|doubled)\b/i.test(title));
  if (!FORCE.test(title) || places.length === 0) return null;
  // "US strikes Cuba" is about Cuba: the US appears in most such headlines and would make every one of them old news.
  const named = places.filter((p) => p.key !== "US").map((p) => p.key);
  // India against a neighbour is its own subject: an earlier incident inside either country must not make it old news.
  const neighbour = named.includes("INDIA") ? named.find((key) => key === "PAKISTAN" || key === "CHINA") : undefined;
  const others = neighbour ? [`INDIA-${neighbour}`] : named;
  return { kind: "MILITARY", topics: others.length ? others : ["US"], breaking: !talk && ACT.test(title) && places.some((p) => p.power) };
}

/** When the hold for something known at `at` ends: `holdMinutes` of market time, so overnight news counts from the next open. Pure. */
export function holdEnd(at: number, now: number, holdMinutes = env.worldNews.holdMinutes): number {
  const today = istDateKey(new Date(now));
  const session = sessionFor(today);
  const minuteOf = (date: string, minutes: number) => Date.parse(`${date}T00:00:00+05:30`) + minutes * 60_000;
  if (session) {
    const open = minuteOf(today, session.open);
    const previous = previousTradingDay(today);
    const lastClose = minuteOf(previous, (sessionFor(previous) ?? session).close);
    // Late news whose hold ran past the close carries its remaining minutes to the open.
    if (at < open && at + holdMinutes * 60_000 > lastClose) return open + Math.min(holdMinutes * 60_000, at + holdMinutes * 60_000 - lastClose);
  }
  return at + holdMinutes * 60_000;
}

/** The new, confirmed shocks in these headlines, newest first. `memorySince`: the oldest headline time known per source. Pure. */
export function findShocks(items: WorldItem[], memorySince: Map<string, number>, now: number): WorldShock[] {
  const byTopic = new Map<string, WorldItem[]>();
  for (const item of items) for (const topic of item.topics) byTopic.set(`${item.kind}|${topic}`, [...(byTopic.get(`${item.kind}|${topic}`) ?? []), item]);
  const ongoing = (topic: string, at: number) => (byTopic.get(topic) ?? []).some((x) => x.publishedAt < at - NEW_WITHIN_MS);
  const shocks = new Map<string, WorldShock>();
  for (const [topic, list] of byTopic) {
    const sorted = [...list].sort((a, b) => a.publishedAt - b.publishedAt);
    for (const first of sorted) {
      if (!first.breaking) continue;
      if (ongoing(topic, first.publishedAt)) break; // an ongoing story from here on
      // "Israel strikes Iran" in a running Iran war is not new just because Israel was not named before. A country newly
      // drawn in ("Iran attacks Qatar") is.
      if (POWERS.has(topic.split("|")[1]) && first.topics.some((t) => ongoing(`${first.kind}|${t}`, first.publishedAt))) continue;
      // After a restart the memory is only what the feed still lists: too short to call the subject new.
      if ((memorySince.get(first.source) ?? now) > first.publishedAt - NEW_WITHIN_MS) continue;
      const official = env.worldNews.officialSources.some((host) => first.source.includes(host));
      const second = official ? first : sorted.find((x) => x !== first && x.breaking && x.title !== first.title && x.publishedAt >= first.publishedAt && x.publishedAt - first.publishedAt <= CONFIRM_WITHIN_MS);
      if (!second) continue;
      const confirmedAt = Math.max(first.seenAt, second.seenAt);
      shocks.set(topic, { key: `${topic}|${new Date(first.publishedAt).toISOString()}`, kind: first.kind, title: first.title, link: first.link, source: first.source, confirmedAt: new Date(confirmedAt).toISOString(), holdUntil: new Date(holdEnd(confirmedAt, now)).toISOString() });
      break;
    }
  }
  return [...shocks.values()].sort((a, b) => Date.parse(b.confirmedAt) - Date.parse(a.confirmedAt));
}

type ShockListener = (shock: WorldShock) => void;
const listeners = new Set<ShockListener>();
const items = new Map<string, WorldItem>();
const memorySince = new Map<string, number>();
const primed = new Set<string>();
const announced = new Set<string>();
const health = { lastPollAt: null as string | null, sources: {} as Record<string, { lastSuccessAt: string | null; lastError: string | null }> };
let timer: NodeJS.Timeout | null = null;

export function onWorldShock(listener: ShockListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Adds one fetched feed. A source's first load is history: those headlines count from when they were published, not from now. */
export function ingestWorldFeed(xml: string, source: string, now = Date.now()): number {
  let added = 0;
  const first = !primed.has(source);
  const parsed = parseFeed(xml);
  for (const raw of parsed) {
    const publishedAt = Math.min(raw.publishedAt ? Date.parse(raw.publishedAt) : now, now);
    memorySince.set(source, Math.min(memorySince.get(source) ?? now, publishedAt));
    const key = `${source}|${raw.link || raw.title}`;
    if (items.has(key) || now - publishedAt > KEEP_MS) continue;
    const c = classifyHeadline(raw.title);
    if (!c) continue;
    items.set(key, { ...c, title: raw.title, link: raw.link, source, publishedAt, seenAt: first ? publishedAt : now });
    added++;
  }
  version++;
  if (parsed.length) primed.add(source);
  for (const [key, item] of items) if (now - item.publishedAt > KEEP_MS || items.size > MAX_ITEMS) items.delete(key);
  return added;
}

/** Read once per setup in every scan, so worked out once a minute or when a headline arrives. */
let cache: { key: string; shocks: WorldShock[] } | null = null;
let version = 0;
function shocksNow(now: number): WorldShock[] {
  const key = `${version}|${Math.floor(now / 60_000)}`;
  if (cache?.key !== key) cache = { key, shocks: findShocks([...items.values()], memorySince, now) };
  return cache.shocks;
}

/** The shock holding new entries right now, or null. */
export function activeWorldShock(now = Date.now()): WorldShock | null {
  if (!env.worldNews.enabled || items.size === 0) return null;
  return shocksNow(now).find((s) => Date.parse(s.holdUntil) > now) ?? null;
}

/** Confirmed shocks of the last 24 hours, for the AI check and the health page. */
export function recentWorldShocks(now = Date.now()): WorldShock[] {
  if (!env.worldNews.enabled || items.size === 0) return [];
  return shocksNow(now).filter((s) => now - Date.parse(s.confirmedAt) <= 24 * HOUR);
}

/** The hold in words, e.g. for a WAIT row. */
export function shockText(shock: WorldShock): string {
  const until = new Date(shock.holdUntil).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
  return `Big world news: "${shock.title}" - no new entries until ${until} IST, while prices settle`;
}

export async function pollWorldNews(now = Date.now()): Promise<void> {
  health.lastPollAt = new Date(now).toISOString();
  await Promise.all(env.worldNews.feedUrls.map(async (url) => {
    const state = (health.sources[url] ??= { lastSuccessAt: null, lastError: null });
    try {
      const response = await axios.get<string>(url, { timeout: 10_000, responseType: "text", maxContentLength: 5_000_000, headers: { "User-Agent": "Mozilla/5.0 (compatible; RSS reader)", Accept: "application/rss+xml, application/xml, text/xml" } });
      ingestWorldFeed(response.data, url, now);
      state.lastSuccessAt = new Date(now).toISOString();
      state.lastError = null;
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error);
      logger.warn({ url, error: state.lastError }, "World news feed poll failed");
    }
  }));
  const shock = activeWorldShock(now);
  if (!shock || announced.has(shock.key)) return;
  announced.add(shock.key);
  logger.warn({ shock }, "World news shock: new entries held");
  for (const listener of listeners) {
    try {
      listener(shock);
    } catch (error) {
      logger.warn({ error }, "World news listener failed");
    }
  }
}

export function startWorldNewsPolling(): void {
  if (timer || !env.worldNews.enabled || env.worldNews.feedUrls.length === 0) return;
  void pollWorldNews();
  timer = setInterval(() => void pollWorldNews(), env.worldNews.pollMs);
}

export function stopWorldNewsPolling(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export function getWorldNewsHealth(now = Date.now()) {
  return { enabled: env.worldNews.enabled, holdMinutes: env.worldNews.holdMinutes, ...health, headlinesKept: items.size, active: activeWorldShock(now), recent: recentWorldShocks(now) };
}

/** Test hook. */
export function resetWorldNews(): void {
  version++;
  items.clear();
  memorySince.clear();
  primed.clear();
  announced.clear();
}
