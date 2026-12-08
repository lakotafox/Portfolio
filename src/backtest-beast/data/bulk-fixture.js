// Test fixture: a tiny in-memory bulk store in the exact file format bb-engine/bulk/convert.sql writes.
const DAY = 86400000;
export const dayNo = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);
export const isoOf = (d) => new Date(d * DAY).toISOString().slice(0, 10);

/** Weekdays from..to (ISO) as day numbers. */
export function weekdays(from, to) {
  const out = [];
  for (let d = dayNo(from); d <= dayNo(to); d++) { const w = new Date(d * DAY).getUTCDay(); if (w !== 0 && w !== 6) out.push(d); }
  return out;
}

/**
 * Equity CSV text. rows: [{ d, o, h, l, c, v, a }] (null/undefined = empty cell).
 * @param {boolean} withA S&P files carry the `a` (adj_close) column
 */
export function eqCsv(rows, withA) {
  const cell = (x) => (x == null ? '' : String(x));
  return [withA ? 'd,o,h,l,c,v,a' : 'd,o,h,l,c,v', ...rows.map((r) => [r.d, r.o, r.h, r.l, r.c, r.v].map(cell).concat(withA ? [cell(r.a)] : []).join(','))].join('\n') + '\n';
}

/**
 * Build a store. series: [{ s, set, cont?, rows }], splits: [{ s, d (iso), f, r, conf }], membership: [{ s, start, end }],
 * futures: [{ i, description, pointsize, rows:[{d, adj, price, contract, fwd, fwdc}] }]
 */
export function makeStore({ manifest = {}, series = [], splits = [], membership = [], futures = [] } = {}) {
  const files = new Map();
  const reads = [];
  const eq = series.map((x) => {
    const k = `${x.set === 'sp500' ? 'sp' : 'us'}_${x.s}`;
    files.set(`eq/k=${k}/p0.csv`, eqCsv(x.rows, x.set === 'sp500'));
    const ds = x.rows.map((r) => r.d);
    const ohlc = x.rows.filter((r) => r.o != null).map((r) => r.d);
    return { s: x.s, set: x.set, k, first: isoOf(Math.min(...ds)), last: isoOf(Math.max(...ds)), n: ds.length, ohlc_from: ohlc.length ? isoOf(Math.min(...ohlc)) : null, cont: !!x.cont };
  });
  const fut = futures.map((f) => {
    files.set(`fut/k=fut_${f.i}/p0.csv`, ['d,adj,price,contract,fwd,fwdc', ...f.rows.map((r) => [r.d, r.adj, r.price ?? '', r.contract ?? '', r.fwd ?? '', r.fwdc ?? ''].join(','))].join('\n') + '\n');
    const ds = f.rows.map((r) => r.d);
    return { i: f.i, description: f.description ?? f.i, pointsize: f.pointsize ?? 50, currency: 'USD', assetClass: 'Equity', region: 'US', first: isoOf(Math.min(...ds)), last: isoOf(Math.max(...ds)), n: ds.length };
  });
  files.set('manifest.json', JSON.stringify({ version: 1, sp500End: '2026-11-30', usEnd: '2026-01-28', membershipAsOf: '2026-12-01', ...manifest }));
  files.set('equities.json', JSON.stringify(eq));
  files.set('splits.json', JSON.stringify(splits));
  files.set('membership.json', JSON.stringify(membership));
  files.set('futures.json', JSON.stringify(fut));
  return {
    files, reads,
    async readText(rel) {
      reads.push(rel);
      if (!files.has(rel)) throw new Error(`ENOENT ${rel}`);
      return files.get(rel);
    },
  };
}

/**
 * Mock fetch for the site-relative Yahoo proxy (/api/bars): table[symbol] = { days:[dayNo], c:[...], adjc?:[...] }
 * or an HTTP status number. Bars are stamped 14:30 UTC like Yahoo's US equities. Records the symbols asked for.
 */
export function yahooFetch(table, calls = []) {
  return async (url) => {
    const u = new URL(url, 'http://x');
    const sym = u.searchParams.get('symbol');
    calls.push(sym);
    const y = table[sym];
    if (y == null || typeof y === 'number') return new Response(JSON.stringify({ error: 'symbol not found' }), { status: typeof y === 'number' ? y : 404 });
    const t = y.days.map((d) => d * DAY + (y.hourUtc ?? 14.5) * 3600e3);
    const o = y.o ?? y.c, h = y.h ?? y.c.map((x) => x), l = y.l ?? y.c;
    return new Response(JSON.stringify({ symbol: sym, t, o, h, l, c: y.c, v: y.c.map(() => 1000), adjc: y.adjc ?? y.c }), { status: 200 });
  };
}
