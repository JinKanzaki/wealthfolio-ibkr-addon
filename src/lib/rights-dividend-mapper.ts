/**
 * Dividend Rights Mapper
 *
 * When a company offers a choice between a cash dividend and new shares
 * (scrip/DRIP election, e.g. Unilever every quarter), IBKR books the payment
 * against a temporary "dividend right" instrument instead of the share itself:
 *
 *   Symbol:           UNVB.2RTS               (the share's own row: UNA)
 *   ISIN:             NL0015074EU4            (the share: GB00BVZK7T90)
 *   SubCategory:      RIGHT                   (the share: COMMON)
 *   ListingExchange:  CORPACT                 (the share: AEB)
 *   UnderlyingSymbol: UNVB.2RTS               (the share: UNVB)
 *   Description:      "UNVB.2RTS(NL0015074EU4) EXPIRE DIVIDEND RIGHT (Ordinary Dividend)"
 *
 * Nothing in the row points to the share's ISIN. The only link is the prefix
 * before the first dot ("UNVB"), which matches the UnderlyingSymbol IBKR uses
 * on every row of the real share (trades, other dividends).
 *
 * This module rewrites such rows so they import as a dividend of the real share,
 * using identities learned from the statement itself and, optionally, from
 * identities remembered from earlier statements (the Flex period is rolling,
 * so the share's own rows can fall out of it).
 */

import type { CsvRowData } from "../presets/types";

/** Identity of a real share, keyed by IBKR's UnderlyingSymbol */
export interface UnderlyingIdentity {
  symbol: string;
  isin: string;
  listingExchange?: string;
  conid?: string;
  figi?: string;
}

export type UnderlyingMap = Record<string, UnderlyingIdentity>;

export interface RightsMappingResult {
  /** All rows, with mappable dividend-right rows rewritten to the real share */
  rows: CsvRowData[];
  /** Dividend-right rows whose share could not be identified (not imported) */
  unmapped: CsvRowData[];
  /** Rewritten rows: original rights symbol → share symbol */
  mapped: Array<{ from: string; to: string; date: string; amount: string }>;
  /** Identities known after this statement (seed + learned), for persisting */
  underlyings: UnderlyingMap;
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** True for a dividend booked against a temporary dividend-right instrument */
export function isDividendRightRow(row: CsvRowData): boolean {
  if (str(row.SubCategory).toUpperCase() !== "RIGHT") return false;
  const type = str(row["Notes/Codes"]);
  const description = str(row.Description).toUpperCase();
  return type === "Dividends" || description.includes("DIVIDEND RIGHT");
}

/** "UNVB.2RTS" → "UNVB", "UNVB.2DRT" → "UNVB" */
export function rightsBaseSymbol(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  const dot = s.indexOf(".");
  return dot > 0 ? s.slice(0, dot) : s;
}

/** Learn share identities (UnderlyingSymbol → symbol/ISIN) from non-right rows */
export function buildUnderlyingMap(rows: CsvRowData[], seed: UnderlyingMap = {}): UnderlyingMap {
  const map: UnderlyingMap = { ...seed };
  for (const row of rows) {
    if (str(row.SubCategory).toUpperCase() === "RIGHT") continue;
    if (str(row.AssetClass) !== "STK") continue;
    const underlying = str(row.UnderlyingSymbol).toUpperCase();
    const symbol = str(row.Symbol);
    const isin = str(row.ISIN);
    if (!underlying || !symbol || !isin) continue;
    map[underlying] = {
      symbol,
      isin,
      listingExchange: str(row.ListingExchange) || undefined,
      conid: str(row.Conid) || undefined,
      figi: str(row.FIGI) || undefined,
    };
  }
  return map;
}

/** Rewrite dividend-right rows to the share they belong to */
export function mapDividendRights(rows: CsvRowData[], seed: UnderlyingMap = {}): RightsMappingResult {
  const underlyings = buildUnderlyingMap(rows, seed);
  const out: CsvRowData[] = [];
  const unmapped: CsvRowData[] = [];
  const mapped: RightsMappingResult["mapped"] = [];

  for (const row of rows) {
    if (!isDividendRightRow(row)) {
      out.push(row);
      continue;
    }

    const rightsSymbol = str(row.Symbol);
    const share = underlyings[rightsBaseSymbol(rightsSymbol)];
    if (!share) {
      unmapped.push(row);
      continue;
    }

    const dividendType = str(row.DividendType) || "Ordinary Dividend";
    out.push({
      ...row,
      Symbol: share.symbol,
      ISIN: share.isin,
      SecurityID: share.isin,
      SecurityIDType: "ISIN",
      ListingExchange: share.listingExchange ?? "",
      Conid: share.conid ?? "",
      FIGI: share.figi ?? "",
      UnderlyingSymbol: rightsBaseSymbol(rightsSymbol),
      SubCategory: "COMMON",
      Description: `${share.symbol}(${share.isin}) DIVIDEND VIA RIGHT ${rightsSymbol} (${dividendType})`,
      _RIGHTS_SYMBOL: rightsSymbol,
    });
    mapped.push({
      from: rightsSymbol,
      to: share.symbol,
      date: str(row.TradeDate) || str(row.SettleDate),
      amount: str(row.TradeMoney),
    });
  }

  return { rows: out, unmapped, mapped, underlyings };
}
