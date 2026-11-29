/**
 * Web Platform Adapter
 * Browser-specific implementation of PlatformAdapter using File System Access API
 * Hardened with ignore/depth/abort enforcement, path traversal checks, ZIP caps,
 * and leak-free Blob URL cleanup.
 */

import type {
  PlatformAdapter,
  PlatformCapabilities,
  DirectoryScanner,
  OutputWriter,
  DialogOptions,
  SelectionResult,
  ScanOptions,
  ScanResult,
  ScannedFile,
  OutputFile,
  OutputConfig,
  OutputProgress,
} from "@flatpack/core";
import {
  buildFileTree,
  createIgnoreMatcher,
  getMaxDepth,
  shouldAbort,
  assertSafeInputRelativePath,
  assertSafeRelativePath,
  assertSafeZipEntryPath,
  getExtension,
  CANONICAL_PROCESSING_LIMITS,
  CANONICAL_ZIP_SAFETY_LIMITS,
  FlatpackError,
  utf8ByteLength,
  type GlobMatcher,
} from "@flatpack/core";

const hasFileSystemAccessApi = typeof window !== "undefined" && "showDirectoryPicker" in window;

const webCapabilities: PlatformCapabilities = {
  hasFileSystemAccess: hasFileSystemAccessApi,
  hasNativeDialogs: hasFileSystemAccessApi,
  hasOcrSupport: false,
  hasZipSupport: true,
  maxFileSize: CANONICAL_PROCESSING_LIMITS.WEB_MAX_FILE_SIZE,
  platformName: "web",
};

/**
 * Web Directory Scanner using File System Access API
 */
class WebDirectoryScanner implements DirectoryScanner {
  private handle: FileSystemDirectoryHandle | null = null;
  private rootPath: string = "";
  private fileCache: Map<string, Uint8Array> = new Map();

  async setRoot(handle: FileSystemDirectoryHandle): Promise<void> {
    this.handle = handle;
    this.rootPath = handle.name;
    this.fileCache.clear();
  }

  async scan(path: string, options?: ScanOptions): Promise<ScanResult> {
    if (!this.handle) {
      throw new Error("No directory handle set");
    }

    const startTime = Date.now();
    const files: ScannedFile[] = [];
    const ignoreMatcher = createIgnoreMatcher(options);
    const maxDepth = getMaxDepth(options);
    let totalFiles = 0;
    let totalDirectories = 0;
    let ignoredCount = 0;

    await this.scanDirectory(
      this.handle,
      "",
      0,
      maxDepth,
      ignoreMatcher,
      files,
      options,
      (isDir) => {
        if (isDir) totalDirectories++;
        else totalFiles++;
      },
      () => {
        ignoredCount++;
      }
    );

    const root = this.rootPath || path;
    const tree = buildFileTree(files, root);

    return {
      root,
      files,
      tree,
      totalFiles,
      totalDirectories,
      ignoredCount,
      duration: Date.now() - startTime,
    };
  }

  private async scanDirectory(
    handle: FileSystemDirectoryHandle,
    basePath: string,
    depth: number,
    maxDepth: number,
    ignoreMatcher: GlobMatcher,
    files: ScannedFile[],
    options: ScanOptions | undefined,
    onScan: (isDirectory: boolean) => void,
    onIgnore: () => void
  ): Promise<void> {
    if (shouldAbort(options)) {
      throw new Error("Processing aborted");
    }
    if (depth >= maxDepth) {
      return;
    }

    try {
      for await (const entry of handle.values()) {
        if (shouldAbort(options)) {
          throw new Error("Processing aborted");
        }

        const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name;

        if (ignoreMatcher.matches(relativePath)) {
          onIgnore();
          continue;
        }

        const fullPath = `${this.rootPath}/${relativePath}`;

        try {
          if (entry.kind === "directory") {
            onScan(true);
            const dirFile: ScannedFile = {
              path: fullPath,
              relativePath,
              name: entry.name,
              extension: "",
              size: 0,
              modifiedAt: new Date(),
              isDirectory: true,
              children: [],
            };
            files.push(dirFile);
            options?.onProgress?.(files.length, relativePath);
            await this.scanDirectory(
              entry as FileSystemDirectoryHandle,
              relativePath,
              depth + 1,
              maxDepth,
              ignoreMatcher,
              files,
              options,
              onScan,
              onIgnore
            );
          } else {
            onScan(false);
            const file = await (entry as FileSystemFileHandle).getFile();
            files.push({
              path: fullPath,
              relativePath,
              name: entry.name,
              extension: getExtension(entry.name),
              size: file.size,
              modifiedAt: new Date(file.lastModified),
              isDirectory: false,
            });
            options?.onProgress?.(files.length, relativePath);
          }
        } catch (err) {
          if (shouldAbort(options)) {
            throw err;
          }
          console.error(`Error scanning ${relativePath}:`, err);
        }
      }
    } catch (err) {
      if (shouldAbort(options)) {
        throw err;
      }
      console.error(`Error scanning directory ${basePath}:`, err);
    }
  }

