import { NextResponse } from "next/server";

export async function GET(request: Request) {
    const { searchParams } = new URL(request.url);
    const symbolsParam = searchParams.get("symbols");
    if (!symbolsParam) return NextResponse.json({ prices: {} });

    const symbols = symbolsParam
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const prices: Record<string, number> = {};

    await Promise.all(
        symbols.map(async (symbol) => {
            try {
                const res = await fetch(
                    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1m&range=1d`,
                    { cache: "no-store" }
                );
                const data = await res.json();
                const price = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
                if (typeof price === "number") prices[symbol] = price;
            } catch {
                // Ignore single-ticker errors
            }
        })
    );

    return NextResponse.json({ prices });
}