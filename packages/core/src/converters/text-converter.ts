/**
 * Text file converter
 * Handles plain text, markdown, code, and data files using canonical extension policies.
 */

import type { ConversionResult, ConversionOptions } from "./base-converter.js";
import { successResult, failureResult } from "./base-converter.js";
import { FILE_EXTENSION_POLICY_ENTRIES, lookupExtensionPolicy } from "../state/index.js";
import {
  countWords,
  decodeContent,
  detectEncoding,
  getExtension,
  stripBom,
} from "../utils/index.js";

/**
 * Convert text-based files to Markdown
 */
export async function convertText(
  content: Uint8Array,
  filename: string,
  _options?: ConversionOptions
): Promise<ConversionResult> {
  try {
    const encodingInfo = detectEncoding(content);
    if (encodingInfo.isBinary) {
      return failureResult("File appears to be binary, not text");
    }

    const text = stripBom(decodeContent(content, encodingInfo.encoding));
    const ext = getExtension(filename);
    const policy = ext ? lookupExtensionPolicy(ext) : undefined;

    let markdown: string;

    if (ext === "md" || ext === "mdx") {
      markdown = text;
    } else if (policy?.isCode || policy?.isData) {
      const language = policy.language ?? ext;
      markdown = wrapInCodeBlock(text, language);
    } else if (ext === "txt" || !ext) {
      markdown = text;
    } else {
      const language = policy?.language ?? (ext || "text");
      markdown = wrapInCodeBlock(text, language);
    }

    const wordCount = countWords(markdown);

    return successResult(markdown, wordCount, [], {
      title: extractTitle(text, ext),
    });
  } catch (error) {
    return failureResult(
      `Failed to convert text file: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

/**
 * Wrap content in a Markdown code block
 */
function wrapInCodeBlock(content: string, language: string): string {
  const escapedContent = content.replace(/```/g, "` ` `");
  return `\`\`\`${language}\n${escapedContent}\n\`\`\``;
}

/**
 * Try to extract a title from the content
 */
function extractTitle(content: string, ext: string): string | undefined {
  if (ext === "md" || ext === "mdx") {
    const headingMatch = content.match(/^#\s+(.+)$/m);
    if (headingMatch) {
      return headingMatch[1]?.trim();
    }
  }

  const firstLine = content.split("\n")[0]?.trim();
  if (firstLine?.startsWith("//") || firstLine?.startsWith("#")) {
    const comment = firstLine.replace(/^[/#]+\s*/, "").trim();
    if (comment.length > 0 && comment.length < 100) {
      return comment;
    }
  }

  return undefined;
}

/**
 * Text converter implementation (extensions derived directly from canonical policy table).
 */
export const textConverter = {
  name: "text",
  extensions: FILE_EXTENSION_POLICY_ENTRIES.filter(
    (entry) => entry.converter === "text"
  ).map((entry) => entry.extension),
  convert: convertText,
};
