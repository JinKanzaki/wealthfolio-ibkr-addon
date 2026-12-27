/**
 * Server-side IBKR → Wealthfolio sync.
 *
 * Reuses the addon's Flex fetch, parsing, ticker resolution, conversion,
 * FX splitting and deduplication, and talks to Wealthfolio through its
 * /mcp endpoint instead of the in-browser addon API.
 *
 * Usage:
 *   pnpm sync            # dry run: fetch, resolve, validate, change nothing
 *   pnpm sync --commit   # create missing accounts, import, link FX pairs
 *
 * Configuration comes from environment variables (see server/sync.env.example).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Account, ActivityImport } from "@wealthfolio/addon-sdk";
import { fetchFlexQuery, setHttpClient } from "../src/lib/flex-query-fetcher";
import { parseFlexQueryCSV } from "../src/lib/flex-csv-parser";
import { detectCurrenciesFromIBKR } from "../src/lib/currency-detector";
import { processAndResolveData } from "../src/lib/import-orchestrator";
import { filterDuplicateActivities } from "../src/lib/activity-deduplicator";
import { generateAccountNames } from "../src/lib/account-name-generator";
import type { AccountPreview } from "../src/types";
import type { UnderlyingMap } from "../src/lib/rights-dividend-mapper";
import { McpClient } from "./mcp-client";
import { searchYahoo } from "./yahoo-search";

// ---------------------------------------------------------------------------
// Configuration

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing environment variable ${name}`);
    process.exit(2);
  }
  return value;
}

const COMMIT = process.argv.includes("--commit");
const config = {
  mcpUrl: requireEnv("WF_MCP_URL"),
  mcpToken: requireEnv("WF_MCP_TOKEN"),
  flexToken: requireEnv("IBKR_FLEX_TOKEN"),
  flexQueryId: requireEnv("IBKR_FLEX_QUERY_ID"),
  accountGroup: process.env.ACCOUNT_GROUP?.trim() || "IBKR",
  logDir: process.env.SYNC_LOG_DIR?.trim() || join(process.cwd(), "sync-logs"),
};
// Share identities learned from earlier statements, needed to attribute dividends
// paid through dividend rights once the share's own rows leave the rolling Flex period
const underlyingsFile =
  process.env.SYNC_STATE_FILE?.trim() || join(config.logDir, "underlyings.json");

const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
const log = (msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`);

function loadUnderlyings(): UnderlyingMap {
  if (!existsSync(underlyingsFile)) return {};
  try {
    return JSON.parse(readFileSync(underlyingsFile, "utf8")) as UnderlyingMap;
  } catch (error) {
    throw new Error(`Cannot read ${underlyingsFile}: ${error instanceof Error ? error.message : error}`);
  }
}

function saveUnderlyings(map: UnderlyingMap): void {
  mkdirSync(join(underlyingsFile, ".."), { recursive: true });
  const tmp = `${underlyingsFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(map, null, 2));
  renameSync(tmp, underlyingsFile);
}

function saveLog(name: string, data: unknown): string {
  mkdirSync(config.logDir, { recursive: true });
  const path = join(config.logDir, `${runStamp}-${name}.json`);
  writeFileSync(path, JSON.stringify(data, null, 2));
  return path;
}

// ---------------------------------------------------------------------------
// Helpers

/** Network client for the addon's Flex fetcher, backed by Node's fetch. */
setHttpClient({
  async request({ url, method, headers, body }) {
    const res = await fetch(url, { method: method ?? "GET", headers, body });
    return {
      status: res.status,
      statusText: res.statusText,
      headers: Object.fromEntries(res.headers.entries()),
      body: await res.text(),
      ok: res.ok,
    };
  },
});

const isCashSymbol = (symbol?: string | null) => !symbol || symbol.startsWith("$CASH");

/**
 * Exchange-agnostic ticker for fingerprints: ASML.AS, ASML → ASML; BRK.B, BRK-B → BRK.
 * Tax rows count as cash: IBKR attaches the stock to withholding tax, but Wealthfolio
 * stores TAX activities without a symbol.
 */
function baseSymbol(symbol: string | null | undefined, currency: string, activityType?: string): string {
  if (isCashSymbol(symbol) || activityType === "TAX") return `$CASH-${currency}`;
  return String(symbol).toUpperCase().split(/[.\-]/)[0];
}

function toDateString(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ""));
  return match ? match[1] : String(value ?? "");
}

