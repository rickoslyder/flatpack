/**
 * PPTX/PPT to Markdown converter
 * Validates ZIP bomb, entry-count, zip-slip, and extracted byte limits.
 */

import type { ConversionResult, ConversionOptions, ConversionMetadata } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { CANONICAL_ZIP_SAFETY_LIMITS } from "../state/index.js";
import {
  assertSafeZipArchive,
  countWords,
  isZipBuffer,
  utf8ByteLength,
} from "../utils/index.js";
import { decodeHtmlEntities } from "./html-converter.js";

interface JSZipModule {
  loadAsync: (data: ArrayBuffer) => Promise<JSZipInstance>;
}

interface JSZipInstance {
  files: Record<string, JSZipFile>;
  file: (path: string) => JSZipFile | null;
}

interface JSZipFile {
  async: (type: "string") => Promise<string>;
}

/**
 * Convert PPTX to Markdown
 */
export async function convertPptx(
  content: Uint8Array,
  _filename: string,
  _options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    if (content.byteLength > CANONICAL_ZIP_SAFETY_LIMITS.maxArchiveBytes) {
      return failureResult(
        `Presentation file size (${content.byteLength} bytes) exceeds safety limit`
      );
    }

    if (isZipBuffer(content)) {
      assertSafeZipArchive(content);
    } else {
      return failureResult("Invalid PPTX archive: missing ZIP header");
    }

    let JSZip: JSZipModule;
    try {
      const jszip = await import("jszip");
      JSZip = jszip.default as unknown as JSZipModule;
    } catch {
      return failureResult(
        "jszip is required for PPTX conversion. Install with: pnpm add jszip"
      );
    }

    const arrayBuffer = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength
    ) as ArrayBuffer;

    const zip = await JSZip.loadAsync(arrayBuffer);
    const warnings: string[] = [];
    const slides: SlideContent[] = [];
    let extractedBytes = 0;

    const readBounded = async (entryPath: string): Promise<string | null> => {
      const entry = zip.file(entryPath);
      if (!entry) return null;
      const text = await entry.async("string");
      extractedBytes += utf8ByteLength(text);
      if (extractedBytes > CANONICAL_ZIP_SAFETY_LIMITS.maxTotalUncompressedBytes) {
        throw new Error("PPTX extracted content exceeds total uncompressed byte limit");
      }
      return text;
    };

    const slideFiles = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => {
        const numA = parseInt(a.match(/slide(\d+)\.xml/)?.[1] || "0", 10);
        const numB = parseInt(b.match(/slide(\d+)\.xml/)?.[1] || "0", 10);
        return numA - numB;
      });

    for (const slideFile of slideFiles) {
      const slideNum = parseInt(slideFile.match(/slide(\d+)\.xml/)?.[1] || "0", 10);

      const slideXml = await readBounded(slideFile);
      if (!slideXml) continue;

      const slideText = extractTextFromXml(slideXml);

      const notesFile = `ppt/notesSlides/notesSlide${slideNum}.xml`;
      let notes = "";
      const notesXml = await readBounded(notesFile);
      if (notesXml) {
        notes = extractTextFromXml(notesXml);
      }

      slides.push({
        number: slideNum,
        text: slideText,
        notes,
      });
    }

    let title: string | undefined;
    const coreXml = await readBounded("docProps/core.xml");
    if (coreXml) {
      const titleMatch = coreXml.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/);
      title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].trim()) : undefined;
    }

    const markdown = generatePptxMarkdown(slides, title);
    const wordCount = countWords(markdown);

    const metadata: ConversionMetadata = {
      title,
      slideCount: slides.length,
    };

    return successResult(markdown, wordCount, warnings, metadata);
  } catch (error) {
    return failureResult(
      `Failed to convert presentation: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

interface SlideContent {
  number: number;
  text: string;
  notes: string;
}

function extractTextFromXml(xml: string): string {
  const textMatches = xml.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g);
  const textParts: string[] = [];

  for (const match of textMatches) {
    const text = decodeHtmlEntities(match[1] || "");
    if (text.trim()) {
      textParts.push(text);
    }
  }

  return textParts
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/\n\s*\n/g, "\n\n")
    .trim();
}

function generatePptxMarkdown(slides: SlideContent[], title?: string): string {
  const parts: string[] = [];

  if (title) {
    parts.push(`# ${title}\n`);
  }

  for (const slide of slides) {
    parts.push(`## Slide ${slide.number}\n`);

    if (slide.text) {
      parts.push(slide.text);
      parts.push("");
    } else {
      parts.push("*No text content*\n");
    }

    if (slide.notes) {
      parts.push("### Speaker Notes\n");
      parts.push(slide.notes);
      parts.push("");
    }

    parts.push("---\n");
  }

  return parts.join("\n");
}

export const pptxConverter = {
  name: "pptx",
  extensions: ["pptx", "ppt"],
  convert: convertPptx,
};