  private resolveSafeSegments(path: string): string[] {
    let relativePath = path;
    if (this.rootPath && path.startsWith(this.rootPath + "/")) {
      relativePath = path.slice(this.rootPath.length + 1);
    }
    // Use input-appropriate traversal guard so valid macOS/Linux input names
    // containing ":" (e.g., "Screenshot 10:30:00.png") or trailing spaces are readable
    const safeRelative = assertSafeInputRelativePath(relativePath, "input file path");
    return safeRelative.split("/");
  }

  async readFile(path: string): Promise<Uint8Array> {
    const cached = this.fileCache.get(path);
    if (cached) return cached;

    if (!this.handle) {
      throw new Error("No directory handle set");
    }

    const parts = this.resolveSafeSegments(path);
    const fileName = parts.pop()!;
    let currentHandle: FileSystemDirectoryHandle = this.handle;

    for (const part of parts) {
      currentHandle = await currentHandle.getDirectoryHandle(part);
    }

    const fileHandle = await currentHandle.getFileHandle(fileName);
    const file = await fileHandle.getFile();
    if (file.size > CANONICAL_PROCESSING_LIMITS.WEB_MAX_FILE_SIZE) {
      throw new FlatpackError(
        `File "${path}" size (${file.size} bytes) exceeds web safety limit (${CANONICAL_PROCESSING_LIMITS.WEB_MAX_FILE_SIZE} bytes)`,
        "EXCEEDS_SIZE_LIMIT",
        "error",
        path
      );
    }
    const data = new Uint8Array(await file.arrayBuffer());

    this.fileCache.set(path, data);
    return data;
  }

  async exists(path: string): Promise<boolean> {
    if (!this.handle) return false;

    try {
      const parts = this.resolveSafeSegments(path);
      const name = parts.pop()!;
      let currentHandle: FileSystemDirectoryHandle = this.handle;

      for (const part of parts) {
        currentHandle = await currentHandle.getDirectoryHandle(part);
      }

      try {
        await currentHandle.getFileHandle(name);
        return true;
      } catch {
        await currentHandle.getDirectoryHandle(name);
        return true;
      }
    } catch {
      return false;
    }
  }

  async stat(path: string): Promise<{ size: number; modifiedAt: Date; isDirectory: boolean }> {
    if (!this.handle) {
      throw new Error("No directory handle set");
    }

    const parts = this.resolveSafeSegments(path);
    const name = parts.pop()!;
    let currentHandle: FileSystemDirectoryHandle = this.handle;

    for (const part of parts) {
      currentHandle = await currentHandle.getDirectoryHandle(part);
    }

    try {
      const fileHandle = await currentHandle.getFileHandle(name);
      const file = await fileHandle.getFile();
      return {
        size: file.size,
        modifiedAt: new Date(file.lastModified),
        isDirectory: false,
      };
    } catch {
      await currentHandle.getDirectoryHandle(name);
      return {
        size: 0,
        modifiedAt: new Date(),
        isDirectory: true,
      };
    }
  }
}

/**
 * Web Output Writer
 */
export class WebOutputWriter implements OutputWriter {
  private outputHandle: FileSystemDirectoryHandle | null = null;
  private files: Map<string, Uint8Array | string> = new Map();

  async setOutputDirectory(handle: FileSystemDirectoryHandle): Promise<void> {
    this.outputHandle = handle;
  }

  async writeAll(
    files: OutputFile[],
    config: OutputConfig,
    onProgress?: OutputProgress,
    signal?: AbortSignal
  ): Promise<void> {
    const total = files.length;

    if (!this.outputHandle) {
      // Stage in-memory writes atomically so cancellation mid-write leaves ZERO partial outputs
      const staged = new Map<string, Uint8Array | string>();
      let current = 0;
      for (const file of files) {
        if (signal?.aborted) {
          throw new Error("Processing aborted");
        }
        const safePath = assertSafeRelativePath(file.path, "output path");
        staged.set(safePath, file.content);
        current++;
        onProgress?.(current, total, safePath);
      }
      if (signal?.aborted) {
        throw new Error("Processing aborted");
      }
      for (const [k, v] of staged) {
        this.files.set(k, v);
      }
      return;
    }

    const writtenPaths: string[] = [];
    let current = 0;
    try {
      for (const file of files) {
        if (signal?.aborted) {
          throw new Error("Processing aborted");
        }
        const safePath = assertSafeRelativePath(file.path, "output path");
        const outputPath = `${config.outputPath}/${safePath}`;
        await this.writeFile(safePath, file.content, outputPath);
        writtenPaths.push(safePath);
        current++;
        onProgress?.(current, total, safePath);
      }
      if (signal?.aborted) {
        throw new Error("Processing aborted");
      }
    } catch (error) {
      // Best-effort cleanup of partially written files on abort or error
      for (const relPath of writtenPaths.reverse()) {
        await this.removeWrittenEntry(relPath).catch(() => {});
      }
      throw error;
    }
  }

