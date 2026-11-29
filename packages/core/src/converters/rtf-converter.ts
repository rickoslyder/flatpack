/**
 * RTF to Markdown converter
 * Linear-time O(N) RTF control-code stripper with ignorable-destination support.
 */

import type { ConversionResult, ConversionOptions } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { countWords, decodeContent, detectEncoding, stripBom } from "../utils/index.js";

const SKIP_GROUPS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "datafield",
  "themedata",
  "colorschememapping",
]);

/**
 * Convert RTF to Markdown
 */
export async function convertRtf(
  content: Uint8Array,
  _filename: string,
  _options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    const encodingInfo = detectEncoding(content);
    const rtfContent = stripBom(decodeContent(content, encodingInfo.encoding));

    if (!rtfContent.startsWith("{\\rtf")) {
      return failureResult("File does not appear to be a valid RTF document");
    }

    const plainText = stripRtf(rtfContent);
    const wordCount = countWords(plainText);

    return successResult(plainText, wordCount);
  } catch (error) {
    return failureResult(
      `Failed to convert RTF: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

/**
 * Strip RTF control codes and extract plain text in strict O(N) time.
 */
function stripRtf(rtf: string): string {
  const text = rtf.replace(/^\{\\rtf\d?/, "");

  const output: string[] = [];
  let i = 0;
  let braceDepth = 1;
  let skipGroup = false;
  let skipDepth = 0;

  while (i < text.length) {
    const char = text[i]!;

    // Handle escaped backslashes and braces BEFORE brace-depth tracking,
    // including inside skipped/ignorable destinations (`{\*\hidden \}...}`).
    if (char === "\\" && i + 1 < text.length) {
      const next = text[i + 1]!;
      if (next === "\\" || next === "{" || next === "}") {
        if (!skipGroup) {
          output.push(next);
        }
        i += 2;
        continue;
      }
    }

    if (char === "{") {
      braceDepth++;
      if (!skipGroup) {
        const window = text.slice(i + 1, i + 32);
        // Skip ignorable destinations ({\*\...}) and known metadata groups
        if (window.startsWith("\\*\\")) {
          skipGroup = true;
          skipDepth = braceDepth;
        } else {
          const groupMatch = window.match(/^\\([a-z]+)/i);
          if (groupMatch && SKIP_GROUPS.has(groupMatch[1]!.toLowerCase())) {
            skipGroup = true;
            skipDepth = braceDepth;
          }
        }
      }
      i++;
      continue;
    }

    if (char === "}") {
      if (skipGroup && braceDepth === skipDepth) {
        skipGroup = false;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }

    if (skipGroup) {
      i++;
      continue;
    }

    if (char === "\\") {
      // Bounded 32-char window prevents O(N^2) allocations
      const window = text.slice(i, i + 32);

      if (window.startsWith("\\par") || window.startsWith("\\line")) {
        const match = window.match(/^\\(par|line)(?![a-zA-Z])\s?/);
        if (match) {
          output.push("\n");
          i += match[0].length;
          continue;
        }
      }

      if (window.startsWith("\\tab")) {
        const match = window.match(/^\\tab(?![a-zA-Z])\s?/);
        if (match) {
          output.push("\t");
          i += match[0].length;
          continue;
        }
      }

      if (window.startsWith("\\~")) {
        output.push(" ");
        i += 2;
        continue;
      }

      const hexMatch = window.match(/^\\'([0-9a-f]{2})/i);
      if (hexMatch) {
        const charCode = parseInt(hexMatch[1]!, 16);
        output.push(String.fromCharCode(charCode));
        i += 4;
        continue;
      }

      const unicodeMatch = window.match(/^\\u(-?\d+)\s?/);
      if (unicodeMatch) {
        let charCode = parseInt(unicodeMatch[1]!, 10);
        if (charCode < 0) charCode += 65536;
        if (charCode >= 0 && charCode <= 0x10ffff) {
          output.push(String.fromCodePoint(charCode));
        }
        i += unicodeMatch[0].length;
        if (text[i] === "?") i++;
        continue;
      }

      const ctrlMatch = window.match(/^\\[a-z*]+(-?\d+)?\s?/i);
      if (ctrlMatch) {
        i += ctrlMatch[0].length;
        continue;
      }

      i++;
      continue;
    }

    if (char !== "\r" && char !== "\n") {
      output.push(char);
    }
    i++;
  }

  return output.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * RTF converter implementation
 */
export const rtfConverter = {
  name: "rtf",
  extensions: ["rtf"],
  convert: convertRtf,
};
