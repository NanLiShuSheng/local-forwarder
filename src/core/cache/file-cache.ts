import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { TztCodec } from "../tcp/tzt-codec";

/** 文件缓存构造参数。 */
export interface FileCacheOptions {
  rootDir: string;
  /** 进程内缓存上限，单位字节；0 表示仅读磁盘，默认 32 MiB。 */
  memoryCacheBytes?: number;
}

/** 文件缓存的读取来源、内容和可选版本标识。 */
export interface CacheResult {
  source: "cache" | "download";
  data: Buffer;
  /** 文件 mtime 与大小组成的版本标识，供上层派生缓存校验失效。 */
  version?: string;
}

type Downloader = () => Promise<Uint8Array | Buffer>;

/** 内存缓存项保存文件版本，磁盘内容变化时无需额外失效通知即可失效。 */
interface MemoryCacheEntry {
  version: string;
  data: Buffer;
}

// 默认上限避免缓存目录过大时把全部静态资源长期留在主进程内存中。
const DEFAULT_MEMORY_CACHE_BYTES = 32 * 1024 * 1024;

/** 生成轻量文件版本；mtime 精度和大小共同覆盖常见的覆盖写入场景。 */
function fileVersion(details: Awaited<ReturnType<typeof stat>>): string {
  return `${details.mtimeMs}:${details.size}`;
}

export class FileCache {
  private readonly rootDir: string;
  /** 内存缓存最大字节数，构造后不再变化。 */
  private readonly memoryCacheBytes: number;
  /** Map 的插入顺序用作 LRU 顺序，命中时会移动到末尾。 */
  private readonly memoryCache = new Map<string, MemoryCacheEntry>();
  /** 已缓存数据总字节数，避免每次淘汰时重复求和。 */
  private memoryBytes = 0;
  private readonly locks = new Map<string, Promise<CacheResult>>();

  /** 校验并规范化缓存根目录和内存上限。 */
  public constructor(options: FileCacheOptions) {
    if (typeof options.rootDir !== "string" || options.rootDir.length === 0) throw new Error("cache rootDir is required");
    this.rootDir = path.resolve(options.rootDir);
    const requestedMemoryBytes = options.memoryCacheBytes ?? DEFAULT_MEMORY_CACHE_BYTES;
    if (!Number.isFinite(requestedMemoryBytes) || requestedMemoryBytes < 0) throw new Error("memoryCacheBytes must be non-negative");
    this.memoryCacheBytes = Math.floor(requestedMemoryBytes);
  }

  public resolve(relativePath: string): string {
    if (typeof relativePath !== "string" || relativePath.length === 0) throw new Error("cache path is required");
    const candidate = path.resolve(this.rootDir, relativePath);
    if (candidate !== this.rootDir && !candidate.startsWith(`${this.rootDir}${path.sep}`)) throw new Error("path is outside cache root");
    return candidate;
  }

  /** 读取文件内容；优先复用版本未变化的内存副本。 */
  public async get(relativePath: string): Promise<Buffer | undefined> {
    return (await this.readEntry(relativePath))?.data;
  }

