import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase-server";
import {
  BENCHMARK_SYMBOLS,
  SECTOR_PAIRS,
  WATCHLIST,
  calculateATR,
  calculateAverageVolume,
  calculateEMA,
  calculateIntradayVWAP,
  calculateOpeningRangeHigh,
  calculatePairZScore,
  calculateRSI,
  evaluateMocDriftSignal,
  fetchYahoo15mCandlesInBatches,
  getIstClock,
  getIstSnapshotDate,
  getTodayCandles,
  round2,
  type MarketQuote,
} from "@/lib/market";
import type { BotConfig, PaperTrade, StrategyType } from "@/lib/types";

const DEFAULT_INITIAL_CAPITAL = 100000;
const MAX_OPEN_POSITIONS = 5;
const MAX_MOMENTUM_POSITIONS = 3;
const MIN_STOCK_PRICE = 150;
const MAX_STOCK_PRICE = 12000;
const BATCH_SIZE = 7;
const BATCH_DELAY_MS = 250;

const INTRADAY_FEE_RATE = 0.0006;
const MOC_FEE_RATE = 0.0025;

const BANK_SECTOR_SYMBOLS = new Set([
  "HDFCBANK",
  "ICICIBANK",
  "AXISBANK",
  "SBIN",
]);
const IT_SECTOR_SYMBOLS = new Set([
  "INFY",
  "TCS",
  "TECHM",
  "HCLTECH",
  "PERSISTENT",
]);

function calculateSideFee(
  positionValue: number,
  feeRate = INTRADAY_FEE_RATE
): number {
  return round2(Math.max(7.5, positionValue * (feeRate / 2)));
}

function isShortSide(side: string): boolean {
  return side === "SHORT" || side === "SELL";
}

function sizeOrder(params: {
  currentPrice: number;
  stopLoss: number;
  riskAmount: number;
  maxCapitalPerTrade: number;
  availableCash: number;
  feeRate: number;
}): {
  qty: number;
  requiredCapital: number;
  entryFee: number;
  totalCashOutlay: number;
} {
  const {
    currentPrice,
    stopLoss,
    riskAmount,
    maxCapitalPerTrade,
    availableCash,
    feeRate,
  } = params;
  const riskPerShare = Math.abs(currentPrice - stopLoss);
  if (riskPerShare <= 0 || currentPrice <= 0) {
    return { qty: 0, requiredCapital: 0, entryFee: 0, totalCashOutlay: 0 };
  }

  const riskQty = Math.floor(riskAmount / riskPerShare);
  const maxAllocQty = Math.floor(maxCapitalPerTrade / currentPrice);
  const maxAffordableQty = Math.floor(
    availableCash / (currentPrice * (1 + feeRate / 2))
  );
  let qty = Math.min(riskQty, maxAllocQty, maxAffordableQty);

  while (qty > 0) {
    const requiredCapital = round2(qty * currentPrice);
    const entryFee = calculateSideFee(requiredCapital, feeRate);
    const totalCashOutlay = round2(requiredCapital + entryFee);
    if (totalCashOutlay <= availableCash) {
      return { qty, requiredCapital, entryFee, totalCashOutlay };
    }
    qty -= 1;
  }

  return { qty: 0, requiredCapital: 0, entryFee: 0, totalCashOutlay: 0 };
}

function authorizeRequest(request: NextRequest): {
  authorized: boolean;
  trigger: "cron" | "manual" | null;
} {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = request.headers.get("authorization");

  if (authHeader !== null) {
    if (cronSecret && authHeader === `Bearer ${cronSecret}`) {
      return { authorized: true, trigger: "cron" };
    }
    return { authorized: false, trigger: null };
  }

  const isManualHeader = request.headers.get("x-manual-trigger") === "true";
  const isSameOriginPost =
    request.method === "POST" &&
    request.headers.get("sec-fetch-site") === "same-origin";

  if (isManualHeader || isSameOriginPost) {
    return { authorized: true, trigger: "manual" };
  }

  return { authorized: false, trigger: null };
}

function getSignalCandleVolumeStats(quote: MarketQuote): {
  currentVolume: number | null;
  avgVolume20: number | null;
  volumeRatio: number | null;
} {
  const candles = quote.candles;
  if (candles.length === 0) {
    return { currentVolume: null, avgVolume20: null, volumeRatio: null };
  }

  const lastIdx = candles.length - 1;
  const signalIdx =
    lastIdx >= 1 &&
    candles[lastIdx].volume === 0 &&
    candles[lastIdx - 1].volume > 0
      ? lastIdx - 1
      : lastIdx;

  const currentVolume = candles[signalIdx].volume;
  const avgVolume20 =
    signalIdx >= 20
      ? calculateAverageVolume(candles.slice(0, signalIdx), 20)
      : null;
  const volumeRatio =
    avgVolume20 !== null && avgVolume20 > 0
      ? currentVolume / avgVolume20
      : null;

  return { currentVolume, avgVolume20, volumeRatio };
}

