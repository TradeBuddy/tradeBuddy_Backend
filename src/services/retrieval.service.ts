import { PLAYBOOK, type KnowledgeDoc } from "../knowledge/playbook.js";

/**
 * Knowledge retrieval for QuantPilot.AI (the "R" in RAG). BM25 over the
 * playbook's sections - deterministic, offline, no embedding service or
 * vector store to run - with options-jargon synonym expansion and a boost
 * for chunks tagged with the strategy/concepts in the live context.
 */
export interface KnowledgeChunk {
  /** Stable citation id, e.g. "iron-condor#what-breaks-it". */
  id: string;
  docId: string;
  title: string;
  heading: string;
  text: string;
  tags: string[];
}

export interface RetrievedChunk extends KnowledgeChunk {
  score: number;
}

const STOPWORDS = new Set(
  "a an and are as at be but by can do does for from has have how i if in into is it its me my of on or should so than that the their them then there these this to was what when where which who why will with would you your".split(" ")
);

/** Jargon and abbreviations users type -> the words the playbook uses. */
const SYNONYMS: Record<string, string[]> = {
  iv: ["implied", "volatility"],
  rv: ["realized", "volatility"],
  vol: ["volatility"],
  ic: ["iron", "condor"],
  condor: ["iron", "condor"],
  straddle: ["straddle"],
  crush: ["crush", "event", "volatility"],
  earnings: ["results", "event"],
  results: ["results", "event"],
  decay: ["theta", "time", "decay"],
  theta: ["theta", "decay"],
  be: ["breakeven"],
  breakeven: ["breakeven"],
  loss: ["loss", "risk"],
  risk: ["risk", "loss"],
  lose: ["loss", "risk"],
  safe: ["safe", "risk"],
  stale: ["stale", "data", "quality"],
  liquid: ["liquidity"],
  illiquid: ["liquidity"],
  slippage: ["slippage", "liquidity"],
  margin: ["margin", "portfolio"],
  hedge: ["hedge", "protective", "put", "collar"],
  insurance: ["protective", "put"],
  expiry: ["expiry", "time", "decay"],
  move: ["expected", "move"],
  history: ["similar", "past", "history"],
  past: ["similar", "past", "history"],
  notrade: ["no", "trade"],
};

/** Crude, deterministic suffix stripping - enough for English trading prose. */
function stem(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/_/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token))
    .map(stem);
}

function expandQuery(tokens: string[]): string[] {
  const expanded = [...tokens];
  for (const token of tokens) for (const synonym of SYNONYMS[token] ?? []) expanded.push(stem(synonym));
  return expanded;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

export function chunkDocs(docs: KnowledgeDoc[]): KnowledgeChunk[] {
  const chunks: KnowledgeChunk[] = [];
  for (const doc of docs) {
    for (const section of doc.body.split(/^## /m).map((part) => part.trim()).filter(Boolean)) {
      const [heading, ...lines] = section.split("\n");
      chunks.push({
        id: `${doc.id}#${slug(heading)}`,
        docId: doc.id,
        title: doc.title,
        heading: heading.trim(),
        text: lines.join("\n").trim(),
        tags: doc.tags,
      });
    }
  }
  return chunks;
}

interface Index {
  chunks: KnowledgeChunk[];
  termFreqs: Array<Map<string, number>>;
  lengths: number[];
  avgLength: number;
  docFreq: Map<string, number>;
}

function buildIndex(chunks: KnowledgeChunk[]): Index {
  const termFreqs = chunks.map((chunk) => {
    // Title and heading are repeated so a chunk *about* a thing outranks one that mentions it.
    const tokens = tokenize(`${chunk.title} ${chunk.title} ${chunk.heading} ${chunk.text} ${chunk.tags.join(" ")}`);
    const freq = new Map<string, number>();
    for (const token of tokens) freq.set(token, (freq.get(token) ?? 0) + 1);
    return freq;
  });
  const lengths = termFreqs.map((freq) => [...freq.values()].reduce((sum, count) => sum + count, 0));
  const docFreq = new Map<string, number>();
  for (const freq of termFreqs) for (const term of freq.keys()) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  return { chunks, termFreqs, lengths, avgLength: lengths.reduce((a, b) => a + b, 0) / Math.max(1, lengths.length), docFreq };
}

let defaultIndex: Index | null = null;
function getIndex(): Index {
  defaultIndex ??= buildIndex(chunkDocs(PLAYBOOK));
  return defaultIndex;
}

export interface RetrieveOptions {
  k?: number;
  /** Strategy types / concept tags present in the live context (e.g. the opportunity's strategy) - chunks tagged with them get a boost. */
  contextTags?: string[];
  /** Drop results below this BM25 score (after boosts). */
  minScore?: number;
}

const K1 = 1.2;
const B = 0.75;

/**
 * Top-k sections for a question. Two pools, so neither drowns the other:
 * - up to 2 slots for sections about the strategy/concepts in the live
 *   context (the best-matching of them), and
 * - the remaining slots purely by relevance to the question itself, which
 *   must match at least two distinct query terms (one, for one-term
 *   queries) - a single common word like "best" is not relevance.
 */
export function retrieve(query: string, options: RetrieveOptions = {}, index: Index = getIndex()): RetrievedChunk[] {
  const { k = 4, contextTags = [], minScore = 0.5 } = options;
  const baseTerms = [...new Set(tokenize(query))];
  const terms = [...new Set(expandQuery(baseTerms))];
  const tagSet = new Set(contextTags.map((tag) => tag.toUpperCase()));
  const n = index.chunks.length;
  const requiredMatches = Math.min(2, baseTerms.length);

  const scored = index.chunks.map((chunk, i) => {
    const freq = index.termFreqs[i];
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      const tf = freq.get(term);
      if (!tf) continue;
      matched++;
      const df = index.docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * index.lengths[i]) / index.avgLength)));
    }
    return {
      chunk: { ...chunk, score: Math.round(score * 1000) / 1000 },
      order: i,
      matched,
      inContext: chunk.tags.some((tag) => tagSet.has(tag.toUpperCase())),
    };
  });

  const byScore = (a: (typeof scored)[number], b: (typeof scored)[number]) => b.chunk.score - a.chunk.score || a.order - b.order;
  // Context gets up to 2 slots but always leaves at least one for the question (when k > 1).
  const contextSlots = k <= 1 ? k : Math.min(2, k - 1);
  const contextual = scored.filter((item) => item.inContext).sort(byScore).slice(0, contextSlots);
  const taken = new Set(contextual.map((item) => item.chunk.id));
  const relevant = scored
    .filter((item) => !taken.has(item.chunk.id) && item.chunk.score >= minScore && item.matched >= requiredMatches)
    .sort(byScore)
    .slice(0, k - contextual.length);

  return [...contextual, ...relevant].map((item) => item.chunk);
}

/** Test/admin hook: search an arbitrary document set. */
export function retrieveFrom(docs: KnowledgeDoc[], query: string, options: RetrieveOptions = {}): RetrievedChunk[] {
  return retrieve(query, options, buildIndex(chunkDocs(docs)));
}