  /** 读取磁盘元数据与内容，并在命中内存缓存时刷新其 LRU 位置。 */
  private async readEntry(relativePath: string): Promise<{ data: Buffer; version: string } | undefined> {
    const filename = this.resolve(relativePath);
    try {
      const details = await stat(filename);
      if (!details.isFile()) return undefined;
      const version = fileVersion(details);
      const cached = this.memoryCache.get(filename);
      if (cached?.version === version) {
        // 先删除再插入，让 Map 尾部始终代表最近使用项。
        this.memoryCache.delete(filename);
        this.memoryCache.set(filename, cached);
        return { data: cached.data, version };
      }
      const data = await readFile(filename);
      this.remember(filename, version, data);
      return { data, version };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** 原子写入缓存文件，并返回用于上层派生缓存的版本标识。 */
  public async write(relativePath: string, data: Uint8Array): Promise<string> {
    const filename = this.resolve(relativePath);
    await mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
      await rename(temporary, filename);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    const version = fileVersion(await stat(filename));
    const stored = Buffer.from(data);
    this.remember(filename, version, stored);
    return version;
  }

  /**
   * 优先读取本地缓存；缺失时只允许一个下载任务执行，其余调用共享同一 Promise。
   * 返回值包含版本，调用方可安全缓存解密或脚本重写后的结果。
   */
  public async getOrDownload(relativePath: string, downloader: Downloader): Promise<CacheResult> {
    const normalized = this.resolve(relativePath);
    const existing = await this.readEntry(relativePath);
    if (existing !== undefined) {
      return { source: "cache", data: existing.data, version: existing.version };
    }
    const inFlight = this.locks.get(normalized);
    if (inFlight !== undefined) return inFlight;
    const operation = (async (): Promise<CacheResult> => {
      // 等待下载锁期间文件可能已被其他调用写入，因此获取锁后必须再次检查磁盘。
      const afterWait = await this.readEntry(relativePath);
      if (afterWait !== undefined) {
        return { source: "cache", data: afterWait.data, version: afterWait.version };
      }
      const downloaded = Buffer.from(await downloader());
      const version = await this.write(relativePath, downloaded);
      return { source: "download", data: this.memoryCache.get(normalized)?.data ?? downloaded, version };
    })();
    this.locks.set(normalized, operation);
    try {
      return await operation;
    } finally {
      if (this.locks.get(normalized) === operation) this.locks.delete(normalized);
    }
  }

  /** 删除磁盘文件并同步移除内存副本，避免后续读取命中旧内容。 */
  public async remove(relativePath: string): Promise<void> {
    const filename = this.resolve(relativePath);
    this.forget(filename);
    await rm(filename, { force: true });
  }

  /** 清空所有缓存层，包括内存索引和磁盘目录。 */
  public async clear(): Promise<void> {
    this.memoryCache.clear();
    this.memoryBytes = 0;
    await rm(this.rootDir, { recursive: true, force: true });
    await mkdir(this.rootDir, { recursive: true });
  }

  /** 等待在途下载结束后释放内存引用；磁盘文件保留供下次启动复用。 */
  public async close(): Promise<void> {
    await Promise.allSettled(this.locks.values());
    this.locks.clear();
    this.memoryCache.clear();
    this.memoryBytes = 0;
  }

  /** 写入内存缓存并执行有界 LRU 淘汰。 */
  private remember(filename: string, version: string, data: Buffer): void {
    this.forget(filename);
    // 单个文件超过总上限时不缓存，避免一次写入清空所有更小的热点资源。
    if (this.memoryCacheBytes === 0 || data.length > this.memoryCacheBytes) return;
    while (this.memoryBytes + data.length > this.memoryCacheBytes) {
      const oldest = this.memoryCache.entries().next().value as [string, MemoryCacheEntry] | undefined;
      if (oldest === undefined) break;
      this.forget(oldest[0]);
    }
    this.memoryCache.set(filename, { version, data });
    this.memoryBytes += data.length;
  }

  /** 从内存缓存移除一项，并同步维护总字节数。 */
  private forget(filename: string): void {
    const existing = this.memoryCache.get(filename);
    if (existing === undefined) return;
    this.memoryBytes -= existing.data.length;
    this.memoryCache.delete(filename);
  }
}

export async function decodeCachedResource(
  relativePath: string,
  data: Uint8Array,
  codec: Pick<TztCodec, "rc4">,
  decryptEnabled: boolean,
): Promise<Buffer> {
  const input = Buffer.from(data);
  if (!decryptEnabled || !relativePath.toLowerCase().endsWith(".d")) return input;
  const originalName = relativePath.slice(0, -2);
  const extension = path.extname(originalName).toLowerCase();
  if (![".js", ".html", ".htm", ".css"].includes(extension)) return input;
  if (input.length < 4) throw new Error(`Invalid encrypted resource: ${relativePath}`);
  const decrypted = await codec.rc4(input.subarray(0, -4), "file");
  if (path.basename(originalName).toLowerCase() === "tzt.js") {
    try {
      return gunzipSync(decrypted);
    } catch (error) {
      throw new Error(`Invalid gzip resource: ${relativePath}`, { cause: error });
    }
  }
  return decrypted;
}

export function rewriteLegacyNavigationScript(relativePath: string, data: Uint8Array): Buffer {
  const input = Buffer.from(data);
  if (!relativePath.includes("TZT.js")) return input;
  return Buffer.from(
    input
      .toString("utf8")
      .replace(
        "window.onJsOverrideUrlLoading = function(str, checkFlag){",
        "window.onJsOverrideUrlLoading = function (str,  checkFlag) {str = str.replace('http:/','').replace('http%3A%2F','');",
      )
      .replace("window.MyWebView.onJsOverrideUrlLoading(str)", "window.location.href = str;"),
    "utf8",
  );
}
