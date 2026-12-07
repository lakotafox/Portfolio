// Shared number and date formatting for every Backtest Beast view (tabular figures are set in CSS).
const nf = (d) => new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const cache = {};
const fmtN = (d) => (cache[d] ??= nf(d));

export const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
export const num = (x, d = 2) => (isNum(x) ? fmtN(d).format(x) : x === Infinity ? '∞' : '—');
export const pct = (x, d = 2, sign = false) => (isNum(x) ? (sign && x > 0 ? '+' : '') + fmtN(d).format(x * 100) + '%' : '—');
export const money = (x, cur = 'USD', d = 2) => (isNum(x) ? new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: d }).format(x) : '—');
export const compact = (x) => (isNum(x) ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(x) : '—');
export const price = (x) => (!isNum(x) ? '—' : Math.abs(x) >= 1000 ? num(x, 2) : Math.abs(x) >= 1 ? num(x, 4).replace(/0{1,2}$/, '') : num(x, 6));
export const date = (ms) => (isNum(ms) ? new Date(ms).toISOString().slice(0, 10) : '—');
export const dateTime = (ms) => (isNum(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—');
export const tone = (x) => (!isNum(x) || x === 0 ? 'neutral' : x > 0 ? 'up' : 'down');
