// Peer-calibrated token launch radar: model + board builder.
//
// The model is fitted from the sealed snapshot alone. Traded protocols (a
// market cap recorded) are the peers: a log-log curve of market cap against
// TVL is fitted across all of them, and each category's median market-cap /
// TVL multiple is measured from its own traded members. A pre-token
// protocol's implied value is the geometric mean of those two predictors,
// damped by its seven-day TVL growth and by how long it has run. One
// function scores every row; no protocol name is ever special-cased.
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
  residSdDex: number;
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
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  peer_multiple: number;
  growth_mult: number;
  maturity_mult: number;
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
export const MODEL_VERSION = 'radar-2';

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

/**
 * Fit the peer model on the traded protocols: ordinary least squares on
 * log10(market cap) against log10(TVL), plus the median and quartiles of
 * the market-cap / TVL multiple, globally and per category.
 */
export function fitPeerModel(protocols: SnapProtocol[]): PeerFit {
  const traded = protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const p of traded) {
    xs.push(Math.log10(p.tvl_usd));
    ys.push(Math.log10(p.mcap_usd!));
  }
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
  const intercept = my - slope * mx;
  let residSq = 0;
  for (let i = 0; i < n; i++) {
    const r = ys[i]! - (intercept + slope * xs[i]!);
    residSq += r * r;
  }
  const residSdDex = Math.sqrt(residSq / Math.max(1, n - 2));
  const multiples = traded.map((p) => p.mcap_usd! / p.tvl_usd);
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
  return {
    tradedCount: n,
    intercept,
    slope,
    residSdDex,
    medianMultiple: medianOf(multiples),
    p25Multiple: quantileOf(multiples, 0.25),
    p75Multiple: quantileOf(multiples, 0.75),
    byCategory,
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
 * Five concrete farm steps for one protocol. Costs and times are stated;
 * no step promises a token or an airdrop, and none names a reward that
 * does not exist in the snapshot.
 */
export function farmPlanFor(p: SnapProtocol): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its chain';
  const action = coreAction(p.category);
  return [
    `Set up a wallet on ${chain} and fund it with the chain's native asset for gas plus the assets you plan to use; budget a few dollars of gas per transaction and about 15 minutes for this first setup.`,
    `On ${p.name}, ${action} with a small amount first — enough to learn the flow, the fees and the risks — then scale up only after you have completed one full cycle end to end.`,
    `Keep the position open for weeks and revisit ${p.name} at least once a week: check fees, rewards and the protocol's own announcements so nothing drifts while you are away.`,
    `Record every interaction in one place — date, amount, transaction hash and what it cost — so you can reconstruct your activity later without digging through a block explorer.`,
    `Review the position monthly and exit if the terms, fees or risks change; never deposit money you cannot afford to lose, and treat any future token as uncertain, not promised.`,
  ];
}

/** Score one pre-token protocol against the fitted peers. */
export function scoreProtocol(p: SnapProtocol, fit: PeerFit, asOf: string): Omit<ScoredRow, 'rank' | 'on_watchlist' | 'farm_steps'> {
  const cat = p.category ?? 'Uncategorised';
  const peers = fit.byCategory[cat];
  const peerMultiple = peers !== undefined && peers.n >= 5 ? peers.median : fit.medianMultiple;
  const peerP25 = peers !== undefined && peers.n >= 5 ? peers.p25 : fit.p25Multiple;
  const peerP75 = peers !== undefined && peers.n >= 5 ? peers.p75 : fit.p75Multiple;
  const sizeCurve = Math.pow(10, fit.intercept + fit.slope * Math.log10(p.tvl_usd));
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

const EARLY_ROWS = 160;

/**
 * Build the board: every watchlist slug, plus the 160 largest remaining
 * pre-token protocols below the floor that pass the product rule, ranked
 * by implied value (ties broken by slug, so the order is deterministic).
 */
export function buildRadarBoard(doc: SnapDoc): RadarBuild {
  const fit = fitPeerModel(doc.protocols);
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
  const scored: ScoredRow[] = [...watchlistRows, ...early].map((p) => {
    const s = scoreProtocol(p, fit, doc.as_of);
    return { ...s, rank: 0, on_watchlist: watchSet.has(p.slug), farm_steps: farmPlanFor(p) };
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
        resid_sd_dex: build.fit.residSdDex,
        median_multiple: build.fit.medianMultiple,
      },
      method:
        'Implied value = geometric mean of (a) a log-log size curve of market cap on TVL fitted on the traded protocols in this snapshot and (b) the median market-cap / TVL multiple of the protocol\'s own category, times a damped seven-day growth factor and a maturity factor from how long the protocol has run. The band is the peer multiple\'s interquartile range in log space. Values are this entry\'s estimates, not a promise that a token will launch.',
      disclaimer:
        'A protocol is listed as pre-token because its DefiLlama record carries no token, not because it has none. Nothing here predicts whether or when a token is issued.',
    },
    rows: build.rows,
  };
  return `window.RADAR = ${JSON.stringify(payload)};\n`;
}
