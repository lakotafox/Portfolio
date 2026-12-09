// Public data API (CONTRACT 8): loadBars, searchSymbols, SOURCES, POPULAR.
import { loadBinance, listBinanceSymbols } from './binance.js';
import { loadCoinbase } from './coinbase.js';
import { loadYahoo, searchYahoo } from './yahoo.js';
import { loadBinancePerp } from './binance-perp.js';
import { loadFutures } from './futures.js';
import { parseCsv } from './csv.js';
import { searchPresets } from './symbols.js';
import { loadBulk } from './bulk.js';
import { loadFuturesCarver } from './futures-carver.js';
import { searchBulk } from './bulk-store.js';
import { loadMinute, searchMinute } from './minute.js';
import { loadForexM1, searchForexM1 } from './forex-m1.js';
import { loadCboeVx, searchCboeVx } from './cboe-vx.js';

export { SOURCES, POPULAR } from './symbols.js';
export { parseCsv } from './csv.js';
export { loadBinancePerp, listPerpMonths } from './binance-perp.js';
export { loadFutures, FUTURES_ROOTS } from './futures.js';
export { loadPanel } from './panel.js';
export { UNIVERSES, UNIVERSE_LIST, getUniverse } from './universes.js';
export { loadSp500, membersOn } from './sp500.js';
export { loadBulk } from './bulk.js';
export { loadFuturesCarver } from './futures-carver.js';
export { loadMinute } from './minute.js';
export { loadForexM1 } from './forex-m1.js';
export { loadCboeVx } from './cboe-vx.js';

/**
 * Load bars from a source. The returned Bars may carry an extra `warnings: string[]`.
 * @param {{source:'binance'|'coinbase'|'yahoo'|'csv'|'binance-perp'|'futures'|'bulk'|'futures-carver'|'minute'|'forex-m1'|'cboe-vx', symbol?:string, interval?:string, from?:number|null, to?:number|null, adjusted?:boolean,
 *   adjust?:'none'|'difference'|'ratio', funding?:boolean, file?:File|Blob|string, session?:'regular'|'extended', warmupBars?:number, rollDays?:number}} q
 * `adjust` is for sources 'futures' and 'futures-carver' (default 'difference') and 'cboe-vx' (default 'ratio'), `funding` for 'binance-perp' (default true).
 * 'bulk' and 'futures-carver' read the bulk store and exist only on BB (deps.bulk); 'minute' (deps.minute), 'forex-m1'
 * (deps.forexM1) and 'cboe-vx' (deps.vx) read the minute and VX stores, BB only. The minute sources load only [from, to]
 * plus `warmupBars` bars before `from` (`session` for 'minute'), at most 1,000,000 bars.
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, sleep?:Function, now?:()=>number, bulk?:{readText:Function}, minute?:{readText:Function}, forexM1?:{readText:Function}, vx?:{readText:Function}}} [deps]
 *   test hooks (mock fetch, no real waiting); bulk, minute, forexM1, vx = BB's stores
 * @returns {Promise<object>} Bars
 */
export async function loadBars(q, onProgress = () => {}, deps = {}) {
  const { source } = q;
  if (source === 'csv') {
    if (q.file == null) throw new Error('CSV source needs a file');
    onProgress(0, 'Reading CSV');
    const text = typeof q.file === 'string' ? q.file : await q.file.text();
    const name = q.symbol ?? (typeof q.file === 'object' && q.file.name ? q.file.name.replace(/\.[^.]+$/, '') : 'CSV');
    const { bars, warnings } = parseCsv(text, { symbol: name, interval: q.interval, adjusted: q.adjusted });
    onProgress(1, `CSV ${name}: ${bars.t.length.toLocaleString()} bars`);
    bars.warnings = warnings;
    return bars;
  }
  if (!q.symbol) throw new Error('symbol is required');
  if (!q.interval) throw new Error('interval is required');
  if (source === 'binance') return loadBinance(q, onProgress, deps);
  if (source === 'coinbase') return loadCoinbase(q, onProgress, deps);
  if (source === 'yahoo') return loadYahoo(q, onProgress, deps);
  if (source === 'binance-perp') return loadBinancePerp(q, onProgress, deps);
  if (source === 'futures') return loadFutures(q, onProgress, deps);
  if (source === 'bulk') return loadBulk(q, onProgress, deps);
  if (source === 'futures-carver') return loadFuturesCarver(q, onProgress, deps);
  if (source === 'minute') return loadMinute(q, onProgress, deps);
  if (source === 'forex-m1') return loadForexM1(q, onProgress, deps);
  if (source === 'cboe-vx') return loadCboeVx(q, onProgress, deps);
  throw new Error(`unknown source: ${source}`);
}

/**
 * Search presets, the BB stores (BB only: bulk US stocks incl. dead ones, Carver futures, 1-minute US stocks, HistData
 * forex, Cboe VIX futures), Binance symbols and Yahoo (via proxy). A failing provider is skipped, never fatal.
 * @returns {Promise<{symbol:string,name:string,exchange:string,type:string,source:string}[]>}
 */
export async function searchSymbols(q, deps = {}) {
  const s = String(q ?? '').trim();
  if (!s) return [];
  const lo = s.toLowerCase();
  const none = Promise.resolve([]);
  const [bulk, minute, forex, vx, bin, yh] = await Promise.allSettled([
    deps.bulk ? searchBulk(deps.bulk, s) : none,
    deps.minute ? searchMinute(deps.minute, s, 4) : none,
    deps.forexM1 ? searchForexM1(deps.forexM1, s, 4) : none,
    deps.vx ? searchCboeVx(deps.vx, s, 6) : none,
    listBinanceSymbols(deps).then((l) => l.filter((x) => x.symbol.toLowerCase().includes(lo) || x.name.toLowerCase().includes(lo)).sort((a, b) => rank(a, lo) - rank(b, lo)).slice(0, 8)),
    searchYahoo(s, deps),
  ]);
  const seen = new Set();
  const out = [];
  const ok = (r) => (r.status === 'fulfilled' ? r.value : []);
  for (const list of [searchPresets(s), ok(vx), ok(bulk), ok(minute), ok(forex), ok(yh), ok(bin)]) {
    for (const r of list) {
      const k = `${r.source}|${r.symbol}`;
      if (!seen.has(k)) { seen.add(k); out.push(r); }
    }
  }
  return out;
}

const rank = (x, lo) => (x.symbol.toLowerCase() === lo ? 0 : x.symbol.toLowerCase().startsWith(lo) ? 1 : x.symbol.endsWith('USDT') ? 2 : 3);
