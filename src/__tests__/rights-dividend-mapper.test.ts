/**
 * Dividends paid through dividend-right instruments (scrip/DRIP elections).
 *
 * Fixture rows follow the exact layout of a real Flex statement, with all
 * account-specific values (account, quantities, prices, amounts, order and
 * transaction IDs) replaced: Unilever's Q2 and Q3 2026 dividends were booked
 * by IBKR as UNVB.2DRT and UNVB.2RTS with temporary rights ISINs, and were
 * silently dropped before.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFlexQueryCSV } from "../lib/flex-csv-parser";
import { processAndResolveData } from "../lib/import-orchestrator";
import {
  buildUnderlyingMap,
  isDividendRightRow,
  mapDividendRights,
  rightsBaseSymbol,
} from "../lib/rights-dividend-mapper";

const csv = readFileSync(join(__dirname, "fixtures", "flex-dividend-rights.csv"), "utf8");
const rows = () => parseFlexQueryCSV(csv).rows;

const previews = ["EUR"].map((currency) => ({
  currency,
  name: `IBKR - ${currency}`,
  group: "IBKR",
  existingAccount: { id: `acc-${currency}`, name: `IBKR - ${currency}`, currency },
})) as any;

const search = async (query: string) => {
  if (query.includes("GB00BVZK7T90")) return [{ symbol: "UNA.AS", exchange: "AMS" }];
  if (query.includes("NL0010273215")) return [{ symbol: "ASML.AS", exchange: "AMS" }];
  return [];
};

const dividends = (activities: any[]) =>
  activities
    .filter((a) => a.activityType === "DIVIDEND")
    .map((a) => ({ symbol: a.symbol, date: String(a.date).slice(0, 10), amount: Number(a.amount), currency: a.currency }));

describe("rights-dividend-mapper", () => {
  it("derives the share's underlying symbol from the rights symbol", () => {
    expect(rightsBaseSymbol("UNVB.2RTS")).toBe("UNVB");
    expect(rightsBaseSymbol("UNVB.2DRT")).toBe("UNVB");
    expect(rightsBaseSymbol("unvb.2rts")).toBe("UNVB");
  });

  it("recognises dividend-right rows and nothing else", () => {
    const all = rows();
    const rights = all.filter(isDividendRightRow).map((r) => r.Symbol);
    expect(rights).toEqual(["UNVB.2DRT", "UNVB.2RTS"]);
  });

  it("learns share identities from the share's own rows", () => {
    const map = buildUnderlyingMap(rows());
    expect(map.UNVB).toMatchObject({ symbol: "UNA", isin: "GB00BVZK7T90", listingExchange: "AEB" });
    expect(map["UNVB.2RTS"]).toBeUndefined();
  });

  it("reports rights it cannot attribute instead of guessing", () => {
    const withoutShare = rows().filter((r) => r.Symbol !== "UNA");
    const result = mapDividendRights(withoutShare);
    expect(result.unmapped.map((r) => r.Symbol)).toEqual(["UNVB.2DRT", "UNVB.2RTS"]);
    expect(result.mapped).toEqual([]);
  });
});

describe("import pipeline with dividend rights", () => {
  it("imports both Unilever dividends as dividends of UNA", async () => {
    const result = await processAndResolveData(rows() as any, previews, search as any);
    const una = dividends(result.activities).filter((d) => d.symbol === "UNA.AS");
    expect(una).toEqual([
      { symbol: "UNA.AS", date: "2026-09-21", amount: 12.34, currency: "EUR" },
      { symbol: "UNA.AS", date: "2026-12-22", amount: 23.45, currency: "EUR" },
    ]);
    expect(result.activities.some((a: any) => String(a.symbol).includes("RTS") || String(a.symbol).includes("DRT"))).toBe(false);
    expect(result.conversionErrors).toEqual([]);
    expect(result.mappedRights?.map((m) => `${m.from}->${m.to}`)).toEqual(["UNVB.2DRT->UNA", "UNVB.2RTS->UNA"]);
  });

  it("leaves ordinary dividends unchanged", async () => {
    const result = await processAndResolveData(rows() as any, previews, search as any);
    expect(dividends(result.activities).filter((d) => d.symbol === "ASML.AS")).toEqual([
      { symbol: "ASML.AS", date: "2026-08-06", amount: 5.64, currency: "EUR" },
    ]);
  });

  it("uses remembered identities when the share's rows are outside the statement period", async () => {
    const first = await processAndResolveData(rows() as any, previews, search as any);
    const later = rows().filter((r) => r.Symbol !== "UNA");
    const result = await processAndResolveData(later as any, previews, search as any, undefined, {
      knownUnderlyings: first.underlyings,
    });
    expect(dividends(result.activities).filter((d) => d.symbol === "UNA.AS")).toHaveLength(2);
    expect(result.conversionErrors).toEqual([]);
  });

  it("surfaces unattributable rights as conversion errors, never silently", async () => {
    const later = rows().filter((r) => r.Symbol !== "UNA");
    const result = await processAndResolveData(later as any, previews, search as any);
    expect(result.conversionErrors.map((e) => e.identifier)).toEqual(["UNVB.2DRT", "UNVB.2RTS"]);
    expect(result.conversionErrors[0].message).toContain("12.34 EUR");
    expect(dividends(result.activities).some((d) => d.symbol !== "ASML.AS")).toBe(false);
  });
});
