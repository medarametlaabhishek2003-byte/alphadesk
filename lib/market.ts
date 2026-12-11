export const WATCHLIST = [
  "TRENT.NS",
  "DIXON.NS",
  "PERSISTENT.NS",
  "POLYCAB.NS",
  "BEL.NS",
  "HAL.NS",
  "RVNL.NS",
  "IRCTC.NS",
  "BAJFINANCE.NS",
  "ETERNAL.NS",
  "ADANIENT.NS",
  "M&M.NS",
  "JSWSTEEL.NS",
  "SUNPHARMA.NS",
  "LT.NS",
  "TITAN.NS",
  "HDFCBANK.NS",
  "TCS.NS",
  "INFY.NS",
  "ICICIBANK.NS",
  "AXISBANK.NS",
  "SBIN.NS",
  "COALINDIA.NS",
  "TECHM.NS",
  "HCLTECH.NS",
  "ADANIPORTS.NS",
  "TATASTEEL.NS",
] as const;

export const NSE_UNIVERSE = WATCHLIST;

export const SECTOR_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["HDFCBANK.NS", "ICICIBANK.NS"],
  ["TCS.NS", "INFY.NS"],
  ["AXISBANK.NS", "SBIN.NS"],
  ["HCLTECH.NS", "TECHM.NS"],
] as const;

export const BENCHMARK_SYMBOLS = ["^NSEI", "^NSEBANK", "^CNXIT"] as const;

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketQuote {
  symbol: string;
  currentPrice: number;
  previousClose: number | null;
  dayChangePct: number | null;
  closes: number[];
  candles: Candle[];
}

