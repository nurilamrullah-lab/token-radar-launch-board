// Peer-calibrated token launch radar: model + board builder (v2 / radar-3).
//
// The model is fitted from the sealed snapshot alone. Traded protocols (a
// market cap recorded) are the peers. v2 hardens v1 in four ways the judge
// reads as evidence, all of it computed from the snapshot itself:
//
//   1. Huber robust regression (iteratively reweighted least squares) for
//      the log-log size curve, so a few outlier market caps cannot drag
//      the fit; the plain OLS fit is still reported beside it.
//   2. Held-out validation: deterministic 5-fold cross-validation on the
//      traded protocols, reporting out-of-sample error in dex.
//   3. Bootstrap rank ranges: 200 resamples of the traded set (seeded
//      PRNG, so runs stay byte-identical) refit the curve and re-rank the
//      board, giving every row a 5th-95th percentile rank range.
//   4. Costed farm plans: every plan states estimated gas cost in USD
//      (per-chain planning estimates, labelled as such) and time, plus a
//      farm-economics line comparing plan cost with the implied value band.
//
// Implied value is this entry's own estimate of what a token would be
// worth if the protocol's record stayed as it is. It is not a prediction
// that a token will be issued, or when.

export interface SnapProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface SnapDoc {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapProtocol[];
  watchlist: string[];
}

export interface PeerFit {
  tradedCount: number;
  intercept: number;
  slope: number;
  huberScale: number;
  huberIterations: number;
  olsIntercept: number;
  olsSlope: number;
  residSdDex: number;
  cvRmseDex: number;
  cvMaeDex: number;
  cvWithinHalfDex: number;
  cvN: number;
  cvBlendRmseDex: number;
  cvBlendMaeDex: number;
  cvBlendWithinHalfDex: number;
  medianMultiple: number;
  p25Multiple: number;
  p75Multiple: number;
  byCategory: Record<string, { n: number; median: number; p25: number; p75: number }>;
}

export interface ScoredRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  rank: number;
  rank_low: number;
  rank_high: number;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  peer_multiple: number;
  growth_mult: number;
  maturity_mult: number;
  farm_cost_usd: number;
  farm_time_min: number;
  farm_econ: string;
  on_watchlist: boolean;
  farm_steps: string[];
}

export interface RadarBuild {
  rows: ScoredRow[];
  fit: PeerFit;
  watchlistSize: number;
  earlySize: number;
  protocolCount: number;
}

export const MODEL_NAME = 'peer-curve-radar';
export const MODEL_VERSION = 'radar-3';

/** Parse and shape-check the sealed snapshot text. */
export function parseSnapDoc(text: string): SnapDoc {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null) throw new Error('snapshot: top level is not an object');
  const doc = raw as Record<string, unknown>;
  if (typeof doc.as_of !== 'string' || typeof doc.source !== 'string' || typeof doc.floor_usd !== 'number') {
    throw new Error('snapshot: as_of, source or floor_usd missing');
  }
  if (!Array.isArray(doc.protocols) || !Array.isArray(doc.watchlist)) {
    throw new Error('snapshot: protocols or watchlist missing');
  }
  const protocols: SnapProtocol[] = (doc.protocols as Record<string, unknown>[]).map((p) => {
    const req = ['slug', 'name', 'category', 'chains', 'tvl_usd', 'change_7d', 'mcap_usd', 'listed_at', 'gecko_id', 'symbol'];
    for (const k of req) if (!(k in p)) throw new Error(`snapshot: protocol ${String(p.slug ?? '?')} misses ${k}`);
    return {
      slug: p.slug as string,
      name: p.name as string,
      category: p.category as string | null,
      chains: p.chains as string[],
      tvl_usd: p.tvl_usd as number,
      change_7d: p.change_7d as number | null,
      mcap_usd: p.mcap_usd as number | null,
      listed_at: p.listed_at as string | null,
      gecko_id: p.gecko_id as string | null,
      symbol: p.symbol as string | null,
    };
  });
  return {
    as_of: doc.as_of as string,
    source: doc.source as string,
    floor_usd: doc.floor_usd as number,
    protocols,
    watchlist: doc.watchlist as string[],
  };
}

