import { describe, it, expect } from "vitest";
import {
  DEFAULT_CONFIG,
  FlatpackError,
  flattenPath,
  flattenFilePath,
  flattenPaths,
  isValidFilename,
  isSafeRelativePath,
  assertSafeRelativePath,
  sanitizeFilename,
  sanitizeOutputFilename,
  utf8ByteLength,
  resolveNamingCollisions,
  validateNamingScheme,
  createChunkNamingScheme,
  GlobMatcher,
  matchesPattern,
  chunkContent,
  classifyFile,
  isExtensionSupported,
  textConverter,
  htmlConverter,
  rtfConverter,
  docxConverter,
  epubConverter,
  pptxConverter,
  xlsxConverter,
  inspectZipArchive,
  assertSafeZipArchive,
  generateFailuresReport,
  getFailureStats,
  generateMasterStructure,
  generateProcessingPlan,
  validatePlan,
  ErrorCollector,
  processFiles,
  buildFileTree,
  canTransitionSessionPhase,
  canTransitionPipelineStage,
  createMonotonicGenerationGuard,
  type DirectoryScanner,
  type OutputWriter,
  type OutputFile,
  type ScannedFile,
  type ScanResult,
} from "../index.js";

const enc = (s: string) => new TextEncoder().encode(s);