/** Pick the first array of objects found under common result keys. */
function findRowArray(payload: any, keys: string[]): any[] {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Wealthfolio access through MCP

const mcp = new McpClient(config.mcpUrl, config.mcpToken);

async function getAccounts(): Promise<any[]> {
  const res = await mcp.callTool("get_accounts", { displayMode: "compact", includeHidden: true });
  return findRowArray(res, ["accounts"]);
}

async function createAccount(name: string, currency: string): Promise<Account> {
  const args = {
    name,
    currency,
    group: config.accountGroup,
    accountType: "SECURITIES",
    trackingMode: "TRANSACTIONS",
  };
  const preview: any = await mcp.callTool("prepare_account_change", args);
  if (Array.isArray(preview?.errors) && preview.errors.length > 0) {
    throw new Error(`Cannot create ${name}: ${JSON.stringify(preview.errors)}`);
  }
  const result: any = await mcp.callTool("commit_account_change", args);
  if (result?.committed === false) {
    throw new Error(`Account ${name} was not created: ${JSON.stringify(result).slice(0, 500)}`);
  }
  const account = result?.account ?? result;
  if (!account?.id) throw new Error(`No account id returned for ${name}: ${JSON.stringify(result).slice(0, 500)}`);
  return account as Account;
}

/** All activities of one account, mapped to the deduplicator's fingerprint shape. */
async function getExistingFingerprints(accountId: string, currency: string) {
  const out: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const res: any = await mcp.callTool("search_activities", { accountId, page, pageSize: 200 });
    for (const a of findRowArray(res, ["activities"])) {
      out.push({
        activityDate: toDateString(a.date),
        assetId: baseSymbol(a.symbol, a.currency ?? currency, a.activityType),
        activityType: a.activityType,
        quantity: a.quantity ?? 0,
        unitPrice: a.unitPrice ?? 0,
        amount: a.amount,
        fee: a.fee ?? 0,
        currency: a.currency ?? currency,
        comment: a.notes ?? a.comment ?? "",
      });
    }
    if (!res?.totalPages || page >= res.totalPages) break;
  }
  return out;
}

/** Map an addon ActivityImport to a prepare/commit_activity_import row. */
function toImportRow(a: ActivityImport, lineNumber: number): Record<string, unknown> {
  const row: Record<string, unknown> = {
    lineNumber,
    accountId: a.accountId,
    date: toDateString(a.date),
    activityType: a.activityType,
    currency: a.currency,
    quantity: a.quantity ?? 0,
    unitPrice: a.unitPrice ?? 0,
    amount: a.amount,
    fee: a.fee ?? 0,
    comment: a.comment ?? "",
  };
  if (!isCashSymbol(a.symbol)) {
    row.symbol = a.symbol;
    row.instrumentType = (a as any).instrumentType ?? "EQUITY";
    if ((a as any).quoteCcy) row.quoteCcy = (a as any).quoteCcy;
  }
  return row;
}

const IDENTITY_FIELDS = [
  "assetId",
  "symbol",
  "instrumentType",
  "exchangeMic",
  "quoteCcy",
  "quoteMode",
  "providerId",
  "providerSymbol",
] as const;

interface ReviewedRow {
  lineNumber: number;
  invalid: boolean;
  duplicate: boolean;
  messages: string[];
  identity: Record<string, unknown>;
}

/** Interpret one row of prepare_activity_import's result, whatever its exact shape. */
function reviewRow(r: any, fallbackLine: number): ReviewedRow {
  const lineNumber = Number(r?.lineNumber ?? r?.line ?? r?.activity?.lineNumber ?? fallbackLine);
  const errors = [r?.errors, r?.validationErrors].flat().filter(Boolean);
  const warnings = [r?.warnings].flat().filter(Boolean);
  const invalid =
    r?.isValid === false || r?.valid === false || r?.status === "invalid" || errors.length > 0;
  const duplicate = Object.entries(r ?? {}).some(
    ([key, value]) => /duplicate/i.test(key) && value !== false && value !== null && value !== undefined && value !== ""
  );

  const identity: Record<string, unknown> = {};
  for (const source of [r, r?.activity, r?.row, r?.resolved, r?.asset]) {
    if (!source || typeof source !== "object") continue;
    for (const field of IDENTITY_FIELDS) {
      if (identity[field] === undefined && source[field] !== undefined && source[field] !== null) {
        identity[field] = source[field];
      }
    }
  }

  const messages = [...errors, ...warnings].map((m) => (typeof m === "string" ? m : JSON.stringify(m)));
  return { lineNumber, invalid, duplicate, messages, identity };
}

