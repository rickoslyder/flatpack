/**
 * DOCX to Markdown converter
 * Validates ZIP archive safety before delegating to mammoth.js.
 */

import type { ConversionResult, ConversionOptions, ConversionMetadata } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { CANONICAL_ZIP_SAFETY_LIMITS } from "../state/index.js";
import { assertSafeZipArchive, countWords } from "../utils/index.js";

interface MammothOptions {
  styleMap?: string[];
}

interface MammothResult {
  value: string;
  messages: Array<{ type: string; message: string }>;
}

interface MammothModule {
  convertToMarkdown: (
    input: { arrayBuffer: ArrayBuffer },
    options?: MammothOptions
  ) => Promise<MammothResult>;
  extractRawText: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }>;
}

/**
 * Convert DOCX to Markdown
 */
export async function convertDocx(
  content: Uint8Array,
  _filename: string,
  _options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    if (content.byteLength > CANONICAL_ZIP_SAFETY_LIMITS.maxArchiveBytes) {
      return failureResult(
        `DOCX file size (${content.byteLength} bytes) exceeds safety limit`
      );
    }

    // Unconditionally enforce ZIP bomb, SFX-preamble, entry-count, zip-slip, and
    // streaming deflate byte caps before loading mammoth (OOXML DOCX is always a clean ZIP)
    assertSafeZipArchive(content);

    let mammoth: MammothModule;
    try {
      mammoth = (await import("mammoth")) as unknown as MammothModule;
    } catch {
      return failureResult(
        "mammoth.js is required for DOCX conversion. Install with: pnpm add mammoth"
      );
    }

    const arrayBuffer = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength
    ) as ArrayBuffer;

    const styleMap = [
      "p[style-name='Heading 1'] => h1:fresh",
      "p[style-name='Heading 2'] => h2:fresh",
      "p[style-name='Heading 3'] => h3:fresh",
      "p[style-name='Heading 4'] => h4:fresh",
      "p[style-name='Title'] => h1:fresh",
      "p[style-name='Subtitle'] => h2:fresh",
      "r[style-name='Strong'] => strong",
      "r[style-name='Emphasis'] => em",
    ];

    const result = await mammoth.convertToMarkdown({ arrayBuffer }, { styleMap });

    const warnings: string[] = result.messages
      .filter((m) => m.type === "warning")
      .map((m) => m.message);

    const markdown = cleanupDocxMarkdown(result.value);
    const wordCount = countWords(markdown);

    const metadata: ConversionMetadata = {
      hasImages: markdown.includes("!["),
    };

    return successResult(markdown, wordCount, warnings, metadata);
  } catch (error) {
    return failureResult(
      `Failed to convert DOCX: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

function cleanupDocxMarkdown(markdown: string): string {
  return markdown
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n(#{1,6})\s/g, "\n\n$1 ")
    .replace(/\n(\s*[-*])\s/g, "\n$1 ")
    .replace(/\n(\s*\d+\.)\s/g, "\n$1 ")
    .replace(/\n\n\n+/g, "\n\n")
    .trim();
}

export const docxConverter = {
  name: "docx",
  extensions: ["docx", "doc"],
  convert: convertDocx,
};