/** Deterministic seeded PRNG (Mulberry32) */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Craft a syntactically valid binary ZIP archive with custom Central Directory headers */
function buildSyntheticZip(
  entries: Array<{
    name: string;
    payload?: Uint8Array;
    declaredCompressedSize?: number;
    declaredUncompressedSize?: number;
  }>
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc(entry.name);
    const payload = entry.payload ?? enc("ok");
    const compSize = entry.declaredCompressedSize ?? payload.byteLength;
    const uncompSize = entry.declaredUncompressedSize ?? payload.byteLength;

    const local = new Uint8Array(30 + nameBytes.byteLength + payload.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.byteLength);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const totalSize = cdOffset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

describe("Phase 3 Property/Chaos: Path Safety, Windows Reserved Names & Collision-Free Naming", () => {
  it("rejects traversal, NUL bytes, absolute paths, drive letters, and Windows reserved names", () => {
    const unsafePaths = [
      "",
      "../secret.md",
      "a/../../etc/passwd",
      "a\\..\\b.md",
      "/etc/passwd",
      "\\windows\\system32",
      "C:/Temp/notes.md",
      "D:relative.md",
      "bad\0file.md",
      "ctrl\x07char.md",
      "CON",
      "CON.md",
      "prn.txt",
      "AUX.md",
      "nul.json",
      "COM1.md",
      "com9.txt",
      "LPT1.md",
      "lpt9",
      "sub/CON.md",
      "trailing_dot.",
      " leading_space.md",
      `${"a".repeat(260)}.md`,
      `${"😀".repeat(70)}.md`, // 283 UTF-8 bytes > 255
    ];

    for (const bad of unsafePaths) {
      expect(isSafeRelativePath(bad), `Expected unsafe: ${JSON.stringify(bad)}`).toBe(false);
      expect(() => assertSafeRelativePath(bad)).toThrow();
    }

    expect(isSafeRelativePath("docs/guide_1.md")).toBe(true);
    expect(isSafeRelativePath("_failures/FAILURES.md")).toBe(true);
    expect(assertSafeRelativePath("a\\b\\c.md")).toBe("a/b/c.md");
  });

  it("fuzzes 200 seeded adversarial paths into valid cross-platform filenames", () => {
    const rng = mulberry32(0x5f3759df);
    const nastyTokens = [
      "..",
      ".",
      "CON",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "LPT9",
      "C:",
      "a\0b",
      "foo:bar*baz?",
      "<script>",
      "   ",
      "😀🔥🚀",
      "segment".repeat(30),
      "normal",
      "README",
    ];
    const exts = ["", ".md", ".txt", ".CON", ".ts", ".very_long_ext"];

    for (let i = 0; i < 200; i++) {
      const depth = 1 + Math.floor(rng() * 5);
      const parts: string[] = [];
      for (let d = 0; d < depth; d++) {
        parts.push(nastyTokens[Math.floor(rng() * nastyTokens.length)]!);
      }
      const ext = exts[Math.floor(rng() * exts.length)]!;
      const raw = (rng() < 0.3 ? "/" : "") + parts.join(rng() < 0.5 ? "/" : "\\") + ext;

      const flat = flattenFilePath(raw, { separator: rng() < 0.5 ? "underscore" : "hyphen" });
      expect(isValidFilename(flat), `flattenFilePath(${JSON.stringify(raw)}) => ${JSON.stringify(flat)}`).toBe(true);
      expect(utf8ByteLength(flat)).toBeLessThanOrEqual(255);
      expect(flat).not.toContain("..");
      expect(flat).not.toContain("\0");
      expect(flat).not.toContain("/");
      expect(flat).not.toContain("\\");

      const san = sanitizeFilename(raw);
      expect(isValidFilename(san), `sanitizeFilename(${JSON.stringify(raw)}) => ${JSON.stringify(san)}`).toBe(true);
      expect(utf8ByteLength(san)).toBeLessThanOrEqual(255);

      const sanOut = sanitizeOutputFilename(raw);
      expect(isValidFilename(sanOut)).toBe(true);
      expect(utf8ByteLength(sanOut)).toBeLessThanOrEqual(255);
    }

    expect(flattenPath("../../etc/passwd")).toBe("etc_passwd");
    expect(flattenPath("CON.txt")).toBe("_CON.txt");
    expect(flattenPath("a\0b/c:d.txt")).toBe("ab_c_d.txt");
  });

  it("eliminates secondary & case-insensitive naming collisions deterministically", () => {
    // Regression for secondary collision: b/foo.md -> foo_1.md used to collide with c/foo_1.md!
    const proposed = new Map<string, string>([
      ["a/foo.md", "foo.md"],
      ["b/foo.md", "foo.md"],
      ["c/foo_1.md", "foo_1.md"],
      ["d/FOO.MD", "FOO.MD"],
      ["e/FLATPACK_MANIFEST.json", "FLATPACK_MANIFEST.json"],
    ]);

    const res = resolveNamingCollisions(
      proposed,
      "underscore",
      new Set(["FLATPACK_MANIFEST.json", "00_MASTER_STRUCTURE.md"])
    );
    expect(validateNamingScheme(res.nameMapping).valid).toBe(true);

    const lowerOutputs = Array.from(res.nameMapping.values()).map((n) => n.toLowerCase());
    expect(new Set(lowerOutputs).size).toBe(proposed.size);
    expect(lowerOutputs).not.toContain("flatpack_manifest.json");

    // Mixed-case existing set in createChunkNamingScheme & flattenPaths
    const chunkNames = createChunkNamingScheme(
      "Report.md",
      3,
      new Set(["REPORT_PART1.MD", "report_part2.md"])
    );
    expect(new Set(chunkNames.map((n) => n.toLowerCase())).size).toBe(3);
    expect(chunkNames.map((n) => n.toLowerCase())).not.toContain("report_part1.md");

    const batch = flattenPaths(["Dir/File.txt", "dir_file.txt", "DIR/FILE_1.txt"]);
    const batchLowers = Array.from(batch.mapping.values()).map((n) => n.toLowerCase());
    expect(new Set(batchLowers).size).toBe(3);

    // Seeded fuzz of 40 collision scenarios verifying order-independence and zero duplicates
    const rng = mulberry32(4242);
    for (let trial = 0; trial < 40; trial++) {
      const entries: Array<[string, string]> = [];
      const basePool = ["doc.md", "DOC.MD", "doc_1.md", "CON.md", `${"z".repeat(250)}.md`];
      for (let k = 0; k < 12; k++) {
        entries.push([`p${trial}_${k}/f.md`, basePool[Math.floor(rng() * basePool.length)]!]);
      }
      const r1 = resolveNamingCollisions(new Map(entries));
      const r2 = resolveNamingCollisions(new Map([...entries].reverse()));
      expect(validateNamingScheme(r1.nameMapping).valid).toBe(true);
      expect(Array.from(r1.nameMapping.entries())).toEqual(Array.from(r2.nameMapping.entries()));
    }
  });
});

describe("Phase 3 Property/Chaos: Linear-Time ReDoS-Proof GlobMatcher", () => {
  it("handles pathological ReDoS patterns in linear time without backtracking or throwing", () => {
    const start1 = performance.now();
    const m1 = matchesPattern("a".repeat(5_000), "a*a*a*a*a*a*a*a*a*a*b");
    const elapsed1 = performance.now() - start1;
    expect(m1).toBe(false);
    expect(elapsed1).toBeLessThan(200);

    const start2 = performance.now();
    const m2 = matchesPattern("a/".repeat(400) + "c", "**/a/**/a/**/a/**/a/**/a/**/b");
    const elapsed2 = performance.now() - start2;
    expect(m2).toBe(false);
    expect(elapsed2).toBeLessThan(200);

    // Combinatorial brace bomb capped safely
    const braceBomb = "{a,b}".repeat(20);
    expect(() => new GlobMatcher([braceBomb]).matches("abababababababababab")).not.toThrow();

    // Malformed character classes never throw SyntaxError
    expect(() => matchesPattern("x", "[z-a]")).not.toThrow();
    expect(() => matchesPattern("[", "[")).not.toThrow();
    expect(() => matchesPattern("a", "[]")).not.toThrow();
    expect(matchesPattern("b", "[!a]")).toBe(true);
    expect(matchesPattern("a", "[!a]")).toBe(false);
  });
});

describe("Phase 3 Property/Chaos: Guaranteed-Terminating Chunker", () => {
  it("terminates and enforces bounds on a 600,000-char single token with zero whitespace", () => {
    const giantToken = "a".repeat(600_000);
    const res = chunkContent(giantToken, { maxWords: 1000, maxChars: 150_000 });
    expect(res.wasChunked).toBe(true);
    expect(res.totalParts).toBe(4);
    expect(res.chunks.every((c) => c.content.length <= 150_000)).toBe(true);
    expect(res.chunks.reduce((sum, c) => sum + c.content.length, 0)).toBe(600_000);
  });

  it("splits boundary-free prose and handles degenerate tiny/zero/negative options", () => {
    const prose = Array.from({ length: 1200 }, (_, i) => `tok${i}`).join(" ");
    const res = chunkContent(prose, { maxWords: 200, overlapWords: 20, minWords: 50 });
    expect(res.wasChunked).toBe(true);
    expect(res.totalParts).toBeGreaterThanOrEqual(6);
    expect(res.chunks.every((c) => c.wordCount <= 200)).toBe(true);

    // Degenerate options: maxWords=0, negative, tiny=1, huge overlap
    expect(chunkContent(prose, { maxWords: 0 }).chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunkContent(prose, { maxWords: -50 }).chunks.length).toBeGreaterThanOrEqual(1);
    const tiny = chunkContent("one two three four five", {
      maxWords: 1,
      overlapWords: 100,
      minWords: 10,
    });
    expect(tiny.totalParts).toBe(5);
    expect(tiny.chunks.every((c) => c.wordCount === 1)).toBe(true);

    // Surrogate-pair safe cutting (never produces lone surrogates)
    const emojis = "😀".repeat(200);
    const emojiChunks = chunkContent(emojis, { maxWords: 10, maxChars: 51 });
    expect(emojiChunks.wasChunked).toBe(true);
    for (const chunk of emojiChunks.chunks) {
      for (let i = 0; i < chunk.content.length; i++) {
        const code = chunk.content.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = chunk.content.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          i++;
        } else {
          expect(code < 0xdc00 || code > 0xdfff).toBe(true);
        }
      }
    }
  });
});