/** Link FX transfer legs imported in this run, matched by IBKR trade id. */
async function linkFxPairs(tradeIds: Set<string>): Promise<void> {
  if (tradeIds.size === 0) return;
  const pairs: { activityAId: string; activityBId: string }[] = [];

  for (const tradeId of tradeIds) {
    const res: any = await mcp.callTool("search_activities", { query: tradeId, pageSize: 20 });
    const legs = findRowArray(res, ["activities"]).filter(
      (a: any) =>
        (a.activityType === "TRANSFER_IN" || a.activityType === "TRANSFER_OUT") &&
        String(a.notes ?? a.comment ?? "").endsWith(`:${tradeId}`)
    );
    const out = legs.filter((a: any) => a.activityType === "TRANSFER_OUT");
    const inn = legs.filter((a: any) => a.activityType === "TRANSFER_IN");
    if (out.length === 1 && inn.length === 1) {
      pairs.push({ activityAId: out[0].id, activityBId: inn[0].id });
    } else {
      log(`FX ${tradeId}: found ${out.length} out / ${inn.length} in legs, not linking`);
    }
  }

  for (let i = 0; i < pairs.length; i += 100) {
    const batch = pairs.slice(i, i + 100);
    const res: any = await mcp.callTool("link_transfer_activities", { pairs: batch });
    const errors = findRowArray(res, ["errors"]);
    log(`Linked ${batch.length - errors.length}/${batch.length} FX pairs`);
    for (const e of errors) log(`  link error: ${JSON.stringify(e)}`);
  }
}

// ---------------------------------------------------------------------------
// Main

