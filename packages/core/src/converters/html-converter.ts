/**
 * HTML to Markdown converter
 * Hardened script/style/embed stripping and single-pass entity decoding.
 */

import type { ConversionResult, ConversionOptions } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { countWords, decodeContent, detectEncoding, stripBom } from "../utils/index.js";

const NAMED_HTML_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["mdash", "—"],
  ["ndash", "–"],
  ["hellip", "…"],
  ["copy", "©"],
  ["reg", "®"],
  ["trade", "™"],
]);

/**
 * Strip executable, style, and embedded HTML blocks robustly (including
 * whitespace in closing tags and unclosed trailing blocks).
 */
export function stripDangerousHtmlBlocks(html: string): string {
  let cleaned = html;
  const blockedTags = ["script", "style", "iframe", "object", "embed", "noscript"];

  for (const tag of blockedTags) {
    // Strip matched open..close pairs (allowing whitespace before '>')
    cleaned = cleaned.replace(
      new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"),
      ""
    );
    // Strip unclosed trailing open block
    cleaned = cleaned.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, "gi"), "");
  }

  // Strip HTML comments
  cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");
  return cleaned;
}

/**
 * Single-pass HTML entity decoder (prevents double-decoding like &amp;lt; -> <
 * and uses prototype-safe Map lookups + bounds-checked String.fromCodePoint).
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:([a-zA-Z]+)|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, named?: string, dec?: string, hex?: string) => {
      if (named) {
        const mapped = NAMED_HTML_ENTITIES.get(named.toLowerCase());
        return mapped !== undefined ? mapped : match;
      }
      const codePoint = dec ? parseInt(dec, 10) : hex ? parseInt(hex, 16) : -1;
      if (
        Number.isInteger(codePoint) &&
        codePoint >= 0x09 &&
        codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return String.fromCodePoint(codePoint);
      }
      return "";
    }
  );
}

/**
 * Convert HTML to Markdown
 */
