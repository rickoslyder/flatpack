import { describe, it, expect } from "vitest";
import {
  DEFAULT_CONFIG,
  TIER_LIMITS,
  analyzeTierFit,
  recommendTier,
  calculateBundlingNeed,
  calculateBundles,
  optimizeBundlingPlan,
  hasDeepNestingWarning,
  resolveNamingCollisions,
  wouldCollide,
  generateUniqueName,
  validateNamingScheme,
  createChunkNamingScheme,
  generateProcessingPlan,
  validatePlan,
  chunkContent,
  findSemanticBoundaries,
  needsChunking,
  estimateChunkCount,
  generateBundleContent,
  createBundles,
  calculateBundlingStrategy,
  mergeContents,
  flattenFilePath,
  flattenPaths,
  generateChunkNames,
  generateBundleName,
  isValidFilename,
  sanitizeFilename,
  injectMetadata,
  generateYamlHeader,
  extractMetadata,
  generateChunkHeader,
  generateBundleSectionHeader,
  type AnalyzedFile,
  type FlatpackConfig,
} from "../index.js";

function makeAnalyzedFile(
  relativePath: string,
  wordCount = 500,
  tier: AnalyzedFile["tier"] = "passthrough"
): AnalyzedFile {
  const name = relativePath.split("/").pop() ?? relativePath;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return {
    path: `/input/${relativePath}`,
    relativePath,
    name,
    extension,
    size: wordCount * 6,
    modifiedAt: new Date("2026-01-01T00:00:00Z"),
    isDirectory: false,
    tier,
    wordCount,
    requiresOcr: tier === "ocr",
    isCopyProtected: false,
    relatedFiles: [],
    warnings: [],
  };
}

describe("Phase 1 Characterization: tier-optimizer", () => {
  it("analyzes tier fit and recommends free vs pro tiers", () => {
    const smallSet = Array.from({ length: 10 }, (_, i) => makeAnalyzedFile(`doc${i}.md`, 1000));
    const freeConfig: FlatpackConfig = { ...DEFAULT_CONFIG, tier: "free" };

    const fit = analyzeTierFit(smallSet, freeConfig);
    expect(fit.fitsInTier).toBe(true);
    expect(fit.needsBundling).toBe(false);
    expect(fit.estimatedSourceCount).toBe(10);
    expect(recommendTier(smallSet).recommended).toBe("free");

    const mediumSet = Array.from({ length: 60 }, (_, i) => makeAnalyzedFile(`dir/doc${i}.md`, 500));
    const overFree = analyzeTierFit(mediumSet, freeConfig);
    expect(overFree.fitsInTier).toBe(false);
    expect(overFree.needsBundling).toBe(true);
    expect(recommendTier(mediumSet).recommended).toBe("pro");

    const need = calculateBundlingNeed(60, "free");
    expect(need.needsBundling).toBe(true);
    expect(need.excessSources).toBe(60 - TIER_LIMITS.free.maxSources);
  });

  it("accounts for oversized files needing chunks", () => {
    const files = [makeAnalyzedFile("huge.md", 1_100_000)];
    const fit = analyzeTierFit(files, DEFAULT_CONFIG);
    expect(fit.oversizedFiles.length).toBe(1);
    expect(fit.estimatedSourceCount).toBeGreaterThan(1);
  });
});

describe("Phase 1 Characterization: bundling-strategy", () => {
  it("calculates and optimizes bundling plans to reduce source count", () => {
    const files: AnalyzedFile[] = [];
    for (let d = 0; d < 5; d++) {
      for (let f = 0; f < 4; f++) {
        files.push(makeAnalyzedFile(`group/sub${d}/file${f}.md`, 200));
      }
    }

    const plan = calculateBundles(files, 10);
    expect(plan.foldersToBundle.length).toBeGreaterThan(0);
    expect(plan.estimatedSourceCount).toBeLessThanOrEqual(10);
    expect(plan.sourceReduction).toBeGreaterThanOrEqual(10);

    const optimized = optimizeBundlingPlan(plan, 50_000);
    expect(optimized.estimatedSourceCount).toBeLessThanOrEqual(plan.estimatedSourceCount);
    expect(hasDeepNestingWarning(plan)).toBe(false);
  });
});

describe("Phase 1 Characterization: naming-resolver", () => {
  it("resolves direct collisions and validates naming schemes", () => {
    const proposed = new Map<string, string>([
      ["a/readme.md", "readme.md"],
      ["b/readme.md", "readme.md"],
      ["c/unique.md", "unique.md"],
    ]);
    const result = resolveNamingCollisions(proposed, "underscore");
    expect(result.collisions.length).toBe(1);
    expect(result.nameMapping.get("a/readme.md")).toBe("readme.md");
    expect(result.nameMapping.get("b/readme.md")).toBe("readme_1.md");
    expect(validateNamingScheme(result.nameMapping).valid).toBe(true);

    const used = new Set(["foo.md"]);
    expect(wouldCollide("FOO.md", used)).toBe(true);
    expect(generateUniqueName("foo.md", used)).toBe("foo_1.md");
    expect(createChunkNamingScheme("report.md", 3, new Set())).toEqual([
      "report_Part1.md",
      "report_Part2.md",
      "report_Part3.md",
    ]);
  });
});

