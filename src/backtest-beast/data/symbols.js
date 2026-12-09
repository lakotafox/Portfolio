// Static source descriptions and preset symbols. Pure data plus tiny helpers, no network.

/** Intervals and history limits per source (used by the UI to enable/disable choices). */
export const SOURCES = {
  binance: {
    label: 'Binance (spot)',
    intervals: ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'],
    history: 'Full history since listing, via data-api.binance.vision. Capped at 1,000,000 bars (newest kept).',
    assetClasses: ['crypto'], example: 'BTCUSDT',
  },
  coinbase: {
    label: 'Coinbase (spot)',
    intervals: ['1m', '5m', '15m', '1h', '6h', '1d'],
    history: 'Full history since listing, 300 candles per request. Capped at 1,000,000 bars (newest kept).',
    assetClasses: ['crypto'], example: 'BTC-USD',
  },
  yahoo: {
    label: 'Yahoo Finance',
    intervals: ['1m', '2m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'],
    history: 'Daily and longer: full history. Intraday limits: 1m 7 days, 2m-30m 60 days, 1h 730 days.',
    intradayLimitDays: { '1m': 7, '2m': 60, '5m': 60, '15m': 60, '30m': 60, '1h': 730 },
    assetClasses: ['equity', 'etf', 'index', 'fx', 'future', 'crypto'], example: 'SPY',
  },
  'binance-perp': {
    label: 'Binance perpetual (USD-M)',
    intervals: ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'],
    history: 'Perpetual futures from the public archive data.binance.vision (BTC and ETH from 2019-09/2020-01, others from their listing), with funding rates every 8 hours. Funding for the newest days comes from Deribit (BTC, ETH). Capped at 1,000,000 bars (newest kept).',
    assetClasses: ['crypto'], example: 'BTCUSDT', funding: true,
  },
  futures: {
    label: 'Futures (roll-adjusted)',
    intervals: ['1d', '1h', '30m', '15m', '5m', '1w', '1M'],
    history: 'ES NQ CL GC SI NG ZN ZB ZC 6E. Daily bars are roll-adjusted (difference or ratio) for the recent past from live contract months; older history is the unadjusted front month and is labelled so. Other intervals are unadjusted.',
    adjustModes: ['difference', 'ratio', 'none'],
    assetClasses: ['future'], example: 'ES',
  },
  bulk: {
    label: 'US stocks incl. delisted (BB)', bbOnly: true,
    intervals: ['1d'],
    history: 'BB only. Every S&P 500 member since 1968 (dead ones too: LEH, ENE, TWTR, SIVB ...) plus all US stocks 2011-2026 incl. delisted (unadjusted), continued with Yahoo for live tickers.',
    assetClasses: ['equity'], example: 'LEH',
  },
  'futures-carver': {
    label: 'Futures 1982+ (Carver, BB)', bbOnly: true,
    intervals: ['1d'],
    history: 'BB only. Rob Carver\'s back-adjusted continuous futures (252 instruments, 1982 to 2024-03, close only), continued with Yahoo XX=F after that (splice gap stated).',
    adjustModes: ['difference', 'none'],
    assetClasses: ['future'], example: 'SP500',
  },
  minute: {
    label: 'US stocks 1-minute 1992+ (BB)', bbOnly: true, rangeLoad: true, sessions: true,
    intervals: ['1m', '5m', '15m', '30m', '1h', '1d'],
    history: 'BB only. US stocks and ETFs in 1-minute bars, 1992-01 to 2026-01, dead companies too (LEH, ENE, TWTR, SIVB, BBBY); 5m-1h aggregated on BB from the 1-minute bars, 1d from the regular session. Only the From-To window is loaded (plus 2,000 warm-up bars), at most 1,000,000 bars: empty From = the newest 1,000,000 bars. Split-adjusted where Yahoo or the S&P 500 set confirms a split, never dividend-adjusted.',
    assetClasses: ['equity', 'etf'], example: 'AAPL',
  },
  'forex-m1': {
    label: 'Forex 1-minute 2000+ (HistData, BB)', bbOnly: true, rangeLoad: true,
    intervals: ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'],
    history: 'BB only. HistData.com 1-minute bars for 66 FX pairs, gold, silver, oil and index CFDs, 2000 to 2026-11, in UTC (HistData\'s clock corrected for summer time); 4h, 1d and 1w aligned to 17:00 New York (a day runs 17:00 to 17:00, a week Sunday 17:00 to Friday 17:00, no weekend bars). Only the From-To window is loaded (plus 2,000 warm-up bars), at most 1,000,000 bars: empty From = the newest 1,000,000 bars.',
    assetClasses: ['fx'], example: 'EURUSD',
  },
  'cboe-vx': {
    label: 'VIX futures 2013+ (Cboe, BB)', bbOnly: true,
    intervals: ['1d'],
    history: 'BB only. Cboe VIX futures daily settlements 2013 to today: VX = continuous front month (rolled at the close the day before expiry), VX2 = second month, or one contract (VXF24, VX-2024-01-10 for weeklies). Roll adjustment applies to VX and VX2.',
    adjustModes: ['ratio', 'difference', 'none'], adjustDefault: 'ratio',
    assetClasses: ['future'], example: 'VX',
  },
  csv: {
    label: 'CSV file',
    intervals: [], // inferred from the data
    history: 'Any file with date/time and OHLC columns; separators , ; or tab.',
    assetClasses: ['other'], example: 'prices.csv',
  },
};

