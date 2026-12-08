import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase-server";
import {
  NSE_UNIVERSE,
  calculateEMA,
  calculateRSI,
  fetchYahoo15mCandles,
  getIstClock,
  round2,
  type MarketQuote,
} from "@/lib/market";
import type { BotConfig, PaperTrade } from "@/lib/types";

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
        ...NSE_UNIVERSE,
        ...openTrades.map((trade) => trade.symbol),
      ])
    );

    const quoteResults = await Promise.allSettled(
      symbolsToFetch.map((symbol) => fetchYahoo15mCandles(symbol))
    );

    const quotesMap = new Map<string, MarketQuote>();
    const fetchErrors: Array<{ symbol: string; error: string }> = [];

    quoteResults.forEach((result, idx) => {
      const symbol = symbolsToFetch[idx];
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

    let availableCash = Number(config.available_cash);
    const initialCapital = Number(config.initial_capital);
    const riskPerTradePct = Number(config.risk_per_trade_pct);
    const feePerTrade = Number(config.simulated_fee_per_trade);

    const closedTrades: Array<{
      id: string;
      symbol: string;
      exit_price: number;
      pnl: number;
      reason: string;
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
      const qty = Number(trade.qty);

      let exitReason: string | null = null;
      if (currentPrice <= stopLoss) {
        exitReason = "STOP_LOSS";
      } else if (currentPrice >= targetPrice) {
        exitReason = "TARGET_HIT";
      } else if (ist.isAfter315PM) {
        exitReason = "EOD_SQUAREOFF";
      }

      if (!exitReason) {
        remainingOpenTrades.push(trade);
        continue;
      }

      const exitPrice = round2(currentPrice);
      const pnl = round2((exitPrice - entryPrice) * qty - feePerTrade);
      availableCash = availableCash + exitPrice * qty - feePerTrade;
      cashChanged = true;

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
        fetchErrors.push({
          symbol: trade.symbol,
          error: `Failed to close trade ${trade.id}: ${closeError.message}`,
        });
        remainingOpenTrades.push(trade);
        continue;
      }

      closedTrades.push({
        id: trade.id,
        symbol: trade.symbol,
        exit_price: exitPrice,
        pnl,
        reason: exitReason,
      });
    }

    const openedTrades: Array<{
      symbol: string;
      qty: number;
      entry_price: number;
      stop_loss: number;
      target_price: number;
      ema9: number;
      ema21: number;
      rsi14: number;
    }> = [];

    const signalsScanned: Array<{
      symbol: string;
      price: number;
      ema9: number | null;
      ema21: number | null;
      rsi14: number | null;
      action: string;
    }> = [];

    if (ist.isEntryWindow) {
      for (const symbol of NSE_UNIVERSE) {
        const quote = quotesMap.get(symbol);
        if (!quote) continue;

        const ema9 = calculateEMA(quote.closes, 9);
        const ema21 = calculateEMA(quote.closes, 21);
        const rsi14 = calculateRSI(quote.closes, 14);
        const currentPrice = quote.currentPrice;

        const hasOpenPosition = remainingOpenTrades.some(
          (t) => t.symbol === symbol
        );

        if (hasOpenPosition) {
          signalsScanned.push({
            symbol,
            price: round2(currentPrice),
            ema9: ema9 !== null ? round2(ema9) : null,
            ema21: ema21 !== null ? round2(ema21) : null,
            rsi14: rsi14 !== null ? round2(rsi14) : null,
            action: "SKIP_ALREADY_OPEN",
          });
          continue;
        }

        const signalMatched =
          ema9 !== null &&
          ema21 !== null &&
          rsi14 !== null &&
          ema9 > ema21 &&
          rsi14 >= 52 &&
          rsi14 <= 68;

        if (!signalMatched) {
          signalsScanned.push({
            symbol,
            price: round2(currentPrice),
            ema9: ema9 !== null ? round2(ema9) : null,
            ema21: ema21 !== null ? round2(ema21) : null,
            rsi14: rsi14 !== null ? round2(rsi14) : null,
            action: "NO_SIGNAL",
          });
          continue;
        }

        const stopLoss = currentPrice * 0.992;
        const targetPrice = currentPrice * 1.016;
        const riskAmount = initialCapital * (riskPerTradePct / 100);
        let qty = Math.floor(riskAmount / (currentPrice - stopLoss));
        let requiredCapital = qty * currentPrice;
        const maxAffordableQty = Math.floor((availableCash * 0.95) / currentPrice);
        qty = Math.min(qty, maxAffordableQty);
        requiredCapital = round2(qty * currentPrice);
        if (qty < 1 || availableCash < requiredCapital) {
          signalsScanned.push({
            symbol,
            price: round2(currentPrice),
            ema9: round2(ema9),
            ema21: round2(ema21),
            rsi14: round2(rsi14),
            action:
              qty < 1 ? "SKIP_QTY_ZERO" : "SKIP_INSUFFICIENT_CASH",
          });
          continue;
        }

        availableCash -= requiredCapital;
        cashChanged = true;

        const entryPriceRounded = round2(currentPrice);
        const stopLossRounded = round2(stopLoss);
        const targetPriceRounded = round2(targetPrice);
        const signalReason = `EMA9 (${round2(ema9)}) > EMA21 (${round2(
          ema21
        )}), RSI14=${round2(rsi14)}`;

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
            opened_at: nowIso,
          })
          .select("*")
          .single();

        if (insertError) {
          availableCash += requiredCapital;
          fetchErrors.push({
            symbol,
            error: `Failed to insert trade: ${insertError.message}`,
          });
          continue;
        }

        remainingOpenTrades.push(insertedTrade as PaperTrade);
        openedTrades.push({
          symbol,
          qty,
          entry_price: entryPriceRounded,
          stop_loss: stopLossRounded,
          target_price: targetPriceRounded,
          ema9: round2(ema9),
          ema21: round2(ema21),
          rsi14: round2(rsi14),
        });
        signalsScanned.push({
          symbol,
          price: entryPriceRounded,
          ema9: round2(ema9),
          ema21: round2(ema21),
          rsi14: round2(rsi14),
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
      return sum + Number(trade.qty) * price;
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
      isEntryWindow: ist.isEntryWindow,
      isAfter315PM: ist.isAfter315PM,
      availableCash,
      openPositionsCount: remainingOpenTrades.length,
      openMarketValue: round2(openMarketValue),
      totalEquity,
      dailyPnl,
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
