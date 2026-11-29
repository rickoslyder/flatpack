import { describe, it, expect } from "vitest";
import {
  flattenPath,
  sanitizePathPart,
  slugify,
  getExtension,
  getBaseName,
  getDirectory,
  joinPath,
  normalizePath,
  getPathDepth,
  resolveCollision,
  GlobMatcher,
  createMatcher,
  matchesPattern,
  matchesAny,
  countWords,
  estimateWordCount,
  countCodeWords,
  analyzeWordCount,
  exceedsLimit,
  limitUsagePercent,
  createIgnoreMatcher,
  getMaxDepth,
  shouldAbort,
  buildFileTree,
  flattenFileTree,
  classifyFile,
  isExtensionSupported,
  getSupportedExtensions,
  getExtensionsByTier,
  PROCESSING_LIMITS,
  type ScannedFile,
} from "../index.js";

function makeScannedFile(relativePath: string, size = 100, isDirectory = false): ScannedFile {
  const name = relativePath.split("/").pop() ?? relativePath;
  return {
    path: `/workspace/${relativePath}`,
    relativePath,
    name,
    extension: isDirectory ? "" : getExtension(name),
    size,
    modifiedAt: new Date("2026-01-01T00:00:00Z"),
    isDirectory,
  };
}

describe("Phase 1 Characterization: path-utils", () => {
  it("flattens nested paths with underscore or hyphen separators", () => {
    expect(flattenPath("folder/sub/file.txt", "underscore")).toBe("folder_sub_file.txt");
    expect(flattenPath("folder\\sub\\file.txt", "hyphen")).toBe("folder-sub-file.txt");
    expect(flattenPath("readme.md", "underscore")).toBe("readme.md");
    expect(flattenPath("", "underscore")).toBe("");
  });

  it("sanitizes path parts and creates slugs", () => {
    expect(sanitizePathPart("hello world:test", "_")).toBe("hello_world_test");
    expect(slugify("  Hello, World! 2026  ")).toBe("hello-world-2026");
  });

  it("extracts extension, base name, directory, depth, and joins paths", () => {
    expect(getExtension("src/app/Index.TS")).toBe("ts");
    expect(getExtension(".gitignore")).toBe("");
    expect(getBaseName("src/app/index.test.ts")).toBe("index.test");
    expect(getDirectory("a/b/c.txt")).toBe("a/b");
    expect(getDirectory("root.txt")).toBe("");
    expect(joinPath("a/", "/b", "c.txt")).toBe("a/b/c.txt");
    expect(normalizePath("a\\b\\c.txt")).toBe("a/b/c.txt");
    expect(getPathDepth("a/b/c.txt")).toBe(2);
    expect(getPathDepth("root.txt")).toBe(0);
  });

  it("resolves collisions by appending numeric suffix", () => {
    const existing = new Set(["doc.md", "doc_1.md"]);
    expect(resolveCollision("unique.md", existing)).toBe("unique.md");
    expect(resolveCollision("doc.md", existing)).toBe("doc_2.md");
  });
});

describe("Phase 1 Characterization: glob-matcher", () => {
  it("matches wildcards, double-star, single-char, character classes, and braces", () => {
    expect(matchesPattern("node_modules/pkg/index.js", "node_modules/**")).toBe(true);
    expect(matchesPattern("src/app.log", "*.log")).toBe(true);
    expect(matchesPattern("src/a1.ts", "a?.ts")).toBe(true);
    expect(matchesPattern("src/a.jsx", "*.{js,jsx}")).toBe(true);
    expect(matchesPattern("src/file2.txt", "file[0-9].txt")).toBe(true);
    expect(matchesPattern("src/index.ts", "*.log")).toBe(false);
  });

  it("filters and excludes arrays via GlobMatcher and helpers", () => {
    const matcher = createMatcher(["*.log", "dist/**"]);
    const paths = ["src/a.ts", "debug.log", "dist/bundle.js", "README.md"];
    expect(matcher.filter(paths)).toEqual(["debug.log", "dist/bundle.js"]);
    expect(matcher.exclude(paths)).toEqual(["src/a.ts", "README.md"]);
    expect(matchesAny("debug.log", ["*.md", "*.log"])).toBe(true);
    expect(new GlobMatcher(["*.log", "!keep.log"]).matches("keep.log")).toBe(false);
    expect(new GlobMatcher(["*.log", "!keep.log"]).matches("other.log")).toBe(true);
  });
});

