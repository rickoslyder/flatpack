/**
 * EPUB to Markdown converter
 * Validates ZIP bomb, entry-count, zip-slip, and cumulative decompressed byte limits.
 */

import type { ConversionResult, ConversionOptions, ConversionMetadata } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { CANONICAL_ZIP_SAFETY_LIMITS } from "../state/index.js";
import {
  assertSafeZipArchive,
  assertSafeZipEntryPath,
  countWords,
  readZipEntryTextBounded,
  type StreamableZipEntry,
} from "../utils/index.js";
import { decodeHtmlEntities, stripDangerousHtmlBlocks } from "./html-converter.js";

interface JSZipModule {
  loadAsync: (data: ArrayBuffer) => Promise<JSZipInstance>;
}

interface JSZipInstance {
  files: Record<string, StreamableZipEntry>;
  file: (path: string) => StreamableZipEntry | null;
}

/**
 * Resolve a relative href inside `opfDir` safely without allowing archive-root escape.
 */
function resolveEpubHref(opfDir: string, rawHref: string): string | null {
  const cleanHref = rawHref.split("#")[0]?.split("?")[0] ?? "";
  if (!cleanHref) return null;

  const baseParts = opfDir.split("/").filter(Boolean);
  const relParts = cleanHref.replace(/\\/g, "/").split("/");

  for (const part of relParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (baseParts.length === 0) {
        return null; // Attempted archive root escape
      }
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }

  const joined = baseParts.join("/");
  try {
    return assertSafeZipEntryPath(joined);
  } catch {
    return null;
  }
}

/**
 * Convert EPUB to Markdown
 */
export async function convertEpub(
  content: Uint8Array,
  _filename: string,
  _options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    // Enforce ZIP safety limits before decompression
    assertSafeZipArchive(content);

    let JSZip: JSZipModule;
    try {
      const jszip = await import("jszip");
      JSZip = jszip.default as unknown as JSZipModule;
    } catch {
      return failureResult(
        "jszip is required for EPUB conversion. Install with: pnpm add jszip"
      );
    }

    const arrayBuffer = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength
    ) as ArrayBuffer;

    const zip = await JSZip.loadAsync(arrayBuffer);
    const warnings: string[] = [];
    let extractedBytes = 0;

    const readZipTextBounded = async (entryPath: string): Promise<string | null> => {
      const safePath = assertSafeZipEntryPath(entryPath);
      const entry = zip.file(safePath);
      if (!entry) return null;
      const remaining = Math.max(
        0,
        CANONICAL_ZIP_SAFETY_LIMITS.maxTotalUncompressedBytes - extractedBytes
      );
      const { text, bytes } = await readZipEntryTextBounded(
        entry,
        CANONICAL_ZIP_SAFETY_LIMITS.maxEntryUncompressedBytes,
        remaining
      );
      extractedBytes += bytes;
      return text;
    };

    const containerXml = await readZipTextBounded("META-INF/container.xml");
    if (!containerXml) {
      return failureResult("Invalid EPUB: missing container.xml");
    }

    const rootfileMatch = containerXml.match(/full-path="([^"]+)"/);
    if (!rootfileMatch) {
      return failureResult("Invalid EPUB: cannot find content.opf path");
    }

    const opfPath = assertSafeZipEntryPath(rootfileMatch[1]!);
    const opfDir = opfPath.substring(0, opfPath.lastIndexOf("/") + 1);

    const opfXml = await readZipTextBounded(opfPath);
    if (!opfXml) {
      return failureResult("Invalid EPUB: missing content.opf");
    }

    const titleRaw = opfXml.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/)?.[1];
    const authorRaw = opfXml.match(/<dc:creator[^>]*>([^<]+)<\/dc:creator>/)?.[1];
    const title = titleRaw ? decodeHtmlEntities(titleRaw.trim()) : undefined;
    const author = authorRaw ? decodeHtmlEntities(authorRaw.trim()) : undefined;

    const spineItems = getSpineItems(opfXml, opfDir);
    const chapters: ChapterContent[] = [];

    for (const item of spineItems) {
      const chapterHtml = await readZipTextBounded(item.href);
      if (!chapterHtml) continue;

      const chapterText = htmlToPlainText(chapterHtml);
      if (chapterText.trim()) {
        chapters.push({
          title: item.title || `Chapter ${chapters.length + 1}`,
          content: chapterText,
        });
      }
    }

    if (chapters.length === 0) {
      warnings.push("No readable content found in EPUB");
    }

    const markdown = generateEpubMarkdown(chapters, title, author);
    const wordCount = countWords(markdown);

    const metadata: ConversionMetadata = {
      title,
      author,
      chapterCount: chapters.length,
    };

    return successResult(markdown, wordCount, warnings, metadata);
  } catch (error) {
    return failureResult(
      `Failed to convert EPUB: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

interface ChapterContent {
  title: string;
  content: string;
}

interface SpineItem {
  id: string;
  href: string;
  title?: string;
}

function getSpineItems(opfXml: string, opfDir: string): SpineItem[] {
  const items: SpineItem[] = [];

  const manifestMap = new Map<string, string>();
  const manifestMatches = opfXml.matchAll(/<item[^>]+id="([^"]+)"[^>]+href="([^"]+)"/g);
  for (const match of manifestMatches) {
    manifestMap.set(match[1]!, match[2]!);
  }

  const spineMatches = opfXml.matchAll(/<itemref[^>]+idref="([^"]+)"/g);
  for (const match of spineMatches) {
    const id = match[1]!;
    const rawHref = manifestMap.get(id);
    if (!rawHref) continue;
    const resolved = resolveEpubHref(opfDir, rawHref);
    if (resolved) {
      items.push({ id, href: resolved });
    }
  }

  return items;
}

function htmlToPlainText(html: string): string {
  let text = stripDangerousHtmlBlocks(html);

  text = text.replace(/<h1[^>]*>([\s\S]*?)<\/h1\s*>/gi, "\n# $1\n");
  text = text.replace(/<h2[^>]*>([\s\S]*?)<\/h2\s*>/gi, "\n## $1\n");
  text = text.replace(/<h3[^>]*>([\s\S]*?)<\/h3\s*>/gi, "\n### $1\n");
  text = text.replace(/<p[^>]*>([\s\S]*?)<\/p\s*>/gi, "\n$1\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, "**$2**");
  text = text.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, "*$2*");
  text = text.replace(/<[^>]+>/g, "");
  text = decodeHtmlEntities(text);

  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function generateEpubMarkdown(
  chapters: ChapterContent[],
  title?: string,
  author?: string
): string {
  const parts: string[] = [];

  if (title) {
    parts.push(`# ${title}\n`);
    if (author) {
      parts.push(`*By ${author}*\n`);
    }
    parts.push("---\n");
  }

  for (const chapter of chapters) {
    parts.push(`## ${chapter.title}\n`);
    parts.push(chapter.content);
    parts.push("\n");
  }

  return parts.join("\n");
}

export const epubConverter = {
  name: "epub",
  extensions: ["epub"],
  convert: convertEpub,
};
