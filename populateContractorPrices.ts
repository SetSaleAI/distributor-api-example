#!/usr/bin/env ts-node

/**
 * SetSale Price Updater
 *
 * Reads contractor externalIds + prices from a CSV file and bulk-syncs them
 * to SetSale via POST /distributor/prices/import.
 *
 * CSV layout:
 *   Row 0: "Model Number", contractorExternalId, contractorExternalId, ...
 *   Row 1 (optional): <blank>, contractorName, contractorName, ...
 *   Data rows: modelNumber, price, price, ...
 *
 *   The contractor name row is optional. If row 1 column A is a model number,
 *   parsing starts there and contractor names are left blank in logs.
 *
 * Semantics:
 *   - A priced cell is upserted (created or updated, deleted=false).
 *   - A BLANK cell for a SKU listed in the file is treated as "this contractor
 *     cannot sell this part" and sent as deleted=true. Equipment that isn't in
 *     the contractor's catalog is silently skipped server-side. Use --no-prune
 *     to suppress deletes if you only want additive upserts.
 *   - SKUs not present in the spreadsheet at all are NEVER touched.
 *
 * Usage:
 *   npm run populate-prices
 *   npm run populate-prices:execute
 *   npm run populate-prices -- --file ./other.csv --contractor 12345
 *
 * Defaults: reads data.csv and SETSALE_API_KEY from .env in this script's directory.
 */

import * as fs from "fs";
import * as path from "path";
import { program } from "commander";
import axios, { isAxiosError, type AxiosInstance } from "axios";
import { parse } from "csv-parse/sync";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SpreadsheetContractor {
  externalId: string;
  contractorName: string;
  colIndex: number;
}

interface PriceCell {
  externalId: string;
  contractorName: string;
  modelNumber: string;
  price: number | null; // null = blank cell (i.e. contractor can't sell this SKU)
  skipReason?: string; // set for invalid/conflicting data that must not become a delete
}

interface ParsedSpreadsheet {
  contractors: SpreadsheetContractor[];
  modelNumbers: string[];
  cells: PriceCell[];
  dedupedSkus: { modelNumber: string; rows: number[] }[];
  conflictingDuplicates: {
    modelNumber: string;
    contractorExternalId: string;
    prices: number[];
  }[];
  nonNumericCells: { externalId: string; modelNumber: string; raw: unknown }[];
}

interface ResolvedPriceItem {
  contractorId: string; // SetSale internal id (or unresolved externalId)
  externalId: string; // ID from spreadsheet
  contractorName: string;
  modelNumber: string;
  price: number;
  deleted: boolean;
}

interface SetSaleContractor {
  id: string;
  name: string;
  externalId: string | null;
  exclusiveLicense: boolean;
}

interface ImportPriceItem {
  contractorId: string;
  modelNumber: string;
  price: number;
  deleted: boolean;
}

interface SkippedItem extends ImportPriceItem {
  reason: string;
}

interface ImportResponse {
  requestId: string;
  created: number;
  updated: number;
  deleted: number;
  skipped: SkippedItem[];
  errors: (ImportPriceItem & { error?: string })[];
}

interface BatchLogEntry {
  batch: number;
  records: number;
  ok: boolean;
  response?: ImportResponse;
  error?: { status?: number | string; message: string };
  payloadSample: ImportPriceItem[]; // first 5 records for diagnostics
}

const SCRIPT_DIR = __dirname;
const DEFAULT_DATA_FILE = path.join(SCRIPT_DIR, "data.csv");
const DEFAULT_ENV_FILE = path.join(SCRIPT_DIR, ".env");
const PRIMARY_API_KEY_ENV = "SETSALE_API_KEY";
const LEGACY_API_KEY_ENV = "API_KEY";

function loadEnvFile(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function isBlankCell(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === "") return true;
  const s = String(raw).trim().toUpperCase();
  return s === "#N/A" || s === "#NA" || s === "N/A";
}

function isModelNumberHeader(cell: unknown): boolean {
  return String(cell ?? "").trim().toLowerCase() === "model number";
}

