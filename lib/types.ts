export interface BotConfig {
  id: string;
  strategy_name: string;
  is_active: boolean;
  initial_capital: number;
  available_cash: number;
  risk_per_trade_pct: number;
  simulated_fee_per_trade: number;
  updated_at: string;
}

export type StrategyType =
  | "MOMENTUM"
  | "PAIRS_ZSCORE"
  | "MOC_DRIFT"
  | "SHORT_BREAKDOWN";

export interface PaperTrade {
  id: string;
  symbol: string;
  side: string;
  qty: number;
  entry_price: number;
  stop_loss: number;
  target_price: number;
  exit_price: number | null;
  status: string;
  pnl: number;
  signal_reason: string | null;
  strategy?: StrategyType | string | null;
  fee_rate?: number | null;
  pair_symbol?: string | null;
  entry_zscore?: number | null;
  opened_at: string;
  closed_at: string | null;
}

export interface EquitySnapshot {
  id: string;
  snapshot_date: string;
  total_equity: number;
  daily_pnl: number;
}
