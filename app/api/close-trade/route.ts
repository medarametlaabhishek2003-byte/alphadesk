import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase-server";
import { fetchYahoo15mCandles, getIstClock, round2 } from "@/lib/market";
import type { BotConfig, PaperTrade } from "@/lib/types";

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as { tradeId?: string };
    const tradeId = body?.tradeId;

    if (!tradeId || typeof tradeId !== "string") {
      return NextResponse.json(
        { error: "tradeId is required" },
        { status: 400 }
      );
    }

    const supabase = createSupabaseAdminClient();
    const nowIso = new Date().toISOString();
    const ist = getIstClock();

    const [{ data: tradeRow, error: tradeError }, { data: configRow, error: configError }] =
      await Promise.all([
        supabase.from("paper_trades").select("*").eq("id", tradeId).maybeSingle(),
        supabase
          .from("bot_config")
          .select("*")
          .order("id", { ascending: true })
          .limit(1)
          .maybeSingle(),
      ]);

    if (tradeError) {
      return NextResponse.json(
        { error: `Failed to load trade: ${tradeError.message}` },
        { status: 500 }
      );
    }
    if (!tradeRow) {
      return NextResponse.json({ error: "Trade not found" }, { status: 404 });
    }

    const trade = tradeRow as PaperTrade;
    if (trade.status !== "OPEN") {
      return NextResponse.json(
        { error: "Trade is already closed" },
        { status: 409 }
      );
    }

    if (configError || !configRow) {
      return NextResponse.json(
        { error: configError?.message ?? "bot_config row not found" },
        { status: 500 }
      );
    }

    const config = configRow as BotConfig;
    const quote = await fetchYahoo15mCandles(trade.symbol);
    const exitPrice = round2(quote.currentPrice);
    const qty = Number(trade.qty);
    const entryPrice = Number(trade.entry_price);
    const rawFeeRate = Number(trade.fee_rate ?? 0.0006);
    const feeRate =
      Number.isFinite(rawFeeRate) && rawFeeRate > 0 ? rawFeeRate : 0.0006;

    const entryValue = entryPrice * qty;
    const rawExitValue = exitPrice * qty;
    const entryFee = round2(Math.max(7.5, entryValue * (feeRate / 2)));
    const exitFee = round2(Math.max(7.5, rawExitValue * (feeRate / 2)));
    const totalFee = round2(entryFee + exitFee);

    const isShort = trade.side === "SHORT" || trade.side === "SELL";
    const grossPnl = isShort
      ? entryValue - rawExitValue
      : rawExitValue - entryValue;
    const pnl = round2(grossPnl - totalFee);
    const exitValue = isShort ? 2 * entryValue - rawExitValue : rawExitValue;
    const updatedCash = round2(
      Number(config.available_cash) + exitValue - exitFee
    );

    const updatedReason = trade.signal_reason
      ? `${trade.signal_reason} | Exit: MANUAL_MARKET`
      : "Exit: MANUAL_MARKET";

    const { error: updateTradeError } = await supabase
      .from("paper_trades")
      .update({
        exit_price: exitPrice,
        pnl,
        status: "CLOSED",
        closed_at: nowIso,
        signal_reason: updatedReason,
      })
      .eq("id", trade.id);

    if (updateTradeError) {
      return NextResponse.json(
        { error: `Failed to close trade: ${updateTradeError.message}` },
        { status: 500 }
      );
    }

    const { error: updateConfigError } = await supabase
      .from("bot_config")
      .update({
        available_cash: updatedCash,
        updated_at: nowIso,
      })
      .eq("id", config.id);

    if (updateConfigError) {
      return NextResponse.json(
        { error: `Failed to update cash: ${updateConfigError.message}` },
        { status: 500 }
      );
    }

    // Refresh today's equity snapshot using remaining open positions
    const { data: remainingOpen } = await supabase
      .from("paper_trades")
      .select("symbol, qty, entry_price")
      .eq("status", "OPEN");

    const openValue = (remainingOpen ?? []).reduce(
      (sum, row) => sum + Number(row.qty) * Number(row.entry_price),
      0
    );
    const totalEquity = round2(updatedCash + openValue);

    const { data: existingSnap } = await supabase
      .from("equity_snapshots")
      .select("id")
      .eq("snapshot_date", ist.snapshotDate)
      .maybeSingle();

    if (existingSnap) {
      await supabase
        .from("equity_snapshots")
        .update({
          total_equity: totalEquity,
          daily_pnl: round2(totalEquity - Number(config.initial_capital)),
        })
        .eq("id", existingSnap.id);
    } else {
      await supabase.from("equity_snapshots").insert({
        snapshot_date: ist.snapshotDate,
        total_equity: totalEquity,
        daily_pnl: round2(totalEquity - Number(config.initial_capital)),
      });
    }

    return NextResponse.json({
      ok: true,
      tradeId: trade.id,
      symbol: trade.symbol,
      exit_price: exitPrice,
      pnl,
      available_cash: updatedCash,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to close trade",
      },
      { status: 500 }
    );
  }
}
