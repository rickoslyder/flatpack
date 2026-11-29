import { describe, it, expect } from "vitest";
import { deflateRawSync } from "node:zlib";
import {
  DEFAULT_CONFIG,
  CANONICAL_PROCESSING_LIMITS,
  FILE_ACTIONS,
  TIER_LIMITS,
  FlatpackError,
  canTransitionSessionPhase,
  canTransitionPipelineStage,
  isZipBuffer,
  hasZipEocdSignature,
  inspectZipArchive,
  assertSafeZipArchive,
  assertSafeZipEntryPath,
  readZipEntryTextBounded,
  docxConverter,
  xlsxConverter,
  epubConverter,
  pptxConverter,
  htmlConverter,
  rtfConverter,
  GlobMatcher,
  matchesPattern,
  needsChunking,
  analyzeTierFit,
  generateProcessingPlan,
  validatePlan,
  processFiles,
  buildFileTree,
  flattenFilePath,
  generateChunkNames,
  sanitizeFilename,
  isValidFilename,
  isWindowsReservedName,
  isSafeRelativePath,
  assertSafeInputRelativePath,
  resolveCollision,
  utf8ByteLength,
  type DirectoryScanner,
  type OutputWriter,
  type ScannedFile,
  type ScanResult,
  type AnalyzedFile,
  type StreamableZipEntry,
} from "../index.js";

const enc = (s: string) => new TextEncoder().encode(s);

interface CustomZipEntry {
  name: string;
  compressedPayload: Uint8Array;
  method: number;
  cdCompressedSize?: number;
  cdUncompressedSize?: number;
  lfhCompressedSize?: number;
  lfhUncompressedSize?: number;
  cdFlags?: number;
  lfhFlags?: number;
  localHeaderOffsetOverride?: number;
}

