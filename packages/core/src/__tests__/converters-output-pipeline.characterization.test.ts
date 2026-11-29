import { describe, it, expect } from "vitest";
import {
  DEFAULT_CONFIG,
  ConverterRegistry,
  textConverter,
  htmlConverter,
  rtfConverter,
  generateManifest,
  serializeManifest,
  parseManifest,
  getFailedFiles,
  getStatistics,
  prepareOutputFiles,
  getOutputFileNames,
  validateOutputConfig,
  estimateOutputSize,
  processFiles,
  validateOptions,
  generateProcessingPlan,
  buildFileTree,
  type DirectoryScanner,
  type OutputWriter,
  type OutputFile,
  type ScannedFile,
  type AnalyzedFile,
  type ScanResult,
} from "../index.js";

const enc = (s: string) => new TextEncoder().encode(s);

function createMemoryAdapter(fileMap: Record<string, string | Uint8Array>) {
  const entries: ScannedFile[] = Object.entries(fileMap).map(([rel, content]) => {
    const bytes = typeof content === "string" ? enc(content) : content;
    const name = rel.split("/").pop() ?? rel;
    const dot = name.lastIndexOf(".");
    return {
      path: `/mem/${rel}`,
      relativePath: rel,
      name,
      extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
      size: bytes.byteLength,
      modifiedAt: new Date("2026-01-01T00:00:00Z"),
      isDirectory: false,
    };
  });

  const scanner: DirectoryScanner = {
    async scan(root: string): Promise<ScanResult> {
      return {
        root,
        files: entries,
        tree: buildFileTree(entries, root),
        totalFiles: entries.length,
        totalDirectories: 0,
        ignoredCount: 0,
        duration: 1,
      };
    },
    async readFile(path: string): Promise<Uint8Array> {
      const rel = path.replace(/^\/mem\//, "");
      const value = fileMap[rel];
      if (value === undefined) throw new Error(`File not found: ${path}`);
      return typeof value === "string" ? enc(value) : value;
    },
    async exists(path: string): Promise<boolean> {
      return Object.prototype.hasOwnProperty.call(fileMap, path.replace(/^\/mem\//, ""));
    },
    async stat(path: string) {
      const data = await this.readFile(path);
      return { size: data.byteLength, modifiedAt: new Date("2026-01-01T00:00:00Z"), isDirectory: false };
    },
  };

  const written: OutputFile[] = [];
  const writer: OutputWriter = {
    async writeAll(files) {
      written.push(...files);
    },
    async writeFile(path, content) {
      written.push({ path, content });
    },
    async createDirectory() {},
    async copyFile() {},
    async exists() {
      return false;
    },
  };

  return { scanner, writer, written };
}

describe("Phase 1 Characterization: converters", () => {
  it("converts text, markdown, and code files and rejects binary", async () => {
    const mdRes = await textConverter.convert(enc("# Title\n\nHello world"), "doc.md");
    expect(mdRes.success).toBe(true);
    expect(mdRes.content).toContain("# Title");
    expect(mdRes.metadata?.title).toBe("Title");

    const tsRes = await textConverter.convert(enc("const x = 1;"), "app.ts");
    expect(tsRes.success).toBe(true);
    expect(tsRes.content).toContain("```typescript");

    const binRes = await textConverter.convert(new Uint8Array([0, 0, 1, 2, 0, 0]), "bad.txt");
    expect(binRes.success).toBe(false);
  });

  it("converts HTML to Markdown stripping scripts and styles", async () => {
    const html =
      "<html><head><title>Doc</title><style>body{color:red}</style></head>" +
      "<body><h1>Hello</h1><p>World <strong>bold</strong></p><script>alert(1)</script></body></html>";
    const res = await htmlConverter.convert(enc(html), "page.html");
    expect(res.success).toBe(true);
    expect(res.content).toContain("# Hello");
    expect(res.content).toContain("**bold**");
    expect(res.content).not.toContain("alert(1)");
    expect(res.content).not.toContain("color:red");
    expect(res.metadata?.title).toBe("Doc");
  });

  it("converts valid RTF and rejects invalid RTF", async () => {
    const rtf = "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Hello\\par World!}";
    const ok = await rtfConverter.convert(enc(rtf), "note.rtf");
    expect(ok.success).toBe(true);
    expect(ok.content).toContain("Hello");
    expect(ok.content).toContain("World!");
    expect(ok.content).not.toContain("Arial");

    const bad = await rtfConverter.convert(enc("Not an RTF file"), "bad.rtf");
    expect(bad.success).toBe(false);
  });

  it("registers, dispatches, and unregisters converters in ConverterRegistry", async () => {
    const registry = new ConverterRegistry();
    expect(registry.supportsExtension("md")).toBe(true);
    expect(registry.supportsExtension("html")).toBe(true);
    expect(registry.getForFile("note.rtf")?.name).toBe("rtf");

    const unknown = await registry.convert(enc("hi"), "file.unknownext");
    expect(unknown.success).toBe(false);

    registry.register({
      name: "custom",
      extensions: ["cst"],
      convert: async () => ({ content: "ok", wordCount: 1, success: true, warnings: [] }),
    });
    expect(registry.supportsExtension("cst")).toBe(true);
    const customRes = await registry.convert(enc("hi"), "a.cst");
    expect(customRes.success).toBe(true);
    registry.unregister("custom");
    expect(registry.supportsExtension("cst")).toBe(false);
  });
});

describe("Phase 1 Characterization: manifest-generator & output-writer", () => {
  it("generates, serializes, parses manifest and prepares output files", () => {
    const analyzed: AnalyzedFile[] = [
      {
        path: "/in/a.md",
        relativePath: "a.md",
        name: "a.md",
        extension: "md",
        size: 20,
        modifiedAt: new Date("2026-01-01T00:00:00Z"),
        isDirectory: false,
        tier: "passthrough",
        wordCount: 5,
        requiresOcr: false,
        isCopyProtected: false,
        relatedFiles: [],
        warnings: [],
      },
      {
        path: "/in/bad.exe",
        relativePath: "bad.exe",
        name: "bad.exe",
        extension: "exe",
        size: 100,
        modifiedAt: new Date("2026-01-01T00:00:00Z"),
        isDirectory: false,
        tier: "unsupported",
        wordCount: 0,
        requiresOcr: false,
        isCopyProtected: false,
        relatedFiles: [],
        warnings: [{ code: "unsupported_format", message: "Binary", severity: "error" }],
      },
    ];
    const plan = generateProcessingPlan(analyzed, DEFAULT_CONFIG);
    const manifest = generateManifest(plan, DEFAULT_CONFIG, {
      inputName: "demo",
      startTime: new Date("2026-01-01T00:00:00Z"),
      endTime: new Date("2026-01-01T00:00:02Z"),
    });
    const json = serializeManifest(manifest);
    const parsed = parseManifest(json);
    expect(parsed.inputName).toBe("demo");
    expect(getFailedFiles(parsed).length).toBe(1);
    expect(getStatistics(parsed).successRate).toBe(50);

    const outFiles = prepareOutputFiles(
      plan,
      DEFAULT_CONFIG,
      new Map([["a.md", "# A"]]),
      [{ originalPath: "bad.exe", reason: "Binary", errorCode: "UNSUPPORTED_FORMAT", copied: true }],
      json,
      "# Structure",
      "# Failures"
    );
    expect(outFiles.some((f) => f.path === "a.md")).toBe(true);
    expect(outFiles.some((f) => f.path === "FLATPACK_MANIFEST.json")).toBe(true);
    expect(outFiles.some((f) => f.path === "00_MASTER_STRUCTURE.md")).toBe(true);
    expect(outFiles.some((f) => f.path === "_failures/FAILURES.md")).toBe(true);
    expect(getOutputFileNames(plan)).toContain("FLATPACK_MANIFEST.json");
    expect(validateOutputConfig({ outputPath: "/out" }).valid).toBe(true);
    expect(validateOutputConfig({ outputPath: "../escape" }).valid).toBe(false);
    expect(estimateOutputSize(outFiles)).toBeGreaterThan(0);
  });
});

describe("Phase 1 Characterization: processor pipeline", () => {
  it("validates options, runs end-to-end processing, and respects pre-aborted signals", async () => {
    const { scanner, writer, written } = createMemoryAdapter({
      "README.md": "# Hello\n\nThis is a readme.",
      "src/index.ts": "export const answer = 42;",
      "docs/page.html": "<h1>Guide</h1><p>Helpful text.</p>",
    });

    expect(
      validateOptions({ scanner, writer, outputConfig: { outputPath: "/out" } }).valid
    ).toBe(true);
    expect(
      validateOptions({ scanner, writer, outputConfig: { outputPath: "" } }).valid
    ).toBe(false);

    const results = await processFiles("/mem", {
      scanner,
      writer,
      outputConfig: { outputPath: "/out" },
    });

    expect(results.success).toBe(true);
    expect(results.manifest.summary.totalInputFiles).toBe(3);
    expect(written.some((f) => f.path === "README.md")).toBe(true);
    expect(written.some((f) => f.path === "src_index.md")).toBe(true);
    expect(written.some((f) => f.path === "docs_page.md")).toBe(true);
    expect(written.some((f) => f.path === "FLATPACK_MANIFEST.json")).toBe(true);

    const controller = new AbortController();
    controller.abort();
    await expect(
      processFiles("/mem", {
        scanner,
        writer,
        outputConfig: { outputPath: "/out" },
        signal: controller.signal,
      })
    ).rejects.toThrow(/aborted/i);
  });
});
