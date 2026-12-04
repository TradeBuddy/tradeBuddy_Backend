// READ-ONLY options CE vs PE diagnosis. Writes nothing. Run on the production server from the backend folder:
//   EMAIL=nifty@gmail.com node optionsCePeReport.mjs        (one account)
//   node optionsCePeReport.mjs                              (all accounts)
// Prints tables plus one JSON line at the end ("CEPE_JSON ...") - paste that line back for analysis.
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient();
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const sum = (a) => a.reduce((s, x) => s + x, 0);
const BULL = new Set(["LONG_CALL", "BULL_CALL_SPREAD", "CALL_BACKSPREAD", "BULL_PUT_SPREAD"]);
const BEAR = new Set(["LONG_PUT", "BEAR_PUT_SPREAD", "PUT_BACKSPREAD", "BEAR_CALL_SPREAD"]);

function calc(rows) {
  const pnls = rows.map((r) => r.pnl);
  const w = pnls.filter((x) => x > 0), l = pnls.filter((x) => x < 0);
  const gp = sum(w), gl = -sum(l);
  return {
    trades: pnls.length, winPct: pnls.length ? r2((100 * w.length) / pnls.length) : null, net: r2(sum(pnls)), PF: gl > 0 ? r2(gp / gl) : gp > 0 ? "no losses" : null,
    avgWin: w.length ? r2(gp / w.length) : null, avgLoss: l.length ? r2(gl / l.length) : null,
    avgPeak: r2(sum(rows.map((r) => r.peak ?? 0)) / (rows.length || 1)), gaveBackPct: (() => { const g = rows.filter((r) => (r.peak ?? 0) > 0 && r.pnl <= 0).length; return rows.length ? r2((100 * g) / rows.length) : null; })(),
    avgHoldH: r2(sum(rows.map((r) => r.holdH ?? 0)) / (rows.length || 1)),
  };
}
function table(title, rows, keyFn) {
  const g = new Map();
  for (const r of rows) { const k = keyFn(r); if (k == null) continue; g.set(k, [...(g.get(k) ?? []), r]); }
  const out = [...g].map(([k, rs]) => ({ group: k, ...calc(rs) })).sort((a, b) => b.trades - a.trades);
  console.log(`\n--- ${title} ---`);
  console.table(out);
  return out;
}

try {
  const where = { realizedPnl: { not: null } };
  if (process.env.EMAIL) {
    const u = await p.user.findFirst({ where: { email: process.env.EMAIL }, select: { id: true } });
    if (!u) throw new Error(`no user ${process.env.EMAIL}`);
    where.userId = u.id;
  }
  const trades = await p.trackedTrade.findMany({ where, select: { strategy: true, legs: true, realizedPnl: true, chargesEstimate: true, peakPnl: true, troughPnl: true, lean: true, entryMarketState: true,
    openedAt: true, enteredAt: true, closedAt: true, closeReason: true, expiry: true, underlyingSymbol: true, lockKind: true, snapshot: true, missedProfitEstimate: true } });
  const rows = trades.map((t) => {
    const legs = Array.isArray(t.legs) ? t.legs : [];
    const types = [...new Set(legs.map((l) => l.optionType ?? l.type))].filter(Boolean).sort().join("+") || "?";
    const buys = legs.filter((l) => (l.action ?? l.side) === "BUY").length, sells = legs.filter((l) => (l.action ?? l.side) === "SELL").length;
    const start = t.enteredAt ?? t.openedAt;
    const dte = t.expiry ? Math.round((Date.parse(t.expiry) - start.getTime()) / 86400000) : null;
    const ist = new Date(start.getTime() + 19800000);
    const snap = t.snapshot ?? {};
    return {
      pnl: Number(t.realizedPnl), peak: t.peakPnl, trough: t.troughPnl, strategy: t.strategy, types,
      side: buys && !sells ? "BUY only (debit)" : sells && !buys ? "SELL only (credit)" : "spread (buy + sell)",
      direction: BULL.has(t.strategy) ? "BULLISH" : BEAR.has(t.strategy) ? "BEARISH" : "NEUTRAL/OTHER",
      lean: t.lean, market: t.entryMarketState, symbol: t.underlyingSymbol, closeReason: t.closeReason ?? "?",
      holdH: t.closedAt ? (t.closedAt.getTime() - start.getTime()) / 3600000 : null, dte,
      hour: ist.getUTCHours(), month: ist.toISOString().slice(0, 7), weekday: ist.getUTCDay(),
      spotIn: snap.spotPrice ?? snap.spot ?? snap.underlyingPrice ?? null, ivIn: legs.length ? r2(sum(legs.map((l) => Number(l.iv ?? 0))) / legs.length) : null,
    };
  });
  console.log(`closed options trades: ${rows.length}${process.env.EMAIL ? ` (account ${process.env.EMAIL})` : " (all accounts)"}`);
  const out = {
    overall: calc(rows),
    byType: table("By option type (CE / PE)", rows, (r) => r.types),
    byTypeSide: table("By option type x buy/sell structure", rows, (r) => `${r.types} | ${r.side}`),
    byTypeDirection: table("By option type x direction of the strategy", rows, (r) => `${r.types} | ${r.direction}`),
    byStrategy: table("By strategy", rows, (r) => r.strategy),
    byTypeLean: table("By option type x lean at entry", rows, (r) => `${r.types} | ${r.lean}`),
    byTypeMarket: table("By option type x market state at entry", rows, (r) => `${r.types} | ${r.market}`),
    byTypeClose: table("By option type x close reason", rows, (r) => `${r.types} | ${r.closeReason}`),
    byTypeHold: table("By option type x holding time", rows, (r) => `${r.types} | ${r.holdH == null ? "?" : r.holdH < 1 ? "<1h" : r.holdH < 6.5 ? "same day" : r.holdH < 72 ? "1-3 days" : ">3 days"}`),
    byTypeDte: table("By option type x days to expiry at entry", rows, (r) => `${r.types} | ${r.dte == null ? "?" : r.dte <= 2 ? "0-2" : r.dte <= 7 ? "3-7" : r.dte <= 15 ? "8-15" : ">15"}`),
    byTypeHour: table("By option type x entry hour (IST)", rows, (r) => `${r.types} | ${r.hour}:00`),
    byTypeMonth: table("By option type x month", rows, (r) => `${r.types} | ${r.month}`),
    byTypeSymbol: table("By option type x underlying", rows, (r) => `${r.types} | ${r.symbol}`).slice(0, 30),
  };
  // Radar predictions settled at expiry (not executed) - CE vs PE
  const snaps = await p.opportunitySnapshot.findMany({ where: { outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] }, realizedPnl: { not: null } }, select: { strategy: true, legs: true, realizedPnl: true } });
  out.radarSettled = table("Radar predictions settled at expiry (per lot, not executed) by option type", snaps.map((s) => ({ pnl: Number(s.realizedPnl), types: [...new Set((s.legs ?? []).map((l) => l.optionType))].sort().join("+") })), (r) => r.types);
  console.log("\nCEPE_JSON " + JSON.stringify(out));
} finally {
  await p.$disconnect();
}