const y = (symbol, name) => ({ symbol, name, source: 'yahoo' });
const b = (symbol, name) => ({ symbol, name, source: 'binance' });

/** Preset symbols per asset class: { symbol, name, source }. */
export const POPULAR = {
  crypto: [
    b('BTCUSDT', 'Bitcoin'), b('ETHUSDT', 'Ethereum'), b('BNBUSDT', 'BNB'), b('SOLUSDT', 'Solana'),
    b('XRPUSDT', 'XRP'), b('ADAUSDT', 'Cardano'), b('DOGEUSDT', 'Dogecoin'), b('AVAXUSDT', 'Avalanche'),
    b('LINKUSDT', 'Chainlink'), b('LTCUSDT', 'Litecoin'), b('DOTUSDT', 'Polkadot'), b('TRXUSDT', 'TRON'),
  ],
  stocks: [
    y('SPY', 'SPDR S&P 500 ETF'), y('QQQ', 'Invesco QQQ (Nasdaq 100)'), y('IWM', 'iShares Russell 2000 ETF'),
    y('DIA', 'SPDR Dow Jones ETF'), y('TLT', 'iShares 20+ Year Treasury ETF'), y('GLD', 'SPDR Gold Shares'),
    y('AAPL', 'Apple'), y('MSFT', 'Microsoft'), y('NVDA', 'NVIDIA'), y('AMZN', 'Amazon'),
    y('GOOGL', 'Alphabet'), y('META', 'Meta Platforms'), y('TSLA', 'Tesla'), y('JPM', 'JPMorgan Chase'), y('XOM', 'Exxon Mobil'),
  ],
  indices: [
    y('^GSPC', 'S&P 500'), y('^IXIC', 'Nasdaq Composite'), y('^DJI', 'Dow Jones Industrial'),
    y('^RUT', 'Russell 2000'), y('^VIX', 'CBOE Volatility Index'), y('^FTSE', 'FTSE 100'),
  ],
  fx: [
    y('EURUSD=X', 'EUR/USD'), y('GBPUSD=X', 'GBP/USD'), y('USDJPY=X', 'USD/JPY'),
    y('AUDUSD=X', 'AUD/USD'), y('USDCAD=X', 'USD/CAD'), y('USDCHF=X', 'USD/CHF'),
  ],
  futures: [
    y('ES=F', 'E-mini S&P 500'), y('NQ=F', 'E-mini Nasdaq 100'), y('GC=F', 'Gold'),
    y('CL=F', 'Crude Oil WTI'), y('ZN=F', '10-Year T-Note'), y('SI=F', 'Silver'),
  ],
};

/** Class used for Bars.assetClass when the source did not say (symbol shape heuristics). */
export function guessAssetClass(symbol, source) {
  if (source === 'binance' || source === 'coinbase') return 'crypto';
  if (/^\^/.test(symbol)) return 'index';
  if (/=X$/.test(symbol)) return 'fx';
  if (/=F$/.test(symbol)) return 'future';
  if (/-(USD|USDT|EUR)$/.test(symbol)) return 'crypto';
  return source === 'yahoo' ? 'equity' : 'other';
}

/** Case-insensitive match of the presets on symbol or name. */
export function searchPresets(q, limit = 12) {
  const s = String(q ?? '').trim().toLowerCase();
  if (!s) return [];
  const all = Object.values(POPULAR).flat();
  const score = (p) => {
    const sym = p.symbol.toLowerCase(), name = p.name.toLowerCase();
    if (sym === s) return 0;
    if (sym.startsWith(s)) return 1;
    if (name.startsWith(s)) return 2;
    if (sym.includes(s) || name.includes(s)) return 3;
    return 9;
  };
  return all.map((p) => [score(p), p]).filter(([sc]) => sc < 9).sort((a, c) => a[0] - c[0]).slice(0, limit)
    .map(([, p]) => ({ ...p, exchange: p.source === 'binance' ? 'Binance' : 'Yahoo', type: 'preset' }));
}
