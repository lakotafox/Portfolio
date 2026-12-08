// Binance USD-M perpetual futures: klines + funding rates from the public archive data.binance.vision (CONTRACT 14).
// No key, CORS *, works from the US. Files are zips (monthly for finished months, daily for the current one), read with
// our tiny zip reader and checked against the .CHECKSUM file (SHA-256). Funding: monthly files only (Binance publishes
// no daily funding files); the days after the last month are filled from Deribit for BTC and ETH, otherwise reported missing.
import { cacheGet, cachePut, cacheKey } from './cache.js';
import { buildBars, capBars, defaultSleep, INTERVAL_MS, MAX_BARS, sliceRange } from './util.js';
import { sha256Hex, unzipFirstText } from './zip.js';
import { deribitInstrument, loadDeribitFunding } from './deribit.js';

export const VISION = 'https://data.binance.vision';
export const BASE = `${VISION}/data/futures/um`;
/** S3 bucket listing (XML, CORS *): the cheap way to learn which months exist. */
export const LISTING = 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision';
export const INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'];
const DAY = 86400000;
const CONCURRENCY = 6;
const MAX_PROBE_MONTHS = 240;
/** Funding events are 8 hours apart (some symbols 4 h); a gap longer than this at the end means the files stop short. */
const FUNDING_SLACK = 9 * 3600e3;

const fileInterval = (interval) => (interval === '1M' ? '1mo' : interval);
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const monthStart = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonth = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const prevMonth = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1); };
const ymOf = (ms) => ymd(ms).slice(0, 7);
const msOfYm = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, 1);
const msOfYmd = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));

/** Directory URL of a dataset: freq 'monthly'|'daily', dataset 'klines'|'fundingRate'. */
export function dirUrl(freq, dataset, symbol, interval) {
  return dataset === 'klines' ? `${BASE}/${freq}/klines/${symbol}/${fileInterval(interval)}` : `${BASE}/${freq}/fundingRate/${symbol}`;
}
/** Full zip URL; stamp is 'YYYY-MM' (monthly) or 'YYYY-MM-DD' (daily). */
export function fileUrl(freq, dataset, symbol, interval, stamp) {
  const name = dataset === 'klines' ? `${symbol}-${fileInterval(interval)}-${stamp}.zip` : `${symbol}-fundingRate-${stamp}.zip`;
  return `${dirUrl(freq, dataset, symbol, interval)}/${name}`;
}

// ---- network -------------------------------------------------------------------------------------------------