  private async removeWrittenEntry(safePath: string): Promise<void> {
    if (!this.outputHandle) return;
    const parts = safePath.split("/");
    const fileName = parts.pop();
    if (!fileName) return;
    let currentHandle = this.outputHandle;
    for (const part of parts) {
      currentHandle = await currentHandle.getDirectoryHandle(part);
    }
    await currentHandle.removeEntry(fileName);
  }

  async writeFile(path: string, content: string | Uint8Array, _outputPath: string): Promise<void> {
    const safePath = assertSafeRelativePath(path, "output path");
    if (this.outputHandle) {
      const parts = safePath.split("/");
      const fileName = parts.pop()!;
      let currentHandle = this.outputHandle;

      for (const part of parts) {
        currentHandle = await currentHandle.getDirectoryHandle(part, { create: true });
      }

      const fileHandle = await currentHandle.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        await writable.write(content);
      } finally {
        await writable.close();
      }
    } else {
      this.files.set(safePath, content);
    }
  }

  async createDirectory(path: string): Promise<void> {
    const safePath = assertSafeRelativePath(path, "directory path");
    if (this.outputHandle) {
      const parts = safePath.split("/");
      let currentHandle = this.outputHandle;
      for (const part of parts) {
        currentHandle = await currentHandle.getDirectoryHandle(part, { create: true });
      }
    }
  }

  async copyFile(sourcePath: string, destPath: string): Promise<void> {
    throw new Error(`copyFile not implemented in web: ${sourcePath} -> ${destPath}`);
  }

  async exists(path: string): Promise<boolean> {
    const safePath = assertSafeRelativePath(path, "output path");
    if (this.outputHandle) {
      try {
        const parts = safePath.split("/");
        const name = parts.pop()!;
        let currentHandle = this.outputHandle;

        for (const part of parts) {
          currentHandle = await currentHandle.getDirectoryHandle(part);
        }

        try {
          await currentHandle.getFileHandle(name);
          return true;
        } catch {
          await currentHandle.getDirectoryHandle(name);
          return true;
        }
      } catch {
        return false;
      }
    }
    return this.files.has(safePath);
  }

  async createZip(files: OutputFile[], _outputPath: string): Promise<Uint8Array> {
    if (files.length > CANONICAL_ZIP_SAFETY_LIMITS.maxEntries) {
      throw new Error(
        `Output ZIP entry count (${files.length}) exceeds limit (${CANONICAL_ZIP_SAFETY_LIMITS.maxEntries})`
      );
    }

    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    let totalBytes = 0;

    for (const file of files) {
      const safePath = assertSafeZipEntryPath(file.path);
      const entryBytes =
        typeof file.content === "string" ? utf8ByteLength(file.content) : file.content.byteLength;
      totalBytes += entryBytes;
      if (totalBytes > CANONICAL_ZIP_SAFETY_LIMITS.maxTotalUncompressedBytes) {
        throw new Error("Output ZIP uncompressed payload exceeds safety limit");
      }
      zip.file(safePath, file.content);
    }

    return zip.generateAsync({ type: "uint8array" });
  }

  getFiles(): Map<string, Uint8Array | string> {
    return this.files;
  }

  clear(): void {
    this.files.clear();
  }
}

const BLOB_URL_REVOKE_DELAY_MS = 60_000;

/**
 * Web Platform Adapter
 */
export class WebAdapter implements PlatformAdapter {
  readonly capabilities = webCapabilities;

  private scanner = new WebDirectoryScanner();
  private writer = new WebOutputWriter();
  private pendingBlobRevocations = new Map<string, ReturnType<typeof setTimeout>>();

  getScanner(): DirectoryScanner {
    return this.scanner;
  }

  getWriter(): OutputWriter {
    return this.writer;
  }