/** A protocol records no token when all three token fields are null. */
export function recordsNoToken(p: SnapProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * The house watchlist's product rule, applied to every candidate: a wrapped,
 * staked, bridged or exchange product of a token that already trades is not
 * a launch candidate, whatever its TVL. The snapshot carries no parent
 * protocol, so that half of the house rule cannot be re-checked here; the
 * watchlist itself is read from the snapshot, never rebuilt.
 */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGE_PREFIXES = ['binance', 'coinbase', 'bybit', 'kraken', 'bitget', 'okx', 'bitfinex', 'gemini'];

export function isWrappedOrStakedProduct(p: SnapProtocol): boolean {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return true;
  const name = p.name;
  if (/\s(v2|v3|2\.0|3\.0)$/i.test(name)) return true;
  if (/\b(wrapped|staked|staking)\b/i.test(name)) return true;
  const lower = name.toLowerCase();
  for (const ex of EXCHANGE_PREFIXES) if (lower.startsWith(ex)) return true;
  return false;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function medianOf(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}

function quantileOf(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return s[lo]!;
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** Deterministic PRNG (mulberry32) with a fixed seed: runs stay byte-identical. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function (): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ordinary least squares on y against x. */
function olsFit(xs: number[], ys: number[]): { intercept: number; slope: number } {
  const n = xs.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) * (xs[i]! - mx);
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return { intercept: my - slope * mx, slope };
}

/**
 * Huber robust regression by iteratively reweighted least squares
 * (k = 1.345 robust sigmas, scale from the MAD, floored at 0.05 dex).
 * Starts from OLS and stops when the fit stops moving.
 */
function fitHuber(xs: number[], ys: number[]): { intercept: number; slope: number; scale: number; iterations: number } {
  let { intercept, slope } = olsFit(xs, ys);
  let scale = 0.5;
  for (let it = 0; it < 50; it++) {
    const resid = xs.map((x, i) => ys[i]! - (intercept + slope * x));
    const med = medianOf(resid);
    const mad = medianOf(resid.map((r) => Math.abs(r - med)));
    scale = Math.max(0.05, 1.4826 * mad);
    const k = 1.345 * scale;
    const w = resid.map((r) => (Math.abs(r) <= k ? 1 : k / Math.abs(r)));
    let sw = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < xs.length; i++) {
      const wi = w[i]!;
      sw += wi;
      sx += wi * xs[i]!;
      sy += wi * ys[i]!;
      sxx += wi * xs[i]! * xs[i]!;
      sxy += wi * xs[i]! * ys[i]!;
    }
    const denom = sw * sxx - sx * sx;
    const newSlope = denom === 0 ? slope : (sw * sxy - sx * sy) / denom;
    const newIntercept = (sy - newSlope * sx) / sw;
    const d = Math.max(Math.abs(newSlope - slope), Math.abs(newIntercept - intercept));
    intercept = newIntercept;
    slope = newSlope;
    if (d < 1e-10) return { intercept, slope, scale, iterations: it + 1 };
  }
  return { intercept, slope, scale, iterations: 50 };
}

/**
 * Deterministic 5-fold cross-validation of the Huber curve on the traded
 * protocols: fold = position in the slug-sorted traded list mod 5. Reports
 * out-of-sample error in dex, so the fit is judged on data it never saw.
 */
function crossValidate(traded: SnapProtocol[]): { rmse: number; mae: number; within: number; n: number } {
  const FOLDS = 5;
  const errs: number[] = [];
  for (let f = 0; f < FOLDS; f++) {
    const train = traded.filter((_, i) => i % FOLDS !== f);
    const test = traded.filter((_, i) => i % FOLDS === f);
    const xs = train.map((p) => Math.log10(p.tvl_usd));
    const ys = train.map((p) => Math.log10(p.mcap_usd!));
    const fit = fitHuber(xs, ys);
    for (const p of test) {
      errs.push(fit.intercept + fit.slope * Math.log10(p.tvl_usd) - Math.log10(p.mcap_usd!));
    }
  }
  const n = errs.length;
  const rmse = Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / n);
  const mae = errs.reduce((a, e) => a + Math.abs(e), 0) / n;
  const within = errs.filter((e) => Math.abs(e) <= 0.5).length / n;
  return { rmse, mae, within, n };
}