/** GET bytes. 404 -> null. Rate limits / 5xx are retried with a pause; anything else throws. */
async function getBin(url, deps, tries = 3) {
  const f = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await f(url); } catch (e) {
      if (attempt >= tries) throw new Error(`Network error fetching ${url}: ${e.message}`);
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (res.status === 404) return null;
    if (res.status === 429 || res.status === 418 || res.status >= 500) {
      if (attempt >= tries) throw new Error(`Binance archive HTTP ${res.status} for ${url}`);
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`Binance archive HTTP ${res.status} for ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** Run fn over items with at most `limit` in flight; results keep the input order. */
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const parseChecksum = (bytes) => {
  if (!bytes) return null;
  const m = /^\s*([0-9a-fA-F]{64})\b/.exec(new TextDecoder().decode(bytes));
  return m ? m[1].toLowerCase() : null;
};

/** Download a zip, verify it against its .CHECKSUM and return the CSV text. null = file does not exist. */
async function fetchZipText(url, ctx) {
  const zip = await getBin(url, ctx.deps);
  if (!zip) return null;
  let want = ctx.sums.get(url);
  if (want === undefined) want = parseChecksum(await getBin(`${url}.CHECKSUM`, ctx.deps));
  if (!want) ctx.unverified++;
  else {
    const got = await sha256Hex(zip);
    if (got !== want) throw new Error(`Checksum mismatch for ${url.slice(url.lastIndexOf('/') + 1)}: the download is corrupt (expected ${want.slice(0, 12)}..., got ${got.slice(0, 12)}...)`);
  }
  return unzipFirstText(zip);
}

// ---- discovery -----------------------------------------------------------------------------------------------

/** All `.zip` keys under a prefix of the bucket listing (paged). null when the listing is unavailable. */
export async function listKeys(prefix, deps = {}, { startAfter = '' } = {}) {
  const f = deps.fetch ?? globalThis.fetch;
  const keys = [];
  let marker = startAfter;
  for (let page = 0; page < 60; page++) {
    const url = `${LISTING}?delimiter=/&max-keys=1000&prefix=${encodeURIComponent(prefix)}${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`;
    let res;
    try { res = await f(url); } catch { return null; }
    if (!res.ok) return null;
    const xml = await res.text();
    if (!/<ListBucketResult/.test(xml)) return null;
    const all = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
    for (const k of all) if (k.endsWith('.zip')) keys.push(k);
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !all.length) break;
    marker = all[all.length - 1];
  }
  return keys;
}

/**
 * Which monthly / daily files exist for a dataset. Tries the S3 listing first (one or two requests); if the listing is not
 * reachable it probes the .CHECKSUM files from the newest month backwards (the first missing month ends the walk).
 * @param {{symbol:string, dataset:'klines'|'fundingRate', interval?:string, fromDay?:number|null, toDay?:number}} q
 *   fromDay: ignore files before this day (ms). toDay: last day that can have a file (default: yesterday UTC).
 * @returns {Promise<{months:string[], days:string[]|null, via:'listing'|'probe', sums:Map<string,string>}>} days null = unknown (probe mode)
 */
export async function discoverFiles(q, deps = {}, ctx = null) {
  const { symbol, dataset } = q;
  const interval = q.interval ?? '1d';
  const now = deps.now ? deps.now() : Date.now();
  const toDay = q.toDay ?? dayStart(now) - DAY;
  const fromDay = q.fromDay ?? null;
  const sums = ctx?.sums ?? new Map();
  const mdir = dirUrl('monthly', dataset, symbol, interval).slice(VISION.length + 1) + '/';
  const ddir = dirUrl('daily', dataset, symbol, interval).slice(VISION.length + 1) + '/';
  const stampRe = (re) => (k) => { const m = re.exec(k); return m ? m[1] : null; };

  const mkeys = await listKeys(mdir, deps);
  if (mkeys) {
    let months = mkeys.map(stampRe(/-(\d{4}-\d{2})\.zip$/)).filter(Boolean).sort();
    if (fromDay != null) months = months.filter((m) => msOfYm(m) >= fromDay); // a month that starts before fromDay is covered by daily files
    const lastMonthEnd = months.length ? nextMonth(msOfYm(months[months.length - 1])) - DAY : null;
    const after = Math.max(lastMonthEnd ?? -Infinity, fromDay != null ? fromDay - DAY : -Infinity);
    const marker = Number.isFinite(after) ? `${ddir}${dataset === 'klines' ? `${symbol}-${fileInterval(interval)}` : `${symbol}-fundingRate`}-${ymd(after)}.zip.CHECKSUM` : '';
    const dkeys = await listKeys(ddir, deps, { startAfter: marker });
    if (dkeys) {
      const days = dkeys.map(stampRe(/-(\d{4}-\d{2}-\d{2})\.zip$/)).filter((d) => d && msOfYmd(d) <= toDay && (fromDay == null || msOfYmd(d) >= fromDay)).sort();
      return { months, days, via: 'listing', sums };
    }
  }

  // Probe: newest complete month backwards.
  const months = [];
  const stopBefore = fromDay != null ? monthStart(fromDay) : -Infinity;
  let m = nextMonth(monthStart(toDay)) - DAY === toDay ? monthStart(toDay) : prevMonth(monthStart(toDay)); // newest month that is complete at toDay
  let misses = 0, done = false;
  for (let n = 0; n < MAX_PROBE_MONTHS && !done;) {
    const batch = [];
    for (let i = 0; i < CONCURRENCY && n + i < MAX_PROBE_MONTHS; i++) { batch.push(m); m = prevMonth(m); }
    n += batch.length;
    const res = await mapPool(batch, CONCURRENCY, async (ms) => {
      const url = fileUrl('monthly', dataset, symbol, interval, ymOf(ms));
      const sum = parseChecksum(await getBin(`${url}.CHECKSUM`, deps));
      if (sum) sums.set(url, sum);
      return !!sum;
    });
    for (let i = 0; i < batch.length; i++) {
      if (res[i]) { months.push(ymOf(batch[i])); misses = 0; }
      else if (months.length || ++misses >= 3) { done = true; break; }
      if (batch[i] <= stopBefore) { done = true; break; }
    }
  }
  months.sort();
  return { months, days: null, via: 'probe', sums };
}

// ---- CSV parsing ---------------------------------------------------------------------------------------------

/** Kline CSV (header optional) -> columns. Open time in ms (microseconds in some newer files are scaled down). */
export function parseKlinesCsv(text) {
  const out = { t: [], o: [], h: [], l: [], c: [], v: [] };
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) < 48 || line.charCodeAt(0) > 57) continue; // header / blank
    const p = line.split(',');
    let t = +p[0];
    if (t > 1e14) t = Math.floor(t / 1000);
    out.t.push(t); out.o.push(+p[1]); out.h.push(+p[2]); out.l.push(+p[3]); out.c.push(+p[4]); out.v.push(+p[5]);
  }
  return out;
}

/** Funding CSV `calc_time,funding_interval_hours,last_funding_rate` -> event times and rates. */
export function parseFundingCsv(text) {
  const t = [], rate = [];
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) < 48 || line.charCodeAt(0) > 57) continue;
    const p = line.split(',');
    const x = +p[0], r = +p[p.length - 1];
    if (Number.isFinite(x) && Number.isFinite(r)) { t.push(x > 1e14 ? Math.floor(x / 1000) : x); rate.push(r); }
  }
  return { t, rate };
}

// ---- fetching a dataset over a day range ---------------------------------------------------------------------

/** Plan: whole months use the monthly file, the remaining days the daily files. */
function plan({ found, fromDay, toDay }) {
  const months = found.months.filter((m) => msOfYm(m) >= fromDay && nextMonth(msOfYm(m)) - DAY <= toDay);
  const covered = new Set(months);
  let days;
  if (found.days) days = found.days.filter((d) => !covered.has(d.slice(0, 7)));
  else {
    days = [];
    for (let d = fromDay; d <= toDay; d += DAY) if (!covered.has(ymOf(d))) days.push(ymd(d));
  }
  return { months, days };
}

async function fetchDataset({ dataset, symbol, interval, fromDay, toDay, found, ctx, onTick }) {
  const { months, days } = plan({ found, fromDay, toDay });
  const jobs = [...months.map((s) => ['monthly', s]), ...days.map((s) => ['daily', s])];
  const rows = await mapPool(jobs, CONCURRENCY, async ([freq, stamp]) => {
    const url = fileUrl(freq, dataset, symbol, interval, stamp);
    const text = await fetchZipText(url, ctx);
    onTick?.();
    if (text == null) { if (freq === 'monthly') ctx.missingMonthly.push(stamp); return null; }
    return dataset === 'klines' ? parseKlinesCsv(text) : parseFundingCsv(text);
  });
  return { rows: rows.filter(Boolean), files: jobs.length, months, days };
}

const concat = (parts, keys) => Object.fromEntries(keys.map((k) => [k, parts.flatMap((p) => p[k])]));

/**
 * Binance USD-M perpetual: klines with funding attached.
 * @param {{symbol:string, interval:string, from?:number|null, to?:number|null, funding?:boolean}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, sleep?:Function, now?:()=>number, fundingTailFallback?:boolean}} [deps]
 * @returns {Promise<object>} Bars with `funding: { t: Float64Array, rate: Float64Array }`
 */
export async function loadBinancePerp(q, onProgress = () => {}, deps = {}) {
  const symbol = q.symbol.toUpperCase();
  const { interval } = q;
  if (!INTERVALS.includes(interval)) throw new Error(`Binance perpetuals do not offer interval ${interval}`);
  const now = deps.now ? deps.now() : Date.now();
  const toDay = dayStart(now) - DAY; // the newest day that can have a published file
  const warnings = [];
  const ctx = { deps, sums: new Map(), unverified: 0, missingMonthly: [] };
  const wantFunding = q.funding !== false;
  const key = cacheKey('binance-perp', symbol, interval);
  onProgress(0, `Binance perp ${symbol} ${interval}: looking for files`);

  // Cached series usable? It must start no later than what is asked for.
  let cached = await cacheGet(key);
  if (cached && !(cached.capped ? q.from == null : cached.coverFrom <= (q.from ?? 0))) cached = undefined;

  // Without an explicit start never pull more than MAX_BARS bars of history.
  let reqFrom = q.from != null ? monthStart(q.from) : null;
  let cappedStart = false;
  if (q.from == null && !cached) {
    const floor = now - MAX_BARS * INTERVAL_MS[interval];
    if (floor > 0) { reqFrom = monthStart(floor); cappedStart = true; }
  }

  // 1) klines
  const kStart = cached ? cached.lastDay + DAY : reqFrom;
  let kFound = null, kFetch = { rows: [], files: 0, months: [], days: [] };
  if (kStart == null || kStart <= toDay) {
    kFound = await discoverFiles({ symbol, dataset: 'klines', interval, fromDay: kStart, toDay }, deps, ctx);
    const first = kStart ?? (kFound.months.length ? msOfYm(kFound.months[0]) : kFound.days?.length ? msOfYmd(kFound.days[0]) : null);
    if (first == null && !cached) throw new Error(`Binance archive has no ${interval} data for ${symbol} (is it a USD-M perpetual?)`);
    if (first != null) {
      let done = 0;
      kFetch = await fetchDataset({ dataset: 'klines', symbol, interval, fromDay: first, toDay, found: kFound, ctx, onTick: () => onProgress(Math.min(0.8, 0.8 * ++done / Math.max(1, kFound.months.length + (kFound.days?.length ?? 1))), `Binance perp ${symbol} ${interval}: file ${done}`) });
    }
  }
  const fresh = concat(kFetch.rows, ['t', 'o', 'h', 'l', 'c', 'v']);
  const meta = { symbol, name: `${symbol} perpetual`, source: 'binance-perp', interval, adjusted: false, assetClass: 'crypto', currency: 'USDT', tz: 'UTC' };
  let cols = fresh;
  if (cached && cached.t.length) {
    cols = { t: [...cached.t, ...fresh.t], o: [...cached.o, ...fresh.o], h: [...cached.h, ...fresh.h], l: [...cached.l, ...fresh.l], c: [...cached.c, ...fresh.c], v: [...cached.v, ...fresh.v] };
  }
  // Drop the still-forming last bar.
  const barEnd = (t) => (interval === '1M' ? nextMonth(t) : t + INTERVAL_MS[interval]);
  while (cols.t.length && barEnd(cols.t[cols.t.length - 1]) > now) for (const k of Object.keys(cols)) cols[k].pop();
  let bars = buildBars(cols, meta).bars;
  if (!bars.t.length) throw new Error(`Binance archive returned no data for ${symbol} ${interval}`);
  if (bars.t.length > MAX_BARS) { bars = capBars(bars, MAX_BARS); cappedStart = true; }
  if (cappedStart) warnings.push(`History capped at ${MAX_BARS.toLocaleString()} bars; only the newest ${bars.t.length.toLocaleString()} bars are kept (from ${ymd(bars.t[0])}). Use a coarser interval or set a start date for older data.`);
  if (kFetch.rows.length < kFetch.files) warnings.push(`${kFetch.files - kFetch.rows.length} kline file(s) were not found at Binance; the series may have gaps.`);
  const lastDay = dayStart(bars.t[bars.t.length - 1]);

  // 2) funding: Binance monthly files, then Deribit for the tail that has no file yet
  let fund = { t: [], rate: [] };
  let fundingDay = cached?.fundingDay ?? null;
  if (wantFunding) {
    const fFrom = cached?.fundingDay != null ? cached.fundingDay + DAY : monthStart(bars.t[0]);
    if (fFrom <= toDay) {
      try {
        const fFound = await discoverFiles({ symbol, dataset: 'fundingRate', fromDay: fFrom, toDay }, deps, ctx);
        const fFetch = await fetchDataset({ dataset: 'fundingRate', symbol, fromDay: fFrom, toDay, found: fFound, ctx });
        const part = concat(fFetch.rows, ['t', 'rate']);
        fund = { t: part.t, rate: part.rate };
        // the funding files cover whole months: remember the end of the newest one found
        const newest = Math.max(-Infinity, ...fFetch.months.map((m) => nextMonth(msOfYm(m)) - DAY), ...fFetch.days.map(msOfYmd));
        if (Number.isFinite(newest)) fundingDay = newest;
      } catch (e) {
        if (/checksum/i.test(e.message)) throw e;
        warnings.push(`Funding files unavailable: ${e.message}`);
      }
    }
    if (cached?.funding) fund = { t: [...cached.funding.t, ...fund.t], rate: [...cached.funding.rate, ...fund.rate] };
  }
  const order = fund.t.map((_, i) => i).sort((a, b) => fund.t[a] - fund.t[b]);
  const ft = [], fr = [];
  for (const i of order) { if (ft.length && ft[ft.length - 1] === fund.t[i]) { fr[fr.length - 1] = fund.rate[i]; continue; } ft.push(fund.t[i]); fr.push(fund.rate[i]); }
  const binanceFunding = { t: ft.slice(), rate: fr.slice() };

  if (wantFunding) {
    const barsEnd = bars.t[bars.t.length - 1] + INTERVAL_MS[interval];
    const lastF = ft.length ? ft[ft.length - 1] : null;
    if (lastF == null || barsEnd - lastF > FUNDING_SLACK) {
      const gapFrom = lastF == null ? bars.t[0] : lastF + 1;
      const inst = deribitInstrument(symbol);
      if (inst && deps.fundingTailFallback !== false) {
        try {
          const d = await loadDeribitFunding({ instrument: inst, from: gapFrom, to: barsEnd }, undefined, deps);
          for (let i = 0; i < d.t.length; i++) { ft.push(d.t[i]); fr.push(d.rate[i]); }
          warnings.push(lastF == null
            ? `No Binance funding files for ${symbol}; funding comes from Deribit ${inst} (hourly rates).`
            : `Binance publishes funding monthly: from ${ymd(gapFrom)} funding comes from Deribit ${inst} (hourly rates).`);
        } catch (e) {
          warnings.push(`Funding after ${ymd(gapFrom - 1)} is missing (Deribit fallback failed: ${e.message}); no funding is charged for those days.`);
        }
      } else {
        warnings.push(lastF == null ? `No funding data found for ${symbol}; no funding is charged.` : `Funding after ${ymd(lastF)} is not published yet; no funding is charged for those days.`);
      }
    }
  }
  if (ctx.unverified) warnings.push(`${ctx.unverified} file(s) had no .CHECKSUM and were not verified.`);
  if (ctx.missingMonthly.length) warnings.push(`Monthly file(s) listed but not downloadable: ${ctx.missingMonthly.join(', ')}.`);

  await cachePut(key, {
    t: bars.t, o: bars.o, h: bars.h, l: bars.l, c: bars.c, v: bars.v,
    funding: wantFunding ? { t: Float64Array.from(binanceFunding.t), rate: Float64Array.from(binanceFunding.rate) } : null,
    fundingDay, lastDay, coverFrom: cached ? cached.coverFrom : (reqFrom ?? 0), capped: cappedStart || !!cached?.capped, savedAt: now,
  });
  onProgress(1, `Binance perp ${symbol} ${interval}: ${bars.t.length.toLocaleString()} bars, ${ft.length.toLocaleString()} funding events`);

  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  const lo = out.t[0], hi = out.t.length ? out.t[out.t.length - 1] + INTERVAL_MS[interval] : 0;
  const keep = [];
  for (let i = 0; i < ft.length; i++) if (ft[i] >= lo && ft[i] < hi) keep.push(i);
  const fo = { t: Float64Array.from(keep, (i) => ft[i]), rate: Float64Array.from(keep, (i) => fr[i]) };
  // The Deribit tail was appended after the Binance events: restore time order.
  const ord = Array.from(fo.t.keys()).sort((a, b) => fo.t[a] - fo.t[b]);
  out.funding = { t: Float64Array.from(ord, (i) => fo.t[i]), rate: Float64Array.from(ord, (i) => fo.rate[i]) };
  out.warnings = warnings;
  return out;
}

/** Months with published files for a perp (for the UI / checks): `{ klines:[...], fundingRate:[...], via }`. */
export async function listPerpMonths(symbol, interval = '1d', deps = {}) {
  const s = symbol.toUpperCase();
  const k = await discoverFiles({ symbol: s, dataset: 'klines', interval }, deps);
  const f = await discoverFiles({ symbol: s, dataset: 'fundingRate' }, deps);
  return { klines: k.months, fundingRate: f.months, via: k.via };
}
