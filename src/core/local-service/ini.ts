import { readFile, stat } from "node:fs/promises";
import path from "node:path";

/** 严格按 UTF-8 解码；失败后回退到 GBK，兼容旧版 Windows 配置文件。 */
export function decodeIniBuffer(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("gbk").decode(buffer);
  }
}

export async function readIniText(filePath: string): Promise<string> {
  return decodeIniBuffer(await readFile(filePath));
}

/** 轻量 INI 文档；节名和键名均按大小写不敏感查找。 */
export class IniDocument {
  private readonly sections = new Map<string, Map<string, string>>();

  public static parse(text: string): IniDocument {
    const document = new IniDocument();
    let current: Map<string, string> | undefined;
    for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith(";") || line.startsWith("#")) continue;
      const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
      if (sectionMatch !== null) {
        const sectionName = sectionMatch[1]!.trim().toLowerCase();
        current = document.sections.get(sectionName) ?? new Map<string, string>();
        document.sections.set(sectionName, current);
        continue;
      }
      const separator = line.indexOf("=");
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      if (key === "") continue;
      current ??= document.sections.get("") ?? new Map<string, string>();
      document.sections.set("", current);
      current.set(key.toLowerCase(), line.slice(separator + 1).trim());
    }
    return document;
  }

  public get(section: string, key: string): string | undefined {
    return this.sections.get(section.trim().toLowerCase())?.get(key.trim().toLowerCase());
  }

  /** 返回节内原始键名和值；没有该节时返回空对象。 */
  public section(section: string): Record<string, string> {
    const entries = this.sections.get(section.trim().toLowerCase());
    if (entries === undefined) return {};
    const output: Record<string, string> = Object.create(null);
    for (const [key, value] of entries) output[key] = value;
    return output;
  }
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析 INI 中记录的 Windows 路径。
 * 优先使用原路径和相对 INI 目录的路径；Windows 绝对路径不存在时，
 * 取 `hscomm32/` 之后的部分映射到 INI 目录的上一级。
 */
export async function resolveConfiguredPath(rawPath: string, iniPath: string): Promise<string | undefined> {
  const trimmed = rawPath.trim().replace(/^"(.*)"$/, "$1");
  if (trimmed === "") return undefined;
  const iniDirectory = path.dirname(path.resolve(iniPath));
  const unified = trimmed.replace(/\\/g, "/");
  const hscomm32Match = /(?:^|\/)hscomm32\/(.+)$/i.exec(unified);
  const mappedHscomm32Path = hscomm32Match === null ? undefined : path.resolve(iniDirectory, "..", hscomm32Match[1]!);
  const candidates: string[] = [];
  if (path.isAbsolute(trimmed)) candidates.push(trimmed);
  if (!path.isAbsolute(trimmed) && !/^[A-Za-z]:\//.test(unified)) candidates.push(path.resolve(iniDirectory, unified));
  if (mappedHscomm32Path !== undefined) candidates.push(mappedHscomm32Path);
  candidates.push(path.resolve(iniDirectory, path.basename(unified)));
  candidates.push(path.resolve(iniDirectory, "..", path.basename(unified)));
  const unique = [...new Set(candidates)];
  for (const candidate of unique) {
    if (await isRegularFile(candidate)) return candidate;
  }
  return mappedHscomm32Path ?? unique[0];
}

/** 从 OpenSSL 文本输出中提取最后一条 `Modulus=` 连续十六进制值。 */
export function extractModulusHex(text: string): string | undefined {
  let modulus: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*Modulus\s*=\s*([0-9a-fA-F]+)\s*$/.exec(line);
    if (match !== null) modulus = match[1]!.toUpperCase();
  }
  return modulus;
}

/** 严格十六进制校验：非空、偶数长度、只允许 0-9a-fA-F。 */
export function normalizeHex(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(trimmed)) return undefined;
  return trimmed.toUpperCase();
}