/** Build a binary ZIP archive with fine-grained header control for adversarial tests */
function buildAdversarialZip(
  entries: CustomZipEntry[],
  opts?: {
    preamble?: Uint8Array;
    eocdComment?: Uint8Array;
    eocdTotalEntriesOverride?: number;
    eocdDiskNumber?: number;
    eocdCdStartDisk?: number;
    eocdDiskEntriesOverride?: number;
  }
): Uint8Array {
  const preamble = opts?.preamble ?? new Uint8Array(0);
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = preamble.byteLength;

  for (const entry of entries) {
    const nameBytes = enc(entry.name);
    const payload = entry.compressedPayload;
    const cdComp = entry.cdCompressedSize ?? payload.byteLength;
    const cdUncomp = entry.cdUncompressedSize ?? payload.byteLength;
    const lfhComp = entry.lfhCompressedSize ?? cdComp;
    const lfhUncomp = entry.lfhUncompressedSize ?? cdUncomp;
    const cdFlags = entry.cdFlags ?? 0;
    const lfhFlags = entry.lfhFlags ?? cdFlags;

    const local = new Uint8Array(30 + nameBytes.byteLength + payload.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, lfhFlags, true);
    lv.setUint16(8, entry.method, true);
    lv.setUint32(18, lfhComp, true);
    lv.setUint32(22, lfhUncomp, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.byteLength);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, cdFlags, true);
    cv.setUint16(10, entry.method, true);
    cv.setUint32(20, cdComp, true);
    cv.setUint32(24, cdUncomp, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, entry.localHeaderOffsetOverride ?? offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const comment = opts?.eocdComment ?? new Uint8Array(0);
  const eocd = new Uint8Array(22 + comment.byteLength);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, opts?.eocdDiskNumber ?? 0, true);
  ev.setUint16(6, opts?.eocdCdStartDisk ?? 0, true);
  ev.setUint16(8, opts?.eocdDiskEntriesOverride ?? entries.length, true);
  ev.setUint16(10, opts?.eocdTotalEntriesOverride ?? entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, comment.byteLength, true);
  eocd.set(comment, 22);

  const totalSize = cdOffset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  out.set(preamble, pos);
  pos += preamble.byteLength;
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

function makeMemoryPipeline(
  files: Record<string, string>,
  opts?: { throwOnPath?: Record<string, Error>; onRead?: (path: string, idx: number) => void }
) {
  let readIdx = 0;
  const scanned: ScannedFile[] = Object.entries(files).map(([rel, text]) => {
    const name = rel.split("/").pop() ?? rel;
    const dot = name.lastIndexOf(".");
    return {
      path: `/mem/${rel}`,
      relativePath: rel,
      name,
      extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
      size: utf8ByteLength(text),
      modifiedAt: new Date("2026-01-01T00:00:00Z"),
      isDirectory: false,
    };
  });

  const scanner: DirectoryScanner = {
    async scan(root, scanOpts): Promise<ScanResult> {
      if (scanOpts?.signal?.aborted) throw new Error("Processing aborted");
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
      readIdx++;
      opts?.onRead?.(path, readIdx);
      const rel = path.replace(/^\/mem\//, "");
      if (opts?.throwOnPath?.[rel]) throw opts.throwOnPath[rel]!;
      const text = files[rel];
      if (text === undefined) throw new Error(`Missing file: ${path}`);
      return enc(text);
    },
    async exists() {
      return true;
    },
    async stat() {
      return { size: 10, modifiedAt: new Date(), isDirectory: false };
    },
  };

  const written = new Map<string, string | Uint8Array>();
  let receivedSignal: AbortSignal | undefined;
  const writer: OutputWriter = {
    async writeAll(outFiles, _config, _onProgress, signal) {
      receivedSignal = signal;
      if (signal?.aborted) throw new Error("Processing aborted");
      for (const f of outFiles) {
        if (signal?.aborted) throw new Error("Processing aborted");
        written.set(f.path, f.content);
      }
    },
    async writeFile(p, c) {
      written.set(p, c);
    },
    async createDirectory() {},
    async copyFile() {},
    async exists(p) {
      return written.has(p);
    },
  };

  return {
    scanner,
    writer,
    written,
    getReceivedSignal: () => receivedSignal,
  };
}

describe("Cold-Review Remediations #1, #2, #14: Streaming ZIP-Bomb & SFX-Preamble Defense", () => {
  it("#1: immediately aborts spoofed CD uncompressedSize=10 and uncompressedSize=100 real Deflate bombs without OOM", async () => {
    const raw60MiB = deflateRawSync(Buffer.alloc(60 * 1024 * 1024, 0x41));
    const spoofed100 = buildAdversarialZip([
      {
        name: "xl/worksheets/sheet1.xml",
        compressedPayload: new Uint8Array(raw60MiB),
        method: 8,
        cdCompressedSize: raw60MiB.byteLength,
        cdUncompressedSize: 100,
      },
    ]);

    const t0 = performance.now();
    const res100 = inspectZipArchive(spoofed100);
    const elapsed100 = performance.now() - t0;
    expect(res100.valid).toBe(false);
    expect(res100.errorCode).toBe("EXCEEDS_SIZE_LIMIT");
    expect(elapsed100).toBeLessThan(200);
    expect(() => assertSafeZipArchive(spoofed100)).toThrow(FlatpackError);

    const raw80MiB = deflateRawSync(Buffer.alloc(80 * 1024 * 1024, 0x42));
    const spoofed10 = buildAdversarialZip([
      {
        name: "word/document.xml",
        compressedPayload: new Uint8Array(raw80MiB),
        method: 8,
        cdCompressedSize: raw80MiB.byteLength,
        cdUncompressedSize: 10,
      },
    ]);

    const t1 = performance.now();
    const res10 = inspectZipArchive(spoofed10);
    const elapsed10 = performance.now() - t1;
    expect(res10.valid).toBe(false);
    expect(res10.errorCode).toBe("EXCEEDS_SIZE_LIMIT");
    expect(elapsed10).toBeLessThan(200);

    // Every ZIP-based converter rejects spoofed bombs before handing buffers to parsers
    for (const [conv, fname] of [
      [docxConverter, "spoof.docx"],
      [xlsxConverter, "spoof.xlsx"],
      [epubConverter, "spoof.epub"],
      [pptxConverter, "spoof.pptx"],
    ] as const) {
      expect((await conv.convert(spoofed100, fname)).success).toBe(false);
      expect((await conv.convert(spoofed10, fname)).success).toBe(false);
    }
  });

  it("#1: verifies valid real Deflate entries (stored, fixed, dynamic, empty, bit-3 data descriptor) & streaming reader abort", async () => {
    const text1 = "Hello Flatpack! ".repeat(500);
    const deflated1 = new Uint8Array(deflateRawSync(Buffer.from(text1, "utf8")));
    const emptyDeflated = new Uint8Array(deflateRawSync(Buffer.alloc(0)));
    const validDeflateZip = buildAdversarialZip([
      {
        name: "_rels/.rels",
        compressedPayload: deflated1,
        method: 8,
        cdCompressedSize: deflated1.byteLength,
        cdUncompressedSize: utf8ByteLength(text1),
      },
      {
        name: "[Content_Types].xml",
        compressedPayload: deflated1,
        method: 8,
        cdFlags: 0x0008, // bit 3 data descriptor: LFH sizes = 0
        lfhFlags: 0x0008,
        cdCompressedSize: deflated1.byteLength,
        cdUncompressedSize: utf8ByteLength(text1),
        lfhCompressedSize: 0,
        lfhUncompressedSize: 0,
      },
      {
        name: "empty.txt",
        compressedPayload: emptyDeflated,
        method: 8,
        cdCompressedSize: emptyDeflated.byteLength,
        cdUncompressedSize: 0,
      },
    ]);

    const ok = inspectZipArchive(validDeflateZip);
    expect(ok.valid).toBe(true);
    expect(ok.entryCount).toBe(3);
    expect(ok.totalUncompressedBytes).toBe(utf8ByteLength(text1) * 2);

    // Verify readZipEntryTextBounded pauses stream immediately upon exceeding byte cap
    let paused = false;
    const mockEntry: StreamableZipEntry = {
      async async() {
        return "unused";
      },
      internalStream() {
        let onData: ((c: Uint8Array) => void) | undefined;
        let onEnd: (() => void) | undefined;
        const helper = {
          on(ev: string, cb: unknown) {
            if (ev === "data") onData = cb as (c: Uint8Array) => void;
            if (ev === "end") onEnd = cb as () => void;
            return helper;
          },
          pause() {
            paused = true;
            return helper;
          },
          resume() {
            onData?.(new Uint8Array(64));
            if (!paused) onData?.(new Uint8Array(64));
            if (!paused) onEnd?.();
            return helper;
          },
        };
        return helper;
      },
    };
    await expect(readZipEntryTextBounded(mockEntry, 32, 1000)).rejects.toThrow(FlatpackError);
    expect(paused).toBe(true);
  });

  it("#2: blocks 4-byte SFX preamble ('JUNK' + zipBomb) across zip-safety and all OOXML/EPUB converters", async () => {
    const rawBomb = new Uint8Array(deflateRawSync(Buffer.alloc(60 * 1024 * 1024, 0x5a)));
    const sfxBomb = buildAdversarialZip(
      [
        {
          name: "xl/worksheets/sheet1.xml",
          compressedPayload: rawBomb,
          method: 8,
          cdCompressedSize: rawBomb.byteLength,
          cdUncompressedSize: 60 * 1024 * 1024,
        },
      ],
      { preamble: enc("JUNK") }
    );

    expect(isZipBuffer(sfxBomb)).toBe(false);
    expect(hasZipEocdSignature(sfxBomb)).toBe(true);
    expect(inspectZipArchive(sfxBomb).valid).toBe(false);

    // Even a benign ZIP prefixed with "JUNK" is rejected fail-closed
    const benignPayload = enc("<p>Hi</p>");
    const sfxBenign = buildAdversarialZip(
      [
        {
          name: "word/document.xml",
          compressedPayload: benignPayload,
          method: 0,
        },
      ],
      { preamble: enc("JUNK") }
    );
    expect(inspectZipArchive(sfxBenign).valid).toBe(false);

    for (const [conv, fname] of [
      [docxConverter, "sfx.docx"],
      [xlsxConverter, "sfx.xlsx"],
      [xlsxConverter, "disguised.xls"],
      [pptxConverter, "sfx.pptx"],
      [epubConverter, "sfx.epub"],
    ] as const) {
      expect((await conv.convert(sfxBomb, fname)).success).toBe(false);
      expect((await conv.convert(sfxBenign, fname)).success).toBe(false);
    }
  });

  it("#14: closes fake-EOCD-in-comment, trailing CD entries (cursor !== cdEnd), multi-disk, ZIP64 offset, and overlapping ranges", () => {
    // 1. Fake 22-byte empty EOCD placed inside EOCD comment of a zip-slip archive
    const fakeEmptyEocd = new Uint8Array(22);
    new DataView(fakeEmptyEocd.buffer).setUint32(0, 0x06054b50, true);
    const fakeEocdZip = buildAdversarialZip(
      [{ name: "../../etc/passwd", compressedPayload: enc("root"), method: 0 }],
      { eocdComment: fakeEmptyEocd }
    );
    expect(inspectZipArchive(fakeEocdZip).valid).toBe(false);

    // 2. Spoofed totalEntries = 0 while centralDirSize still contains hidden entry (cursor !== cdEnd)
    const hiddenCdZip = buildAdversarialZip(
      [{ name: "../../evil.txt", compressedPayload: enc("x"), method: 0 }],
      { eocdTotalEntriesOverride: 0, eocdDiskEntriesOverride: 0 }
    );
    expect(inspectZipArchive(hiddenCdZip).valid).toBe(false);

    // 3. Multi-disk archive rejected
    const multiDiskZip = buildAdversarialZip(
      [{ name: "a.txt", compressedPayload: enc("hi"), method: 0 }],
      { eocdDiskNumber: 1 }
    );
    expect(inspectZipArchive(multiDiskZip).valid).toBe(false);

    // 4. ZIP64 localHeaderOffset sentinel 0xffffffff rejected
    const zip64Offset = buildAdversarialZip([
      {
        name: "a.txt",
        compressedPayload: enc("hi"),
        method: 0,
        localHeaderOffsetOverride: 0xffffffff,
      },
    ]);
    const z64Res = inspectZipArchive(zip64Offset);
    expect(z64Res.valid).toBe(false);
    expect(z64Res.errorCode).toBe("EXCEEDS_SIZE_LIMIT");

    // 5. Overlapping local file entry ranges rejected
    const overlapPayload = enc("same");
    const overlapping = buildAdversarialZip([
      { name: "a.txt", compressedPayload: overlapPayload, method: 0, localHeaderOffsetOverride: 0 },
      { name: "a.txt", compressedPayload: overlapPayload, method: 0, localHeaderOffsetOverride: 0 },
    ]);
    expect(inspectZipArchive(overlapping).valid).toBe(false);
  });
});

describe("Cold-Review Remediations #3, #4, #6, #11, #18: Lifecycle, Bundling, Chunking & Manifest", () => {
  it("#3: allows clean retry transitions from cancelled and failed while keeping results unreachable directly", () => {
    expect(canTransitionSessionPhase("cancelled", "processing")).toBe(true);
    expect(canTransitionSessionPhase("failed", "processing")).toBe(true);
    expect(canTransitionSessionPhase("cancelled", "preview")).toBe(true);
    expect(canTransitionSessionPhase("failed", "preview")).toBe(true);
    expect(canTransitionSessionPhase("cancelled", "results")).toBe(false);
    expect(canTransitionSessionPhase("failed", "results")).toBe(false);
    expect(canTransitionSessionPhase("results", "processing")).toBe(false);
    expect(canTransitionPipelineStage("idle", "cancelled")).toBe(true);
  });

  it("#4: canonical pipeline preserves ALL 310 files (zero bundle overwrite), real word counts, and multi-part chunking", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 310; i++) {
      files[`docs/f${i}.md`] = `# Document ${i}\n\nUNIQUE_MARKER_${i} alpha beta gamma delta.`;
    }
    const { scanner, writer, written } = makeMemoryPipeline(files);
    const results = await processFiles("/mem", {
      config: { tier: "pro" },
      scanner,
      writer,
      outputConfig: { outputPath: "/out" },
    });

    expect(results.success).toBe(true);
    const sourceOutputs = Array.from(written.entries()).filter(
      ([k]) => k !== "FLATPACK_MANIFEST.json" && k !== "00_MASTER_STRUCTURE.md"
    );
    expect(sourceOutputs.length).toBeLessThanOrEqual(TIER_LIMITS.pro.maxSources);
    expect(results.manifest.summary.totalWordCount).toBeGreaterThan(1500);

    // Verify EVERY SINGLE ONE of the 310 markers survived (zero silent overwrite!)
    const allEmittedText = sourceOutputs
      .map(([, v]) => (typeof v === "string" ? v : ""))
      .join("\n");
    for (let i = 0; i < 310; i++) {
      expect(allEmittedText).toContain(`UNIQUE_MARKER_${i}`);
    }

    // Verify multi-part chunking emits actual _Part1/_Part2 files AND records them in manifest.files
    const giantToken = "a".repeat(CANONICAL_PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK + 200_000);
    const chunkIo = makeMemoryPipeline({ "giant.txt": giantToken });
    const chunkRes = await processFiles("/mem", {
      scanner: chunkIo.scanner,
      writer: chunkIo.writer,
      outputConfig: { outputPath: "/out" },
    });
    expect(chunkRes.success).toBe(true);
    expect(chunkIo.written.has("giant_Part1.md")).toBe(true);
    expect(chunkIo.written.has("giant_Part2.md")).toBe(true);
    expect(chunkIo.written.has("giant.md")).toBe(false);
    expect(chunkRes.manifest.summary.totalInputFiles).toBe(1);
    expect(chunkRes.manifest.summary.totalOutputFiles).toBe(2);
    expect(chunkRes.manifest.summary.chunked).toBe(1);
    expect(chunkRes.manifest.files.map((f) => f.outputName)).toEqual([
      "giant_Part1.md",
      "giant_Part2.md",
    ]);
  });

  it("#6: aligns MAX_CHARS_PER_CHUNK with CHUNK_THRESHOLD (50x90k-word docs) and bundles 60 single-file folders on free tier", async () => {
    // 50 x 90k-word docs (~540k chars each) must NOT unexpectedly chunk
    const ninetyKDoc = "word1 ".repeat(90_000);
    expect(needsChunking(ninetyKDoc)).toBe(false);

    const fiftyLarge: AnalyzedFile[] = Array.from({ length: 50 }, (_, i) => ({
      path: `/in/doc${i}.md`,
      relativePath: `doc${i}.md`,
      name: `doc${i}.md`,
      extension: "md",
      size: 540_000,
      modifiedAt: new Date("2026-01-01T00:00:00Z"),
      isDirectory: false,
      tier: "passthrough",
      wordCount: 90_000,
      requiresOcr: false,
      isCopyProtected: false,
      relatedFiles: [],
      warnings: [],
    }));
    const freeCfg = { ...DEFAULT_CONFIG, tier: "free" as const };
    const fit = analyzeTierFit(fiftyLarge, freeCfg);
    expect(fit.fitsInTier).toBe(true);
    expect(fit.oversizedFiles.length).toBe(0);
    const plan50 = generateProcessingPlan(fiftyLarge, freeCfg);
    expect(plan50.summary.totalOutputFiles).toBe(50);
    expect(plan50.summary.exceedsTierLimits).toBe(false);

    // 60 single-file folders on free tier (maxSources = 50) MUST bundle via cross-folder fallback
    const singleFolderFiles: Record<string, string> = {};
    for (let i = 0; i < 60; i++) {
      singleFolderFiles[`dir${i}/note.md`] = `# Dir ${i}\n\nSINGLE_FOLDER_TOKEN_${i} content here.`;
    }
    const { scanner, writer, written } = makeMemoryPipeline(singleFolderFiles);
    const results = await processFiles("/mem", {
      config: { tier: "free" },
      scanner,
      writer,
      outputConfig: { outputPath: "/out" },
    });

    expect(results.success).toBe(true);
    const nonMeta = Array.from(written.entries()).filter(
      ([k]) => k !== "FLATPACK_MANIFEST.json" && k !== "00_MASTER_STRUCTURE.md"
    );
    expect(nonMeta.length).toBeLessThanOrEqual(50);
    expect(results.manifest.summary.totalOutputFiles).toBeLessThanOrEqual(50);

    const combined = nonMeta.map(([, v]) => String(v)).join("\n");
    for (let i = 0; i < 60; i++) {
      expect(combined).toContain(`SINGLE_FOLDER_TOKEN_${i}`);
    }
  });

  it("#11: deduplicates shared bundle output totalWordCount (no Nx inflation) and propagates per-file bundle errors", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) {
      files[`sec/doc${i}.md`] = "one two three four five six seven eight nine ten";
    }
    const cleanIo = makeMemoryPipeline(files);
    const cleanRes = await processFiles("/mem", {
      config: { tier: "free" },
      scanner: cleanIo.scanner,
      writer: cleanIo.writer,
      outputConfig: { outputPath: "/out" },
    });

    expect(cleanRes.success).toBe(true);
    expect(cleanRes.manifest.summary.totalOutputFiles).toBe(1);
    // Previously inflated to ~187,680 (60x); actual bundle is ~3,000-4,000 words!
    expect(cleanRes.manifest.summary.totalWordCount).toBeLessThan(10_000);
    expect(cleanRes.manifest.summary.totalWordCount).toBeGreaterThan(600);

    // Per-file failure inside a bundle MUST propagate into failures, errors, onError, and results.success=false
    const onErrorFiles: Array<string | undefined> = [];
    const failingIo = makeMemoryPipeline(files, {
      throwOnPath: {
        "sec/doc5.md": new FlatpackError("Corrupt doc5", "CORRUPTED_FILE", "error", "sec/doc5.md"),
      },
    });
    const failRes = await processFiles("/mem", {
      config: { tier: "free" },
      scanner: failingIo.scanner,
      writer: failingIo.writer,
      outputConfig: { outputPath: "/out" },
      onProgress: {
        onError: (_err, file) => onErrorFiles.push(file),
      },
    });

    expect(failRes.success).toBe(false);
    expect(failRes.failures.some((f) => f.originalPath === "sec/doc5.md")).toBe(true);
    expect(failRes.manifest.summary.failed).toBe(1);
    expect(onErrorFiles).toContain("sec/doc5.md");
    expect(String(failingIo.written.get("_failures/FAILURES.md"))).toContain("sec/doc5.md");
  });

  it("#18: does NOT fire onError on user cancellation, emits cancelled stage from idle, and forwards AbortSignal to writeAll", async () => {
    const { scanner, writer, getReceivedSignal } = makeMemoryPipeline({
      "a.md": "hello world",
      "b.md": "second file",
    });

    // Pre-aborted signal from idle
    const preAborted = new AbortController();
    preAborted.abort();
    const stages1: string[] = [];
    let errorCalls1 = 0;
    await expect(
      processFiles("/mem", {
        scanner,
        writer,
        outputConfig: { outputPath: "/out" },
        signal: preAborted.signal,
        onProgress: {
          onStageChange: (s) => stages1.push(s),
          onError: () => errorCalls1++,
        },
      })
    ).rejects.toThrow(/aborted/i);
    expect(stages1).toContain("cancelled");
    expect(errorCalls1).toBe(0);

    // Normal run forwards signal to writer.writeAll
    const liveCtrl = new AbortController();
    await processFiles("/mem", {
      scanner,
      writer,
      outputConfig: { outputPath: "/out" },
      signal: liveCtrl.signal,
    });
    expect(getReceivedSignal()).toBe(liveCtrl.signal);
  });
});

