export const NSE_UNIVERSE = [
  "RELIANCE.NS",
  "TCS.NS",
  "INFY.NS",
  "HDFCBANK.NS",
  "ICICIBANK.NS",
  "SBIN.NS",
  "AXISBANK.NS",
] as const;

export interface MarketQuote {
  symbol: string;
  currentPrice: number;
  closes: number[];
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function getIstClock(now = new Date()) {
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  const istDate = new Date(istMs);
  const hours = istDate.getUTCHours();
  const minutes = istDate.getUTCMinutes();
  const minutesOfDay = hours * 60 + minutes;
  const snapshotDate = istDate.toISOString().slice(0, 10);
  const formattedTime = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")} IST`;

  return {
    hours,
    minutes,
    minutesOfDay,
    snapshotDate,
    formattedTime,
    isAfter315PM: minutesOfDay > 15 * 60 + 15,
    isEntryWindow: minutesOfDay >= 9 * 60 + 30 && minutesOfDay <= 14 * 60 + 45,
  };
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

  const rawCloses: unknown[] = result.indicators?.quote?.[0]?.close ?? [];
  const closes = rawCloses.filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v)
  );

  const metaPrice = result.meta?.regularMarketPrice;
  const currentPrice =
    typeof metaPrice === "number" && Number.isFinite(metaPrice)
      ? metaPrice
      : closes[closes.length - 1];

  if (typeof currentPrice !== "number" || !Number.isFinite(currentPrice)) {
    throw new Error(`No valid price available for ${symbol}`);
  }

  return {
    symbol,
    currentPrice,
    closes,
  };
}