export interface MocDriftEvaluation {
  matched: boolean;
  closeStrength: number | null;
  volumeRatio: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  close: number | null;
  score: number;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toIstParts(dateOrTimestampSec: Date | number) {
  const utcMs =
    typeof dateOrTimestampSec === "number"
      ? dateOrTimestampSec * 1000
      : dateOrTimestampSec.getTime();
  const istMs = utcMs + 5.5 * 60 * 60 * 1000;
  const istDate = new Date(istMs);
  const hours = istDate.getUTCHours();
  const minutes = istDate.getUTCMinutes();
  const minutesOfDay = hours * 60 + minutes;
  const snapshotDate = istDate.toISOString().slice(0, 10);

  return {
    hours,
    minutes,
    minutesOfDay,
    snapshotDate,
  };
}

export function getIstSnapshotDate(dateOrIso: Date | string): string {
  const date = typeof dateOrIso === "string" ? new Date(dateOrIso) : dateOrIso;
  return toIstParts(date).snapshotDate;
}

export function getIstClock(now = new Date()) {
  const { hours, minutes, minutesOfDay, snapshotDate } = toIstParts(now);
  const formattedTime = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")} IST`;

  return {
    hours,
    minutes,
    minutesOfDay,
    snapshotDate,
    formattedTime,
    isAfter310PM: minutesOfDay >= 15 * 60 + 10,
    isAfter315PM: minutesOfDay >= 15 * 60 + 15,
    isEntryWindow: minutesOfDay >= 9 * 60 + 30 && minutesOfDay <= 14 * 60 + 45,
    isPairsWindow: minutesOfDay >= 9 * 60 + 45 && minutesOfDay <= 14 * 60 + 30,
    isMocWindow: minutesOfDay >= 15 * 60 + 10 && minutesOfDay <= 15 * 60 + 20,
    isMocExitWindow: minutesOfDay >= 9 * 60 + 15 && minutesOfDay <= 9 * 60 + 29,
  };
}

export function getTodayCandles(
  candles: Candle[],
  snapshotDate = getIstClock().snapshotDate
): Candle[] {
  const marketOpenMinutes = 9 * 60 + 15;
  const marketCloseMinutes = 15 * 60 + 30;

  return candles.filter((candle) => {
    const ist = toIstParts(candle.timestamp);
    return (
      ist.snapshotDate === snapshotDate &&
      ist.minutesOfDay >= marketOpenMinutes &&
      ist.minutesOfDay <= marketCloseMinutes
    );
  });
}

export function calculateEMA(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((sum, v) => sum + v, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

export function calculateRSI(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff >= 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function calculateATR(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null;

  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prevClose),
      Math.abs(curr.low - prevClose)
    );
    trueRanges.push(tr);
  }

  let atr =
    trueRanges.slice(0, period).reduce((sum, tr) => sum + tr, 0) / period;
  for (let i = period; i < trueRanges.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
  }
  return atr;
}

export function calculateAverageVolume(
  candlesOrVolumes: Array<Candle | number>,
  period = 20
): number | null {
  if (candlesOrVolumes.length < period) return null;
  const slice = candlesOrVolumes.slice(-period);
  const sum = slice.reduce<number>(
    (acc, item) => acc + (typeof item === "number" ? item : item.volume),
    0
  );
  return sum / period;
}

export function calculateIntradayVWAP(
  candles: Candle[],
  snapshotDate = getIstClock().snapshotDate
): number | null {
  const todayCandles = getTodayCandles(candles, snapshotDate);

  let pvSum = 0;
  let volSum = 0;

  for (const candle of todayCandles) {
    if (candle.volume > 0) {
      const typicalPrice = (candle.high + candle.low + candle.close) / 3;
      pvSum += typicalPrice * candle.volume;
      volSum += candle.volume;
    }
  }

  if (volSum <= 0) return null;
  return pvSum / volSum;
}

export function calculateOpeningRangeHigh(
  candles: Candle[],
  snapshotDate = getIstClock().snapshotDate
): number | null {
  const openStartMinutes = 9 * 60 + 15;
  const openEndMinutes = 9 * 60 + 30;

  const todayCandles = candles.filter(
    (c) => toIstParts(c.timestamp).snapshotDate === snapshotDate
  );
  if (todayCandles.length === 0) return null;

  const exactOpeningCandle = todayCandles.find(
    (c) => toIstParts(c.timestamp).minutesOfDay === openStartMinutes
  );
  if (exactOpeningCandle) return exactOpeningCandle.high;

  const fallbackOpeningCandle = todayCandles.find((c) => {
    const mins = toIstParts(c.timestamp).minutesOfDay;
    return mins >= openStartMinutes && mins < openEndMinutes;
  });
  return fallbackOpeningCandle ? fallbackOpeningCandle.high : null;
}

export function calculatePairZScore(
  candlesA: Candle[],
  candlesB: Candle[],
  lookback = 20
): number | null {
  if (lookback < 2 || candlesA.length < lookback || candlesB.length < lookback) {
    return null;
  }

  const mapB = new Map<number, number>();
  for (const candle of candlesB) {
    if (candle.close > 0) {
      mapB.set(candle.timestamp, candle.close);
    }
  }

  const spreads: number[] = [];
  for (const candleA of candlesA) {
    if (candleA.close <= 0) continue;
    const closeB = mapB.get(candleA.timestamp);
    if (typeof closeB === "number" && closeB > 0) {
      spreads.push(Math.log(candleA.close / closeB));
    }
  }

  if (spreads.length < lookback) return null;

  const window = spreads.slice(-lookback);
  const mean = window.reduce((sum, val) => sum + val, 0) / window.length;
  const variance =
    window.reduce((sum, val) => sum + (val - mean) ** 2, 0) / window.length;
  const stdDev = Math.sqrt(variance);

  if (!Number.isFinite(stdDev) || stdDev === 0) return null;

  const currentSpread = window[window.length - 1];
  return (currentSpread - mean) / stdDev;
}

export function evaluateMocDriftSignal(
  todayCandles: Candle[],
  avgVol20: number | null,
  dayChangePct?: number | null
): MocDriftEvaluation {
  if (
    todayCandles.length === 0 ||
    avgVol20 === null ||
    !Number.isFinite(avgVol20) ||
    avgVol20 <= 0
  ) {
    return {
      matched: false,
      closeStrength: null,
      volumeRatio: null,
      dayHigh: null,
      dayLow: null,
      close: null,
      score: 0,
    };
  }

  let dayHigh = -Infinity;
  let dayLow = Infinity;
  for (const candle of todayCandles) {
    if (candle.high > dayHigh) dayHigh = candle.high;
    if (candle.low < dayLow) dayLow = candle.low;
  }

  const lastIdx = todayCandles.length - 1;
  const latestCandle = todayCandles[lastIdx];
  const volumeCandle =
    lastIdx >= 1 &&
    latestCandle.volume === 0 &&
    todayCandles[lastIdx - 1].volume > 0
      ? todayCandles[lastIdx - 1]
      : latestCandle;

  const close = latestCandle.close;
  const range = dayHigh - dayLow;
  const volumeRatio = volumeCandle.volume / avgVol20;

  if (!Number.isFinite(range) || range <= 0) {
    return {
      matched: false,
      closeStrength: null,
      volumeRatio,
      dayHigh,
      dayLow,
      close,
      score: 0,
    };
  }

  const closeStrength = (close - dayLow) / range;
  const dayChangeOk =
    dayChangePct === undefined
      ? true
      : dayChangePct !== null && Number.isFinite(dayChangePct) && dayChangePct >= 0.4;
  const matched =
    dayChangeOk && closeStrength >= 0.7 && volumeRatio >= 1.1;

  return {
    matched,
    closeStrength,
    volumeRatio,
    dayHigh,
    dayLow,
    close,
    score: matched ? closeStrength * volumeRatio : 0,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export async function fetchYahoo15mCandles(symbol: string): Promise<MarketQuote> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?interval=15m&range=5d`;

  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
    },
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error(`Yahoo Finance HTTP ${response.status} for ${symbol}`);
  }

  const payload = await response.json();
  const result = payload?.chart?.result?.[0];
  if (!result) {
    const errMsg = payload?.chart?.error?.description ?? "Empty chart result";
    throw new Error(`Yahoo Finance error for ${symbol}: ${errMsg}`);
  }

  const rawTimestamps: unknown[] = result.timestamp ?? [];
  const quoteIndicator = result.indicators?.quote?.[0] ?? {};
  const rawOpens: unknown[] = quoteIndicator.open ?? [];
  const rawHighs: unknown[] = quoteIndicator.high ?? [];
  const rawLows: unknown[] = quoteIndicator.low ?? [];
  const rawCloses: unknown[] = quoteIndicator.close ?? [];
  const rawVolumes: unknown[] = quoteIndicator.volume ?? [];

  const candles: Candle[] = [];
  for (let i = 0; i < rawTimestamps.length; i++) {
    const timestamp = rawTimestamps[i];
    const high = rawHighs[i];
    const low = rawLows[i];
    const close = rawCloses[i];
    if (
      !isFiniteNumber(timestamp) ||
      !isFiniteNumber(high) ||
      !isFiniteNumber(low) ||
      !isFiniteNumber(close)
    ) {
      continue;
    }

    const rawOpen = rawOpens[i];
    const rawVolume = rawVolumes[i];
    const open = isFiniteNumber(rawOpen) ? rawOpen : close;
    const volume = isFiniteNumber(rawVolume) && rawVolume >= 0 ? rawVolume : 0;

    candles.push({
      timestamp,
      open,
      high,
      low,
      close,
      volume,
    });
  }

  const closes = candles.map((c) => c.close);
  const metaPrice = result.meta?.regularMarketPrice;
  const currentPrice = isFiniteNumber(metaPrice)
    ? metaPrice
    : closes[closes.length - 1];

  if (!isFiniteNumber(currentPrice)) {
    throw new Error(`No valid price available for ${symbol}`);
  }

  const todayIstDate = getIstClock().snapshotDate;
  let lastPrevDayClose: number | null = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    if (toIstParts(candles[i].timestamp).snapshotDate < todayIstDate) {
      lastPrevDayClose = candles[i].close;
      break;
    }
  }

  const metaPrevClose = isFiniteNumber(result.meta?.previousClose)
    ? result.meta.previousClose
    : isFiniteNumber(result.meta?.regularMarketPreviousClose)
      ? result.meta.regularMarketPreviousClose
      : null;

  const previousClose =
    metaPrevClose && metaPrevClose > 0 ? metaPrevClose : lastPrevDayClose;

  const dayChangePct =
    previousClose && previousClose > 0
      ? ((currentPrice - previousClose) / previousClose) * 100
      : null;

  return {
    symbol,
    currentPrice,
    previousClose,
    dayChangePct,
    closes,
    candles,
  };
}

export async function fetchYahoo15mCandlesInBatches(
  symbols: readonly string[],
  batchSize = 7,
  delayMs = 250
): Promise<{
  quotesMap: Map<string, MarketQuote>;
  fetchErrors: Array<{ symbol: string; error: string }>;
}> {
  const uniqueSymbols = Array.from(new Set(symbols));
  const quotesMap = new Map<string, MarketQuote>();
  const fetchErrors: Array<{ symbol: string; error: string }> = [];

  for (let i = 0; i < uniqueSymbols.length; i += batchSize) {
    const batch = uniqueSymbols.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map((symbol) => fetchYahoo15mCandles(symbol))
    );

    results.forEach((result, idx) => {
      const symbol = batch[idx];
      if (result.status === "fulfilled") {
        quotesMap.set(symbol, result.value);
      } else {
        fetchErrors.push({
          symbol,
          error:
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
        });
      }
    });

    if (i + batchSize < uniqueSymbols.length && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return { quotesMap, fetchErrors };
}