describe("Phase 1 Characterization: preview-generator", () => {
  it("generates and validates a processing plan", () => {
    const files = [
      makeAnalyzedFile("README.md", 100, "passthrough"),
      makeAnalyzedFile("docs/guide.pdf", 2000, "conversion"),
      makeAnalyzedFile("bin/app.exe", 0, "unsupported"),
    ];
    const plan = generateProcessingPlan(files, DEFAULT_CONFIG);
    expect(plan.files.length).toBe(2);
    expect(plan.skipped.length).toBe(1);
    expect(plan.summary.totalInputFiles).toBe(3);
    expect(validatePlan(plan).valid).toBe(true);
  });
});

describe("Phase 1 Characterization: chunker", () => {
  it("leaves small documents unchunked and splits large structured markdown", () => {
    const small = chunkContent("Hello world", { maxWords: 100 });
    expect(small.wasChunked).toBe(false);
    expect(small.totalParts).toBe(1);
    expect(needsChunking("Hello world", 100)).toBe(false);
    expect(estimateChunkCount(100, 100)).toBe(1);

    const sections = Array.from(
      { length: 12 },
      (_, i) => `# Section ${i + 1}\n\n` + Array.from({ length: 30 }, (__, j) => `word${i}_${j}`).join(" ")
    ).join("\n\n");
    const boundaries = findSemanticBoundaries(sections);
    expect(boundaries.some((b) => b.type === "h1")).toBe(true);

    const chunked = chunkContent(sections, { maxWords: 100, overlapWords: 10, minWords: 20 });
    expect(chunked.wasChunked).toBe(true);
    expect(chunked.totalParts).toBeGreaterThan(1);
    expect(chunked.chunks.map((c) => c.partNumber)).toEqual(
      chunked.chunks.map((_, idx) => idx + 1)
    );
  });
});

describe("Phase 1 Characterization: bundler", () => {
  it("creates bundles, generates merged content, and calculates bundling strategy", () => {
    const files = [
      makeAnalyzedFile("docs/a.md", 100),
      makeAnalyzedFile("docs/b.md", 150),
    ];
    const bundles = createBundles(files, (f) => `Content of ${f.name}`, { maxWords: 1000 });
    expect(bundles.length).toBe(1);
    expect(bundles[0]!.outputName).toBe("docs_bundle.md");

    const rendered = generateBundleContent(bundles[0]!);
    expect(rendered.filesIncluded).toBe(2);
    expect(rendered.content).toContain("Content of a.md");
    expect(rendered.content).toContain("Content of b.md");

    const merged = mergeContents(
      [
        { path: "a.md", content: "Alpha" },
        { path: "b.md", content: "Beta" },
      ],
      "Combined"
    );
    expect(merged).toContain("# Combined");
    expect(merged).toContain("Alpha");
    expect(merged).toContain("Beta");

    const strategy = calculateBundlingStrategy(files, 10);
    expect(strategy.bundled.length).toBe(0);
    expect(strategy.individual.length).toBe(2);
  });
});

describe("Phase 1 Characterization: flattener", () => {
  it("flattens single and batch paths, generates chunk/bundle names, validates filenames", () => {
    expect(flattenFilePath("src/utils/helper.ts")).toBe("src_utils_helper.md");
    expect(flattenFilePath("src/utils/helper.ts", { separator: "hyphen" })).toBe("src-utils-helper.md");

    const batch = flattenPaths(["a/b.txt", "a_b.txt"]);
    expect(batch.mapping.size).toBe(2);
    expect(batch.collisions.length).toBe(1);

    expect(generateChunkNames("doc.md", 2)).toEqual(["doc_Part1.md", "doc_Part2.md"]);
    expect(generateBundleName("src/api")).toBe("src_api_bundle.md");
    expect(isValidFilename("good_file.md")).toBe(true);
    expect(isValidFilename("CON.txt")).toBe(false);
    expect(isValidFilename("bad:file.md")).toBe(false);
    expect(sanitizeFilename("bad:file?.md")).toBe("bad_file_.md");
  });
});

describe("Phase 1 Characterization: metadata-injector", () => {
  it("injects and extracts YAML front matter and generates chunk/bundle headers", () => {
    const header = generateYamlHeader({
      originalPath: "docs/a:b.md",
      originalName: "a:b.md",
      action: "keep",
      relatedFiles: ["docs/other.md"],
      wordCount: 42,
    });
    expect(header).toContain('original_path: "docs/a:b.md"');
    const injected = injectMetadata("Body content", {
      originalPath: "docs/note.md",
      originalName: "note.md",
      action: "keep",
    });
    const extracted = extractMetadata(injected);
    expect(extracted.content).toBe("Body content");
    expect(extracted.metadata).toMatchObject({
      original_path: "docs/note.md",
      action: "keep",
    });

    expect(generateChunkHeader(1, 3, undefined, "doc_Part2.md")).toContain("Part 1 of 3");
    expect(generateBundleSectionHeader("a/b.md", 0, 2)).toContain("File 1/2: a/b.md");
  });
});