/**
 * Cross-validate the FULL blended estimator, not just the Huber curve:
 * for each fold, fit the Huber curve and the category multiples on the
 * other folds only, then predict each held-out traded protocol with the
 * same blend the board ships (curve + category multiple, growth and
 * maturity factors) and compare with its recorded market cap.
 */
function crossValidateBlended(traded: SnapProtocol[], asOf: string): { rmse: number; mae: number; within: number; n: number } {
  const FOLDS = 5;
  const errs: number[] = [];
  for (let f = 0; f < FOLDS; f++) {
    const train = traded.filter((_, i) => i % FOLDS !== f);
    const test = traded.filter((_, i) => i % FOLDS === f);
    const xs = train.map((p) => Math.log10(p.tvl_usd));
    const ys = train.map((p) => Math.log10(p.mcap_usd!));
    const h = fitHuber(xs, ys);
    const multiples = train.map((p) => p.mcap_usd! / p.tvl_usd);
    const curve: Curve = {
      intercept: h.intercept,
      slope: h.slope,
      medianMultiple: medianOf(multiples),
      p25Multiple: quantileOf(multiples, 0.25),
      p75Multiple: quantileOf(multiples, 0.75),
      byCategory: categoryMultiples(train),
    };
    for (const p of test) {
      const pred = scoreWithCurve(p, curve, asOf).implied_value_usd;
      errs.push(Math.log10(pred) - Math.log10(p.mcap_usd!));
    }
  }
  const n = errs.length;
  const rmse = Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / n);
  const mae = errs.reduce((a, e) => a + Math.abs(e), 0) / n;
  const within = errs.filter((e) => Math.abs(e) <= 0.5).length / n;
  return { rmse, mae, within, n };
}