function getLivePairZScoreForTrade(
  trade: PaperTrade,
  quotesMap: Map<string, MarketQuote>
): { zScore: number | null; isSymA: boolean | null } {
  if (!trade.pair_symbol) {
    return { zScore: null, isSymA: null };
  }

  const matchedPair = SECTOR_PAIRS.find(
    ([symA, symB]) =>
      (symA === trade.symbol && symB === trade.pair_symbol) ||
      (symB === trade.symbol && symA === trade.pair_symbol)
  );

  if (matchedPair) {
    const [symA, symB] = matchedPair;
    const quoteA = quotesMap.get(symA);
    const quoteB = quotesMap.get(symB);
    if (!quoteA || !quoteB) {
      return { zScore: null, isSymA: trade.symbol === symA };
    }
    return {
      zScore: calculatePairZScore(quoteA.candles, quoteB.candles, 20),
      isSymA: trade.symbol === symA,
    };
  }

  const quoteSelf = quotesMap.get(trade.symbol);
  const quotePair = quotesMap.get(trade.pair_symbol);
  if (!quoteSelf || !quotePair || trade.entry_zscore == null) {
    return { zScore: null, isSymA: null };
  }

  const isSymA = Number(trade.entry_zscore) <= 0;
  const zScore = isSymA
    ? calculatePairZScore(quoteSelf.candles, quotePair.candles, 20)
    : calculatePairZScore(quotePair.candles, quoteSelf.candles, 20);

  return { zScore, isSymA };
}

async function closeTrade(params: {
  supabase: ReturnType<typeof createSupabaseAdminClient>;
  trade: PaperTrade;
  currentPrice: number;
  exitReason: string;
  nowIso: string;
}): Promise<
  | {
      ok: true;
      exitPrice: number;
      fee: number;
      exitFee: number;
      pnl: number;
      cashProceeds: number;
    }
  | { ok: false; error: string }
> {
  const { supabase, trade, currentPrice, exitReason, nowIso } = params;
  const entryPrice = Number(trade.entry_price);
  const qty = Number(trade.qty);
  const exitPrice = round2(currentPrice);
  const rawFeeRate = Number(trade.fee_rate ?? INTRADAY_FEE_RATE);
  const feeRate =
    Number.isFinite(rawFeeRate) && rawFeeRate > 0
      ? rawFeeRate
      : INTRADAY_FEE_RATE;

  const entryValue = entryPrice * qty;
  const rawExitValue = exitPrice * qty;
  const entryFee = calculateSideFee(entryValue, feeRate);
  const exitFee = calculateSideFee(rawExitValue, feeRate);
  const totalFee = round2(entryFee + exitFee);

  const short = isShortSide(trade.side);
  const grossPnl = short
    ? entryValue - rawExitValue
    : rawExitValue - entryValue;
  const pnl = round2(grossPnl - totalFee);
  const exitValue = short ? 2 * entryValue - rawExitValue : rawExitValue;
  const cashProceeds = round2(exitValue - exitFee);

  const updatedReason = trade.signal_reason
    ? `${trade.signal_reason} | Exit: ${exitReason}`
    : `Exit: ${exitReason}`;

  const { error: closeError } = await supabase
    .from("paper_trades")
    .update({
      exit_price: exitPrice,
      pnl,
      status: "CLOSED",
      closed_at: nowIso,
      signal_reason: updatedReason,
    })
    .eq("id", trade.id);

  if (closeError) {
    return {
      ok: false,
      error: `Failed to close trade ${trade.id}: ${closeError.message}`,
    };
  }

  return {
    ok: true,
    exitPrice,
    fee: totalFee,
    exitFee,
    pnl,
    cashProceeds,
  };
}

