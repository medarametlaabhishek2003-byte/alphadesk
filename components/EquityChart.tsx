"use client";

import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { EquitySnapshot } from "@/lib/types";

interface EquityChartProps {
  snapshots: EquitySnapshot[];
}

function formatINRCompact(value: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(value);
}

function formatINRFull(value: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function EquityChart({ snapshots }: EquityChartProps) {
  if (snapshots.length === 0) {
    return (
      <div className="flex h-72 w-full flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-950/40 text-center">
        <p className="text-sm font-medium text-slate-400">
          No equity snapshots recorded yet
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Run the bot during or after market scan to plot your daily equity curve.
        </p>
      </div>
    );
  }

  const data = snapshots.map((item) => ({
    snapshot_date: item.snapshot_date,
    total_equity: Number(item.total_equity),
    daily_pnl: Number(item.daily_pnl),
  }));

  return (
    <div className="h-72 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart
          data={data}
          margin={{ top: 10, right: 16, left: 8, bottom: 4 }}
        >
          <CartesianGrid
            strokeDasharray="3 3"
            stroke="#1e293b"
            vertical={false}
          />
          <XAxis
            dataKey="snapshot_date"
            stroke="#64748b"
            fontSize={12}
            tickLine={false}
            axisLine={{ stroke: "#1e293b" }}
          />
          <YAxis
            stroke="#64748b"
            fontSize={12}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => formatINRCompact(Number(v))}
            width={78}
            domain={["auto", "auto"]}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#0f172a",
              borderColor: "#1e293b",
              borderRadius: "0.75rem",
              color: "#f8fafc",
              fontSize: "12px",
            }}
            labelStyle={{ color: "#94a3b8", marginBottom: "4px" }}
            formatter={(value, name) => {
              const num = Number(value ?? 0);
              if (name === "total_equity") {
                return [formatINRFull(num), "Total Equity"];
              }
              return [formatINRFull(num), "Daily P&L"];
            }}
          />
          <Line
            type="monotone"
            dataKey="total_equity"
            stroke="#10b981"
            strokeWidth={2.5}
            dot={{ r: 3.5, fill: "#10b981", stroke: "#022c22", strokeWidth: 2 }}
            activeDot={{ r: 5.5, fill: "#34d399", stroke: "#064e3b" }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