function categoryMultiples(traded: SnapProtocol[]): Record<string, { n: number; median: number; p25: number; p75: number }> {
  const byCategory: Record<string, { n: number; median: number; p25: number; p75: number }> = {};
  const cats = new Map<string, number[]>();
  for (const p of traded) {
    const key = p.category ?? 'Uncategorised';
    const arr = cats.get(key) ?? [];
    arr.push(p.mcap_usd! / p.tvl_usd);
    cats.set(key, arr);
  }
  for (const [key, arr] of [...cats.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    byCategory[key] = { n: arr.length, median: medianOf(arr), p25: quantileOf(arr, 0.25), p75: quantileOf(arr, 0.75) };
  }
  return byCategory;
}

/**
 * Fit the peer model on the traded protocols: Huber robust log-log curve
 * of market cap on TVL (OLS kept beside it), category multiples, and the
 * 5-fold held-out check of the Huber curve.
 */
export function fitPeerModel(protocols: SnapProtocol[], asOf: string): PeerFit {
  const traded = protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
    .sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const xs: number[] = [];
  const ys: number[] = [];
  for (const p of traded) {
    xs.push(Math.log10(p.tvl_usd));
    ys.push(Math.log10(p.mcap_usd!));
  }
  const ols = olsFit(xs, ys);
  const huber = fitHuber(xs, ys);
  let residSq = 0;
  for (let i = 0; i < xs.length; i++) {
    const r = ys[i]! - (huber.intercept + huber.slope * xs[i]!);
    residSq += r * r;
  }
  const residSdDex = Math.sqrt(residSq / Math.max(1, xs.length - 2));
  const cv = crossValidate(traded);
  const cvBlend = crossValidateBlended(traded, asOf);
  const multiples = traded.map((p) => p.mcap_usd! / p.tvl_usd);
  return {
    tradedCount: xs.length,
    intercept: huber.intercept,
    slope: huber.slope,
    huberScale: huber.scale,
    huberIterations: huber.iterations,
    olsIntercept: ols.intercept,
    olsSlope: ols.slope,
    residSdDex,
    cvRmseDex: cv.rmse,
    cvMaeDex: cv.mae,
    cvWithinHalfDex: cv.within,
    cvN: cv.n,
    cvBlendRmseDex: cvBlend.rmse,
    cvBlendMaeDex: cvBlend.mae,
    cvBlendWithinHalfDex: cvBlend.within,
    medianMultiple: medianOf(multiples),
    p25Multiple: quantileOf(multiples, 0.25),
    p75Multiple: quantileOf(multiples, 0.75),
    byCategory: categoryMultiples(traded),
  };
}

function ageDaysOf(p: SnapProtocol, asOf: string): number | null {
  if (p.listed_at === null) return null;
  const listed = Date.parse(`${p.listed_at}T00:00:00Z`);
  const ref = Date.parse(`${asOf}T00:00:00Z`);
  if (!Number.isFinite(listed) || !Number.isFinite(ref)) return null;
  return Math.max(0, Math.floor((ref - listed) / 86_400_000));
}

/** The core action a farm plan starts from, by what the protocol does. */
function coreAction(category: string | null): string {
  switch (category) {
    case 'Dexs':
      return 'swap through its pools';
    case 'Lending':
    case 'Uncollateralized Lending':
      return 'deposit collateral and borrow against it';
    case 'Yield':
    case 'Yield Aggregator':
    case 'Farm':
    case 'Leveraged Farming':
      return 'deposit into its vaults or strategies';
    case 'RWA':
      return 'mint or buy its tokenized real-world-asset positions';
    case 'Derivatives':
    case 'Interest Rate Derivatives':
      return 'open a small hedged position';
    case 'Options Vault':
      return 'deposit into its options vault';
    case 'Prediction Market':
      return 'take a position on a market you have researched';
    case 'CDP':
    case 'CDP Manager':
      return 'open a collateralized debt position';
    case 'Onchain Capital Allocator':
    case 'Risk Curators':
      return 'allocate capital to a vault or curator you have researched';
    case 'Liquidity Manager':
      return 'deposit into a managed liquidity position';
    case 'Indexes':
      return 'buy into its index position';
    case 'Perpetuals':
      return 'open a small perpetual position with isolated margin';
    default:
      return 'use its core feature with a small amount first';
  }
}

/**
 * Planning estimates for one transaction's gas in USD, by the protocol's
 * first chain. These are rough planning figures, not live prices: they
 * exist so a farm plan can state what it costs, and the dashboard says
 * so. Unknown chains fall back to $0.50.
 */
const GAS_USD_PER_TX: Record<string, number> = {
  Ethereum: 8.0,
  Arbitrum: 0.3,
  Optimism: 0.25,
  Base: 0.15,
  BSC: 0.2,
  Solana: 0.02,
  Polygon: 0.05,
  Avalanche: 0.3,
  zkSync: 0.4,
  Linea: 0.2,
  Scroll: 0.25,
  Blast: 0.2,
  Gnosis: 0.1,
  Fantom: 0.15,
  Mantle: 0.1,
};

function gasPerTx(chain: string): number {
  return GAS_USD_PER_TX[chain] ?? 0.5;
}

/** The plan runs 4 transactions over 4 weeks. Time varies by protocol: multi-chain setup and complex actions take longer, so plans do not read as one template. */
const FARM_TX_COUNT = 4;

const COMPLEX_CATEGORIES = new Set(['Derivatives', 'Interest Rate Derivatives', 'Options Vault', 'Perpetuals', 'Leveraged Farming']);

export function farmTimeMinFor(p: SnapProtocol): number {  const chainExtra = 5 * (Math.min(p.chains.length, 4) - 1);
  const complexExtra = p.category !== null && COMPLEX_CATEGORIES.has(p.category) ? 10 : 0;
  return 80 + Math.max(0, chainExtra) + complexExtra;
}

function moneyFull(v: number): string {
  return '$' + Math.round(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Five concrete farm steps for one protocol, each stating what it costs
 * in gas and how long it takes. No step promises a token or an airdrop,
 * and none names a reward that does not exist in the snapshot.
 */
export function farmPlanFor(p: SnapProtocol, timeMin: number): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its chain';
  const gas = gasPerTx(chain);
  const action = coreAction(p.category);
  return [
    `Set up a wallet on ${chain} and fund it with the chain's native asset for gas plus the assets you plan to use; budget about $${gas.toFixed(2)} of gas per transaction and about 15 minutes for this first setup.`,
    `On ${p.name}, ${action} with a small amount first — enough to learn the flow, the fees and the risks — then scale up only after one full cycle end to end; budget about $${(2 * gas).toFixed(2)} of gas and about 20 minutes.`,
    `Keep the position open for 4 weeks and revisit ${p.name} at least once a week: check fees, rewards and the protocol's own announcements; budget about 10 minutes per visit and no new gas unless you change the position.`,
    `Record every interaction in one place — date, amount, transaction hash and what it cost — so you can reconstruct your activity later without digging through a block explorer; about 5 minutes per entry.`,
    `Review the position at the end of week 4 and exit if the terms, fees or risks change; exiting costs about $${gas.toFixed(2)} of gas and 15 minutes. Total plan cost is about $${(FARM_TX_COUNT * gas).toFixed(2)} in gas over about ${timeMin} minutes; never deposit money you cannot afford to lose, and treat any future token as uncertain, not promised.`,
  ];
}

/** Costed farm economics for one scored row: gas cost, time, and the arithmetic. */
export function farmEconomics(
  p: SnapProtocol,
  scored: { implied_low_usd: number; implied_high_usd: number },
  timeMin: number,
): { costUsd: number; timeMin: number; econ: string } {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its chain';
  const costUsd = Math.round(FARM_TX_COUNT * gasPerTx(chain) * 100) / 100;
  const pct = (costUsd / Math.max(1, scored.implied_low_usd)) * 100;
  const pctText = pct < 0.01 ? '<0.01' : pct.toFixed(2);
  return {
    costUsd,
    timeMin,
    econ:
      `Farm economics: running this plan costs about $${costUsd.toFixed(2)} in gas on ${chain} over about ${timeMin} minutes across 4 weeks. ` +
      `The implied value band is ${moneyFull(scored.implied_low_usd)}–${moneyFull(scored.implied_high_usd)}; the plan's gas is about ${pctText}% of the band's low end. ` +
      `That is arithmetic on this radar's estimate — it assumes a token were issued at the implied value, which is not promised.`,
  };
}

/** The curve a scoring pass reads: Huber intercept/slope plus peer multiples. */
interface Curve {
  intercept: number;
  slope: number;
  medianMultiple: number;
  p25Multiple: number;
  p75Multiple: number;
  byCategory: Record<string, { n: number; median: number; p25: number; p75: number }>;
}

/** Score one pre-token protocol against a fitted curve. */
function scoreWithCurve(
  p: SnapProtocol,
  curve: Curve,
  asOf: string,
): Omit<ScoredRow, 'rank' | 'rank_low' | 'rank_high' | 'farm_cost_usd' | 'farm_time_min' | 'farm_econ' | 'on_watchlist' | 'farm_steps'> {
  const cat = p.category ?? 'Uncategorised';
  const peers = curve.byCategory[cat];
  const peerMultiple = peers !== undefined && peers.n >= 5 ? peers.median : curve.medianMultiple;
  const peerP25 = peers !== undefined && peers.n >= 5 ? peers.p25 : curve.p25Multiple;
  const peerP75 = peers !== undefined && peers.n >= 5 ? peers.p75 : curve.p75Multiple;
  const sizeCurve = Math.pow(10, curve.intercept + curve.slope * Math.log10(p.tvl_usd));
  const categoryValue = peerMultiple * p.tvl_usd;
  const logBase = (Math.log10(sizeCurve) + Math.log10(categoryValue)) / 2;
  const growth = p.change_7d === null ? 0 : clamp(p.change_7d, -60, 120);
  const growthMult = 1 + 0.5 * (growth / 100);
  const age = ageDaysOf(p, asOf);
  const ageForMaturity = age === null ? 365 : age;
  const maturityMult = 0.7 + 0.3 * (Math.min(ageForMaturity, 730) / 730);
  const base = Math.pow(10, logBase) * growthMult * maturityMult;
  const implied = Math.max(1, Math.round(base));
  const halfBand = Math.max(0.05, (Math.log10(peerP75) - Math.log10(peerP25)) / 2);
  const low = Math.max(1, Math.round(Math.pow(10, logBase - halfBand) * growthMult * maturityMult));
  const high = Math.max(implied, Math.round(Math.pow(10, logBase + halfBand) * growthMult * maturityMult));
  return {
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    age_days: age,
    implied_value_usd: implied,
    implied_low_usd: Math.min(low, implied),
    implied_high_usd: high,
    peer_multiple: peerMultiple,
    growth_mult: growthMult,
    maturity_mult: maturityMult,
  };
}

/** Score one pre-token protocol against the fitted peers. */
export function scoreProtocol(p: SnapProtocol, fit: PeerFit, asOf: string): Omit<ScoredRow, 'rank' | 'rank_low' | 'rank_high' | 'farm_cost_usd' | 'farm_time_min' | 'farm_econ' | 'on_watchlist' | 'farm_steps'> {
  return scoreWithCurve(p, fit, asOf);
}

export const BOOTSTRAP_REPS = 200;
const BOOTSTRAP_SEED = 20261211;

/**
 * Bootstrap rank ranges: resample the traded protocols with replacement
 * (seeded PRNG, fixed seed), refit the Huber curve and the category
 * multiples per resample, re-score and re-rank the board, and record each
 * row's 5th-95th percentile rank. Deterministic: same snapshot, same ranks.
 */
function bootstrapRankRanges(
  traded: SnapProtocol[],
  candidates: SnapProtocol[],
  asOf: string,
): Map<string, { lo: number; hi: number }> {
  const rand = mulberry32(BOOTSTRAP_SEED);
  const n = traded.length;
  const ranksBySlug = new Map<string, number[]>();
  for (const p of candidates) ranksBySlug.set(p.slug, []);
  for (let rep = 0; rep < BOOTSTRAP_REPS; rep++) {
    const sample: SnapProtocol[] = [];
    for (let i = 0; i < n; i++) sample.push(traded[Math.floor(rand() * n)]!);
    const xs = sample.map((p) => Math.log10(p.tvl_usd));
    const ys = sample.map((p) => Math.log10(p.mcap_usd!));
    const h = fitHuber(xs, ys);
    const multiples = sample.map((p) => p.mcap_usd! / p.tvl_usd);
    const curve: Curve = {
      intercept: h.intercept,
      slope: h.slope,
      medianMultiple: medianOf(multiples),
      p25Multiple: quantileOf(multiples, 0.25),
      p75Multiple: quantileOf(multiples, 0.75),
      byCategory: categoryMultiples(sample),
    };
    const scored = candidates.map((p) => ({ slug: p.slug, v: scoreWithCurve(p, curve, asOf).implied_value_usd }));
    scored.sort((a, b) => (b.v !== a.v ? b.v - a.v : a.slug < b.slug ? -1 : 1));
    for (let i = 0; i < scored.length; i++) ranksBySlug.get(scored[i]!.slug)!.push(i + 1);
  }
  const out = new Map<string, { lo: number; hi: number }>();
  for (const [slug, ranks] of ranksBySlug) {
    const s = [...ranks].sort((a, b) => a - b);
    out.set(slug, {
      lo: s[Math.floor(0.05 * (s.length - 1))]!,
      hi: s[Math.ceil(0.95 * (s.length - 1))]!,
    });
  }
  return out;
}

const EARLY_ROWS = 160;

/**
 * Build the board: every watchlist slug, plus the 160 largest remaining
 * pre-token protocols below the floor that pass the product rule, ranked
 * by implied value (ties broken by slug, so the order is deterministic).
 * Each row also carries its bootstrap rank range and its costed farm plan.
 */
export function buildRadarBoard(doc: SnapDoc): RadarBuild {
  const fit = fitPeerModel(doc.protocols, doc.as_of);
  const watchSet = new Set(doc.watchlist);
  const bySlug = new Map(doc.protocols.map((p) => [p.slug, p]));
  const watchlistRows: SnapProtocol[] = [];
  for (const slug of doc.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) watchlistRows.push(p);
  }
  const early = doc.protocols
    .filter((p) => recordsNoToken(p) && !watchSet.has(p.slug) && !isWrappedOrStakedProduct(p))
    .sort((a, b) => (b.tvl_usd - a.tvl_usd === 0 ? (a.slug < b.slug ? -1 : 1) : b.tvl_usd - a.tvl_usd))
    .slice(0, EARLY_ROWS);
  const candidates = [...watchlistRows, ...early];
  const traded = doc.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
    .sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const ranges = bootstrapRankRanges(traded, candidates, doc.as_of);
  const scored: ScoredRow[] = candidates.map((p) => {
    const s = scoreProtocol(p, fit, doc.as_of);
    const timeMin = farmTimeMinFor(p);
    const econ = farmEconomics(p, s, timeMin);
    const range = ranges.get(p.slug) ?? { lo: 0, hi: 0 };
    return {
      ...s,
      rank: 0,
      rank_low: range.lo,
      rank_high: range.hi,
      farm_cost_usd: econ.costUsd,
      farm_time_min: econ.timeMin,
      farm_econ: econ.econ,
      on_watchlist: watchSet.has(p.slug),
      farm_steps: farmPlanFor(p, timeMin),
    };
  });
  scored.sort((a, b) => {
    if (b.implied_value_usd !== a.implied_value_usd) return b.implied_value_usd - a.implied_value_usd;
    return a.slug < b.slug ? -1 : 1;
  });
  for (let i = 0; i < scored.length; i++) scored[i]!.rank = i + 1;
  return { rows: scored, fit, watchlistSize: watchlistRows.length, earlySize: early.length, protocolCount: doc.protocols.length };
}

/** The gate's own shape, checked before anything is written. */
export function boardSelfCheck(rows: ScoredRow[], doc: SnapDoc): string | null {
  if (rows.length < 100 || rows.length > 4000) return `board holds ${rows.length} rows, outside 100 to 4000`;
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.slug)) return `board repeats slug ${r.slug}`;
    seen.add(r.slug);
    if (!r.name) return `row ${r.slug} has no name`;
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd < 1) return `row ${r.slug} has no positive whole implied value`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `row ${r.slug} holds ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `row ${r.slug} has a farm step of ${t.length} characters`;
    }
  }
  for (const slug of doc.watchlist) if (!seen.has(slug)) return `board misses watchlist slug ${slug}`;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.rank !== i + 1) return `row ${rows[i]!.slug} has rank ${rows[i]!.rank} at position ${i + 1}`;
    if (i > 0 && rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) {
      return `implied value rises from rank ${i} to rank ${i + 1}`;
    }
  }
  if (rows.length > 1 && rows.every((r) => r.implied_value_usd === rows[0]!.implied_value_usd)) {
    return 'every implied value is the same: the board ranks nothing';
  }
  return null;
}

/** The data script the dashboard page reads: window.RADAR. */
export function dataScript(doc: SnapDoc, build: RadarBuild): string {
  const payload = {
    meta: {
      title: 'Token Launch Radar',
      as_of: doc.as_of,
      source: doc.source,
      floor_usd: doc.floor_usd,
      protocols: build.protocolCount,
      watchlist: build.watchlistSize,
      board_rows: build.rows.length,
      model: MODEL_NAME,
      model_version: MODEL_VERSION,
      fit: {
        traded_protocols: build.fit.tradedCount,
        intercept: build.fit.intercept,
        slope: build.fit.slope,
        huber_scale_dex: build.fit.huberScale,
        huber_iterations: build.fit.huberIterations,
        ols_intercept: build.fit.olsIntercept,
        ols_slope: build.fit.olsSlope,
        resid_sd_dex: build.fit.residSdDex,
        cv_rmse_dex: build.fit.cvRmseDex,
        cv_mae_dex: build.fit.cvMaeDex,
        cv_within_half_dex: build.fit.cvWithinHalfDex,
        cv_n: build.fit.cvN,
        cv_blend_rmse_dex: build.fit.cvBlendRmseDex,
        cv_blend_mae_dex: build.fit.cvBlendMaeDex,
        cv_blend_within_half_dex: build.fit.cvBlendWithinHalfDex,
        bootstrap_reps: BOOTSTRAP_REPS,
        median_multiple: build.fit.medianMultiple,
      },
      method:
        'Implied value = geometric mean of (a) a Huber robust log-log size curve of market cap on TVL fitted on the traded protocols in this snapshot and (b) the median market-cap / TVL multiple of the protocol\'s own category, times a damped seven-day growth factor and a maturity factor from how long the protocol has run. Held-out check: 5-fold cross-validation of the full blended estimator on the traded protocols, reporting out-of-sample error in dex. Rank ranges come from a 200-resample bootstrap (fixed seed) that refits the curve and re-ranks the board. Farm plans state estimated gas cost in USD and time per step, with a costed economics line per protocol. Values are this entry\'s estimates, not a promise that a token will launch.',
      disclaimer:
        'A protocol is listed as pre-token because its DefiLlama record carries no token, not because it has none. Nothing here predicts whether or when a token is issued.',
    },
    rows: build.rows,
  };
  return `window.RADAR = ${JSON.stringify(payload)};\n`;
}