  /**
   * Create a fresh isolated in-memory output writer for a single processing run.
   */
  createMemoryWriter(): WebOutputWriter {
    return new WebOutputWriter();
  }

  /**
   * Revoke any pending deferred download Blob URLs (e.g., on app unmount).
   */
  disposePendingDownloads(): void {
    for (const [url, timer] of this.pendingBlobRevocations) {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
    }
    this.pendingBlobRevocations.clear();
  }

  private scheduleBlobUrlRevoke(url: string, delayMs: number = BLOB_URL_REVOKE_DELAY_MS): void {
    const timer = setTimeout(() => {
      this.pendingBlobRevocations.delete(url);
      URL.revokeObjectURL(url);
    }, delayMs);
    this.pendingBlobRevocations.set(url, timer);
  }

  async selectFolder(_options?: DialogOptions): Promise<SelectionResult | null> {
    if (!hasFileSystemAccessApi) {
      console.warn("File System Access API not supported");
      return null;
    }

    try {
      const handle = await window.showDirectoryPicker({
        mode: "readwrite",
      });

      await this.scanner.setRoot(handle);

      return {
        path: handle.name,
        name: handle.name,
        isDirectory: true,
      };
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        return null;
      }
      throw error;
    }
  }

  async selectFiles(options?: DialogOptions): Promise<SelectionResult[] | null> {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: options?.multiple ?? false,
        types: options?.filters?.map((f) => ({
          description: f.name,
          accept: { "*/*": f.extensions.map((e) => `.${e}`) },
        })),
      });

      const results: SelectionResult[] = [];
      for (const handle of handles) {
        const file = await handle.getFile();
        results.push({
          path: file.name,
          name: file.name,
          isDirectory: false,
          size: file.size,
        });
      }
      return results;
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        return null;
      }
      throw error;
    }
  }

  async selectZipFile(): Promise<{ name: string; data: Uint8Array } | null> {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [
          {
            description: "ZIP Archives",
            accept: { "application/zip": [".zip"] },
          },
        ],
      });

      const file = await handle.getFile();
      return {
        name: file.name,
        data: new Uint8Array(await file.arrayBuffer()),
      };
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        return null;
      }
      throw error;
    }
  }

  async selectSavePath(_options?: DialogOptions): Promise<string | null> {
    if (!hasFileSystemAccessApi) {
      return null;
    }

    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: _options?.defaultPath || "output.zip",
      });
      return handle.name;
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        return null;
      }
      throw error;
    }
  }

  async selectOutputFolder(): Promise<FileSystemDirectoryHandle | null> {
    if (!hasFileSystemAccessApi) {
      return null;
    }

    try {
      const handle = await window.showDirectoryPicker({
        mode: "readwrite",
      });
      await this.writer.setOutputDirectory(handle);
      return handle;
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        return null;
      }
      throw error;
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    return this.scanner.readFile(path);
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    await this.writer.writeFile(path, content, path);
  }

  async createDirectory(path: string): Promise<void> {
    await this.writer.createDirectory(path);
  }

  async exists(path: string): Promise<boolean> {
    return this.scanner.exists(path);
  }

  async delete(_path: string): Promise<void> {
    throw new Error("Delete not supported in web version");
  }

  async copyFile(_source: string, _destination: string): Promise<void> {
    throw new Error("Copy not supported in web version - use read/write instead");
  }

  async downloadAsZip(files: Map<string, Uint8Array | string>, fileName: string): Promise<void> {
    if (files.size > CANONICAL_ZIP_SAFETY_LIMITS.maxEntries) {
      throw new Error(
        `Output ZIP entry count (${files.size}) exceeds limit (${CANONICAL_ZIP_SAFETY_LIMITS.maxEntries})`
      );
    }

    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    let totalBytes = 0;

    for (const [path, content] of files) {
      const safePath = assertSafeZipEntryPath(path);
      const entryBytes =
        typeof content === "string" ? utf8ByteLength(content) : content.byteLength;
      totalBytes += entryBytes;
      if (totalBytes > CANONICAL_ZIP_SAFETY_LIMITS.maxTotalUncompressedBytes) {
        throw new Error("Output ZIP uncompressed payload exceeds safety limit");
      }
      zip.file(safePath, content);
    }

    // Validate download filename BEFORE allocating the Blob / Object URL
    const safeDownloadName = assertSafeRelativePath(fileName, "download filename");
    const blob = await zip.generateAsync({ type: "blob" });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = safeDownloadName;
      a.click();
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
    // Defer URL revocation so browsers can asynchronously initiate the Blob download
    this.scheduleBlobUrlRevoke(url);
  }
}

export const webAdapter = new WebAdapter();