async function handleRunBot(request: NextRequest) {
  const auth = authorizeRequest(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const supabase = createSupabaseAdminClient();
    const ist = getIstClock();
    const nowIso = new Date().toISOString();

    const { data: configRow, error: configError } = await supabase
      .from("bot_config")
      .select("*")
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (configError) {
      return NextResponse.json(
        { error: `Failed to fetch bot_config: ${configError.message}` },
        { status: 500 }
      );
    }

    if (!configRow) {
      return NextResponse.json(
        { error: "bot_config table has no configuration row" },
        { status: 404 }
      );
    }

    const config = configRow as BotConfig;

    if (!config.is_active) {
      return NextResponse.json({
        ok: true,
        status: "skipped",
        reason: "Bot is inactive (is_active is false)",
        trigger: auth.trigger,
        istTime: ist.formattedTime,
      });
    }

    const { data: openTradesData, error: openTradesError } = await supabase
      .from("paper_trades")
      .select("*")
      .eq("status", "OPEN")
      .order("opened_at", { ascending: true });

    if (openTradesError) {
      return NextResponse.json(
        { error: `Failed to fetch open trades: ${openTradesError.message}` },
        { status: 500 }
      );
    }

    const openTrades = (openTradesData ?? []) as PaperTrade[];
    const symbolsToFetch = Array.from(
      new Set<string>([
        ...BENCHMARK_SYMBOLS,
        ...WATCHLIST,
        ...SECTOR_PAIRS.flat(),
        ...openTrades.map((trade) => trade.symbol),
        ...openTrades
          .map((trade) => trade.pair_symbol)
          .filter((sym): sym is string => Boolean(sym)),
      ])
    );

    const { quotesMap, fetchErrors } = await fetchYahoo15mCandlesInBatches(
      symbolsToFetch,
      BATCH_SIZE,
      BATCH_DELAY_MS
    );

    const rawInitialCapital = Number(config.initial_capital);
    const initialCapital =
      Number.isFinite(rawInitialCapital) && rawInitialCapital > 0
        ? rawInitialCapital
        : DEFAULT_INITIAL_CAPITAL;

    const rawAvailableCash = Number(config.available_cash);
    let availableCash = Number.isFinite(rawAvailableCash)
      ? rawAvailableCash
      : initialCapital;

    const rawRiskPct = Number(config.risk_per_trade_pct);
    const riskPerTradePct =
      Number.isFinite(rawRiskPct) && rawRiskPct > 0 ? rawRiskPct : 1;

    const maxIntradayCapitalPerTrade = initialCapital / MAX_OPEN_POSITIONS;
    const maxMocCapitalPerTrade = initialCapital / 3;
    const riskAmount = initialCapital * (riskPerTradePct / 100);

    const closedTrades: Array<{
      id: string;
      symbol: string;
      strategy: string;
      side: string;
      exit_price: number;
      fee: number;
      pnl: number;
      reason: string;
    }> = [];
    const trailedTrades: Array<{
      id: string;
      symbol: string;
      strategy: string;
      stop_loss: number;
    }> = [];
    const remainingOpenTrades: PaperTrade[] = [];
    let cashChanged = false;

    for (const trade of openTrades) {
      const quote = quotesMap.get(trade.symbol);
      if (!quote) {
        remainingOpenTrades.push(trade);
        continue;
      }

      const currentPrice = quote.currentPrice;
      const stopLoss = Number(trade.stop_loss);
      const targetPrice = Number(trade.target_price);
      const entryPrice = Number(trade.entry_price);
      const short = isShortSide(trade.side);
      const strategy = (trade.strategy ?? "MOMENTUM") as StrategyType;
      const openedIstDate = getIstSnapshotDate(trade.opened_at);

      let exitReason: string | null = null;
      if (short) {
        if (currentPrice >= stopLoss) {
          exitReason = "STOP_LOSS";
        } else if (currentPrice <= targetPrice) {
          exitReason = "TARGET_HIT";
        } else if (ist.isAfter310PM) {
          exitReason = "EOD_SQUAREOFF";
        }
      } else {
        if (currentPrice <= stopLoss) {
          exitReason = "STOP_LOSS";
        } else if (currentPrice >= targetPrice) {
          exitReason = "TARGET_HIT";
        } else if (strategy === "MOC_DRIFT") {
          if (openedIstDate < ist.snapshotDate && ist.isMocExitWindow) {
            exitReason = "MOC_MORNING_EXIT";
          }
        } else if (strategy === "PAIRS_ZSCORE") {
          const { zScore, isSymA } = getLivePairZScoreForTrade(
            trade,
            quotesMap
          );
          if (zScore !== null && isSymA !== null) {
            if ((isSymA && zScore >= -0.25) || (!isSymA && zScore <= 0.25)) {
              exitReason = "ZSCORE_REVERT";
            }
          }
          if (!exitReason && ist.isAfter310PM) {
            exitReason = "EOD_SQUAREOFF";
          }
        } else if (ist.isAfter310PM) {
          exitReason = "EOD_SQUAREOFF";
        }
      }

      if (exitReason) {
        const closeResult = await closeTrade({
          supabase,
          trade,
          currentPrice,
          exitReason,
          nowIso,
        });

        if (!closeResult.ok) {
          fetchErrors.push({
            symbol: trade.symbol,
            error: closeResult.error,
          });
          remainingOpenTrades.push(trade);
          continue;
        }

        availableCash += closeResult.cashProceeds;
        cashChanged = true;

        closedTrades.push({
          id: trade.id,
          symbol: trade.symbol,
          strategy,
          side: trade.side,
          exit_price: closeResult.exitPrice,
          fee: closeResult.fee,
          pnl: closeResult.pnl,
          reason: exitReason,
        });
        continue;
      }

      // Break-even trailing stop for MOMENTUM and SHORT_BREAKDOWN (+1.2 * ATR14 -> entry price)
      if (strategy === "MOMENTUM" || strategy === "SHORT_BREAKDOWN") {
        const atr14 =
          calculateATR(quote.candles, 14) ??
          Math.abs(targetPrice - entryPrice) / 3.0;
        const unrealizedProfit = short
          ? entryPrice - currentPrice
          : currentPrice - entryPrice;
        const breakEvenStop = round2(entryPrice);
        const shouldMoveToBreakEven =
          atr14 > 0 &&
          unrealizedProfit >= 1.2 * atr14 &&
          (short ? breakEvenStop < stopLoss : breakEvenStop > stopLoss);

        if (shouldMoveToBreakEven) {
          const { error: trailError } = await supabase
            .from("paper_trades")
            .update({ stop_loss: breakEvenStop })
            .eq("id", trade.id);

          if (trailError) {
            fetchErrors.push({
              symbol: trade.symbol,
              error: `Failed to move stop-loss to breakeven for ${trade.id}: ${trailError.message}`,
            });
            remainingOpenTrades.push(trade);
            continue;
          }

          const updatedTrade: PaperTrade = {
            ...trade,
            stop_loss: breakEvenStop,
          };
          remainingOpenTrades.push(updatedTrade);
          trailedTrades.push({
            id: trade.id,
            symbol: trade.symbol,
            strategy,
            stop_loss: breakEvenStop,
          });
          continue;
        }
      }

      remainingOpenTrades.push(trade);
    }

    const nseiQuote = quotesMap.get("^NSEI");
    const nseBankQuote = quotesMap.get("^NSEBANK");
    const cnxitQuote = quotesMap.get("^CNXIT");

    const nseiEma21 = nseiQuote ? calculateEMA(nseiQuote.closes, 21) : null;
    const nseBankEma21 = nseBankQuote
      ? calculateEMA(nseBankQuote.closes, 21)
      : null;
    const cnxitEma21 = cnxitQuote ? calculateEMA(cnxitQuote.closes, 21) : null;

    const nseiKnown = Boolean(nseiQuote && nseiEma21 !== null);
    const nseiBullish = Boolean(
      nseiQuote && nseiEma21 !== null && nseiQuote.currentPrice > nseiEma21
    );
    const nseBankBullish = Boolean(
      nseBankQuote &&
        nseBankEma21 !== null &&
        nseBankQuote.currentPrice > nseBankEma21
    );
    const cnxitBullish = Boolean(
      cnxitQuote && cnxitEma21 !== null && cnxitQuote.currentPrice > cnxitEma21
    );

    const nseiDayChangePct = nseiQuote?.dayChangePct ?? null;
    const pairsMarketAllowed =
      nseiDayChangePct !== null && nseiDayChangePct > -1.0;

    const openedTrades: Array<{
      symbol: string;
      strategy: StrategyType;
      side: string;
      qty: number;
      entry_price: number;
      entry_fee: number;
      stop_loss: number;
      target_price: number;
      fee_rate: number;
      pair_symbol?: string | null;
      entry_zscore?: number | null;
      ema9?: number | null;
      ema21?: number | null;
      rsi14?: number | null;
      atr14: number;
      vwap?: number | null;
      orh?: number | null;
      volume_ratio?: number | null;
    }> = [];

    const signalsScanned: Array<{
      engine: StrategyType;
      symbol: string;
      price: number;
      ema9?: number | null;
      ema21?: number | null;
      rsi14?: number | null;
      atr14?: number | null;
      vwap?: number | null;
      orh?: number | null;
      volumeRatio?: number | null;
      pairSymbol?: string | null;
      zScore?: number | null;
      closeStrength?: number | null;
      dayChangePct?: number | null;
      action: string;
    }> = [];

    // Engine 1: MOMENTUM (09:30–14:45 IST, max 3 slots)
    if (ist.isEntryWindow) {
      for (const symbol of WATCHLIST) {
        const quote = quotesMap.get(symbol);
        if (!quote) continue;

        const currentPrice = quote.currentPrice;
        const ema9 = calculateEMA(quote.closes, 9);
        const ema21 = calculateEMA(quote.closes, 21);
        const rsi14 = calculateRSI(quote.closes, 14);
        const atr14 = calculateATR(quote.candles, 14);
        const vwap = calculateIntradayVWAP(quote.candles, ist.snapshotDate);
        const orh = calculateOpeningRangeHigh(quote.candles, ist.snapshotDate);
        const { volumeRatio } = getSignalCandleVolumeStats(quote);

        const baseSymbol = symbol.replace(/\.NS$/i, "");
        const hasOpenPosition = remainingOpenTrades.some(
          (t) => t.symbol === symbol
        );
        const momentumOpenCount = remainingOpenTrades.filter(
          (t) => (t.strategy ?? "MOMENTUM") === "MOMENTUM"
        ).length;

        const scanSummary = {
          engine: "MOMENTUM" as const,
          symbol,
          price: round2(currentPrice),
          ema9: ema9 !== null ? round2(ema9) : null,
          ema21: ema21 !== null ? round2(ema21) : null,
          rsi14: rsi14 !== null ? round2(rsi14) : null,
          atr14: atr14 !== null ? round2(atr14) : null,
          vwap: vwap !== null ? round2(vwap) : null,
          orh: orh !== null ? round2(orh) : null,
          volumeRatio: volumeRatio !== null ? round2(volumeRatio) : null,
        };

        if (hasOpenPosition) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_ALREADY_OPEN",
          });
          continue;
        }

        if (
          momentumOpenCount >= MAX_MOMENTUM_POSITIONS ||
          remainingOpenTrades.length >= MAX_OPEN_POSITIONS
        ) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_MAX_POSITIONS",
          });
          continue;
        }

        const sectorBullish = BANK_SECTOR_SYMBOLS.has(baseSymbol)
          ? nseBankBullish
          : IT_SECTOR_SYMBOLS.has(baseSymbol)
            ? cnxitBullish
            : true;

        if (!nseiBullish || !sectorBullish) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_BENCHMARK",
          });
          continue;
        }

        const signalMatched =
          vwap !== null &&
          orh !== null &&
          ema9 !== null &&
          ema21 !== null &&
          rsi14 !== null &&
          atr14 !== null &&
          atr14 > 0 &&
          currentPrice > vwap &&
          currentPrice > ema9 &&
          ema9 > ema21 &&
          currentPrice >= orh * 0.997 &&
          rsi14 >= 50 &&
          rsi14 <= 74 &&
          currentPrice >= MIN_STOCK_PRICE &&
          currentPrice <= MAX_STOCK_PRICE &&
          volumeRatio !== null &&
          volumeRatio >= 1.05;

        if (!signalMatched) {
          signalsScanned.push({
            ...scanSummary,
            action: "NO_SIGNAL",
          });
          continue;
        }

        const stopDistance = Math.min(
          Math.max(1.2 * atr14, currentPrice * 0.007),
          currentPrice * 0.013
        );
        const stopLoss = currentPrice - stopDistance;
        const targetPrice = currentPrice + 3.0 * atr14;

        const { qty, entryFee, totalCashOutlay } = sizeOrder({
          currentPrice,
          stopLoss,
          riskAmount,
          maxCapitalPerTrade: maxIntradayCapitalPerTrade,
          availableCash,
          feeRate: INTRADAY_FEE_RATE,
        });

        if (qty < 1) {
          signalsScanned.push({
            ...scanSummary,
            action:
              availableCash < currentPrice
                ? "SKIP_INSUFFICIENT_CASH"
                : "SKIP_QTY_ZERO",
          });
          continue;
        }

        const entryPriceRounded = round2(currentPrice);
        const stopLossRounded = round2(stopLoss);
        const targetPriceRounded = round2(targetPrice);
        const signalReason = `MOMENTUM: EMA9 (${round2(ema9)}) > EMA21 (${round2(
          ema21
        )}), RSI14=${round2(rsi14)}, VWAP=${round2(vwap)}, ORH=${round2(
          orh
        )}, ATR14=${round2(atr14)}, Vol=${round2(volumeRatio)}x`;

        const { data: insertedTrade, error: insertError } = await supabase
          .from("paper_trades")
          .insert({
            symbol,
            side: "BUY",
            qty,
            entry_price: entryPriceRounded,
            stop_loss: stopLossRounded,
            target_price: targetPriceRounded,
            status: "OPEN",
            pnl: 0,
            signal_reason: signalReason,
            strategy: "MOMENTUM",
            fee_rate: INTRADAY_FEE_RATE,
            pair_symbol: null,
            entry_zscore: null,
            opened_at: nowIso,
          })
          .select("*")
          .single();

        if (insertError) {
          fetchErrors.push({
            symbol,
            error: `Failed to insert MOMENTUM trade: ${insertError.message}`,
          });
          continue;
        }

        availableCash -= totalCashOutlay;
        cashChanged = true;

        remainingOpenTrades.push(insertedTrade as PaperTrade);
        openedTrades.push({
          symbol,
          strategy: "MOMENTUM",
          side: "BUY",
          qty,
          entry_price: entryPriceRounded,
          entry_fee: entryFee,
          stop_loss: stopLossRounded,
          target_price: targetPriceRounded,
          fee_rate: INTRADAY_FEE_RATE,
          ema9: round2(ema9),
          ema21: round2(ema21),
          rsi14: round2(rsi14),
          atr14: round2(atr14),
          vwap: round2(vwap),
          orh: round2(orh),
          volume_ratio: round2(volumeRatio),
        });
        signalsScanned.push({
          ...scanSummary,
          price: entryPriceRounded,
          action: "BUY_OPENED",
        });
      }
    }

    // Engine 2: PAIRS_ZSCORE (09:45–14:30 IST, decoupled from nseiBullish)
    if (ist.isPairsWindow) {
      const pairCandidates: Array<{
        symbol: string;
        pairSymbol: string;
        quote: MarketQuote;
        zScore: number;
        atr14: number;
      }> = [];

      for (const [symA, symB] of SECTOR_PAIRS) {
        const quoteA = quotesMap.get(symA);
        const quoteB = quotesMap.get(symB);
        if (!quoteA || !quoteB) continue;

        const zScore = calculatePairZScore(quoteA.candles, quoteB.candles, 20);
        if (zScore === null) {
          signalsScanned.push({
            engine: "PAIRS_ZSCORE",
            symbol: symA,
            pairSymbol: symB,
            price: round2(quoteA.currentPrice),
            zScore: null,
            action: "NO_SIGNAL",
          });
          continue;
        }

        if (!pairsMarketAllowed) {
          signalsScanned.push({
            engine: "PAIRS_ZSCORE",
            symbol: zScore <= 0 ? symA : symB,
            pairSymbol: zScore <= 0 ? symB : symA,
            price: round2(
              zScore <= 0 ? quoteA.currentPrice : quoteB.currentPrice
            ),
            zScore: round2(zScore),
            action: "SKIP_BENCHMARK",
          });
          continue;
        }

        if (Math.abs(zScore) < 1.55) {
          signalsScanned.push({
            engine: "PAIRS_ZSCORE",
            symbol: symA,
            pairSymbol: symB,
            price: round2(quoteA.currentPrice),
            zScore: round2(zScore),
            action: "NO_SIGNAL",
          });
          continue;
        }

        const buySymA = zScore <= -1.55;
        const targetSymbol = buySymA ? symA : symB;
        const pairSymbol = buySymA ? symB : symA;
        const targetQuote = buySymA ? quoteA : quoteB;
        const atr14 = calculateATR(targetQuote.candles, 14);
        const dayChangePct = targetQuote.dayChangePct;

        if (
          dayChangePct === null ||
          dayChangePct <= -2.5 ||
          atr14 === null ||
          atr14 <= 0
        ) {
          signalsScanned.push({
            engine: "PAIRS_ZSCORE",
            symbol: targetSymbol,
            pairSymbol,
            price: round2(targetQuote.currentPrice),
            atr14: atr14 !== null ? round2(atr14) : null,
            zScore: round2(zScore),
            dayChangePct: dayChangePct !== null ? round2(dayChangePct) : null,
            action: "NO_SIGNAL",
          });
          continue;
        }

        pairCandidates.push({
          symbol: targetSymbol,
          pairSymbol,
          quote: targetQuote,
          zScore,
          atr14,
        });
      }

      pairCandidates.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));

      for (const candidate of pairCandidates) {
        const { symbol, pairSymbol, quote, zScore, atr14 } = candidate;
        const currentPrice = quote.currentPrice;
        const scanSummary = {
          engine: "PAIRS_ZSCORE" as const,
          symbol,
          pairSymbol,
          price: round2(currentPrice),
          atr14: round2(atr14),
          zScore: round2(zScore),
        };

        if (remainingOpenTrades.some((t) => t.symbol === symbol)) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_ALREADY_OPEN",
          });
          continue;
        }

        if (remainingOpenTrades.length >= MAX_OPEN_POSITIONS) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_MAX_POSITIONS",
          });
          continue;
        }

        const stopLoss = currentPrice - 1.5 * atr14;
        const targetPrice = currentPrice + 2.0 * atr14;

        const { qty, entryFee, totalCashOutlay } = sizeOrder({
          currentPrice,
          stopLoss,
          riskAmount,
          maxCapitalPerTrade: maxIntradayCapitalPerTrade,
          availableCash,
          feeRate: INTRADAY_FEE_RATE,
        });

        if (qty < 1) {
          signalsScanned.push({
            ...scanSummary,
            action:
              availableCash < currentPrice
                ? "SKIP_INSUFFICIENT_CASH"
                : "SKIP_QTY_ZERO",
          });
          continue;
        }

        const entryPriceRounded = round2(currentPrice);
        const stopLossRounded = round2(stopLoss);
        const targetPriceRounded = round2(targetPrice);
        const entryZRounded = round2(zScore);
        const signalReason = `PAIRS_ZSCORE vs ${pairSymbol}: Z=${entryZRounded}, DayChg=${round2(
          quote.dayChangePct ?? 0
        )}%, ATR14=${round2(atr14)}`;

        const { data: insertedTrade, error: insertError } = await supabase
          .from("paper_trades")
          .insert({
            symbol,
            side: "BUY",
            qty,
            entry_price: entryPriceRounded,
            stop_loss: stopLossRounded,
            target_price: targetPriceRounded,
            status: "OPEN",
            pnl: 0,
            signal_reason: signalReason,
            strategy: "PAIRS_ZSCORE",
            fee_rate: INTRADAY_FEE_RATE,
            pair_symbol: pairSymbol,
            entry_zscore: entryZRounded,
            opened_at: nowIso,
          })
          .select("*")
          .single();

        if (insertError) {
          fetchErrors.push({
            symbol,
            error: `Failed to insert PAIRS_ZSCORE trade: ${insertError.message}`,
          });
          continue;
        }

        availableCash -= totalCashOutlay;
        cashChanged = true;

        remainingOpenTrades.push(insertedTrade as PaperTrade);
        openedTrades.push({
          symbol,
          strategy: "PAIRS_ZSCORE",
          side: "BUY",
          qty,
          entry_price: entryPriceRounded,
          entry_fee: entryFee,
          stop_loss: stopLossRounded,
          target_price: targetPriceRounded,
          fee_rate: INTRADAY_FEE_RATE,
          pair_symbol: pairSymbol,
          entry_zscore: entryZRounded,
          atr14: round2(atr14),
        });
        signalsScanned.push({
          ...scanSummary,
          price: entryPriceRounded,
          action: "BUY_OPENED",
        });
      }
    }

    // Engine 3: SHORT_BREAKDOWN (09:30–14:45 IST on red days when ^NSEI <= EMA21)
    if (ist.isEntryWindow && nseiKnown && !nseiBullish) {
      for (const symbol of WATCHLIST) {
        const quote = quotesMap.get(symbol);
        if (!quote) continue;

        const currentPrice = quote.currentPrice;
        const ema9 = calculateEMA(quote.closes, 9);
        const ema21 = calculateEMA(quote.closes, 21);
        const rsi14 = calculateRSI(quote.closes, 14);
        const atr14 = calculateATR(quote.candles, 14);
        const vwap = calculateIntradayVWAP(quote.candles, ist.snapshotDate);
        const { volumeRatio } = getSignalCandleVolumeStats(quote);

        const scanSummary = {
          engine: "SHORT_BREAKDOWN" as const,
          symbol,
          price: round2(currentPrice),
          ema9: ema9 !== null ? round2(ema9) : null,
          ema21: ema21 !== null ? round2(ema21) : null,
          rsi14: rsi14 !== null ? round2(rsi14) : null,
          atr14: atr14 !== null ? round2(atr14) : null,
          vwap: vwap !== null ? round2(vwap) : null,
          volumeRatio: volumeRatio !== null ? round2(volumeRatio) : null,
        };

        if (remainingOpenTrades.some((t) => t.symbol === symbol)) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_ALREADY_OPEN",
          });
          continue;
        }

        if (remainingOpenTrades.length >= MAX_OPEN_POSITIONS) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_MAX_POSITIONS",
          });
          continue;
        }

        const signalMatched =
          vwap !== null &&
          ema9 !== null &&
          ema21 !== null &&
          rsi14 !== null &&
          atr14 !== null &&
          atr14 > 0 &&
          currentPrice < vwap &&
          currentPrice < ema9 &&
          ema9 < ema21 &&
          rsi14 >= 28 &&
          rsi14 <= 48 &&
          currentPrice >= MIN_STOCK_PRICE &&
          currentPrice <= MAX_STOCK_PRICE &&
          volumeRatio !== null &&
          volumeRatio >= 1.05;

        if (!signalMatched) {
          signalsScanned.push({
            ...scanSummary,
            action: "NO_SIGNAL",
          });
          continue;
        }

        const stopLoss = currentPrice + 1.5 * atr14;
        const targetPrice = currentPrice - 3.0 * atr14;
        if (targetPrice <= 0) {
          signalsScanned.push({
            ...scanSummary,
            action: "NO_SIGNAL",
          });
          continue;
        }

        const { qty, entryFee, totalCashOutlay } = sizeOrder({
          currentPrice,
          stopLoss,
          riskAmount,
          maxCapitalPerTrade: maxIntradayCapitalPerTrade,
          availableCash,
          feeRate: INTRADAY_FEE_RATE,
        });

        if (qty < 1) {
          signalsScanned.push({
            ...scanSummary,
            action:
              availableCash < currentPrice
                ? "SKIP_INSUFFICIENT_CASH"
                : "SKIP_QTY_ZERO",
          });
          continue;
        }

        const entryPriceRounded = round2(currentPrice);
        const stopLossRounded = round2(stopLoss);
        const targetPriceRounded = round2(targetPrice);
        const signalReason = `SHORT_BREAKDOWN: Price < VWAP (${round2(
          vwap
        )}), EMA9 (${round2(ema9)}) < EMA21 (${round2(ema21)}), RSI14=${round2(
          rsi14
        )}, ATR14=${round2(atr14)}, Vol=${round2(volumeRatio)}x`;

        const { data: insertedTrade, error: insertError } = await supabase
          .from("paper_trades")
          .insert({
            symbol,
            side: "SHORT",
            qty,
            entry_price: entryPriceRounded,
            stop_loss: stopLossRounded,
            target_price: targetPriceRounded,
            status: "OPEN",
            pnl: 0,
            signal_reason: signalReason,
            strategy: "SHORT_BREAKDOWN",
            fee_rate: INTRADAY_FEE_RATE,
            pair_symbol: null,
            entry_zscore: null,
            opened_at: nowIso,
          })
          .select("*")
          .single();

        if (insertError) {
          fetchErrors.push({
            symbol,
            error: `Failed to insert SHORT_BREAKDOWN trade: ${insertError.message}`,
          });
          continue;
        }

        availableCash -= totalCashOutlay;
        cashChanged = true;

        remainingOpenTrades.push(insertedTrade as PaperTrade);
        openedTrades.push({
          symbol,
          strategy: "SHORT_BREAKDOWN",
          side: "SHORT",
          qty,
          entry_price: entryPriceRounded,
          entry_fee: entryFee,
          stop_loss: stopLossRounded,
          target_price: targetPriceRounded,
          fee_rate: INTRADAY_FEE_RATE,
          ema9: round2(ema9),
          ema21: round2(ema21),
          rsi14: round2(rsi14),
          atr14: round2(atr14),
          vwap: round2(vwap),
          volume_ratio: round2(volumeRatio),
        });
        signalsScanned.push({
          ...scanSummary,
          price: entryPriceRounded,
          action: "SHORT_OPENED",
        });
      }
    }

    // Engine 4: MOC_DRIFT (15:10–15:20 IST)
    if (ist.isMocWindow) {
      const mocCandidates: Array<{
        symbol: string;
        quote: MarketQuote;
        atr14: number;
        closeStrength: number;
        volumeRatio: number;
        dayChangePct: number;
        score: number;
      }> = [];

      for (const symbol of WATCHLIST) {
        const quote = quotesMap.get(symbol);
        if (!quote) continue;

        const currentPrice = quote.currentPrice;
        const atr14 = calculateATR(quote.candles, 14);
        const todayCandles = getTodayCandles(quote.candles, ist.snapshotDate);
        const { avgVolume20 } = getSignalCandleVolumeStats(quote);
        const mocEval = evaluateMocDriftSignal(
          todayCandles,
          avgVolume20,
          quote.dayChangePct
        );

        const scanSummary = {
          engine: "MOC_DRIFT" as const,
          symbol,
          price: round2(currentPrice),
          atr14: atr14 !== null ? round2(atr14) : null,
          closeStrength:
            mocEval.closeStrength !== null
              ? round2(mocEval.closeStrength)
              : null,
          volumeRatio:
            mocEval.volumeRatio !== null ? round2(mocEval.volumeRatio) : null,
          dayChangePct:
            quote.dayChangePct !== null ? round2(quote.dayChangePct) : null,
        };

        if (!nseiBullish) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_BENCHMARK",
          });
          continue;
        }

        if (remainingOpenTrades.some((t) => t.symbol === symbol)) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_ALREADY_OPEN",
          });
          continue;
        }

        if (!mocEval.matched || atr14 === null || atr14 <= 0) {
          signalsScanned.push({
            ...scanSummary,
            action: "NO_SIGNAL",
          });
          continue;
        }

        mocCandidates.push({
          symbol,
          quote,
          atr14,
          closeStrength: mocEval.closeStrength ?? 0,
          volumeRatio: mocEval.volumeRatio ?? 0,
          dayChangePct: quote.dayChangePct ?? 0,
          score: mocEval.score,
        });
      }

      mocCandidates.sort((a, b) => b.score - a.score);

      for (const candidate of mocCandidates) {
        const { symbol, quote, atr14, closeStrength, volumeRatio, dayChangePct } =
          candidate;
        const currentPrice = quote.currentPrice;
        const scanSummary = {
          engine: "MOC_DRIFT" as const,
          symbol,
          price: round2(currentPrice),
          atr14: round2(atr14),
          closeStrength: round2(closeStrength),
          volumeRatio: round2(volumeRatio),
          dayChangePct: round2(dayChangePct),
        };

        if (remainingOpenTrades.length >= MAX_OPEN_POSITIONS) {
          signalsScanned.push({
            ...scanSummary,
            action: "SKIP_MAX_POSITIONS",
          });
          continue;
        }

        const stopLoss = currentPrice - 1.2 * atr14;
        const targetPrice = currentPrice * 1.012;

        const { qty, entryFee, totalCashOutlay } = sizeOrder({
          currentPrice,
          stopLoss,
          riskAmount,
          maxCapitalPerTrade: maxMocCapitalPerTrade,
          availableCash,
          feeRate: MOC_FEE_RATE,
        });

        if (qty < 1) {
          signalsScanned.push({
            ...scanSummary,
            action:
              availableCash < currentPrice
                ? "SKIP_INSUFFICIENT_CASH"
                : "SKIP_QTY_ZERO",
          });
          continue;
        }

        const entryPriceRounded = round2(currentPrice);
        const stopLossRounded = round2(stopLoss);
        const targetPriceRounded = round2(targetPrice);
        const signalReason = `MOC_DRIFT: DayChg=${round2(
          dayChangePct
        )}%, CloseStr=${round2(closeStrength)}, Vol=${round2(
          volumeRatio
        )}x, ATR14=${round2(atr14)}`;

        const { data: insertedTrade, error: insertError } = await supabase
          .from("paper_trades")
          .insert({
            symbol,
            side: "BUY",
            qty,
            entry_price: entryPriceRounded,
            stop_loss: stopLossRounded,
            target_price: targetPriceRounded,
            status: "OPEN",
            pnl: 0,
            signal_reason: signalReason,
            strategy: "MOC_DRIFT",
            fee_rate: MOC_FEE_RATE,
            pair_symbol: null,
            entry_zscore: null,
            opened_at: nowIso,
          })
          .select("*")
          .single();

        if (insertError) {
          fetchErrors.push({
            symbol,
            error: `Failed to insert MOC_DRIFT trade: ${insertError.message}`,
          });
          continue;
        }

        availableCash -= totalCashOutlay;
        cashChanged = true;

        remainingOpenTrades.push(insertedTrade as PaperTrade);
        openedTrades.push({
          symbol,
          strategy: "MOC_DRIFT",
          side: "BUY",
          qty,
          entry_price: entryPriceRounded,
          entry_fee: entryFee,
          stop_loss: stopLossRounded,
          target_price: targetPriceRounded,
          fee_rate: MOC_FEE_RATE,
          atr14: round2(atr14),
          volume_ratio: round2(volumeRatio),
        });
        signalsScanned.push({
          ...scanSummary,
          price: entryPriceRounded,
          action: "BUY_OPENED",
        });
      }
    }

    availableCash = round2(availableCash);

    if (cashChanged) {
      const { error: cashUpdateError } = await supabase
        .from("bot_config")
        .update({
          available_cash: availableCash,
          updated_at: nowIso,
        })
        .eq("id", config.id);

      if (cashUpdateError) {
        fetchErrors.push({
          symbol: "BOT_CONFIG",
          error: `Failed to update available_cash: ${cashUpdateError.message}`,
        });
      }
    }

    const openMarketValue = remainingOpenTrades.reduce((sum, trade) => {
      const quote = quotesMap.get(trade.symbol);
      const price = quote ? quote.currentPrice : Number(trade.entry_price);
      const qty = Number(trade.qty);
      const entryPrice = Number(trade.entry_price);
      const value = isShortSide(trade.side)
        ? qty * (2 * entryPrice - price)
        : qty * price;
      return sum + value;
    }, 0);

    const totalEquity = round2(availableCash + openMarketValue);

    const { data: prevSnapshot } = await supabase
      .from("equity_snapshots")
      .select("total_equity")
      .lt("snapshot_date", ist.snapshotDate)
      .order("snapshot_date", { ascending: false })
      .limit(1)
      .maybeSingle();

    const baseEquity = prevSnapshot
      ? Number(prevSnapshot.total_equity)
      : initialCapital;
    const dailyPnl = round2(totalEquity - baseEquity);

    const { data: existingSnapshot, error: snapLookupError } = await supabase
      .from("equity_snapshots")
      .select("id")
      .eq("snapshot_date", ist.snapshotDate)
      .maybeSingle();

    if (snapLookupError) {
      fetchErrors.push({
        symbol: "EQUITY_SNAPSHOT",
        error: `Snapshot lookup failed: ${snapLookupError.message}`,
      });
    } else if (existingSnapshot) {
      const { error: snapUpdateError } = await supabase
        .from("equity_snapshots")
        .update({
          total_equity: totalEquity,
          daily_pnl: dailyPnl,
        })
        .eq("id", existingSnapshot.id);

      if (snapUpdateError) {
        fetchErrors.push({
          symbol: "EQUITY_SNAPSHOT",
          error: `Snapshot update failed: ${snapUpdateError.message}`,
        });
      }
    } else {
      const { error: snapInsertError } = await supabase
        .from("equity_snapshots")
        .insert({
          snapshot_date: ist.snapshotDate,
          total_equity: totalEquity,
          daily_pnl: dailyPnl,
        });

      if (snapInsertError) {
        fetchErrors.push({
          symbol: "EQUITY_SNAPSHOT",
          error: `Snapshot insert failed: ${snapInsertError.message}`,
        });
      }
    }

    return NextResponse.json({
      ok: true,
      status: "completed",
      trigger: auth.trigger,
      istTime: ist.formattedTime,
      snapshotDate: ist.snapshotDate,
      windows: {
        momentum: ist.isEntryWindow,
        pairsZScore: ist.isPairsWindow,
        shortBreakdown: ist.isEntryWindow && nseiKnown && !nseiBullish,
        mocDrift: ist.isMocWindow,
        mocMorningExit: ist.isMocExitWindow,
        eodSquareOff: ist.isAfter310PM,
      },
      isEntryWindow: ist.isEntryWindow,
      isAfter310PM: ist.isAfter310PM,
      isAfter315PM: ist.isAfter315PM,
      availableCash,
      openPositionsCount: remainingOpenTrades.length,
      openMarketValue: round2(openMarketValue),
      totalEquity,
      dailyPnl,
      benchmarks: {
        nsei: {
          price: nseiQuote ? round2(nseiQuote.currentPrice) : null,
          ema21: nseiEma21 !== null ? round2(nseiEma21) : null,
          dayChangePct:
            nseiDayChangePct !== null ? round2(nseiDayChangePct) : null,
          bullish: nseiBullish,
          pairsAllowed: pairsMarketAllowed,
        },
        nsebank: {
          price: nseBankQuote ? round2(nseBankQuote.currentPrice) : null,
          ema21: nseBankEma21 !== null ? round2(nseBankEma21) : null,
          bullish: nseBankBullish,
        },
        cnxit: {
          price: cnxitQuote ? round2(cnxitQuote.currentPrice) : null,
          ema21: cnxitEma21 !== null ? round2(cnxitEma21) : null,
          bullish: cnxitBullish,
        },
      },
      trailedTrades,
      closedTrades,
      openedTrades,
      signalsScanned,
      errors: fetchErrors,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Unexpected server error",
      },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  return handleRunBot(request);
}

export async function POST(request: NextRequest) {
  return handleRunBot(request);
}