/** True when row 1 is the optional contractor-name row (blank col A, mostly text in cols B+). */
function looksLikeContractorNameRow(
  row: (string | number | null)[],
): boolean {
  const first = row[0];
  if (first !== null && first !== undefined && String(first).trim() !== "") {
    return false;
  }

  let numericCount = 0;
  let nonEmpty = 0;
  for (let col = 1; col < row.length; col++) {
    const raw = row[col];
    if (isBlankCell(raw)) continue;
    nonEmpty++;
    const s = String(raw).trim();
    const n = Number(s);
    if (Number.isFinite(n) && /^-?\d+(\.\d+)?$/.test(s)) numericCount++;
  }

  if (nonEmpty === 0) return true;
  return numericCount < nonEmpty / 2;
}

function cellKey(externalId: string, modelNumber: string): string {
  return `${externalId}\0${modelNumber}`;
}

function readSpreadsheetRows(filePath: string): (string | number | null)[][] {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".csv") {
    throw new Error(
      `Unsupported file type "${ext}". Expected a .csv file (e.g. data.csv).`,
    );
  }

  const content = fs.readFileSync(filePath, "utf8");
  const rows = parse(content, {
    bom: true,
    relax_column_count: true,
    skip_empty_lines: true,
  }) as string[][];

  return rows.map((row) =>
    row.map((field) => {
      const trimmed = field.trim();
      return trimmed === "" ? null : trimmed;
    }),
  );
}

// ─── Spreadsheet parsing ──────────────────────────────────────────────────────

function parseSpreadsheet(filePath: string): ParsedSpreadsheet {
  const rows = readSpreadsheetRows(filePath);

  if (rows.length < 2) {
    throw new Error(
      "Spreadsheet must have at least 2 rows (contractor ID row + data rows)",
    );
  }

  const idRow = rows[0];
  if (!isModelNumberHeader(idRow[0])) {
    throw new Error(
      'First row must start with "Model Number" in column A',
    );
  }

  const hasNameRow = rows.length > 1 && looksLikeContractorNameRow(rows[1]);
  const nameRow = hasNameRow ? rows[1] : [];
  const dataStartRow = hasNameRow ? 2 : 1;

  if (rows.length <= dataStartRow) {
    throw new Error("Spreadsheet has no price data rows");
  }

  const contractors: SpreadsheetContractor[] = [];
  for (let col = 1; col < idRow.length; col++) {
    const rawId = idRow[col];
    if (rawId === null || rawId === undefined || rawId === "") continue;
    contractors.push({
      externalId: String(rawId).trim(),
      contractorName: String(nameRow[col] ?? "").trim(),
      colIndex: col,
    });
  }

  if (contractors.length === 0) {
    throw new Error("No contractor IDs found in row 1 of the spreadsheet");
  }

  // First pass: collect all rows per (contractor, modelNumber) and detect SKU
  // duplicates / conflicts.
  const modelToOccurrences = new Map<
    string,
    { rowNumber: number; pricesByContractor: Map<string, number | null> }[]
  >();
  const nonNumericCells: ParsedSpreadsheet["nonNumericCells"] = [];
  const nonNumericCellKeys = new Set<string>();

  for (let rowIdx = dataStartRow; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const modelNumber = row[0] ? String(row[0]).trim() : null;
    if (!modelNumber) continue;

    const pricesByContractor = new Map<string, number | null>();
    for (const c of contractors) {
      const raw = row[c.colIndex];
      if (isBlankCell(raw)) {
        pricesByContractor.set(c.externalId, null);
        continue;
      }
      const price = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(price) || price < 0) {
        nonNumericCells.push({
          externalId: c.externalId,
          modelNumber,
          raw,
        });
        nonNumericCellKeys.add(cellKey(c.externalId, modelNumber));
        pricesByContractor.set(c.externalId, null);
        continue;
      }
      pricesByContractor.set(c.externalId, price);
    }

    const list = modelToOccurrences.get(modelNumber) ?? [];
    list.push({ rowNumber: rowIdx + 1, pricesByContractor });
    modelToOccurrences.set(modelNumber, list);
  }

  // Second pass: resolve duplicate SKUs by merging matching prices and surfacing
  // conflicts (different non-null prices for the same contractor across copies).
  const dedupedSkus: ParsedSpreadsheet["dedupedSkus"] = [];
  const conflictingDuplicates: ParsedSpreadsheet["conflictingDuplicates"] = [];
  const cells: PriceCell[] = [];
  const modelNumbers: string[] = [];

  for (const [modelNumber, occurrences] of modelToOccurrences) {
    modelNumbers.push(modelNumber);
    if (occurrences.length > 1) {
      dedupedSkus.push({
        modelNumber,
        rows: occurrences.map((o) => o.rowNumber),
      });
    }

    for (const c of contractors) {
      const key = cellKey(c.externalId, modelNumber);
      const pricesAcrossOccurrences = occurrences
        .map((o) => o.pricesByContractor.get(c.externalId))
        .filter((p): p is number => p != null);

      const uniquePrices = Array.from(new Set(pricesAcrossOccurrences));

      let resolvedPrice: number | null;
      let skipReason: string | undefined;
      if (uniquePrices.length === 0) {
        resolvedPrice = null;
        if (nonNumericCellKeys.has(key)) {
          skipReason = "Invalid or negative price";
        }
      } else if (uniquePrices.length === 1) {
        resolvedPrice = uniquePrices[0];
      } else {
        conflictingDuplicates.push({
          modelNumber,
          contractorExternalId: c.externalId,
          prices: uniquePrices,
        });
        resolvedPrice = null;
        skipReason = "Conflicting duplicate prices";
      }

      cells.push({
        externalId: c.externalId,
        contractorName: c.contractorName,
        modelNumber,
        price: resolvedPrice,
        skipReason,
      });
    }
  }

  return {
    contractors,
    modelNumbers,
    cells,
    dedupedSkus,
    conflictingDuplicates,
    nonNumericCells,
  };
}

