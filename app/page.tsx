"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { EquityChart } from "@/components/EquityChart";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import type { BotConfig, EquitySnapshot, PaperTrade } from "@/lib/types";

type ActiveTab = "open" | "history";

function formatINR(value: number | null | undefined): string {
  const num = Number(value ?? 0);
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date);
}

function StrategyBadge({ strategy }: { strategy?: string | null }) {
  if (strategy === "PAIRS_ZSCORE") {
    return (
      <span className="rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-violet-300">
        PAIRS Z
      </span>
    );
  }
  if (strategy === "MOC_DRIFT") {
    return (
      <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-amber-300">
        3:12 MOC
      </span>
    );
  }
  if (strategy === "SHORT_BREAKDOWN") {
    return (
      <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-rose-300">
        SHORT
      </span>
    );
  }
  return (
    <span className="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-sky-300">
      MOMENTUM
    </span>
  );
}

async function fetchDashboardSnapshot(): Promise<{
  config: BotConfig | null;
  trades: PaperTrade[];
  snapshots: EquitySnapshot[];
  dbError: string | null;
}> {
  const supabase = getSupabaseBrowserClient();

  const [configRes, tradesRes, snapshotsRes] = await Promise.all([
    supabase
      .from("bot_config")
      .select("*")
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("paper_trades")
      .select("*")
      .order("opened_at", { ascending: false }),
    supabase
      .from("equity_snapshots")
      .select("*")
      .order("snapshot_date", { ascending: true }),
  ]);

  const firstError = configRes.error ?? tradesRes.error ?? snapshotsRes.error;
  const dbError = firstError
    ? `${firstError.message}${firstError.hint ? ` (${firstError.hint})` : ""}`
    : null;

  return {
    config: (configRes.data as BotConfig | null) ?? null,
    trades: (tradesRes.data as PaperTrade[] | null) ?? [],
    snapshots: (snapshotsRes.data as EquitySnapshot[] | null) ?? [],
    dbError,
  };
}

