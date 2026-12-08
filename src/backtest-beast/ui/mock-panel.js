// DEV-ONLY synthetic Panel (section 12) for screenshots and offline UI work: `#mock=portfolio` in a dev build.
// Correlated random walks (a common market factor plus per-symbol noise), business days 2015 to now; one member
// stops trading in 2021 (delisted) and, for a point-in-time universe, a few are reported missing (coverage banner).
// Never imported by the production build (App.jsx loads it behind import.meta.env.DEV).

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }

const PROFILE = {
  SPY: [0.09, 0.17, 0.9], QQQ: [0.14, 0.22, 0.95], IWM: [0.06, 0.22, 0.9], EFA: [0.04, 0.17, 0.8], EEM: [0.03, 0.21, 0.75],
  TLT: [0.02, 0.14, -0.3], IEF: [0.015, 0.07, -0.25], GLD: [0.06, 0.15, 0.1], DBC: [0.01, 0.18, 0.4], VNQ: [0.05, 0.21, 0.75],
};

/**
 * @param {{ members:{source:string,symbol:string,interval:string}[], pointInTime?:string }} universe
 * @returns {object} Panel (+ coverage for point-in-time universes)
 */
export function mockPanel(universe) {
  const members = universe?.members?.length ? universe.members : ['SPY', 'QQQ', 'IWM', 'EFA', 'EEM', 'TLT', 'IEF', 'GLD', 'DBC', 'VNQ'].map((symbol) => ({ source: 'yahoo', symbol, interval: '1d' }));
  const symbols = members.map((m) => m.symbol);
  const t = [];
  for (let d = Date.UTC(2015, 0, 2); d < Date.UTC(2026, 11, 5); d += 86_400_000) {
    const wd = new Date(d).getUTCDay();
    if (wd !== 0 && wd !== 6) t.push(d);
  }
  const T = t.length;
  const r = rng(42);
  const market = new Float64Array(T);
  for (let i = 0; i < T; i++) market[i] = gauss(r) * (i > 1300 && i < 1360 ? 3 : 1); // a 2020-style shock
  const o = [], h = [], l = [], c = [], v = [], alive = [];
  const meta = [];
  const delistAt = symbols.length > 4 ? Math.floor(T * 0.55) : -1;
  symbols.forEach((sym, k) => {
    const [mu, vol, beta] = PROFILE[sym] || [0.03 + (k % 5) * 0.02, 0.15 + (k % 4) * 0.04, 0.6];
    const dt = 1 / 252, sd = vol * Math.sqrt(dt);
    const O = new Float64Array(T), H = new Float64Array(T), L = new Float64Array(T), C = new Float64Array(T), V = new Float64Array(T), A = new Uint8Array(T);
    let p = 50 + k * 17;
    const start = k === 3 ? Math.floor(T * 0.2) : 0; // one late listing
    const end = k === symbols.length - 1 && delistAt > 0 ? delistAt : T - 1;
    for (let i = 0; i < T; i++) {
      if (i < start || i > end) { O[i] = H[i] = L[i] = C[i] = V[i] = NaN; continue; }
      const z = beta * market[i] + Math.sqrt(Math.max(0, 1 - beta * beta)) * gauss(r);
      const ret = mu * dt + sd * z;
      const op = p * (1 + gauss(r) * sd * 0.2);
      p *= 1 + ret;
      O[i] = op; C[i] = p; H[i] = Math.max(op, p) * (1 + Math.abs(gauss(r)) * sd * 0.4); L[i] = Math.min(op, p) * (1 - Math.abs(gauss(r)) * sd * 0.4);
      V[i] = 1e6 * (1 + r()); A[i] = 1;
    }
    o.push(O); h.push(H); l.push(L); c.push(C); v.push(V); alive.push(A);
    meta.push({ symbol: sym, name: sym, source: members[k].source, assetClass: 'etf', currency: 'USD', firstTime: t[start], lastTime: t[end], ...(end < T - 1 ? { delisted: true } : {}) });
  });
  const panel = {
    symbols, t: Float64Array.from(t), o, h, l, c, v, alive, member: null, meta,
    warnings: delistAt > 0 ? [`${symbols[symbols.length - 1]}: no bars after ${new Date(t[delistAt]).toISOString().slice(0, 10)} (treated as delisted).`] : [],
    interval: '1d',
  };
  if (universe?.pointInTime) {
    panel.coverage = {
      members: 1012, withPrices: 941, missing: ['LEHMQ', 'TWTR', 'ATVI', 'SIVB', 'XLNX', 'CERN', 'BBBY', 'FRC'],
      biasNote: '71 of 1,012 historical members have no price source (delisted, no Tiingo key on BB). Results are biased upward.',
    };
  }
  return panel;
}