export async function convertHtml(
  content: Uint8Array,
  _filename: string,
  options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    const encodingInfo = detectEncoding(content);
    if (encodingInfo.isBinary) {
      return failureResult("File appears to be binary, not HTML");
    }

    const html = stripBom(decodeContent(content, encodingInfo.encoding));
    const markdown = htmlToMarkdown(html, options);
    const wordCount = countWords(markdown);

    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title\s*>/i);
    const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].trim()) : undefined;

    return successResult(markdown, wordCount, [], { title });
  } catch (error) {
    return failureResult(
      `Failed to convert HTML: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

/**
 * Convert HTML to Markdown
 */
function htmlToMarkdown(html: string, options?: ConversionOptions): string {
  let markdown = stripDangerousHtmlBlocks(html);

  // Convert headings
  markdown = markdown.replace(/<h1[^>]*>([\s\S]*?)<\/h1\s*>/gi, "\n# $1\n");
  markdown = markdown.replace(/<h2[^>]*>([\s\S]*?)<\/h2\s*>/gi, "\n## $1\n");
  markdown = markdown.replace(/<h3[^>]*>([\s\S]*?)<\/h3\s*>/gi, "\n### $1\n");
  markdown = markdown.replace(/<h4[^>]*>([\s\S]*?)<\/h4\s*>/gi, "\n#### $1\n");
  markdown = markdown.replace(/<h5[^>]*>([\s\S]*?)<\/h5\s*>/gi, "\n##### $1\n");
  markdown = markdown.replace(/<h6[^>]*>([\s\S]*?)<\/h6\s*>/gi, "\n###### $1\n");

  // Convert paragraphs and line breaks
  markdown = markdown.replace(/<p[^>]*>([\s\S]*?)<\/p\s*>/gi, "\n$1\n");
  markdown = markdown.replace(/<br\s*\/?>/gi, "\n");

  // Convert emphasis and inline code
  markdown = markdown.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, "**$2**");
  markdown = markdown.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, "*$2*");
  markdown = markdown.replace(/<code[^>]*>([\s\S]*?)<\/code\s*>/gi, "`$1`");
  markdown = markdown.replace(/<pre[^>]*>([\s\S]*?)<\/pre\s*>/gi, "\n```\n$1\n```\n");

  // Convert links (drop javascript:/data: URLs)
  markdown = markdown.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi,
    (_m: string, href: string, text: string) => {
      const trimmedHref = href.trim();
      if (/^(?:javascript|vbscript|data):/i.test(trimmedHref)) {
        return text;
      }
      return `[${text}](${trimmedHref})`;
    }
  );

  // Convert images
  if (options?.includeImages) {
    markdown = markdown.replace(
      /<img[^>]*src=["']([^"']+)["'][^>]*alt=["']([^"']*)["'][^>]*\/?>/gi,
      "![$2]($1)"
    );
    markdown = markdown.replace(
      /<img[^>]*alt=["']([^"']*)["'][^>]*src=["']([^"']+)["'][^>]*\/?>/gi,
      "![$1]($2)"
    );
    markdown = markdown.replace(/<img[^>]*src=["']([^"']+)["'][^>]*\/?>/gi, "![]($1)");
  } else {
    markdown = markdown.replace(/<img[^>]*>/gi, "");
  }

  // Convert unordered lists
  markdown = markdown.replace(/<ul[^>]*>([\s\S]*?)<\/ul\s*>/gi, (_m: string, content: string) => {
    return content.replace(/<li[^>]*>([\s\S]*?)<\/li\s*>/gi, "- $1\n");
  });

  // Convert ordered lists (correctly capture item body instead of emitting literal "$1")
  markdown = markdown.replace(/<ol[^>]*>([\s\S]*?)<\/ol\s*>/gi, (_m: string, content: string) => {
    let listCounter = 0;
    return content.replace(/<li[^>]*>([\s\S]*?)<\/li\s*>/gi, (_li: string, item: string) => {
      listCounter++;
      return `${listCounter}. ${item}\n`;
    });
  });

  // Convert blockquotes
  markdown = markdown.replace(
    /<blockquote[^>]*>([\s\S]*?)<\/blockquote\s*>/gi,
    (_m: string, content: string) => {
      return content
        .split("\n")
        .map((line: string) => `> ${line}`)
        .join("\n");
    }
  );

  // Convert horizontal rules
  markdown = markdown.replace(/<hr\s*\/?>/gi, "\n---\n");

  // Convert tables
  markdown = convertTables(markdown);

  // Remove remaining HTML tags
  markdown = markdown.replace(/<[^>]+>/g, "");

  // Decode HTML entities in a single pass
  markdown = decodeHtmlEntities(markdown);

  // Clean up whitespace
  markdown = markdown
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s+|\s+$/g, "")
    .trim();

  return markdown;
}

/**
 * Convert HTML tables to Markdown
 */
function convertTables(html: string): string {
  return html.replace(/<table[^>]*>([\s\S]*?)<\/table\s*>/gi, (_m: string, tableContent: string) => {
    const rows: string[][] = [];

    const rowMatches = tableContent.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr\s*>/gi);
    for (const rowMatch of rowMatches) {
      const cells: string[] = [];
      const rowBody = rowMatch[1] ?? "";
      const cellMatches = rowBody.matchAll(/<(td|th)[^>]*>([\s\S]*?)<\/\1\s*>/gi);
      for (const cellMatch of cellMatches) {
        cells.push(cellMatch[2]?.trim().replace(/<[^>]+>/g, "") || "");
      }
      if (cells.length > 0) {
        rows.push(cells);
      }
    }

    if (rows.length === 0) return "";

    const colCount = Math.max(...rows.map((r) => r.length));
    let table = "";

    const header = rows[0] || [];
    table += "| " + header.map((c) => c || " ").join(" | ") + " |\n";
    table += "| " + Array(colCount).fill("---").join(" | ") + " |\n";

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] || [];
      table += "| " + row.map((c) => c || " ").join(" | ") + " |\n";
    }

    return "\n" + table + "\n";
  });
}

/**
 * HTML converter implementation
 */
export const htmlConverter = {
  name: "html",
  extensions: ["html", "htm"],
  convert: convertHtml,
};