export default function DashboardPage() {
  const [config, setConfig] = useState<BotConfig | null>(null);
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  const [snapshots, setSnapshots] = useState<EquitySnapshot[]>([]);
  const [riskInput, setRiskInput] = useState<string>("2");
  const [activeTab, setActiveTab] = useState<ActiveTab>("open");
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});

  const [loading, setLoading] = useState<boolean>(true);
  const [dbError, setDbError] = useState<string | null>(null);
  const [togglingBot, setTogglingBot] = useState<boolean>(false);
  const [savingRisk, setSavingRisk] = useState<boolean>(false);
  const [runningBot, setRunningBot] = useState<boolean>(false);
  const [closingTradeId, setClosingTradeId] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    type: "success" | "error";
    title: string;
    payload: unknown;
  } | null>(null);

  const loadDashboardData = useCallback(async () => {
    try {
      const snapshot = await fetchDashboardSnapshot();
      setDbError(snapshot.dbError);
      if (snapshot.config) {
        setConfig(snapshot.config);
        setRiskInput(String(snapshot.config.risk_per_trade_pct));
      }
      setTrades(snapshot.trades);
      setSnapshots(snapshot.snapshots);
    } catch (err) {
      setDbError(err instanceof Error ? err.message : "Failed to load data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchDashboardSnapshot()
      .then((snapshot) => {
        if (cancelled) return;
        setDbError(snapshot.dbError);
        if (snapshot.config) {
          setConfig(snapshot.config);
          setRiskInput(String(snapshot.config.risk_per_trade_pct));
        }
        setTrades(snapshot.trades);
        setSnapshots(snapshot.snapshots);
      })
      .catch((err) => {
        if (cancelled) return;
        setDbError(err instanceof Error ? err.message : "Failed to load data");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const openTrades = useMemo(
    () => trades.filter((t) => t.status === "OPEN"),
    [trades]
  );

  useEffect(() => {
    if (openTrades.length === 0) return;

    const fetchQuotes = async () => {
      try {
        const symbols = openTrades.map((t) => t.symbol).join(",");
        const res = await fetch(
          `/api/quotes?symbols=${encodeURIComponent(symbols)}`
        );
        const data = await res.json();
        if (data?.prices) setLivePrices(data.prices);
      } catch {
        // Ignore quote polling errors
      }
    };

    void fetchQuotes();
    const interval = setInterval(() => void fetchQuotes(), 15000);
    return () => clearInterval(interval);
  }, [openTrades]);

  const closedTrades = useMemo(
    () =>
      trades
        .filter((t) => t.status === "CLOSED")
        .sort((a, b) => {
          const aTime = new Date(a.closed_at ?? a.opened_at).getTime();
          const bTime = new Date(b.closed_at ?? b.opened_at).getTime();
          return bTime - aTime;
        }),
    [trades]
  );

  const kpis = useMemo(() => {
    const initialCapital = Number(config?.initial_capital ?? 0);
    const availableCash = Number(config?.available_cash ?? 0);
    const totalNetPnl = closedTrades.reduce(
      (sum, t) => sum + Number(t.pnl ?? 0),
      0
    );
    const unrealizedPnl = openTrades.reduce((sum, t) => {
      const live = livePrices[t.symbol];
      if (typeof live !== "number") return sum;
      const isShort = t.side === "SHORT" || t.side === "SELL";
      const diff = isShort
        ? Number(t.entry_price) - live
        : live - Number(t.entry_price);
      return sum + diff * Number(t.qty);
    }, 0);
    const wins = closedTrades.filter((t) => Number(t.pnl ?? 0) > 0).length;
    const losses = closedTrades.length - wins;
    const winRate =
      closedTrades.length > 0 ? (wins / closedTrades.length) * 100 : 0;

    return {
      initialCapital,
      availableCash,
      totalNetPnl,
      unrealizedPnl,
      wins,
      losses,
      winRate,
    };
  }, [config, closedTrades, openTrades, livePrices]);

  async function handleToggleActive() {
    if (!config || togglingBot) return;
    setTogglingBot(true);
    const nextState = !config.is_active;

    try {
      const supabase = getSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("bot_config")
        .update({
          is_active: nextState,
          updated_at: new Date().toISOString(),
        })
        .eq("id", config.id)
        .select("*")
        .single();

      if (error) {
        setStatusBanner({
          type: "error",
          title: "Failed to update bot status",
          payload: error,
        });
        return;
      }

      setConfig(data as BotConfig);
    } finally {
      setTogglingBot(false);
    }
  }

  async function handleSaveRiskPct(e: React.FormEvent) {
    e.preventDefault();
    if (!config || savingRisk) return;

    const parsed = Number(riskInput);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
      setStatusBanner({
        type: "error",
        title: "Invalid Risk Per Trade %",
        payload: { message: "Enter a percentage between 0.1 and 100." },
      });
      return;
    }

    setSavingRisk(true);
    try {
      const supabase = getSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("bot_config")
        .update({
          risk_per_trade_pct: parsed,
          updated_at: new Date().toISOString(),
        })
        .eq("id", config.id)
        .select("*")
        .single();

      if (error) {
        setStatusBanner({
          type: "error",
          title: "Failed to save Risk Per Trade %",
          payload: error,
        });
        return;
      }

      const updated = data as BotConfig;
      setConfig(updated);
      setRiskInput(String(updated.risk_per_trade_pct));
      setStatusBanner({
        type: "success",
        title: "Updated Risk Per Trade %",
        payload: { risk_per_trade_pct: updated.risk_per_trade_pct },
      });
    } finally {
      setSavingRisk(false);
    }
  }

  async function handleRunBotNow() {
    if (runningBot) return;
    setRunningBot(true);
    try {
      const response = await fetch("/api/run-bot", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-manual-trigger": "true",
        },
        body: JSON.stringify({ trigger: "dashboard" }),
      });

      const json = await response.json();
      setStatusBanner({
        type: response.ok ? "success" : "error",
        title: response.ok
          ? `Bot Run Completed (${json.status ?? "ok"})`
          : `Bot Run Failed (HTTP ${response.status})`,
        payload: json,
      });

      await loadDashboardData();
    } catch (err) {
      setStatusBanner({
        type: "error",
        title: "Network error calling /api/run-bot",
        payload: {
          error: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      setRunningBot(false);
    }
  }

  async function handleCloseAtMarket(trade: PaperTrade) {
    if (closingTradeId) return;
    setClosingTradeId(trade.id);
    try {
      const response = await fetch("/api/close-trade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tradeId: trade.id }),
      });

      const json = await response.json();
      setStatusBanner({
        type: response.ok ? "success" : "error",
        title: response.ok
          ? `Closed ${trade.symbol} at Market`
          : `Failed to close ${trade.symbol}`,
        payload: json,
      });

      await loadDashboardData();
    } catch (err) {
      setStatusBanner({
        type: "error",
        title: `Error closing ${trade.symbol}`,
        payload: {
          error: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      setClosingTradeId(null);
    }
  }

  const feePerTrade = Number(config?.simulated_fee_per_trade ?? 0);

  return (
    <div className="min-h-screen bg-[#070b12] text-slate-100">
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {/* Header */}
        <header className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399]" />
              <span className="font-mono text-xs uppercase tracking-widest text-emerald-400">
                NSE Intraday Paper Engine
              </span>
            </div>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-white sm:text-3xl">
              {config?.strategy_name ?? "15m EMA + RSI Paper Bot"}
            </h1>
          </div>

          <button
            type="button"
            onClick={() => void loadDashboardData()}
            className="inline-flex items-center justify-center rounded-lg border border-slate-800 bg-slate-900/80 px-3.5 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-700 hover:bg-slate-800 hover:text-white"
          >
            Refresh Data
          </button>
        </header>

        {/* DB Error Alert */}
        {dbError && (
          <div className="mb-6 rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200">
            <p className="font-semibold text-rose-300">
              Supabase Query Error
            </p>
            <p className="mt-1 font-mono text-xs text-rose-200/90">
              {dbError}
            </p>
          </div>
        )}

        {/* Top KPI Cards */}
        <section className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-5 backdrop-blur">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Initial Capital
            </p>
            <p className="mt-2 font-mono text-2xl font-semibold text-white">
              {loading ? "—" : formatINR(kpis.initialCapital)}
            </p>
            <p className="mt-1 text-xs text-slate-500">Base allocation</p>
          </div>

          <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-5 backdrop-blur">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Available Cash
            </p>
            <p className="mt-2 font-mono text-2xl font-semibold text-sky-300">
              {loading ? "—" : formatINR(kpis.availableCash)}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Fee: {formatINR(feePerTrade)} / trade
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-5 backdrop-blur">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Total Net P&amp;L
            </p>
            <p
              className={`mt-2 font-mono text-2xl font-semibold ${kpis.totalNetPnl >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
            >
              {loading
                ? "—"
                : `${kpis.totalNetPnl > 0 ? "+" : ""}${formatINR(
                  kpis.totalNetPnl
                )}`}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {openTrades.length > 0 ? (
                <span
                  className={
                    kpis.unrealizedPnl >= 0
                      ? "text-emerald-400"
                      : "text-rose-400"
                  }
                >
                  Open: {kpis.unrealizedPnl >= 0 ? "+" : ""}
                  {formatINR(kpis.unrealizedPnl)}
                </span>
              ) : (
                `From ${closedTrades.length} closed ${closedTrades.length === 1 ? "trade" : "trades"
                }`
              )}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-5 backdrop-blur">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Win Rate %
            </p>
            <p className="mt-2 font-mono text-2xl font-semibold text-white">
              {loading ? "—" : `${kpis.winRate.toFixed(1)}%`}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {kpis.wins}W / {kpis.losses}L
            </p>
          </div>
        </section>

        {/* Bot Control Bar */}
        <section className="mb-6 rounded-xl border border-slate-800/90 bg-slate-900/60 p-4 sm:p-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            {/* Active Toggle */}
            <div className="flex items-center gap-4">
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(config?.is_active)}
                disabled={!config || togglingBot}
                onClick={() => void handleToggleActive()}
                className={`relative inline-flex h-7 w-13 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${config?.is_active
                    ? "border-emerald-500/60 bg-emerald-500/20"
                    : "border-slate-700 bg-slate-800"
                  }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full transition-transform ${config?.is_active
                      ? "translate-x-7 bg-emerald-400 shadow-[0_0_8px_#34d399]"
                      : "translate-x-1 bg-slate-400"
                    }`}
                />
              </button>
              <div>
                <p className="text-sm font-medium text-white">
                  Bot Status:{" "}
                  <span
                    className={
                      config?.is_active ? "text-emerald-400" : "text-amber-400"
                    }
                  >
                    {config ? (config.is_active ? "ACTIVE" : "PAUSED") : "—"}
                  </span>
                </p>
                <p className="text-xs text-slate-400">
                  Entry window 09:30–14:45 IST · EOD exit after 15:10 IST
                </p>
              </div>
            </div>

            {/* Risk Input & Run Bot Now */}
            <div className="flex flex-wrap items-center gap-3">
              <form
                onSubmit={(e) => void handleSaveRiskPct(e)}
                className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-1.5"
              >
                <label
                  htmlFor="risk-pct"
                  className="text-xs font-medium text-slate-400"
                >
                  Risk / Trade (%)
                </label>
                <input
                  id="risk-pct"
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="100"
                  value={riskInput}
                  onChange={(e) => setRiskInput(e.target.value)}
                  disabled={!config || savingRisk}
                  className="w-16 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!config || savingRisk}
                  className="rounded bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700 disabled:opacity-50"
                >
                  {savingRisk ? "Saving..." : "Save"}
                </button>
              </form>

              <button
                type="button"
                disabled={runningBot}
                onClick={() => void handleRunBotNow()}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {runningBot ? (
                  <>
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-950 border-t-transparent" />
                    Running Strategy...
                  </>
                ) : (
                  "Run Bot Now"
                )}
              </button>
            </div>
          </div>
        </section>

        {/* Status Banner with JSON Response */}
        {statusBanner && (
          <section
            className={`mb-6 rounded-xl border p-4 ${statusBanner.type === "success"
                ? "border-emerald-500/40 bg-emerald-950/30"
                : "border-rose-500/40 bg-rose-950/30"
              }`}
          >
            <div className="flex items-center justify-between gap-4">
              <p
                className={`text-sm font-semibold ${statusBanner.type === "success"
                    ? "text-emerald-300"
                    : "text-rose-300"
                  }`}
              >
                {statusBanner.title}
              </p>
              <button
                type="button"
                onClick={() => setStatusBanner(null)}
                className="rounded px-2 py-0.5 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                Dismiss
              </button>
            </div>
            <pre className="mt-3 max-h-64 overflow-auto rounded-lg border border-slate-800 bg-slate-950/90 p-3 font-mono text-xs text-slate-200">
              {JSON.stringify(statusBanner.payload, null, 2)}
            </pre>
          </section>
        )}

        {/* Equity Curve */}
        <section className="mb-6 rounded-xl border border-slate-800/90 bg-slate-900/60 p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-white">
                Equity Curve
              </h2>
              <p className="text-xs text-slate-400">
                Daily total equity snapshots (available cash + open market value)
              </p>
            </div>
            <span className="font-mono text-xs text-slate-400">
              {snapshots.length}{" "}
              {snapshots.length === 1 ? "snapshot" : "snapshots"}
            </span>
          </div>
          <EquityChart snapshots={snapshots} />
        </section>

        {/* Positions & History Tabs */}
        <section className="rounded-xl border border-slate-800/90 bg-slate-900/60">
          <div className="flex border-b border-slate-800 px-4 pt-3">
            <button
              type="button"
              onClick={() => setActiveTab("open")}
              className={`border-b-2 px-4 pb-3 text-sm font-medium transition ${activeTab === "open"
                  ? "border-emerald-400 text-emerald-400"
                  : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
            >
              Open Positions ({openTrades.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("history")}
              className={`border-b-2 px-4 pb-3 text-sm font-medium transition ${activeTab === "history"
                  ? "border-emerald-400 text-emerald-400"
                  : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
            >
              Trade History ({closedTrades.length})
            </button>
          </div>

          <div className="overflow-x-auto">
            {activeTab === "open" ? (
              openTrades.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-500">
                  No open positions right now.
                </div>
              ) : (
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-800 bg-slate-950/50 text-xs uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="px-4 py-3">Symbol</th>
                      <th className="px-4 py-3">Side</th>
                      <th className="px-4 py-3 text-right">Qty</th>
                      <th className="px-4 py-3 text-right">Entry</th>
                      <th className="px-4 py-3 text-right">Live Price</th>
                      <th className="px-4 py-3 text-right">Live P&amp;L</th>
                      <th className="px-4 py-3 text-right">Stop Loss</th>
                      <th className="px-4 py-3 text-right">Target</th>
                      <th className="px-4 py-3">Opened At</th>
                      <th className="px-4 py-3">Signal</th>
                      <th className="px-4 py-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {openTrades.map((trade) => {
                      const livePrice = livePrices[trade.symbol];
                      const isShort =
                        trade.side === "SHORT" || trade.side === "SELL";
                      const unrealizedPnl =
                        typeof livePrice === "number"
                          ? (isShort
                              ? Number(trade.entry_price) - livePrice
                              : livePrice - Number(trade.entry_price)) *
                            Number(trade.qty)
                          : null;

                      return (
                        <tr
                          key={trade.id}
                          className="transition hover:bg-slate-800/30"
                        >
                          <td className="px-4 py-3 font-mono font-semibold text-white">
                            <div className="flex items-center gap-2 whitespace-nowrap">
                              <span>{trade.symbol}</span>
                              <StrategyBadge strategy={trade.strategy} />
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`rounded px-2 py-0.5 font-mono text-xs font-medium ${
                                isShort
                                  ? "bg-rose-500/15 text-rose-400"
                                  : "bg-emerald-500/15 text-emerald-400"
                              }`}
                            >
                              {trade.side}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-slate-200">
                            {trade.qty}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-slate-200">
                            {formatINR(trade.entry_price)}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-sky-300">
                            {typeof livePrice === "number"
                              ? formatINR(livePrice)
                              : "—"}
                          </td>
                          <td
                            className={`px-4 py-3 text-right font-mono font-semibold ${unrealizedPnl === null
                                ? "text-slate-400"
                                : unrealizedPnl >= 0
                                  ? "text-emerald-400"
                                  : "text-rose-400"
                              }`}
                          >
                            {unrealizedPnl !== null
                              ? `${unrealizedPnl >= 0 ? "+" : ""}${formatINR(
                                unrealizedPnl
                              )}`
                              : "—"}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-rose-400">
                            {formatINR(trade.stop_loss)}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-emerald-400">
                            {formatINR(trade.target_price)}
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-400">
                            {formatDateTime(trade.opened_at)}
                          </td>
                          <td className="max-w-xs truncate px-4 py-3 text-xs text-slate-400">
                            {trade.signal_reason ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              disabled={closingTradeId === trade.id}
                              onClick={() => void handleCloseAtMarket(trade)}
                              className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 transition hover:bg-rose-500/25 disabled:opacity-50"
                            >
                              {closingTradeId === trade.id
                                ? "Closing..."
                                : "Close at Market"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )
            ) : closedTrades.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-500">
                No closed trades in history yet.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-800 bg-slate-950/50 text-xs uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-4 py-3">Symbol</th>
                    <th className="px-4 py-3 text-right">Qty</th>
                    <th className="px-4 py-3 text-right">Entry</th>
                    <th className="px-4 py-3 text-right">Exit</th>
                    <th className="px-4 py-3 text-right">Fees Deducted</th>
                    <th className="px-4 py-3 text-right">Net P&amp;L</th>
                    <th className="px-4 py-3">Closed At</th>
                    <th className="px-4 py-3">Signal / Exit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {closedTrades.map((trade) => {
                    const netPnl = Number(trade.pnl ?? 0);
                    const tradeFee =
                      trade.fee_rate != null
                        ? Math.max(
                            15,
                            Math.round(
                              Number(trade.entry_price) *
                                Number(trade.qty) *
                                Number(trade.fee_rate)
                            )
                          )
                        : feePerTrade;
                    return (
                      <tr
                        key={trade.id}
                        className="transition hover:bg-slate-800/30"
                      >
                        <td className="px-4 py-3 font-mono font-semibold text-white">
                          <div className="flex items-center gap-2 whitespace-nowrap">
                            <span>{trade.symbol}</span>
                            <StrategyBadge strategy={trade.strategy} />
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {trade.qty}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {formatINR(trade.entry_price)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {formatINR(trade.exit_price)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-amber-300/90">
                          {formatINR(tradeFee)}
                        </td>
                        <td
                          className={`px-4 py-3 text-right font-mono font-semibold ${netPnl >= 0 ? "text-emerald-400" : "text-rose-400"
                            }`}
                        >
                          {netPnl > 0 ? "+" : ""}
                          {formatINR(netPnl)}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-400">
                          {formatDateTime(trade.closed_at)}
                        </td>
                        <td className="max-w-xs truncate px-4 py-3 text-xs text-slate-400">
                          {trade.signal_reason ?? "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}