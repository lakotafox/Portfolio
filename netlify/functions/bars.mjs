// Backtest Beast: Yahoo Finance proxy. ONE function serving two routes
// (both redirects in public/_redirects point here):
//   GET /api/bars?symbol=SPY&interval=1d  -> compact columnar OHLCV JSON
//   GET /api/search?q=apple               -> { results: [{symbol,name,exchange,type}] }
//
// Why a proxy: Yahoo sends no CORS headers and wants a browser User-Agent.
// Never use range=max: Yahoo silently degrades it to monthly bars. We pass
// explicit period1/period2 instead (intraday intervals have hard history limits,
// so period1 is clamped to what Yahoo accepts).

const CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const SEARCH = 'https://query2.finance.yahoo.com/v1/finance/search';
// A plain "Mozilla/5.0" (2026-12-07): Yahoo answers 429 to a full Chrome User-Agent string that arrives without the
// rest of a browser's headers/cookies, but serves the short one.
const UA = 'Mozilla/5.0';

const SYMBOL_RE = /^[A-Za-z0-9.^=\-]{1,24}$/;
// Accepted interval -> Yahoo interval. Contract names ('1w', '1M') are aliased.
const INTERVALS = {
  '1m': '1m', '2m': '2m', '5m': '5m', '15m': '15m', '30m': '30m', '60m': '60m',
  '90m': '90m', '1h': '60m', '1d': '1d', '5d': '5d', '1wk': '1wk', '1w': '1wk',
  '1mo': '1mo', '1M': '1mo',
};
const DAY = 86400;
// Max look-back in seconds per Yahoo interval (kept a little inside the real limit).
const LIMIT = { '1m': 6.9 * DAY, '2m': 59 * DAY, '5m': 59 * DAY, '15m': 59 * DAY, '30m': 59 * DAY, '90m': 59 * DAY, '60m': 729 * DAY };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};
const CACHE = 'public, max-age=3600, s-maxage=3600';

function json(statusCode, body, cache = false) {
  const headers = { ...CORS, 'Content-Type': 'application/json; charset=utf-8' };
  if (cache) headers['Cache-Control'] = CACHE;
  return { statusCode, headers, body: JSON.stringify(body) };
}
const err = (status, message) => json(status, { error: message });

/** Keep only finite numbers, otherwise null. */
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

async function bars(p) {
  const symbol = String(p.symbol ?? '');
  if (!SYMBOL_RE.test(symbol)) return err(400, 'invalid symbol');
  const interval = INTERVALS[p.interval ?? '1d'];
  if (!interval) return err(400, 'invalid interval');

  const now = Math.floor(Date.now() / 1000);
  const period1 = LIMIT[interval] ? now - Math.floor(LIMIT[interval]) : 0;
  const url =
    `${CHART}${encodeURIComponent(symbol)}?period1=${period1}&period2=${now}` +
    `&interval=${interval}&events=div%2Csplits&includeAdjustedClose=true`;

  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  } catch (e) {
    return err(502, 'upstream unreachable');
  }
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  const chartErr = data?.chart?.error;
  if (!res.ok || chartErr) {
    if (res.status === 404 || chartErr?.code === 'Not Found') return err(404, chartErr?.description || 'symbol not found');
    if (res.status === 429) return err(429, 'upstream rate limited, try again shortly');
    return err(502, chartErr?.description || `upstream ${res.status}`);
  }
  const r = data?.chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  if (!r || !q || !Array.isArray(r.timestamp)) return err(404, 'no data for symbol');

  const adj = r.indicators.adjclose?.[0]?.adjclose;
  const out = { t: [], o: [], h: [], l: [], c: [], v: [], adjc: [] };
  for (let i = 0; i < r.timestamp.length; i++) {
    const o = num(q.open?.[i]), h = num(q.high?.[i]), l = num(q.low?.[i]), c = num(q.close?.[i]);
    if (o === null || h === null || l === null || c === null || !Number.isFinite(r.timestamp[i])) continue; // drop null rows
    out.t.push(r.timestamp[i] * 1000);
    out.o.push(o); out.h.push(h); out.l.push(l); out.c.push(c);
    out.v.push(num(q.volume?.[i]) ?? 0);
    out.adjc.push(num(adj?.[i]) ?? c); // no adjclose (intraday/index): fall back to close
  }
  if (!out.t.length) return err(404, 'no bars returned');

  const m = r.meta ?? {};
  return json(200, {
    symbol: m.symbol ?? symbol,
    name: m.longName ?? m.shortName ?? symbol,
    currency: m.currency ?? null,
    exchange: m.fullExchangeName ?? m.exchangeName ?? null,
    tz: m.exchangeTimezoneName ?? null,
    type: m.instrumentType ?? null,
    ...out,
  }, true);
}

async function search(p) {
  const q = String(p.q ?? '').trim().slice(0, 60);
  if (!q) return err(400, 'missing q');
  let res;
  try {
    res = await fetch(`${SEARCH}?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0&listsCount=0`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
  } catch {
    return err(502, 'upstream unreachable');
  }
  if (res.status === 429) return err(429, 'upstream rate limited, try again shortly');
  if (!res.ok) return err(502, `upstream ${res.status}`);
  let data;
  try { data = await res.json(); } catch { return err(502, 'bad upstream response'); }
  const results = (data?.quotes ?? [])
    .filter((x) => x?.symbol)
    .map((x) => ({
      symbol: x.symbol,
      name: x.longname ?? x.shortname ?? x.symbol,
      exchange: x.exchDisp ?? x.exchange ?? '',
      type: String(x.quoteType ?? x.typeDisp ?? '').toLowerCase(),
    }));
  return json(200, { results }, true);
}

export async function handler(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'GET') return err(405, 'GET only');
  const p = event.queryStringParameters ?? {};
  // Route by the original path; fall back to the params in case a rewrite hides it.
  const path = String(event.path ?? '');
  const isSearch = /\/search\/?$/.test(path) || (p.q !== undefined && p.symbol === undefined);
  return isSearch ? search(p) : bars(p);
}
