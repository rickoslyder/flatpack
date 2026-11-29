/**
 * XLSX/XLS to Markdown converter
 * Validates ZIP safety before delegating OOXML workbooks to SheetJS.
 */

import type { ConversionResult, ConversionOptions, ConversionMetadata } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { CANONICAL_ZIP_SAFETY_LIMITS } from "../state/index.js";
import {
  assertSafeZipArchive,
  countWords,
  hasZipEocdSignature,
  isOle2Buffer,
  isZipBuffer,
} from "../utils/index.js";

interface WorkBook {
  SheetNames: string[];
  Sheets: Record<string, WorkSheet>;
}

interface WorkSheet {
  [key: string]: CellObject | unknown;
}

interface CellObject {
  t: string;
  v: unknown;
  w?: string;
}

interface XLSXModule {
  read: (data: ArrayBuffer, opts?: { type: string }) => WorkBook;
  utils: {
    sheet_to_json: <T>(sheet: WorkSheet, opts?: { header?: number | string; raw?: boolean }) => T[];
    decode_range: (range: string) => { s: { r: number; c: number }; e: { r: number; c: number } };
  };
}

/**
 * Convert XLSX/XLS to Markdown tables
 */
export async function convertXlsx(
  content: Uint8Array,
  filename: string,
  options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    if (content.byteLength > CANONICAL_ZIP_SAFETY_LIMITS.maxArchiveBytes) {
      return failureResult(
        `Spreadsheet size (${content.byteLength} bytes) exceeds safety limit`
      );
    }

    const isXlsxExtension = filename.toLowerCase().endsWith(".xlsx");
    const looksLikeZip = isZipBuffer(content) || hasZipEocdSignature(content);
    // Always enforce ZIP safety (including rejecting SFX preambles and spoofed bombs)
    // for .xlsx files or any payload carrying a ZIP signature/EOCD. Only legacy
    // OLE2/CFB .xls files without any ZIP EOCD bypass ZIP inspection.
    if (looksLikeZip || isXlsxExtension || !isOle2Buffer(content)) {
      assertSafeZipArchive(content);
    }

    let XLSX: XLSXModule;
    try {
      XLSX = (await import("xlsx")) as unknown as XLSXModule;
    } catch {
      return failureResult(
        "xlsx is required for spreadsheet conversion. Install with: pnpm add xlsx"
      );
    }

    const arrayBuffer = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength
    ) as ArrayBuffer;

    const workbook = XLSX.read(arrayBuffer, { type: "array" });
    const warnings: string[] = [];
    const markdownParts: string[] = [];

    const maxTableWidth = options?.maxTableWidth || 120;

    for (const sheetName of workbook.SheetNames) {
      const sheet = Object.prototype.hasOwnProperty.call(workbook.Sheets, sheetName)
        ? workbook.Sheets[sheetName]
        : undefined;
      if (!sheet) continue;

      markdownParts.push(`## ${sheetName}\n`);

      const rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false });

      if (rows.length === 0) {
        markdownParts.push("*Empty sheet*\n");
        continue;
      }

      const maxCols = Math.max(...rows.map((r) => r?.length || 0));
      if (maxCols > 20) {
        warnings.push(`Sheet "${sheetName}" has ${maxCols} columns, output may be wide`);
      }

      if (rows.length > 1000) {
        warnings.push(`Sheet "${sheetName}" has ${rows.length} rows, truncating to 1000`);
        rows.length = 1000;
      }

      const table = generateMarkdownTable(rows, maxTableWidth);
      markdownParts.push(table);
      markdownParts.push("\n");
    }

    const markdown = markdownParts.join("\n");
    const wordCount = countWords(markdown);

    const metadata: ConversionMetadata = {
      sheetNames: workbook.SheetNames,
    };

    return successResult(markdown, wordCount, warnings, metadata);
  } catch (error) {
    return failureResult(
      `Failed to convert spreadsheet: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

function generateMarkdownTable(rows: (string | undefined)[][], maxWidth: number): string {
  if (rows.length === 0) return "";

  const colCount = Math.max(...rows.map((r) => r?.length || 0));
  if (colCount === 0) return "";

  const normalizedRows = rows.map((row) => {
    const normalized: string[] = Array(colCount).fill("");
    if (row) {
      for (let i = 0; i < row.length; i++) {
        normalized[i] = String(row[i] ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      }
    }
    return normalized;
  });

  const colWidths: number[] = Array(colCount).fill(3);
  for (const row of normalizedRows) {
    for (let i = 0; i < colCount; i++) {
      colWidths[i] = Math.max(colWidths[i]!, (row[i]?.length || 0) + 2);
    }
  }

  const totalWidth = colWidths.reduce((a, b) => a + b, 0) + colCount + 1;
  if (totalWidth > maxWidth && colCount > 1) {
    const maxColWidth = Math.max(3, Math.floor((maxWidth - colCount - 1) / colCount));
    for (let i = 0; i < colCount; i++) {
      if (colWidths[i]! > maxColWidth) {
        colWidths[i] = maxColWidth;
      }
    }
  }

  const lines: string[] = [];

  const header = normalizedRows[0] || [];
  lines.push("| " + header.map((cell, i) => padCell(cell, colWidths[i]!)).join(" | ") + " |");
  lines.push("| " + colWidths.map((w) => "-".repeat(w)).join(" | ") + " |");

  for (let i = 1; i < normalizedRows.length; i++) {
    const row = normalizedRows[i] || [];
    lines.push("| " + row.map((cell, j) => padCell(cell || "", colWidths[j]!)).join(" | ") + " |");
  }

  return lines.join("\n");
}

function padCell(cell: string, width: number): string {
  if (cell.length > width) {
    return cell.slice(0, Math.max(0, width - 1)) + "…";
  }
  return cell.padEnd(width);
}

export const xlsxConverter = {
  name: "xlsx",
  extensions: ["xlsx", "xls"],
  convert: convertXlsx,
};
