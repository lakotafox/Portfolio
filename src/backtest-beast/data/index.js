// Public data API (CONTRACT 8): loadBars, searchSymbols, SOURCES, POPULAR.
import { loadBinance, listBinanceSymbols } from './binance.js';
import { loadCoinbase } from './coinbase.js';
import { loadYahoo, searchYahoo } from './yahoo.js';
import { loadBinancePerp } from './binance-perp.js';
import { loadFutures } from './futures.js';
import { parseCsv } from './csv.js';
import { searchPresets } from './symbols.js';

export { SOURCES, POPULAR } from './symbols.js';
export { parseCsv } from './csv.js';
export { loadBinancePerp, listPerpMonths } from './binance-perp.js';
export { loadFutures, FUTURES_ROOTS } from './futures.js';
export { loadPanel } from './panel.js';
export { UNIVERSES, UNIVERSE_LIST, getUniverse } from './universes.js';
export { loadSp500, membersOn } from './sp500.js';

/**
 * Load bars from a source. The returned Bars may carry an extra `warnings: string[]`.
 * @param {{source:'binance'|'coinbase'|'yahoo'|'csv'|'binance-perp'|'futures', symbol?:string, interval?:string, from?:number|null, to?:number|null, adjusted?:boolean,
 *   adjust?:'none'|'difference'|'ratio', funding?:boolean, file?:File|Blob|string}} q
 * `adjust` is for source 'futures' (default 'difference'), `funding` for 'binance-perp' (default true).
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, sleep?:Function, now?:()=>number}} [deps] test hooks (mock fetch, no real waiting)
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
  throw new Error(`unknown source: ${source}`);
}

/**
 * Search presets, Binance symbols and Yahoo (via proxy). A failing provider is skipped, never fatal.
 * @returns {Promise<{symbol:string,name:string,exchange:string,type:string,source:string}[]>}
 */
export async function searchSymbols(q, deps = {}) {
  const s = String(q ?? '').trim();
  if (!s) return [];
  const lo = s.toLowerCase();
  const [bin, yh] = await Promise.allSettled([
    listBinanceSymbols(deps).then((l) => l.filter((x) => x.symbol.toLowerCase().includes(lo) || x.name.toLowerCase().includes(lo)).sort((a, b) => rank(a, lo) - rank(b, lo)).slice(0, 8)),
    searchYahoo(s, deps),
  ]);
  const seen = new Set();
  const out = [];
  for (const list of [searchPresets(s), yh.status === 'fulfilled' ? yh.value : [], bin.status === 'fulfilled' ? bin.value : []]) {
    for (const r of list) {
      const k = `${r.source}|${r.symbol}`;
      if (!seen.has(k)) { seen.add(k); out.push(r); }
    }
  }
  return out;
}

const rank = (x, lo) => (x.symbol.toLowerCase() === lo ? 0 : x.symbol.toLowerCase().startsWith(lo) ? 1 : x.symbol.endsWith('USDT') ? 2 : 3);
