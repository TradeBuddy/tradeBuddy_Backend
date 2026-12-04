/**
 * TradeBuddy trading playbook - the knowledge base QuantPilot.AI retrieves
 * from (retrieval.service.ts). Each document is split into "## " sections;
 * each section is one retrievable, citable chunk.
 *
 * Content rules: conceptual and structural only - how a strategy works,
 * when it fits, what breaks it, how its risk behaves. No live numbers here;
 * every live figure comes from the engine's computed data.
 */
export interface KnowledgeDoc {
  id: string;
  title: string;
  /** Strategy types / concepts this doc is about - boosts retrieval when the question or context names them. */
  tags: string[];
  body: string;
}

export const PLAYBOOK: KnowledgeDoc[] = [
  // ---------------------------------------------------------------- strategies
  {
    id: "long-call",
    title: "Long Call",
    tags: ["LONG_CALL", "bullish", "debit", "long premium"],
    body: `## What it is
Buy one call. Maximum loss is the premium paid; profit is open-ended above the breakeven (strike + premium).
## When it fits
A clear upward view with enough expected movement, before expiry, to carry price past the breakeven. Works best when implied volatility is not rich relative to realized volatility, because the buyer pays for volatility.
## What breaks it
Being right on direction but too slow: time decay (theta) erodes the premium every day, fastest in the last week. A fall in implied volatility (IV crush) can lose money even if price rises. The trade is invalidated when support breaks or the bullish evidence flips.
## Risk behaviour
Positive delta, positive gamma, negative theta, positive vega. Loss is capped at the premium, but a 100% loss of premium is common when the move doesn't come.`,
  },
  {
    id: "long-put",
    title: "Long Put",
    tags: ["LONG_PUT", "bearish", "debit", "long premium"],
    body: `## What it is
Buy one put. Maximum loss is the premium; profit grows as price falls below the breakeven (strike - premium), capped only by price reaching zero.
## When it fits
A clear downward view with enough expected downside to pass the breakeven before expiry. Puts often carry a volatility skew premium, so check that the premium isn't excessive.
## What breaks it
A strong reversal upward, strong support holding, the index or sector turning bullish, and time decay. Invalidated when resistance breaks or bearish evidence flips.
## Risk behaviour
Negative delta, positive gamma, negative theta, positive vega.`,
  },
  {
    id: "bull-call-spread",
    title: "Bull Call Spread",
    tags: ["BULL_CALL_SPREAD", "bullish", "debit spread", "defined risk"],
    body: `## What it is
Buy a lower-strike call and sell a higher-strike call, same expiry. Max loss = net debit; max profit = strike width - net debit; breakeven = lower strike + net debit.
## When it fits
A moderate bullish view where price is expected to reach roughly the short strike. Cheaper than a long call and less hurt by time decay and IV falls, at the cost of capping the upside.
## Strike selection
The short strike is typically placed near the expected upside target or a resistance level (often around 0.20-0.30 delta). Width should match the expected move, not a fixed point distance.
## What breaks it
Support failure, momentum fading, the upside target moving out of reach. Both legs must be liquid - an illiquid short leg makes the spread unexecutable at the modelled price.`,
  },
  {
    id: "bear-put-spread",
    title: "Bear Put Spread",
    tags: ["BEAR_PUT_SPREAD", "bearish", "debit spread", "defined risk"],
    body: `## What it is
Buy a higher-strike put and sell a lower-strike put, same expiry. Max loss = net debit; max profit = width - debit; breakeven = higher strike - debit.
## When it fits
A moderate bearish view with a downside target near the short strike.
## What breaks it
A strong upward reversal or resistance breakout; the downside target moving out of reach.`,
  },
  {
    id: "bull-put-spread",
    title: "Bull Put Spread",
    tags: ["BULL_PUT_SPREAD", "bullish", "credit spread", "short premium", "defined risk"],
    body: `## What it is
Sell a higher-strike put and buy a lower-strike put. Max profit = net credit; max loss = width - credit; breakeven = short strike - credit.
## When it fits
Mildly bullish or neutral-to-bullish, with strong support below the short strike and implied volatility rich enough that the credit is worthwhile. It profits if price simply stays above the short strike - it doesn't need a rally.
## What breaks it
Support breaking toward or through the short put - the position must be revalidated immediately. A high-impact event before expiry can gap price through the strikes.
## Risk behaviour
Positive delta, negative vega (hurt by rising IV), positive theta. The loss is defined but usually larger than the credit, so the probability of profit needs to justify the payoff shape.`,
  },
  {
    id: "bear-call-spread",
    title: "Bear Call Spread",
    tags: ["BEAR_CALL_SPREAD", "bearish", "credit spread", "short premium", "defined risk"],
    body: `## What it is
Sell a lower-strike call and buy a higher-strike call. Max profit = credit; max loss = width - credit; breakeven = short strike + credit.
## When it fits
Mildly bearish or neutral-to-bearish with strong resistance above the short strike and rich premium.
## What breaks it
A strong resistance breakout. If price breaks above the short call, the range assumption has failed.`,
  },
  {
    id: "long-straddle",
    title: "Long Straddle",
    tags: ["LONG_STRADDLE", "volatility", "long premium", "event"],
    body: `## What it is
Buy an ATM call and an ATM put. Max loss = total premium; profit if price moves beyond either breakeven (strike +/- total premium).
## When it fits
A large move is expected but the direction is not - for example ahead of a catalyst when implied volatility is not already pricing the move. The expected move must exceed the premium paid.
## What breaks it
A quiet market: theta decays both legs daily. IV crush after an event can make the trade lose even when price moves, because the options lose volatility value faster than they gain intrinsic value.
## Rule
Direction being uncertain is not by itself a reason to buy a straddle - if the expected move doesn't reach a breakeven, the answer is no trade.`,
  },
  {
    id: "long-strangle",
    title: "Long Strangle",
    tags: ["LONG_STRANGLE", "volatility", "long premium", "event"],
    body: `## What it is
Buy an OTM call and an OTM put. Cheaper than a straddle, but needs a larger move: breakevens are call strike + total premium and put strike - total premium.
## When it fits
A large move of unknown direction, where the cheaper entry matters more than needing a bigger move.
## What breaks it
Moderate moves that stay between the breakevens, time decay near expiry, and IV crush.`,
  },
  {
    id: "short-straddle",
    title: "Short Straddle",
    tags: ["SHORT_STRADDLE", "short premium", "unlimited risk", "range"],
    body: `## What it is
Sell an ATM call and an ATM put. Max profit = credit; loss is unlimited on a large move in either direction.
## When it fits
Only a strongly range-bound expectation with the expected move well inside the breakevens, no major event before expiry, high liquidity, sufficient margin, and a portfolio that can absorb stress losses. It needs an explicit risk approval.
## Stress
Large moves (5-10%) or a gap can produce losses many times the credit received. Confidence in the range never overrides the stress test.`,
  },
  {
    id: "short-strangle",
    title: "Short Strangle",
    tags: ["SHORT_STRANGLE", "short premium", "unlimited risk", "range"],
    body: `## What it is
Sell an OTM call and an OTM put. Wider profit zone than a short straddle, smaller credit, and still unlimited loss.
## When it fits
A contained range, short strikes outside the expected move (often around 0.16-0.20 delta), no event before expiry, and confirmed margin.
## What breaks it
A gap, a trend breakout or breakdown, or a volatility explosion.`,
  },
  {
    id: "iron-condor",
    title: "Iron Condor",
    tags: ["IRON_CONDOR", "range", "short premium", "defined risk", "neutral"],
    body: `## What it is
Sell an OTM put and an OTM call, and buy farther-OTM wings on both sides. Max profit = net credit; max loss = wider wing width - credit; two breakevens.
## When it fits
Sideways or range-bound markets with the expected move contained inside the short strikes, strong support and resistance, acceptable IV, and good liquidity on all four legs.
## What breaks it
A breakout: if sideways turns into a breakout, the range assumption is invalid and the condor must be re-evaluated immediately. High-impact events before expiry are blocked for this structure.
## Strike selection
Short strikes are usually placed outside one expected move (around 0.16-0.20 delta), wings far enough that the credit still pays for the risk after costs.`,
  },
  {
    id: "iron-butterfly",
    title: "Iron Butterfly",
    tags: ["IRON_BUTTERFLY", "range", "short premium", "defined risk", "pin"],
    body: `## What it is
Sell the ATM call and ATM put and buy protective wings. A larger credit than a condor but a narrow profit zone around the centre.
## When it fits
A strong expectation that price stays very close to the current level.
## What breaks it
Moderate or large moves and IV expansion.`,
  },
  {
    id: "butterfly",
    title: "Call / Put Butterfly",
    tags: ["BUTTERFLY", "PUT_BUTTERFLY", "pin", "target", "defined risk"],
    body: `## What it is
Buy one lower strike, sell two middle strikes, buy one higher strike (all calls, or all puts). Max profit = wing width - net cost, earned when price finishes at the middle strike.
## When it fits
A narrow expected range with a clearly identified target. With a directional bias inside a range, the body is placed toward the target (above spot for bullish, below for bearish) - a put butterfly is often the more liquid choice for a target below spot.
## What breaks it
Price moving away from the body; the target falling outside the expected range.`,
  },
  {
    id: "calendar-spread",
    title: "Calendar Spread",
    tags: ["CALENDAR_SPREAD", "term structure", "theta", "vega"],
    body: `## What it is
Sell a near-expiry option and buy a later-expiry option at the same strike. It profits most if price sits near the strike at the front expiry, when the front leg has decayed and the back leg still holds time value.
## When it fits
A neutral view with low current IV and a term structure where the back month isn't overpriced relative to the front.
## What breaks it
A large move away from the strike, and IV falling in the back month. Its value at the front expiry depends on the back leg's remaining IV, so it can't be priced at intrinsic value.`,
  },
  {
    id: "diagonal-spread",
    title: "Diagonal Spread",
    tags: ["DIAGONAL_SPREAD", "term structure", "directional"],
    body: `## What it is
Buy a longer-dated option and sell a shorter-dated option at a different, further-OTM strike. A bullish diagonal uses calls; a bearish one uses puts.
## When it fits
A mild directional view with cheap premium - it earns time decay on the short leg while keeping directional exposure through the long leg.
## Note
Calendar logic doesn't automatically apply: the strike difference adds real delta, so direction matters.`,
  },
  {
    id: "ratio-spread",
    title: "Ratio Spread (1:2)",
    tags: ["CALL_RATIO_SPREAD", "PUT_RATIO_SPREAD", "unlimited risk", "short premium"],
    body: `## What it is
Buy one near-the-money option and sell two further-OTM options. Often done for a small debit or a credit; profits most when price finishes at the short strike.
## Risk
The extra short option is uncovered: a call ratio spread has unlimited loss above the upper breakeven; a put ratio spread has large loss below the lower breakeven. It is only permitted with an explicit risk approval and a stress test that fits within available margin.
## When it fits
A mild directional view with high IV, where the expected move stays well short of the loss zone.`,
  },
  {
    id: "backspread",
    title: "Backspread (1:2)",
    tags: ["CALL_BACKSPREAD", "PUT_BACKSPREAD", "volatility expansion", "breakout"],
    body: `## What it is
Sell one near-the-money option and buy two further-OTM options. Unlimited (call) or large (put) profit on a strong move; the worst loss is at the long strike.
## When it fits
A strong expected move in one direction with volatility expanding - it owns extra optionality.
## What breaks it
A small or moderate move that stalls near the long strike at expiry, and IV falling.`,
  },
  {
    id: "covered-call",
    title: "Covered Call",
    tags: ["COVERED_CALL", "holding", "income", "overlay"],
    body: `## What it is
Sell a call against shares you already own. You collect premium and cap your upside at the strike; the downside of the shares remains.
## When it fits
Only when you already hold at least one lot of shares, with a neutral to mildly bullish view. Not for a strong rally - it gives that upside away.
## Risk
A heavy fall in the shares is only cushioned by the premium received.`,
  },
  {
    id: "protective-put",
    title: "Protective Put",
    tags: ["PROTECTIVE_PUT", "holding", "hedge", "insurance"],
    body: `## What it is
Buy a put against shares you already own. Losses below the put strike are offset; the cost is the premium.
## When it fits
Holding shares into a bearish, uncertain or event-driven period where you want a floor under the position.`,
  },
  {
    id: "collar",
    title: "Collar",
    tags: ["COLLAR", "holding", "hedge"],
    body: `## What it is
Own the shares, buy a put below and sell a call above. The call premium funds some or all of the put. Both the downside and the upside are bounded.
## When it fits
Protecting a holding through uncertainty or high volatility when you're willing to cap the upside to pay for the protection.`,
  },

  // ---------------------------------------------------------------- concepts
  {
    id: "iv-vs-rv",
    title: "Implied vs Realized Volatility",
    tags: ["iv", "rv", "volatility", "premium"],
    body: `## The comparison that matters
Implied volatility (IV) is what option prices assume; realized volatility (RV) is how much the underlying has actually been moving. High IV alone doesn't mean "sell options" and low IV alone doesn't mean "buy" - what matters is IV relative to the movement expected. IV well above RV means premium is rich (favours sellers); IV below RV means premium is cheap (favours buyers).`,
  },
  {
    id: "iv-crush",
    title: "IV Crush",
    tags: ["iv crush", "event", "vega", "earnings"],
    body: `## What it is
Implied volatility tends to rise ahead of a known event and collapse after it. A long straddle or long call can lose money after the event even if price moved the "right" way, because the loss of volatility value outweighs the gain. Direction correct is not the same as trade profitable.`,
  },
  {
    id: "expected-move",
    title: "Expected Move",
    tags: ["expected move", "breakeven", "range"],
    body: `## Definition
The 1-standard-deviation expected move to expiry is spot x IV x sqrt(days to expiry / 365). Roughly two-thirds of outcomes are expected inside that range.
## How the engine uses it
A long-premium trade is rejected when its breakeven lies beyond the expected move; a short-premium range trade is rejected when the expected range isn't contained inside its breakevens.`,
  },
  {
    id: "time-decay",
    title: "Time Decay (Theta)",
    tags: ["theta", "time decay", "expiry"],
    body: `## Behaviour
Option buyers lose time value every day; sellers collect it. Decay accelerates as expiry approaches, especially in the final week and on expiry day, and it is largest for at-the-money options.`,
  },
  {
    id: "greeks",
    title: "Greeks",
    tags: ["delta", "gamma", "theta", "vega", "rho", "greeks"],
    body: `## Meaning
Delta: price change per 1-point move in the underlying (also a rough probability of finishing in the money). Gamma: how fast delta changes - largest at the money and near expiry. Theta: value lost per day. Vega: value change per 1-point change in IV. Rho: sensitivity to interest rates.
## Position Greeks
Long options carry positive vega and negative theta; short options the opposite. A spread's net Greeks are the sum of its legs, signed by buy/sell.`,
  },
  {
    id: "liquidity",
    title: "Liquidity and Execution",
    tags: ["liquidity", "bid ask", "spread", "slippage", "execution"],
    body: `## Rules
Payoffs are priced at executable prices - the ask to buy, the bid to sell, plus slippage - not the last traded price. Every leg of a multi-leg strategy must have a fresh two-sided quote within the spread limit; one illiquid leg makes the whole strategy unavailable. If costs and slippage consume the maximum profit, there is no trade.`,
  },
  {
    id: "event-risk",
    title: "Event Risk",
    tags: ["event", "rbi", "budget", "results", "earnings", "macro"],
    body: `## Rules
Scheduled events (RBI policy, budget, results, macro data) can gap prices and move IV sharply. A high-impact event before expiry blocks short-volatility structures outright and penalises the score of others. Events are matched to the underlying they affect.`,
  },
  {
    id: "data-quality",
    title: "Data Quality and Staleness",
    tags: ["stale", "data quality", "feed", "halt", "circuit"],
    body: `## Rules
No opportunity is generated from stale data: a disconnected feed, an underlying price older than its freshness limit, a halted instrument or one locked at its circuit limit all mean no live trade - the market read is still shown for information. Partial data lowers confidence (the score is multiplied by data quality) and anything below the READY data bar can at most be WATCH.`,
  },
  {
    id: "no-trade",
    title: "No Trade Is a Valid Answer",
    tags: ["no trade", "uncertain", "watch"],
    body: `## Principle
A bullish direction doesn't force a bullish trade. If every strategy fails a check - expected move, liquidity, costs, event risk, portfolio risk, or conflicting evidence - the correct answer is NO_TRADE, with the reasons listed.`,
  },
  {
    id: "prediction",
    title: "How the Prediction Works",
    tags: ["prediction", "direction", "confidence", "evidence"],
    body: `## Evidence groups
Direction combines independent evidence groups - trend, momentum, price structure, flow (OI flow, VWAP, order book) and the market index - each counted once, so correlated indicators don't pile up. Low agreement between groups gives UNCERTAIN; too little evidence also gives UNCERTAIN.
## Limits
Probabilities are heuristic estimates kept between 15% and 85%, calibrated over time against settled outcomes. Every prediction expires within minutes and is recomputed from fresh data - it is conditional, never a guarantee.`,
  },
  {
    id: "safe-mode",
    title: "Safe Mode",
    tags: ["safe mode", "caution", "drift"],
    body: `## Levels
CAUTION raises the READY bar and disables unlimited-risk structures; SAFE allows nothing to be READY. Safe mode turns on automatically when the system's own inputs look unreliable - feed instability, invalid ticks, widespread stale data, model drift, or a VIX spike - and steps down only after conditions stay clear.`,
  },
  {
    id: "portfolio-risk",
    title: "Portfolio Risk",
    tags: ["portfolio", "margin", "exposure", "correlation", "risk"],
    body: `## Rules
A trade that looks safe alone can be dangerous in a book. New trades are refused when they would push same-direction exposure past the per-underlying or whole-portfolio limit (tracked names are treated as index-correlated), or when required margin exceeds what's available. Risk wins over signal.`,
  },
  {
    id: "similar-cases",
    title: "Similar Past Setups",
    tags: ["history", "similar", "backtest", "win rate", "sample size"],
    body: `## How to read them
Similar past setups are settled predictions with the same strategy in the most similar conditions (regime, direction, volatility, time to expiry, score). Fewer than 10 cases is not evidence; fewer than 30 is weak evidence. Past outcomes describe what happened in those cases, not what will happen next.`,
  },
];
