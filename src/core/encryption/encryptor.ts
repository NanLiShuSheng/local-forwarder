import { execFile } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EncryptionProgress } from "../../shared/contracts";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const excludedDirectoryNames = new Set(["node_modules"]);
// 多文件编码主要受外部进程和磁盘限制；限制并发避免一次启动过多编码器。
const defaultConcurrency = 4;

export interface EncryptionFileResult {
  relativePath: string;
  outputPath: string;
}

export interface EncryptionResult {
  mode: EncryptionMode;
  totalFiles: number;
  processedFiles: number;
  skippedFiles: number;
  missingOutputFiles: number;
  removedFiles: number;
  files: EncryptionFileResult[];
  logs: string[];
}

export type EncryptionMode = "full" | "incremental";

/** 目录加密参数；未提供的可选项使用模块默认值。 */
export interface EncryptDirectoryOptions {
  inputDir: string;
  outputDir: string;
  encoderPath: string;
  encoderArgs?: string[];
  mode?: EncryptionMode;
  lowercaseOutput?: boolean;
  statePath?: string;
  tempRoot?: string;
  /** 同时运行的编码器数量，必须是正整数；默认 4。 */
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: EncryptionProgress) => void;
}

interface EncryptionState {
  version: 1;
  inputDir: string;
  outputDir: string;
  encoderHash: string;
  lowercaseOutput: boolean;
  files: Record<string, string>;
}

export interface EncryptionOutputPathPlan {
  relativePath: string;
  outputRelativePath: string;
}

export function getDefaultEncryptStatePath(outputDir: string): string {
  return path.join(outputDir, ".encrypt-cache.json");
}

function shouldIgnoreEntry(entry: { name: string; isDirectory(): boolean; isFile(): boolean }): boolean {
  if (entry.name.startsWith(".")) return true;
  if (entry.isDirectory() && excludedDirectoryNames.has(entry.name)) return true;
  if (entry.isFile() && entry.name.endsWith(".map")) return true;
  return false;
}