async function main(): Promise<number> {
  log(`Mode: ${COMMIT ? "COMMIT" : "dry run (pass --commit to import)"}`);

  // 1. Fetch and parse the Flex statement
  const flex = await fetchFlexQuery(
    { token: config.flexToken, queryId: config.flexQueryId },
    { onProgress: (m) => log(`Flex: ${m}`) }
  );
  if (!flex.success || !flex.csv) throw new Error(`Flex Query failed: ${flex.error ?? "no data"}`);
  const parsed = parseFlexQueryCSV(flex.csv);
  if (parsed.errors.length) log(`Parse warnings: ${parsed.errors.join("; ")}`);
  if (parsed.rows.length === 0) {
    log("No rows in the Flex statement, nothing to do");
    return 0;
  }

  const currencies = detectCurrenciesFromIBKR(parsed.rows);
  log(`Currencies in statement: ${currencies.join(", ")}`);

  // 2. Find or create one account per currency
  await mcp.connect();
  const accounts = await getAccounts();
  const accountsByCurrency = new Map<string, Account>();
  for (const expected of generateAccountNames(config.accountGroup, currencies)) {
    const existing = accounts.find((a) => a.name === expected.name && a.currency === expected.currency);
    if (existing) {
      accountsByCurrency.set(expected.currency, existing as Account);
    } else if (COMMIT) {
      const created = await createAccount(expected.name, expected.currency);
      accountsByCurrency.set(expected.currency, created);
      log(`Created account ${expected.name}`);
    } else {
      // Placeholder so conversion and FX splitting see the account during a dry run
      accountsByCurrency.set(expected.currency, {
        id: `dry-run-${expected.currency}`,
        name: expected.name,
        currency: expected.currency,
      } as Account);
      log(`Would create account ${expected.name}`);
    }
  }

  const previews: AccountPreview[] = currencies.map((currency) => ({
    currency,
    name: `${config.accountGroup} - ${currency}`,
    group: config.accountGroup,
    existingAccount: accountsByCurrency.get(currency),
  }));

  // 3. Shared addon pipeline: preprocess, resolve tickers, convert, split FX
  const processed = await processAndResolveData(parsed.rows, previews, searchYahoo as any, undefined, {
    knownUnderlyings: loadUnderlyings(),
  });
  if (processed.underlyings) saveUnderlyings(processed.underlyings);
  for (const m of processed.mappedRights ?? []) {
    log(`Dividend right ${m.from} → ${m.to} (${m.date}, ${m.amount})`);
  }
  for (const e of processed.conversionErrors) log(`Conversion error (${e.identifier}): ${e.message}`);
  // An unmatched dividend right is money that would go missing: fail the run so it shows up
  const unmatchedRights = processed.conversionErrors.filter(
    (e) => String((e.rowData as Record<string, unknown> | undefined)?.SubCategory ?? "").toUpperCase() === "RIGHT"
  ).length;
  for (const s of processed.skippedFXConversions) log(`Skipped FX conversion ${s.symbol}: ${s.reason}`);

  // 4. Assign accounts and drop activities that already exist
  const toImport: ActivityImport[] = [];
  let skippedExisting = 0;
  for (const currency of currencies) {
    const account = accountsByCurrency.get(currency);
    if (!account) continue;
    const forAccount = processed.activities
      .filter((a) => a.currency === currency)
      .map((a) => ({ ...a, accountId: account.id }));
    if (forAccount.length === 0) continue;

    const existing = account.id.startsWith("dry-run-") ? [] : await getExistingFingerprints(account.id, currency);
    const shadows = forAccount.map((a, i) => ({ ...a, symbol: baseSymbol(a.symbol, currency, a.activityType), __i: i }));
    const { unique } = filterDuplicateActivities(shadows as any, existing as any);
    const keep = (unique as any[]).map((u) => forAccount[u.__i]);
    skippedExisting += forAccount.length - keep.length;
    toImport.push(...keep);
    log(`${account.name}: ${keep.length} new, ${forAccount.length - keep.length} already in Wealthfolio`);
  }

  if (toImport.length === 0) {
    log("Nothing new to import");
    return unmatchedRights > 0 ? 1 : 0;
  }

  // 5. Validate with Wealthfolio (also resolves assets and flags its own duplicates)
  const rows = toImport.map((a, i) => toImportRow(a, i + 1));
  const realRows = rows.filter((r) => !String(r.accountId).startsWith("dry-run-"));
  if (realRows.length < rows.length) {
    log(`${rows.length - realRows.length} rows belong to accounts that don't exist yet; validated after --commit creates them`);
  }
  if (realRows.length === 0) return unmatchedRights > 0 ? 1 : 0;

  const prepared: any = await mcp.callTool("prepare_activity_import", { activities: realRows });
  log(`Validation result saved to ${saveLog("prepare", { rows: realRows, prepared })}`);

  const reviewed = findRowArray(prepared, ["rows", "activities", "results", "items"]).map((r, i) =>
    reviewRow(r, Number(realRows[i]?.lineNumber ?? i + 1))
  );
  const byLine = new Map(reviewed.map((r) => [r.lineNumber, r]));

  const invalid = reviewed.filter((r) => r.invalid);
  for (const r of reviewed) {
    if (r.messages.length) log(`Row ${r.lineNumber}${r.invalid ? " INVALID" : ""}: ${r.messages.join("; ")}`);
  }
  if (invalid.length > 0) {
    log(`${invalid.length} invalid row(s); nothing imported. Details are in the saved validation result.`);
    return 1;
  }

  const commitRows = realRows
    .filter((row) => !byLine.get(row.lineNumber as number)?.duplicate)
    .map((row) => ({ ...row, ...(byLine.get(row.lineNumber as number)?.identity ?? {}) }));
  const wfDuplicates = realRows.length - commitRows.length;
  log(`Ready: ${commitRows.length} to import, ${wfDuplicates} flagged as duplicate by Wealthfolio, ${skippedExisting} skipped as existing`);

  for (const row of commitRows) {
    log(`  ${row.date} ${row.activityType} ${row.symbol ?? "(cash)"} ${row.quantity}@${row.unitPrice} ${row.amount ?? ""} ${row.currency}`);
  }

  if (!COMMIT) {
    log("Dry run finished. Run with --commit to import.");
    return unmatchedRights > 0 ? 1 : 0;
  }
  if (commitRows.length === 0) return unmatchedRights > 0 ? 1 : 0;

  // 6. Import
  const committed: any = await mcp.callTool("commit_activity_import", { activities: commitRows });
  log(`Import result saved to ${saveLog("commit", committed)}`);
  if (committed?.summary) log(`Import summary: ${JSON.stringify(committed.summary)}`);
  const failed = findRowArray(committed, ["failed"]);
  for (const f of failed) log(`  failed: ${JSON.stringify(f)}`);
  const drafts = findRowArray(committed, ["drafts", "draftRows"]);
  for (const d of drafts) log(`  draft (needs review in Wealthfolio): ${JSON.stringify(d)}`);

  // 7. Link FX pairs imported in this run
  const tradeIds = new Set<string>();
  for (const row of commitRows) {
    const comment = String(row.comment ?? "");
    if ((row.activityType === "TRANSFER_IN" || row.activityType === "TRANSFER_OUT") && comment.startsWith("FX:")) {
      const tradeId = comment.split(":").pop();
      if (tradeId) tradeIds.add(tradeId);
    }
  }
  await linkFxPairs(tradeIds);

  return failed.length > 0 || committed?.success === false || unmatchedRights > 0 ? 1 : 0;
}

main()
  .then(async (code) => {
    await mcp.close();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    await mcp.close();
    process.exit(1);
  });