describe("Phase 1 Characterization: word-counter", () => {
  it("counts words in prose, markdown, and code", () => {
    expect(countWords("")).toBe(0);
    expect(countWords("   ")).toBe(0);
    expect(countWords("# Heading\n\nHello **world** and [link](https://example.com)!")).toBe(5);
    expect(countCodeWords("const myVariableName = foo_bar; // comment")).toBe(6);
    expect(estimateWordCount(600)).toBe(100);
    expect(estimateWordCount(600, "utf-16")).toBe(50);
  });

  it("analyzes word counts and evaluates limits", () => {
    const result = analyzeWordCount("Hello world\n```ts\nconst fooBar = 1;\n```");
    expect(result.prose).toBe(2);
    expect(result.code).toBeGreaterThan(0);
    expect(result.total).toBe(result.prose + result.code);
    expect(result.lines).toBe(4);
    expect(exceedsLimit(101, 100)).toBe(true);
    expect(exceedsLimit(100, 100)).toBe(false);
    expect(limitUsagePercent(50, 200)).toBe(25);
    expect(limitUsagePercent(300, 200)).toBe(100);
    expect(limitUsagePercent(10, 0)).toBe(0);
  });
});

describe("Phase 1 Characterization: directory-scanner", () => {
  it("builds ignore matchers, resolves max depth, and checks abort signals", () => {
    const defaultMatcher = createIgnoreMatcher();
    expect(defaultMatcher.matches(".git/HEAD")).toBe(true);
    expect(defaultMatcher.matches("node_modules/x/index.js")).toBe(true);
    expect(defaultMatcher.matches("src/index.ts")).toBe(false);

    const customOnly = createIgnoreMatcher({
      includeDefaultIgnores: false,
      ignorePatterns: ["*.secret"],
    });
    expect(customOnly.matches("node_modules/a.js")).toBe(false);
    expect(customOnly.matches("keys.secret")).toBe(true);

    expect(getMaxDepth()).toBe(PROCESSING_LIMITS.MAX_DIRECTORY_DEPTH);
    expect(getMaxDepth({ maxDepth: 10 })).toBe(10);

    const controller = new AbortController();
    expect(shouldAbort({ signal: controller.signal })).toBe(false);
    controller.abort();
    expect(shouldAbort({ signal: controller.signal })).toBe(true);
  });

  it("builds and flattens a file tree preserving all files", () => {
    const files = [
      makeScannedFile("README.md", 50),
      makeScannedFile("src/index.ts", 120),
      makeScannedFile("src/utils/helper.ts", 80),
    ];
    const tree = buildFileTree(files, "/workspace");
    expect(tree.isDirectory).toBe(true);
    expect(tree.name).toBe("workspace");
    const flattened = flattenFileTree(tree);
    expect(flattened.map((f) => f.relativePath).sort()).toEqual([
      "README.md",
      "src/index.ts",
      "src/utils/helper.ts",
    ]);
  });
});

describe("Phase 1 Characterization: file-classifier", () => {
  it("classifies passthrough, conversion, ocr, binary, and unknown extensions", () => {
    expect(classifyFile("docs/notes.md")).toMatchObject({
      tier: "passthrough",
      canProcess: true,
      requiresOcr: false,
      converter: "text",
    });
    expect(classifyFile("report.pdf")).toMatchObject({
      tier: "conversion",
      canProcess: true,
      converter: "pdf",
    });
    expect(classifyFile("scan.png")).toMatchObject({
      tier: "ocr",
      canProcess: true,
      requiresOcr: true,
      converter: "ocr",
    });
    expect(classifyFile("archive.zip")).toMatchObject({
      tier: "unsupported",
      canProcess: false,
    });
    expect(classifyFile("README", 500, "text/plain")).toMatchObject({
      tier: "passthrough",
      canProcess: true,
    });
    expect(classifyFile("data.customext", 2048)).toMatchObject({
      tier: "passthrough",
      canProcess: true,
    });
    expect(classifyFile("huge.customext", 2 * 1024 * 1024)).toMatchObject({
      tier: "unsupported",
      canProcess: false,
    });
  });

  it("reports supported extensions and extensions by tier", () => {
    expect(isExtensionSupported("ts")).toBe(true);
    expect(isExtensionSupported(".PDF")).toBe(true);
    expect(isExtensionSupported("exe")).toBe(false);
    expect(getSupportedExtensions()).toContain("md");
    expect(getExtensionsByTier("ocr")).toContain("png");
    expect(getExtensionsByTier("conversion")).toContain("docx");
  });
});