// ─── API helpers ──────────────────────────────────────────────────────────────

function createClient(apiKey: string, baseUrl: string): AxiosInstance {
  return axios.create({
    baseURL: baseUrl,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    timeout: 60_000,
  });
}

async function listContractors(
  client: AxiosInstance,
): Promise<SetSaleContractor[]> {
  const res = await client.get<SetSaleContractor[]>("/distributor/contractors");
  return res.data;
}

async function importPrices(
  client: AxiosInstance,
  prices: ImportPriceItem[],
): Promise<ImportResponse> {
  const res = await client.post<ImportResponse>("/distributor/prices/import", {
    prices,
  });
  return res.data;
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveInt(
  raw: string,
  flag: string,
  { min = 1, max = Infinity }: { min?: number; max?: number } = {},
): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(
      `Invalid value for ${flag}: "${raw}". Expected an integer between ${min} and ${max === Infinity ? "∞" : max}.`,
    );
  }
  return n;
}

function describeAxiosError(error: unknown): {
  status?: number;
  message: string;
} {
  if (isAxiosError(error)) {
    const status = error.response?.status;
    const data = error.response?.data as { message?: string } | undefined;
    const message =
      data?.message ?? error.response?.statusText ?? error.message ?? "Error";
    return { status, message };
  }
  if (error instanceof Error) return { message: error.message };
  return { message: String(error) };
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

// ─── Summary ──────────────────────────────────────────────────────────────────

function printSummary(
  totals: {
    created: number;
    updated: number;
    deleted: number;
    skipped: number;
    errors: number;
  },
  batchErrors: string[],
  skippedReasons: Map<string, number>,
): void {
  console.log("\n─────────────────────────────────────────────");
  console.log("Final Summary");
  console.log(`  Created : ${formatNumber(totals.created)}`);
  console.log(`  Updated : ${formatNumber(totals.updated)}`);
  console.log(`  Deleted : ${formatNumber(totals.deleted)}`);
  console.log(`  Skipped : ${formatNumber(totals.skipped)}`);
  console.log(`  Errors  : ${formatNumber(totals.errors)}`);

  if (skippedReasons.size > 0) {
    console.log("\nTop skip reasons:");
    const sorted = Array.from(skippedReasons.entries()).sort(
      ([, a], [, b]) => b - a,
    );
    for (const [reason, count] of sorted.slice(0, 10)) {
      console.log(`  ${formatNumber(count).padStart(6)}  ${reason}`);
    }
  }

  if (batchErrors.length > 0) {
    console.log("\nBatch-level errors:");
    batchErrors.forEach((e) => console.log(`  • ${e}`));
  }
  console.log("─────────────────────────────────────────────\n");
}

// ─── Main ─────────────────────────────────────────────────────────────────────

loadEnvFile(DEFAULT_ENV_FILE);

program
  .name("populateContractorPrices")
  .description(
    "Bulk-update SetSale contractor prices from data.csv (or another CSV file)",
  )
  .option(
    "-f, --file <path>",
    "Path to the price spreadsheet (CSV)",
    DEFAULT_DATA_FILE,
  )
  .option(
    "-k, --api-key <key>",
    "SetSale distributor API key (falls back to SETSALE_API_KEY from .env or env)",
  )
  .option(
    "-b, --base-url <url>",
    "SetSale API base URL",
    "https://app.setsale.ai/customer-api",
  )
  .option(
    "-c, --contractor <externalId>",
    "Only update a single contractor (by externalId)",
  )
  .option(
    "-n, --dry-run",
    "Parse and print what would be sent without calling the API (default)",
  )
  .option(
    "--execute",
    "Send the import to SetSale. Required for live API writes.",
  )
  .option(
    "--no-prune",
    "Do NOT send delete=true for blank cells (additive-only sync)",
  )
  .option("--batch-size <n>", "Records per import batch (max 1000)", "1000")
  .option("--delay <ms>", "Milliseconds between batches", "500")
  .option("--log-file <path>", "Write full per-batch results to a JSON file");

program.parse();

const opts = program.opts<{
  file: string;
  apiKey?: string;
  baseUrl: string;
  contractor?: string;
  dryRun?: boolean;
  execute?: boolean;
  prune: boolean; // commander negates --no-prune to opts.prune
  batchSize: string;
  delay: string;
  logFile?: string;
}>();

void (async () => {
  // ── Validate args ───────────────────────────────────────────────────────────
  let batchSize: number;
  let delayMs: number;
  if (opts.dryRun && opts.execute) {
    console.error("Argument error: use either --dry-run or --execute, not both.");
    process.exit(1);
  }

  const dryRun = opts.dryRun || !opts.execute;
  try {
    batchSize = parsePositiveInt(opts.batchSize, "--batch-size", {
      min: 1,
      max: 1000,
    });
    delayMs = parsePositiveInt(opts.delay, "--delay", { min: 0 });
  } catch (error) {
    const { message } = describeAxiosError(error);
    console.error(`Argument error: ${message}`);
    process.exit(1);
  }

  const apiKey =
    opts.apiKey ??
    process.env[PRIMARY_API_KEY_ENV] ??
    process.env[LEGACY_API_KEY_ENV];
  if (!apiKey && !dryRun) {
    console.error(
      "Missing API key. Pass --api-key or set SETSALE_API_KEY in .env or the environment.",
    );
    process.exit(1);
  }

  // ── Parse spreadsheet ───────────────────────────────────────────────────────
  const filePath = path.resolve(opts.file);
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}`);
    process.exit(1);
  }

  console.log(`\nParsing: ${filePath}`);
  let parsed: ParsedSpreadsheet;
  try {
    parsed = parseSpreadsheet(filePath);
  } catch (error) {
    const { message } = describeAxiosError(error);
    console.error(`Failed to parse spreadsheet: ${message}`);
    process.exit(1);
  }

  console.log(
    `  ${formatNumber(parsed.contractors.length)} contractor(s), ` +
    `${formatNumber(parsed.modelNumbers.length)} unique SKU(s)`,
  );

  // ── Surface data quality issues ─────────────────────────────────────────────
  if (parsed.dedupedSkus.length > 0) {
    console.log(
      `\nDuplicate SKU rows found: ${parsed.dedupedSkus.length} ` +
      `(merged into a single entry per contractor):`,
    );
    for (const dup of parsed.dedupedSkus) {
      console.log(
        `  ${dup.modelNumber}  (rows ${dup.rows.join(", ")})`,
      );
    }
  }

  if (parsed.conflictingDuplicates.length > 0) {
    console.log(
      `\nConflicting duplicate SKUs (different prices for same contractor) ` +
      `- these will be SKIPPED:`,
    );
    for (const c of parsed.conflictingDuplicates) {
      console.log(
        `  ${c.modelNumber}  contractor ${c.contractorExternalId}: ${c.prices.join(" vs ")}`,
      );
    }
  }

  if (parsed.nonNumericCells.length > 0) {
    console.log(
      `\nNon-numeric / negative price cells skipped, not deleted: ${parsed.nonNumericCells.length}`,
    );
    for (const c of parsed.nonNumericCells.slice(0, 10)) {
      console.log(
        `  ${c.externalId} / ${c.modelNumber}: ${JSON.stringify(c.raw)}`,
      );
    }
    if (parsed.nonNumericCells.length > 10) {
      console.log(`  ... and ${parsed.nonNumericCells.length - 10} more`);
    }
  }

  // ── Optionally filter to one contractor ─────────────────────────────────────
  let cells = parsed.cells;
  if (opts.contractor) {
    cells = cells.filter((cell) => cell.externalId === opts.contractor);
    if (cells.length === 0) {
      console.error(`\nNo cells found for externalId: ${opts.contractor}`);
      process.exit(1);
    }
    console.log(
      `\nFiltered to contractor "${opts.contractor}": ${cells.length} cells`,
    );
  }

  // ── Build the upsert / delete records ───────────────────────────────────────
  const upsertCells = cells.filter(
    (cell): cell is PriceCell & { price: number } =>
      cell.price != null && !cell.skipReason,
  );
  const deleteCells = opts.prune
    ? cells.filter((cell) => cell.price == null && !cell.skipReason)
    : [];
  const skippedInputCells = cells.filter((cell) => cell.skipReason);

  console.log(
    `\n${formatNumber(upsertCells.length)} upsert(s), ` +
    `${formatNumber(deleteCells.length)} delete(s)` +
    `${opts.prune ? "" : " (--no-prune)"}`,
  );
  if (skippedInputCells.length > 0) {
    console.log(
      `${formatNumber(skippedInputCells.length)} input cell(s) skipped before import due to invalid/conflicting data`,
    );
  }

  const uniqueExternalIds = Array.from(
    new Set([
      ...upsertCells.map((c) => c.externalId),
      ...deleteCells.map((c) => c.externalId),
    ]),
  );

  // ── Dry run ─────────────────────────────────────────────────────────────────
  if (dryRun) {
    console.log("\nDRY RUN - no API calls will be made\n");
    console.log("Sample upserts (first 5):");
    upsertCells.slice(0, 5).forEach((cell) => {
      console.log(
        `  { contractorId: "${cell.externalId}", modelNumber: "${cell.modelNumber}", price: ${cell.price}, deleted: false }  [${cell.contractorName}]`,
      );
    });
    if (deleteCells.length > 0) {
      console.log("\nSample deletes (first 5):");
      deleteCells.slice(0, 5).forEach((cell) => {
        console.log(
          `  { contractorId: "${cell.externalId}", modelNumber: "${cell.modelNumber}", price: 0, deleted: true }  [${cell.contractorName}]`,
        );
      });
    }
    if (skippedInputCells.length > 0) {
      console.log("\nSample skipped input cells (first 5):");
      skippedInputCells.slice(0, 5).forEach((cell) => {
        console.log(
          `  { contractorId: "${cell.externalId}", modelNumber: "${cell.modelNumber}", reason: "${cell.skipReason}" }  [${cell.contractorName}]`,
        );
      });
    }
    const total = upsertCells.length + deleteCells.length;
    console.log(
      `\nWould send ${formatNumber(total)} record(s) in ${Math.ceil(total / batchSize)} batch(es) of up to ${batchSize}.`,
    );
    console.log("Re-run with --execute to send the import to SetSale.");
    process.exit(0);
  }

  // ── Resolve externalIds → internal contractor IDs (sanity check) ────────────
  if (!apiKey) throw new Error("apiKey unexpectedly missing"); // narrowed for TS
  const client = createClient(apiKey, opts.baseUrl);

  console.log("\nFetching contractor list from SetSale...");
  let allContractors: SetSaleContractor[];
  try {
    allContractors = await listContractors(client);
  } catch (error) {
    const { status, message } = describeAxiosError(error);
    console.error(
      `Failed to fetch contractors: ${status ?? ""} ${message}`.trim(),
    );
    process.exit(1);
  }
  console.log(`  Found ${allContractors.length} linked contractor(s)`);

  const externalToInternal = new Map<string, string>();
  for (const c of allContractors) {
    if (c.externalId) externalToInternal.set(c.externalId.trim(), c.id);
    externalToInternal.set(c.id.trim(), c.id);
  }

  const unmatched = uniqueExternalIds.filter(
    (id) => !externalToInternal.has(id),
  );
  if (unmatched.length > 0) {
    console.log(
      `\nWARNING: ${unmatched.length} spreadsheet contractor ID(s) did not match ` +
      `a SetSale-linked contractor. These will still be sent (the server resolves ` +
      `by externalId too) but rows that can't be matched server-side will be skipped:`,
    );
    for (const id of unmatched) console.log(`  • ${id}`);
  }

  // ── Build records (resolved or raw externalId) ──────────────────────────────
  const buildItem = (
    cell: PriceCell,
    deleted: boolean,
    price: number,
  ): ResolvedPriceItem => ({
    contractorId: externalToInternal.get(cell.externalId) ?? cell.externalId,
    externalId: cell.externalId,
    contractorName: cell.contractorName,
    modelNumber: cell.modelNumber,
    price,
    deleted,
  });

  const records: ResolvedPriceItem[] = [
    ...upsertCells.map((cell) => buildItem(cell, false, cell.price)),
    ...deleteCells.map((cell) => buildItem(cell, true, 0)),
  ];

  if (records.length === 0) {
    console.error("\nNothing to send. Aborting.");
    process.exit(1);
  }

  // ── Send batches ────────────────────────────────────────────────────────────
  const batches = chunk(records, batchSize);
  const totals = {
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: 0,
  };
  const batchErrors: string[] = [];
  const skippedReasons = new Map<string, number>();
  const log: BatchLogEntry[] = [];

  console.log(
    `\nSending ${formatNumber(records.length)} record(s) in ${batches.length} batch(es) of up to ${batchSize}...\n`,
  );

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const label = `Batch ${i + 1}/${batches.length} (${batch.length} records)`;
    const payload: ImportPriceItem[] = batch.map((r) => ({
      contractorId: r.contractorId,
      modelNumber: r.modelNumber,
      price: r.price,
      deleted: r.deleted,
    }));

    try {
      process.stdout.write(`  ${label} ...`);
      const response = await importPrices(client, payload);

      totals.created += response.created ?? 0;
      totals.updated += response.updated ?? 0;
      totals.deleted += response.deleted ?? 0;
      totals.skipped += response.skipped?.length ?? 0;
      totals.errors += response.errors?.length ?? 0;

      const skippedCount = response.skipped?.length ?? 0;
      const errorCount = response.errors?.length ?? 0;
      console.log(
        ` OK  created:${response.created} updated:${response.updated} deleted:${response.deleted} skipped:${skippedCount} errors:${errorCount}`,
      );

      for (const s of response.skipped ?? []) {
        skippedReasons.set(s.reason, (skippedReasons.get(s.reason) ?? 0) + 1);
      }

      log.push({
        batch: i + 1,
        records: batch.length,
        ok: true,
        response,
        payloadSample: payload.slice(0, 5),
      });
    } catch (error) {
      const { status, message } = describeAxiosError(error);
      console.log(` FAIL  ${status ?? ""} ${message}`.trim());
      batchErrors.push(`${label}: ${status ?? ""} ${message}`.trim());
      totals.errors += batch.length;

      log.push({
        batch: i + 1,
        records: batch.length,
        ok: false,
        error: { status, message },
        payloadSample: payload.slice(0, 5),
      });
    }

    if (delayMs > 0 && i < batches.length - 1) await sleep(delayMs);
  }

  if (opts.logFile) {
    fs.writeFileSync(opts.logFile, JSON.stringify(log, null, 2));
    console.log(`\nFull per-batch results written to: ${opts.logFile}`);
  }

  printSummary(totals, batchErrors, skippedReasons);
  process.exit(batchErrors.length > 0 || totals.errors > 0 ? 1 : 0);
})();