export async function collectFiles(rootDir: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const entries = await readdir(rootDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (shouldIgnoreEntry(entry)) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(fullPath, signal));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

export function planEncryptionOutputPaths(relativePaths: readonly string[], lowercaseOutput: boolean): EncryptionOutputPathPlan[] {
  const planned = relativePaths.map((relativePath) => ({
    relativePath,
    outputRelativePath: lowercaseOutput ? relativePath.toLowerCase() : relativePath,
  }));
  if (!lowercaseOutput) return planned;

  const seen = new Map<string, string>();
  for (const entry of planned) {
    const previous = seen.get(entry.outputRelativePath);
    if (previous !== undefined) {
      throw new Error(`小写文件输出路径冲突：“${previous}”与“${entry.relativePath}”都映射到“${entry.outputRelativePath}.d”`);
    }
    seen.set(entry.outputRelativePath, entry.relativePath);
  }
  return planned;
}

function errorDetails(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error as Error & { code?: string; errno?: number; stdout?: string; stderr?: string };
  const output = [detail.message, detail.stdout, detail.stderr].filter(Boolean).join("\n");
  const isAppleSiliconRosettaError = process.platform === "darwin"
    && process.arch === "arm64"
    && (detail.code === "EBADARCH" || detail.errno === -86 || /bad cpu type in executable/i.test(output));
  if (isAppleSiliconRosettaError) {
    return output + "\nApple 芯片 Mac 上运行加密器需要 Rosetta 2。请安装 Rosetta 2 后重试。";
  }
  return output;
}

export async function runEncoder({
  encoderPath,
  encoderArgs = [],
  sourcePath,
  outputPath,
  tempRoot = os.tmpdir(),
  signal,
}: {
  encoderPath: string;
  encoderArgs?: string[];
  sourcePath: string;
  outputPath: string;
  tempRoot?: string;
  signal?: AbortSignal;
}): Promise<void> {
  signal?.throwIfAborted();
  const tempDir = await mkdtemp(path.join(tempRoot, "encode-work-"));
  const tempInputPath = path.join(tempDir, path.basename(sourcePath));
  const tempOutputPath = `${tempInputPath}.d`;
  try {
    await copyFile(sourcePath, tempInputPath);
    await execFileAsync(encoderPath, [...encoderArgs, tempInputPath], { windowsHide: true, signal });
    signal?.throwIfAborted();
    try {
      await access(tempOutputPath);
    } catch {
      throw new Error("encoded output was not produced");
    }
    await mkdir(path.dirname(outputPath), { recursive: true });
    await copyFile(tempOutputPath, outputPath);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Failed to encrypt "${sourcePath}": ${errorDetails(error)}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * 以流式方式把文件内容喂给哈希对象，避免把大文件整体读入内存。
 * 外部取消时会销毁读取流，并让等待中的异步迭代以取消原因结束。
 */
async function updateHashFromFile(hash: ReturnType<typeof createHash>, filePath: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const stream = createReadStream(filePath);
  const onAbort = () => stream.destroy(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      hash.update(chunk as Buffer);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** 计算源文件 SHA-256；用于增量加密判断文件是否变化。 */
async function hashFile(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await updateHashFromFile(hash, filePath, signal);
  return hash.digest("hex");
}

/** 计算编码器与参数组合的哈希；编码器升级后会使旧增量状态整体失效。 */
async function hashEncoder(encoderPath: string, encoderArgs: string[], signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await updateHashFromFile(hash, encoderPath, signal);
  return hash.update("\0").update(JSON.stringify(encoderArgs)).digest("hex");
}

async function readEncryptState(statePath: string): Promise<EncryptionState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as Partial<EncryptionState>;
    if (parsed.version !== 1 || typeof parsed.inputDir !== "string" || typeof parsed.outputDir !== "string" || typeof parsed.encoderHash !== "string" || (parsed.lowercaseOutput !== undefined && typeof parsed.lowercaseOutput !== "boolean") || parsed.files === undefined || typeof parsed.files !== "object" || parsed.files === null) return undefined;
    return { version: 1, inputDir: parsed.inputDir, outputDir: parsed.outputDir, encoderHash: parsed.encoderHash, lowercaseOutput: parsed.lowercaseOutput === true, files: parsed.files as Record<string, string> };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeEncryptState(statePath: string, state: EncryptionState): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    await writeFile(temporary, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600 });
    await rename(temporary, statePath);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function outputExists(outputPath: string): Promise<boolean> {
  try {
    return (await stat(outputPath)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function safeOutputPath(outputDir: string, relativePath: string): string {
  const outputPath = path.resolve(outputDir, `${relativePath}.d`);
  if (!isSameOrInside(outputDir, outputPath)) throw new Error(`Output path is outside output directory: ${relativePath}`);
  return outputPath;
}

async function renameEntryToExpectedCase(parentDir: string, actualName: string, expectedName: string): Promise<void> {
  const sourcePath = path.join(parentDir, actualName);
  const temporaryPath = path.join(parentDir, `.lowercase-entry-${process.pid}-${Math.random().toString(16).slice(2)}`);
  await rename(sourcePath, temporaryPath);
  try {
    await rename(temporaryPath, path.join(parentDir, expectedName));
  } catch (error) {
    await rename(temporaryPath, sourcePath).catch(() => undefined);
    throw error;
  }
}

async function normalizeOutputDirectoryPath(outputDir: string, relativeDir: string): Promise<void> {
  let currentDir = outputDir;
  for (const segment of relativeDir.split(path.sep).filter(Boolean)) {
    const expectedName = segment.toLowerCase();
    const entries = await readdir(currentDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const matches = entries.filter((entry) => entry.name.toLowerCase() === expectedName);
    if (matches.length > 1) throw new Error(`小写文件输出目录存在大小写冲突：“${currentDir}”中的多个目录都映射到“${expectedName}”`);
    const match = matches[0];
    if (match === undefined) {
      currentDir = path.join(currentDir, expectedName);
      await mkdir(currentDir);
      continue;
    }
    if (!match.isDirectory()) throw new Error(`小写文件输出目录与同名文件冲突：“${path.join(currentDir, match.name)}”`);
    if (match.name !== expectedName) {
      await renameEntryToExpectedCase(currentDir, match.name, expectedName);
    }
    currentDir = path.join(currentDir, expectedName);
  }
}

async function normalizeOutputFilePath(outputDir: string, relativeFilePath: string): Promise<void> {
  const parentDir = path.join(outputDir, path.dirname(relativeFilePath));
  const expectedName = path.basename(relativeFilePath).toLowerCase();
  const entries = await readdir(parentDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const matches = entries.filter((entry) => entry.name.toLowerCase() === expectedName);
  if (matches.length > 1) throw new Error(`小写文件输出存在大小写冲突：“${parentDir}”中的多个文件都映射到“${expectedName}”`);
  const match = matches[0];
  if (match === undefined) return;
  if (!match.isFile()) throw new Error(`小写文件输出文件与同名目录冲突：“${path.join(parentDir, match.name)}”`);
  if (match.name !== expectedName) await renameEntryToExpectedCase(parentDir, match.name, expectedName);
}

async function resolveForSafety(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(await resolveForSafety(parent), path.basename(resolved));
  }
}

function isSameOrInside(parentPath: string, childPath: string): boolean {
  return childPath === parentPath || childPath.startsWith(`${parentPath}${path.sep}`);
}

async function assertInputAndOutputAreSafe(inputDir: string, outputDir: string): Promise<void> {
  const inputStats = await stat(inputDir).catch(() => null);
  if (!inputStats?.isDirectory()) throw new Error(`Input directory does not exist: ${inputDir}`);
  const inputPath = await resolveForSafety(inputDir);
  const outputPath = await resolveForSafety(outputDir);
  if (isSameOrInside(inputPath, outputPath)) {
    throw new Error("Output directory must be outside the input directory");
  }
}

/**
 * 将输入目录中的第一方资源编码到输出目录。
 * 增量模式按源文件哈希跳过未变化文件；并发执行仍按输入顺序保存结果与日志。
 *
 * @throws 输入输出路径不安全、编码器不可执行、任务被取消或任一编码器失败时抛出异常。
 */
export async function encryptDirectory({
  inputDir,
  outputDir,
  encoderPath,
  encoderArgs = [],
  mode = "full",
  lowercaseOutput = false,
  statePath = getDefaultEncryptStatePath(outputDir),
  tempRoot = os.tmpdir(),
  concurrency = defaultConcurrency,
  signal,
  onProgress,
}: EncryptDirectoryOptions): Promise<EncryptionResult> {
  if (!inputDir || !outputDir) throw new Error("inputDir and outputDir are required");
  if (!encoderPath) throw new Error("encoderPath is required");
  if (mode !== "full" && mode !== "incremental") throw new Error(`Unsupported encryption mode: ${mode}`);
  // 分母参与 worker 数量计算，必须拒绝 0、负数、小数和 NaN。
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");

  signal?.throwIfAborted();
  await assertInputAndOutputAreSafe(inputDir, outputDir);
  try {
    await access(encoderPath, constants.X_OK);
  } catch {
    throw new Error(`Encoder does not exist or is not executable: ${encoderPath}`);
  }
  await mkdir(outputDir, { recursive: true });

  onProgress?.({ mode, phase: "scanning", current: 0, total: 0, processedFiles: 0, skippedFiles: 0, removedFiles: 0 });
  const files = await collectFiles(inputDir, signal);
  signal?.throwIfAborted();
  const resolvedInputDir = await resolveForSafety(inputDir);
  const resolvedOutputDir = await resolveForSafety(outputDir);
  const encoderHash = await hashEncoder(encoderPath, encoderArgs, signal);
  const previousState = await readEncryptState(statePath);
  const previousLowercaseOutput = previousState?.lowercaseOutput ?? false;
  const stateMatches = previousState?.inputDir === resolvedInputDir && previousState.outputDir === resolvedOutputDir && previousState.encoderHash === encoderHash && previousLowercaseOutput === lowercaseOutput;
  const previousFiles = stateMatches ? previousState.files : {};
  const outputPlans = planEncryptionOutputPaths(files.map((filePath) => path.relative(inputDir, filePath)), lowercaseOutput);
  const currentOutputPaths = new Map(outputPlans.map((plan) => [plan.relativePath, plan.outputRelativePath]));
  const nextState: EncryptionState = { version: 1, inputDir: resolvedInputDir, outputDir: resolvedOutputDir, encoderHash, lowercaseOutput, files: {} };
  // 并发任务按下标写回固定槽位，最终输出顺序与文件扫描顺序一致。
  const resultFiles: Array<EncryptionFileResult | undefined> = new Array(files.length);
  const encryptLogs: Array<string | undefined> = new Array(files.length);
  const sourceHashes: string[] = new Array(files.length);
  let processedFiles = 0;
  let skippedFiles = 0;
  let missingOutputFiles = 0;
  let removedFiles = 0;

  onProgress?.({ mode, phase: "processing", current: 0, total: files.length, processedFiles, skippedFiles, removedFiles });

  if (previousState?.inputDir === resolvedInputDir && previousState.outputDir === resolvedOutputDir) {
    for (const relativePath of Object.keys(previousState.files)) {
      signal?.throwIfAborted();
      const previousOutputRelativePath = previousLowercaseOutput ? relativePath.toLowerCase() : relativePath;
      if (currentOutputPaths.get(relativePath) === previousOutputRelativePath) continue;
      const staleOutputPath = safeOutputPath(resolvedOutputDir, previousOutputRelativePath);
      if (await outputExists(staleOutputPath)) {
        await rm(staleOutputPath, { force: true });
        removedFiles += 1;
        onProgress?.({ mode, phase: "processing", status: "removing", current: 0, total: files.length, processedFiles, skippedFiles, removedFiles, relativePath });
      }
    }
  }

  if (lowercaseOutput) {
    const outputDirectories = [...new Set(outputPlans.map((plan) => path.dirname(plan.outputRelativePath)).filter((relativeDir) => relativeDir !== "."))];
    for (const relativeDir of outputDirectories) await normalizeOutputDirectoryPath(resolvedOutputDir, relativeDir);
    // 文件改名必须在并发生效前顺序完成，否则同目录任务会争用同一个大小写条目。
    for (const plan of outputPlans) await normalizeOutputFilePath(resolvedOutputDir, `${plan.outputRelativePath}.d`);
  }

  // 内部控制器统一传播用户取消和任意 worker 失败，确保其余编码子进程及时退出。
  const processingController = new AbortController();
  const forwardAbort = () => processingController.abort(signal?.reason);
  if (signal?.aborted) processingController.abort(signal.reason);
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  const processingSignal = processingController.signal;
  let nextIndex = 0;

  /** 处理单个文件：计算哈希、判断是否跳过，必要时调用编码器并记录进度。 */
  const processFile = async (index: number): Promise<void> => {
    processingSignal.throwIfAborted();
    const outputPlan = outputPlans[index]!;
    const filePath = files[index]!;
    const { relativePath, outputRelativePath } = outputPlan;
    const outputPath = safeOutputPath(resolvedOutputDir, outputRelativePath);
    const sourceHash = await hashFile(filePath, processingSignal);
    processingSignal.throwIfAborted();
    sourceHashes[index] = sourceHash;
    const canSkip = mode === "incremental" && stateMatches && previousFiles[relativePath] === sourceHash;
    if (canSkip) {
      // 跳过编码仍要检查输出是否被用户删除，并在结果中报告缺失数量。
      skippedFiles += 1;
      if (!await outputExists(outputPath)) missingOutputFiles += 1;
      processingSignal.throwIfAborted();
      onProgress?.({ mode, phase: "processing", status: "skipping", current: processedFiles + skippedFiles, total: files.length, processedFiles, skippedFiles, removedFiles, relativePath });
    } else {
      // 日志先写入固定槽位，worker 完成顺序不会改变最终日志顺序。
      encryptLogs[index] = `Encrypting ${relativePath}`;
      await runEncoder({ encoderPath, encoderArgs, sourcePath: filePath, outputPath, tempRoot, signal: processingSignal });
      processingSignal.throwIfAborted();
      processedFiles += 1;
      onProgress?.({ mode, phase: "processing", status: "encrypting", current: processedFiles + skippedFiles, total: files.length, processedFiles, skippedFiles, removedFiles, relativePath });
    }
    resultFiles[index] = { relativePath, outputPath };
  };

  /** 从共享游标领取下一个文件，直到任务耗尽或处理被取消。 */
  const runWorker = async (): Promise<void> => {
    while (true) {
      processingSignal.throwIfAborted();
      const index = nextIndex;
      nextIndex += 1;
      if (index >= outputPlans.length) return;
      await processFile(index);
    }
  };

  const workerCount = Math.min(concurrency, outputPlans.length);
  // 只保留首个真实错误；后续 AbortError 是内部快速收敛产生的副作用，不能覆盖根因。
  let firstFailure: { error: unknown } | undefined;
  const workers = Array.from({ length: workerCount }, () => runWorker().catch((error: unknown) => {
    firstFailure ??= { error };
    processingController.abort();
    throw error;
  }));
  try {
    // allSettled 等待所有子进程完成清理，再决定是否抛出首个错误。
    await Promise.allSettled(workers);
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
  }
  if (firstFailure !== undefined) throw firstFailure.error;

  // 状态文件按输入顺序重建，避免并发完成顺序影响后续增量比较和可调试性。
  for (const [index, outputPlan] of outputPlans.entries()) {
    nextState.files[outputPlan.relativePath] = sourceHashes[index]!;
  }

  processingSignal.throwIfAborted();
  const logs = encryptLogs.filter((log): log is string => log !== undefined);
  if (missingOutputFiles > 0) logs.push(`Missing ${missingOutputFiles} output file(s); run full encryption to rebuild them.`);
  await writeEncryptState(statePath, nextState);
  onProgress?.({ mode, phase: "completed", status: "completed", current: files.length, total: files.length, processedFiles, skippedFiles, removedFiles });
  return { mode, totalFiles: resultFiles.length, processedFiles, skippedFiles, missingOutputFiles, removedFiles, files: resultFiles.filter((file): file is EncryptionFileResult => file !== undefined), logs };
}