describe("Phase 3 Property/Chaos: Object.prototype Safety, Converters & ZIP Bombs", () => {
  it("is immune to Object.prototype keys in classifier, converters, and reporters", async () => {
    const protoKeys = ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"];
    for (const key of protoKeys) {
      expect(isExtensionSupported(key)).toBe(false);
      expect(classifyFile(`evil.${key}`, 2 * 1024 * 1024).tier).toBe("unsupported");
      expect(classifyFile(`${key}.txt`).tier).toBe("passthrough");

      const textRes = await textConverter.convert(enc("hello"), `${key}.txt`);
      expect(textRes.success).toBe(true);
    }

    const protoFailures = protoKeys.map((k) => ({
      originalPath: `${k}.bin`,
      reason: "bad",
      errorCode: k,
      copied: false,
    }));
    expect(() => generateFailuresReport(protoFailures)).not.toThrow();
    const stats = getFailureStats(protoFailures);
    expect(stats.total).toBe(protoKeys.length);
    expect(stats.byCode["constructor"]).toBe(1);

    const collector = new ErrorCollector();
    collector.add(new Error("boom"), "__proto__.md");
    expect(collector.getSummary().total).toBe(1);
  });

  it("fixes HTML ordered lists, prevents double-unescaping, strips dangerous tags, and handles large RTF linearly", async () => {
    const html =
      "<ol><li>Alpha</li><li>Beta</li></ol>" +
      "<p>&amp;lt;script&amp;gt;safe&amp;lt;/script&amp;gt;</p>" +
      "<script>evil()</script ><iframe src='x'>bad</iframe>" +
      "<a href='javascript:alert(1)'>Click</a><script>unclosed_trailing";
    const res = await htmlConverter.convert(enc(html), "doc.html");
    expect(res.success).toBe(true);
    expect(res.content).toContain("1. Alpha");
    expect(res.content).toContain("2. Beta");
    expect(res.content).not.toContain("$1");
    expect(res.content).toContain("&lt;script&gt;safe&lt;/script&gt;");
    expect(res.content).not.toContain("evil()");
    expect(res.content).not.toContain("unclosed_trailing");
    expect(res.content).not.toContain("javascript:");

    // RTF ignorable destination + linear time on 20,000 control words
    const bigRtf =
      "{\\rtf1{\\*\\generator SecretMeta}" +
      "\\b ".repeat(20_000) +
      "VisibleText}";
    const t0 = performance.now();
    const rtfRes = await rtfConverter.convert(enc(bigRtf), "big.rtf");
    const rtfMs = performance.now() - t0;
    expect(rtfRes.success).toBe(true);
    expect(rtfRes.content).toBe("VisibleText");
    expect(rtfRes.content).not.toContain("SecretMeta");
    expect(rtfMs).toBeLessThan(300);
  });

  it("blocks zip-slip, ZIP bombs, entry-count overflow, and corrupted archives before decompression", async () => {
    const validZip = buildSyntheticZip([{ name: "content/ch1.html", payload: enc("<p>ok</p>") }]);
    expect(inspectZipArchive(validZip).valid).toBe(true);

    const zipSlip = buildSyntheticZip([{ name: "../../etc/passwd", payload: enc("root") }]);
    expect(inspectZipArchive(zipSlip).valid).toBe(false);
    expect(() => assertSafeZipArchive(zipSlip)).toThrow(FlatpackError);

    const absZip = buildSyntheticZip([{ name: "/etc/shadow", payload: enc("x") }]);
    expect(inspectZipArchive(absZip).valid).toBe(false);

    const winReservedZip = buildSyntheticZip([{ name: "ppt/CON.xml", payload: enc("x") }]);
    expect(inspectZipArchive(winReservedZip).valid).toBe(false);

    const zipBomb = buildSyntheticZip([
      {
        name: "bomb.xml",
        payload: new Uint8Array(64),
        declaredCompressedSize: 64,
        declaredUncompressedSize: 40 * 1024 * 1024, // 625,000x ratio!
      },
    ]);
    const bombCheck = inspectZipArchive(zipBomb);
    expect(bombCheck.valid).toBe(false);
    expect(bombCheck.errorCode).toBe("EXCEEDS_SIZE_LIMIT");

    const tooManyEntries = buildSyntheticZip(
      Array.from({ length: 2005 }, (_, i) => ({ name: `f${i}.txt`, payload: enc("a") }))
    );
    expect(inspectZipArchive(tooManyEntries).valid).toBe(false);
    expect(inspectZipArchive(tooManyEntries).errorCode).toBe("EXCEEDS_SIZE_LIMIT");

    const corruptBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    expect(inspectZipArchive(corruptBytes).valid).toBe(false);

    // Every ZIP-based converter rejects zip-slip & zip-bomb payloads cleanly
    for (const [conv, fname] of [
      [docxConverter, "evil.docx"],
      [epubConverter, "evil.epub"],
      [pptxConverter, "evil.pptx"],
      [xlsxConverter, "evil.xlsx"],
    ] as const) {
      const r1 = await conv.convert(zipSlip, fname);
      expect(r1.success).toBe(false);
      const r2 = await conv.convert(zipBomb, fname);
      expect(r2.success).toBe(false);
    }
  });
});