describe("Cold-Review Remediations #5, #7, #13, #15, #17, #18, #19, #20: Glob, HTML, RTF & Path Utils", () => {
  it("#5 & #15: fixes globstarSlash boundary, POSIX leading ']' char classes, and last-match-wins negation", () => {
    // Finding #5: **/ MUST NOT match prefixes without '/'
    expect(matchesPattern("xa", "**/a")).toBe(false);
    expect(matchesPattern("not_a_secret.txt", "**/secret.txt")).toBe(false);
    expect(matchesPattern("my_node_modules", "**/node_modules")).toBe(false);
    expect(matchesPattern("contest/file.txt", "**/test")).toBe(false);
    expect(matchesPattern("a/xb", "a/**/b")).toBe(false);

    // Positive **/ matches
    expect(matchesPattern("a", "**/a")).toBe(true);
    expect(matchesPattern("dir/a", "**/a")).toBe(true);
    expect(matchesPattern("dir/sub/secret.txt", "**/secret.txt")).toBe(true);
    expect(matchesPattern("secret.txt", "**/secret.txt")).toBe(true);
    expect(matchesPattern("a/b", "a/**/b")).toBe(true);
    expect(matchesPattern("a/x/y/b", "a/**/b")).toBe(true);

    // Finding #15: POSIX leading ']' in [...]
    expect(matchesPattern("]", "[]a]")).toBe(true);
    expect(matchesPattern("a", "[]a]")).toBe(true);
    expect(matchesPattern("b", "[]a]")).toBe(false);
    expect(matchesPattern("x", "[!]]")).toBe(true);
    expect(matchesPattern("]", "[!]]")).toBe(false);

    // Finding #15: last-match-wins negation precedence
    const m = new GlobMatcher(["*.log", "!important.log"]);
    expect(m.matches("important.log")).toBe(false);
    expect(m.matches("debug.log")).toBe(true);
  });

  it("#7: blocks entity-encoded javascript: URLs, unsafe <img src>, nested/comment-split <script>, and preserves body after commented tags", async () => {
    const entityLinks =
      '<a href="&#106;avascript:alert(1)">Click1</a> ' +
      '<a href="java&#x73;cript:alert(1)">Click2</a> ' +
      '<a href="&#x09;javascript:alert(1)">Click3</a> ' +
      '<a href="&amp;#106;avascript:alert(1)">Click4</a> ' +
      '<a href="https://example.com/ok">Safe</a>';
    const r1 = await htmlConverter.convert(enc(entityLinks), "links.html");
    expect(r1.success).toBe(true);
    expect(r1.content.toLowerCase()).not.toContain("javascript:");
    expect(r1.content).toContain("[Safe](https://example.com/ok)");

    const unsafeImg =
      '<img src="javascript:alert(1)" alt="evil">' +
      '<img src="&#106;avascript:alert(2)" alt="evil2">' +
      '<img src="https://example.com/ok.png" alt="good">';
    const r2 = await htmlConverter.convert(enc(unsafeImg), "img.html", { includeImages: true });
    expect(r2.success).toBe(true);
    expect(r2.content.toLowerCase()).not.toContain("javascript:");
    expect(r2.content).toContain("![good](https://example.com/ok.png)");

    const nestedScript = "<scr<style></style>ipt>alert(1)</script><p>ok</p>";
    const r3 = await htmlConverter.convert(enc(nestedScript), "nested.html");
    expect(r3.content).toBe("ok");

    const commentSplitScript = "<scr<!-- -->ipt>alert(1)</script><p>ok</p>";
    const r4 = await htmlConverter.convert(enc(commentSplitScript), "split.html");
    expect(r4.content).toBe("ok");

    const commentedScript = "<!--<script>--><p>IMPORTANT BODY CONTENT</p>";
    const r5 = await htmlConverter.convert(enc(commentedScript), "commented.html");
    expect(r5.content).toBe("IMPORTANT BODY CONTENT");

    const attrCloseScript = "<script>x()</script foo><p>IMPORTANT BODY CONTENT</p>";
    const r6 = await htmlConverter.convert(enc(attrCloseScript), "attrclose.html");
    expect(r6.content).toBe("IMPORTANT BODY CONTENT");

    const commentedTitle = "<!-- <title>Fake Title</title> --><p>Body</p>";
    const r7 = await htmlConverter.convert(enc(commentedTitle), "title.html");
    expect(r7.metadata?.title).toBeUndefined();
  });

  it("#17: prevents escaped \\} inside RTF ignorable destinations from leaking hidden content", async () => {
    const r1 = await rtfConverter.convert(
      enc("{\\rtf1{\\*\\hidden \\}LEAKED_SECRET}Visible}"),
      "leak.rtf"
    );
    expect(r1.success).toBe(true);
    expect(r1.content).toBe("Visible");
    expect(r1.content).not.toContain("LEAKED_SECRET");

    const r2 = await rtfConverter.convert(
      enc("{\\rtf1{\\*\\hidden \\\\}Visible}"),
      "backslash.rtf"
    );
    expect(r2.success).toBe(true);
    expect(r2.content).toBe("Visible");

    const r3 = await rtfConverter.convert(
      enc("{\\rtf1{\\*\\hidden \\{still_hidden}Visible}"),
      "openbrace.rtf"
    );
    expect(r3.success).toBe(true);
    expect(r3.content).toBe("Visible");
  });

  it("#13, #18, #19, #20: path sanitizers, chunk naming, input colons, empty outputExtension, and resolveCollision", () => {
    // #13: CON .txt bypass
    expect(isWindowsReservedName("CON .txt")).toBe(true);
    expect(isSafeRelativePath("CON .txt")).toBe(false);
    expect(isValidFilename("CON .txt")).toBe(false);
    expect(() => assertSafeZipEntryPath("CON .txt")).toThrow(FlatpackError);

    // #13: assertSafeZipEntryPath rejects trailing spaces/dots and Windows forbidden chars
    for (const badEntry of ["foo. ", "foo.", "a*b.txt", "a?b.txt", "a<b.txt", "a|b.txt"]) {
      expect(() => assertSafeZipEntryPath(badEntry)).toThrow(FlatpackError);
    }
    expect(assertSafeZipEntryPath("_rels/.rels")).toBe("_rels/.rels");
    expect(assertSafeZipEntryPath("[Content_Types].xml")).toBe("[Content_Types].xml");

    // #13: generateChunkNames on 250-byte base produces 3 distinct <=255-byte valid names
    const chunkNames = generateChunkNames(`${"a".repeat(250)}.md`, 3);
    expect(new Set(chunkNames).size).toBe(3);
    for (const n of chunkNames) {
      expect(utf8ByteLength(n)).toBeLessThanOrEqual(255);
      expect(isValidFilename(n)).toBe(true);
    }

    // #13: all 4 reproduced sanitizeFilename failure inputs produce valid <=255-byte filenames
    const badFilenames = [
      `😀.${"a".repeat(253)}`,
      `${"a".repeat(254)} ${"b".repeat(10)}`,
      `${"a".repeat(254)}.${"b".repeat(260)}`,
      `con${"x".repeat(10)}.${"e".repeat(251)}`,
    ];
    for (const raw of badFilenames) {
      const san = sanitizeFilename(raw);
      expect(isValidFilename(san), `sanitizeFilename failed for ${raw.slice(0, 30)} => ${san}`).toBe(true);
      expect(utf8ByteLength(san)).toBeLessThanOrEqual(255);
    }

    // #18: input relative path permits ':' and trailing space on macOS/Linux while blocking traversal
    expect(assertSafeInputRelativePath("Screenshots/Screenshot 10:30:00.png")).toBe(
      "Screenshots/Screenshot 10:30:00.png"
    );
    expect(assertSafeInputRelativePath("notes .md")).toBe("notes .md");
    expect(() => assertSafeInputRelativePath("../etc/passwd")).toThrow(FlatpackError);
    expect(() => assertSafeInputRelativePath("C:/Windows/win.ini")).toThrow(FlatpackError);

    // #19: FILE_ACTIONS, WEB_MAX_FILE_SIZE, and empty outputExtension
    expect(FILE_ACTIONS).toEqual(["keep", "convert", "chunk", "merge", "ocr", "skip", "fail"]);
    expect(CANONICAL_PROCESSING_LIMITS.WEB_MAX_FILE_SIZE).toBeGreaterThanOrEqual(
      TIER_LIMITS.pro.maxFileSizePerSource
    );
    expect(flattenFilePath("BINARY", { outputExtension: "" })).toBe("BINARY");

    // #20: resolveCollision sanitizes separator and clamps strictly within tiny maxBytes
    const sepRes = resolveCollision("file.md", new Set(["file.md"]), "/");
    expect(sepRes).toBe("file_1.md");
    expect(sepRes).not.toContain("/");

    const tinyRes = resolveCollision("abcdef.markdown", new Set(["abcdef"]), "/", 6);
    expect(utf8ByteLength(tinyRes)).toBeLessThanOrEqual(6);
    expect(tinyRes).not.toContain("/");
    expect(isValidFilename(tinyRes)).toBe(true);

    const tinyWithExt = resolveCollision("doc.md", new Set(["doc.md", "doc_1.md"]), "_", 8);
    expect(utf8ByteLength(tinyWithExt)).toBeLessThanOrEqual(8);
    expect(tinyWithExt).toBe("doc_2.md");

    // Verify validatePlan stays clean on extensionless unsupported files
    const planWithExtless = generateProcessingPlan(
      [
        {
          path: "/in/ok.md",
          relativePath: "ok.md",
          name: "ok.md",
          extension: "md",
          size: 10,
          modifiedAt: new Date(),
          isDirectory: false,
          tier: "passthrough",
          wordCount: 2,
          requiresOcr: false,
          isCopyProtected: false,
          relatedFiles: [],
          warnings: [],
        },
        {
          path: "/in/BINARY",
          relativePath: "BINARY",
          name: "BINARY",
          extension: "",
          size: 2 * 1024 * 1024,
          modifiedAt: new Date(),
          isDirectory: false,
          tier: "unsupported",
          wordCount: 0,
          requiresOcr: false,
          isCopyProtected: false,
          relatedFiles: [],
          warnings: [],
        },
      ],
      DEFAULT_CONFIG
    );
    expect(validatePlan(planWithExtless).valid).toBe(true);
    expect(planWithExtless.skipped[0]?.outputName).toBe("BINARY");
  });
});
