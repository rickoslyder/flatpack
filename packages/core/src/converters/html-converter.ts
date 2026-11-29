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

const BLOCKED_HTML_TAGS = [
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "svg",
  "math",
  "template",
] as const;

/**
 * Strip HTML comments and executable/style/embedded HTML blocks iteratively to a
 * fixed point (preventing comment-split `<scr<!-- -->ipt>` and nested
 * `<scr<style></style>ipt>` reassembly, and preserving body text after
 * `<!--<script>-->` or `</script foo>`).
 */
export function stripDangerousHtmlBlocks(html: string): string {
  let cleaned = html;

  for (let pass = 0; pass < 10; pass++) {
    const prev = cleaned;

    // Strip HTML comments FIRST so commented tags never swallow following body text
    // and comment-split tag names coalesce before dangerous-block removal
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");

    for (const tag of BLOCKED_HTML_TAGS) {
      // Match open..close pairs allowing attributes/whitespace in closing tag (`</script foo>`)
      cleaned = cleaned.replace(
        new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\b[^>]*>`, "gi"),
        ""
      );
    }

    if (cleaned === prev) {
      break;
    }
  }

  // After matched pairs and comments converge, strip genuinely unclosed trailing blocks/comments
  cleaned = cleaned.replace(/<!--[\s\S]*$/g, "");
  for (const tag of BLOCKED_HTML_TAGS) {
    cleaned = cleaned.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, "gi"), "");
    cleaned = cleaned.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi"), "");
  }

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
 * Decode HTML entities in a URL attribute value (including semicolon-optional numeric
 * character references and `&colon;`/`&tab;`/`&newline;`) for strict scheme inspection.
 */
function decodeUrlEntitiesOnce(raw: string): string {
  return raw.replace(
    /&(?:(amp|lt|gt|quot|apos|nbsp|colon|tab|newline);?|#0*(\d+);?|#x0*([0-9a-fA-F]+);?)/gi,
    (match, named?: string, dec?: string, hex?: string) => {
      if (named) {
        const lower = named.toLowerCase();
        if (lower === "colon") return ":";
        if (lower === "tab") return "\t";
        if (lower === "newline") return "\n";
        const mapped = NAMED_HTML_ENTITIES.get(lower);
        return mapped !== undefined ? mapped : match;
      }
      const codePoint = dec ? parseInt(dec, 10) : hex ? parseInt(hex, 16) : -1;
      if (
        Number.isInteger(codePoint) &&
        codePoint >= 0x00 &&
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
 * Validate an HTML `href` or `src` URL against a strict safe-scheme allowlist
 * (`http:`, `https:`, `mailto:`, or scheme-less relative path) AFTER decoding
 * HTML entities and stripping ASCII control/whitespace characters.
 */
export function sanitizeHtmlUrl(rawUrl: string): string | null {
  let decoded = rawUrl;
  let firstDecoded = "";

  // Decode up to 4 passes to defeat single- and multi-encoded obfuscation
  // (e.g., `&#106;avascript:`, `&#x09;javascript:`, `&amp;#106;avascript:`)
  for (let pass = 0; pass < 4; pass++) {
    const next = decodeUrlEntitiesOnce(decoded);
    if (pass === 0) {
      firstDecoded = next;
    }
    if (next === decoded) {
      break;
    }
    decoded = next;
  }

  // eslint-disable-next-line no-control-regex
  const probe = decoded.replace(/[\x00-\x20\x7f]+/g, "");
  if (!probe) {
    return null;
  }

  const isAllowedExplicitScheme = /^(?:https?:|mailto:)/i.test(probe);
  const hasAnyScheme = /^[^/?#:]+:/i.test(probe);

  if (!isAllowedExplicitScheme && hasAnyScheme) {
    return null;
  }

  // Strip ASCII control characters from returned URL
  // eslint-disable-next-line no-control-regex
  const safe = firstDecoded.replace(/[\x00-\x1f\x7f]+/g, "").trim();
  return safe || null;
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
    const cleanedHtml = stripDangerousHtmlBlocks(html);
    const markdown = htmlToMarkdown(cleanedHtml, options);
    const wordCount = countWords(markdown);

    // Extract title from cleaned HTML so commented-out <title> tags are ignored
    const titleMatch = cleanedHtml.match(/<title\b[^>]*>([^<]+)<\/title\s*>/i);
    const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].trim()) : undefined;

    return successResult(markdown, wordCount, [], { title });
  } catch (error) {
    return failureResult(
      `Failed to convert HTML: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

/**
 * Convert already-sanitized HTML to Markdown
 */
function htmlToMarkdown(cleanedHtml: string, options?: ConversionOptions): string {
  let markdown = cleanedHtml;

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

  // Convert links (decode entities and enforce safe-scheme allowlist before emitting)
  markdown = markdown.replace(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi,
    (_m: string, dq?: string, sq?: string, uq?: string, text?: string) => {
      const rawHref = dq ?? sq ?? uq ?? "";
      const linkText = text ?? "";
      const safeHref = sanitizeHtmlUrl(rawHref);
      if (!safeHref) {
        return linkText;
      }
      return `[${linkText}](${safeHref})`;
    }
  );

  // Convert images (enforce same safe-scheme URL allowlist on img src)
  if (options?.includeImages) {
    markdown = markdown.replace(/<img\b([^>]*)\/?>/gi, (_m: string, attrs: string) => {
      const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "";
      const safeSrc = sanitizeHtmlUrl(rawSrc);
      if (!safeSrc) {
        return "";
      }
      const altMatch = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const alt = altMatch?.[1] ?? altMatch?.[2] ?? altMatch?.[3] ?? "";
      return `![${alt}](${safeSrc})`;
    });
  } else {
    markdown = markdown.replace(/<img\b[^>]*>/gi, "");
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