describe("Phase 3 Property/Chaos: Pipeline Bundling, Chunking, Fatal Errors & Interleaved Cancel Races", () => {
  function makeMockIo(
    files: Record<string, string>,
    hooks?: {
      onRead?: (path: string, index: number) => void;
      throwOnPath?: Record<string, Error>;
    }
  ) {
    let readCount = 0;
    const scanned: ScannedFile[] = Object.entries(files).map(([rel, text]) => {
      const name = rel.split("/").pop() ?? rel;
      const dot = name.lastIndexOf(".");
      return {
        path: `/root/${rel}`,
        relativePath: rel,
        name,
        extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
        size: utf8ByteLength(text),
        modifiedAt: new Date("2026-01-01T00:00:00Z"),
        isDirectory: false,
      };
    });

    const scanner: DirectoryScanner = {
      async scan(root, options): Promise<ScanResult> {
        if (options?.signal?.aborted) throw new Error("Processing aborted");
        return {
          root,
          files: scanned,
          tree: buildFileTree(scanned, root),
          totalFiles: scanned.length,
          totalDirectories: 0,
          ignoredCount: 0,
          duration: 1,
        };
      },
      async readFile(path) {
        readCount++;
        hooks?.onRead?.(path, readCount);
        const rel = path.replace(/^\/root\//, "");
        if (hooks?.throwOnPath?.[rel]) {
          throw hooks.throwOnPath[rel]!;
        }
        const val = files[rel];
        if (val === undefined) throw new Error(`File not found: ${path}`);
        return enc(val);
      },
      async exists() {
        return true;
      },
      async stat() {
        return { size: 10, modifiedAt: new Date(), isDirectory: false };
      },
    };

    const written: OutputFile[] = [];
    const writer: OutputWriter = {
      async writeAll(outFiles) {
        written.push(...outFiles);
      },
      async writeFile(p, c) {
        written.push({ path: p, content: c });
      },
      async createDirectory() {},
      async copyFile() {},
      async exists() {
        return false;
      },
    };

    return { scanner, writer, written };
  }

  it("emits bundles when exceeding free tier limit and keeps all output filenames unique", async () => {
    const files: Record<string, string> = {};
    for (let d = 0; d < 12; d++) {
      for (let f = 0; f < 5; f++) {
        files[`sec${d}/doc${f}.md`] = `# Doc ${d}-${f}\n\nHello content from section ${d}.`;
      }
    }
    const { scanner, writer, written } = makeMockIo(files);
    const results = await processFiles("/root", {
      config: { tier: "free" },
      scanner,
      writer,
      outputConfig: { outputPath: "/out" },
    });

    expect(results.success).toBe(true);
    const nonMetaOutputs = written.filter(
      (f) => f.path !== "FLATPACK_MANIFEST.json" && f.path !== "00_MASTER_STRUCTURE.md"
    );
    expect(nonMetaOutputs.some((f) => f.path.includes("bundle"))).toBe(true);
    expect(nonMetaOutputs.length).toBeLessThanOrEqual(50);
    const lowerSet = new Set(written.map((f) => f.path.toLowerCase()));
    expect(lowerSet.size).toBe(written.length);
  });

  it("records recoverable errors accurately without inflating output counts, and halts on fatal errors", async () => {
    const { scanner, writer, written } = makeMockIo(
      {
        "good.md": "Valid markdown document with words.",
        "broken.md": "Will throw recoverable error",
      },
      {
        throwOnPath: {
          "broken.md": new FlatpackError("Corrupt input", "CORRUPTED_FILE", "error", "broken.md"),
        },
      }
    );

    const res = await processFiles("/root", {
      scanner,
      writer,
      outputConfig: { outputPath: "/out" },
    });

    expect(res.success).toBe(false);
    expect(res.manifest.summary.failed).toBe(1);
    expect(res.manifest.summary.totalOutputFiles).toBe(1);
    expect(written.some((f) => f.path === "_failures/FAILURES.md")).toBe(true);
    expect(written.some((f) => f.path === "good.md")).toBe(true);
    expect(written.some((f) => f.path === "broken.md")).toBe(false);

    // Fatal DISK_FULL must immediately abort pipeline instead of continuing
    const fatalIo = makeMockIo(
      { "a.md": "hello", "b.md": "world" },
      {
        throwOnPath: {
          "a.md": new FlatpackError("No space left on device", "DISK_FULL", "critical", "a.md"),
        },
      }
    );
    await expect(
      processFiles("/root", {
        scanner: fatalIo.scanner,
        writer: fatalIo.writer,
        outputConfig: { outputPath: "/out" },
      })
    ).rejects.toThrow(/No space left/i);
    expect(fatalIo.written.length).toBe(0);
  });

  it("handles 20 interleaved microtask cancel/restart races with zero partial writes", async () => {
    const guard = createMonotonicGenerationGuard();
    const tasks = Array.from({ length: 20 }, async (_, idx) => {
      const token = guard.next();
      const controller = new AbortController();
      const shouldCancel = idx % 2 === 0;

      const { scanner, writer, written } = makeMockIo(
        {
          "a.md": "Alpha content",
          "b.md": "Beta content",
          "c.md": "Gamma content",
        },
        {
          onRead: (_path, count) => {
            if (shouldCancel && count === 2) {
              controller.abort();
            }
          },
        }
      );

      if (shouldCancel) {
        await expect(
          processFiles("/root", {
            scanner,
            writer,
            outputConfig: { outputPath: "/out" },
            signal: controller.signal,
          })
        ).rejects.toThrow(/aborted/i);
        expect(written.length).toBe(0);
      } else {
        const result = await processFiles("/root", {
          scanner,
          writer,
          outputConfig: { outputPath: "/out" },
          signal: controller.signal,
        });
        expect(result.success).toBe(true);
        expect(written.length).toBe(5); // 3 md + manifest + master structure
      }

      return token;
    });

    const tokens = await Promise.all(tasks);
    expect(new Set(tokens).size).toBe(20);
    expect(guard.current()).toBe(20);
  });

  it("validates canonical state machine transitions and master structure safety", () => {
    expect(canTransitionSessionPhase("input", "scanning")).toBe(true);
    expect(canTransitionSessionPhase("input", "results")).toBe(false);
    expect(canTransitionSessionPhase("cancelled", "results")).toBe(false);
    expect(canTransitionPipelineStage("scanning", "processing")).toBe(true);
    expect(canTransitionPipelineStage("writing", "scanning")).toBe(false);
    expect(canTransitionPipelineStage("cancelled", "complete")).toBe(false);

    const plan = generateProcessingPlan(
      [
        {
          path: "/in/FLATPACK_MANIFEST.json",
          relativePath: "FLATPACK_MANIFEST.json",
          name: "FLATPACK_MANIFEST.json",
          extension: "json",
          size: 50,
          modifiedAt: new Date(),
          isDirectory: false,
          tier: "passthrough",
          wordCount: 10,
          requiresOcr: false,
          isCopyProtected: false,
          relatedFiles: [],
          warnings: [],
        },
      ],
      DEFAULT_CONFIG
    );
    expect(validatePlan(plan).valid).toBe(true);
    expect(generateMasterStructure(plan, DEFAULT_CONFIG)).toContain("# Flatpack Master Structure");
  });
});
