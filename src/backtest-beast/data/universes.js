// Universe presets (CONTRACT 12). A Universe = { name, members:[{source, symbol, interval}], align, pointInTime? }.
// Extra fields (description, pairs, benchmark) are hints for the UI and presets; loadPanel ignores them.

const yh = (symbol) => ({ source: 'yahoo', symbol, interval: '1d' });
const bn = (symbol) => ({ source: 'binance', symbol, interval: '1d' });

export const SECTOR_ETFS = ['XLB', 'XLC', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLRE', 'XLU', 'XLV', 'XLY'];
export const CRYPTO_MAJORS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK', 'DOT'];
export const GLOBAL_ASSETS = ['SPY', 'EFA', 'EEM', 'AGG', 'TLT', 'GLD', 'DBC', 'VNQ'];
export const PAIRS = [['KO', 'PEP'], ['XOM', 'CVX'], ['GLD', 'GDX'], ['BTCUSDT', 'ETHUSDT']];

/** @type {Record<string, object>} keyed by universe name */
export const UNIVERSES = {
  'S&P 500 point-in-time': {
    name: 'S&P 500 point-in-time',
    description: 'Every company that was in the S&P 500 at the time (fja05680 membership list). Members without price history are reported. Needs BB: about 1,000 symbols.',
    members: [], // expanded by loadPanel from the membership file
    align: 'union', pointInTime: 'sp500', benchmark: 'SPY',
  },
  'US sector ETFs (XLB..XLY)': {
    name: 'US sector ETFs (XLB..XLY)',
    description: 'The eleven SPDR sector funds. XLC starts in 2018 and XLRE in 2015, so early years have fewer names.',
    members: SECTOR_ETFS.map(yh), align: 'union', benchmark: 'SPY',
  },
  'Crypto majors (BTC ETH SOL BNB XRP ADA DOGE AVAX LINK DOT)': {
    name: 'Crypto majors (BTC ETH SOL BNB XRP ADA DOGE AVAX LINK DOT)',
    description: 'Ten large coins quoted in USDT at Binance, daily bars. Listing dates differ, so the union timeline starts with BTC and ETH only.',
    members: CRYPTO_MAJORS.map((c) => bn(`${c}USDT`)), align: 'union', benchmark: 'BTCUSDT',
  },
  'Global asset classes (SPY EFA EEM AGG TLT GLD DBC VNQ)': {
    name: 'Global asset classes (SPY EFA EEM AGG TLT GLD DBC VNQ)',
    description: 'US stocks, developed and emerging markets, bonds, gold, commodities, real estate: the classic tactical-allocation set.',
    members: GLOBAL_ASSETS.map(yh), align: 'union', benchmark: 'SPY',
  },
  'Pairs: KO/PEP, XOM/CVX, GLD/GDX, BTC/ETH': {
    name: 'Pairs: KO/PEP, XOM/CVX, GLD/GDX, BTC/ETH',
    description: 'Four classic spread pairs. Strategies read `pairs` from the universe to know which legs belong together.',
    members: [yh('KO'), yh('PEP'), yh('XOM'), yh('CVX'), yh('GLD'), yh('GDX'), bn('BTCUSDT'), bn('ETHUSDT')],
    align: 'union', pairs: PAIRS,
  },
};

/** The same presets with the short names the task text uses ('Crypto majors', 'Global asset classes', 'Pairs'). */
export const UNIVERSE_LIST = Object.values(UNIVERSES);

/** Find a preset by exact name or by its leading words ('Crypto majors'). Returns a fresh copy so callers can edit it. */
export function getUniverse(name) {
  const key = Object.keys(UNIVERSES).find((k) => k === name) ?? Object.keys(UNIVERSES).find((k) => k.toLowerCase().startsWith(String(name).toLowerCase()));
  if (!key) return null;
  const u = UNIVERSES[key];
  return { ...u, members: u.members.map((m) => ({ ...m })), ...(u.pairs ? { pairs: u.pairs.map((p) => [...p]) } : {}) };
}
