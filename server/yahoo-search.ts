/**
 * Ticker search for the server runner.
 *
 * In the browser the addon uses Wealthfolio's searchTicker; on the server we
 * query Yahoo Finance's search endpoint directly. Results use the same shape
 * the addon's ticker resolver expects (symbol, name, exchange, score).
 */

export interface SearchResult {
  symbol: string;
  name?: string;
  exchange?: string;
  score?: number;
  quoteType?: string;
}

export async function searchYahoo(query: string): Promise<SearchResult[]> {
  const url =
    "https://query2.finance.yahoo.com/v1/finance/search" +
    `?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0&listsCount=0`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (wealthfolio-ibkr-sync)", Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    return (data?.quotes ?? [])
      .filter((q: any) => typeof q?.symbol === "string")
      .map((q: any) => ({
        symbol: q.symbol,
        name: q.shortname ?? q.longname,
        exchange: q.exchange,
        score: q.score,
        quoteType: q.quoteType,
      }));
  } catch {
    return [];
  }
}
