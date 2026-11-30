import type { ResponseCompareTarget } from "./contracts";

export type JsonDiffKind = "added" | "removed" | "changed" | "type-changed";
export type HeaderDiffKind = "added" | "removed" | "changed";

export interface JsonFieldDiff {
  path: string;
  kind: JsonDiffKind;
  a?: unknown;
  b?: unknown;
  typeA?: string;
  typeB?: string;
}

export interface JsonCompareCounts {
  added: number;
  removed: number;
  changed: number;
  typeChanged: number;
  total: number;
}

export interface JsonComparison {
  canCompare: boolean;
  fields: JsonFieldDiff[];
  counts: JsonCompareCounts;
  parseErrorA?: string;
  parseErrorB?: string;
}

export interface HeaderDiff {
  name: string;
  kind: HeaderDiffKind;
  a?: string;
  b?: string;
}

const VOLATILE_HEADER_NAMES = new Set(["connection", "date", "keep-alive", "transfer-encoding"]);

function displayHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function parseResponseCompareAddress(input: string): ResponseCompareTarget {
  const raw = input.trim();
  if (raw === "") throw new Error("发送地址不能为空");
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error("发送地址包含无效字符");

  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(raw);
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? raw : `tcp://${raw}`);
  } catch {
    throw new Error("发送地址格式无效，请输入 host:port 或 http://host:port");
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "tcp:") {
    throw new Error("仅支持 TCP 地址或 HTTP 地址，暂不支持 HTTPS");
  }
  if (parsed.username !== "" || parsed.password !== "") throw new Error("发送地址不能包含用户名或密码");
  if (parsed.pathname !== "" && parsed.pathname !== "/" && parsed.pathname !== "/reqxml") {
    throw new Error("发送地址无需填写路径，请求路径固定为 /reqxml");
  }
  if (parsed.search !== "" || parsed.hash !== "") throw new Error("发送地址不能包含查询参数或片段");

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "") throw new Error("发送地址缺少主机名");
  const defaultPort = protocol === "http:" ? 80 : undefined;
  const port = parsed.port === "" ? defaultPort : Number(parsed.port);
  if (port === undefined) throw new Error("TCP 地址必须包含端口");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("发送地址端口必须是 1 - 65535 之间的整数");

  const transport = protocol === "http:" ? "http" : "tzt";
  const scheme = transport === "http" ? "http" : "tcp";
  return {
    address: `${scheme}://${displayHost(host)}:${port}`,
    host,
    port,
    transport,
  };
}

function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (typeof left === "object" || typeof right === "object") return JSON.stringify(left) === JSON.stringify(right);
  return Object.is(left, right);
}

function childPath(parent: string, key: string): string {
  return parent === "" ? key : `${parent}.${key}`;
}

function collectDiffs(
  a: unknown,
  b: unknown,
  path: string,
  aPresent: boolean,
  bPresent: boolean,
  fields: JsonFieldDiff[],
): void {
  if (!bPresent) {
    fields.push({ path, kind: "removed", a, typeA: jsonType(a) });
    return;
  }
  if (!aPresent) {
    fields.push({ path, kind: "added", b, typeB: jsonType(b) });
    return;
  }

  const typeA = jsonType(a);
  const typeB = jsonType(b);
  if (typeA !== typeB) {
    fields.push({ path, kind: "type-changed", a, b, typeA, typeB });
    return;
  }

  if (isRecord(a) && isRecord(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      collectDiffs(a[key], b[key], childPath(path, key), Object.prototype.hasOwnProperty.call(a, key), Object.prototype.hasOwnProperty.call(b, key), fields);
    }
    return;
  }

  if (!valuesEqual(a, b)) fields.push({ path, kind: "changed", a, b, typeA, typeB });
}

function countDiffs(fields: readonly JsonFieldDiff[]): JsonCompareCounts {
  const counts: JsonCompareCounts = { added: 0, removed: 0, changed: 0, typeChanged: 0, total: fields.length };
  for (const field of fields) {
    if (field.kind === "added") counts.added += 1;
    else if (field.kind === "removed") counts.removed += 1;
    else if (field.kind === "changed") counts.changed += 1;
    else counts.typeChanged += 1;
  }
  return counts;
}

export function compareJsonResponses(aText: string, bText: string): JsonComparison {
  let a: unknown;
  let b: unknown;
  let parseErrorA: string | undefined;
  let parseErrorB: string | undefined;
  try {
    a = JSON.parse(aText);
  } catch {
    parseErrorA = "A 应答不是有效 JSON，无法按字段比较";
  }
  try {
    b = JSON.parse(bText);
  } catch {
    parseErrorB = "B 应答不是有效 JSON，无法按字段比较";
  }
  if (parseErrorA !== undefined || parseErrorB !== undefined) {
    return {
      canCompare: false,
      fields: [],
      counts: countDiffs([]),
      ...(parseErrorA === undefined ? {} : { parseErrorA }),
      ...(parseErrorB === undefined ? {} : { parseErrorB }),
    };
  }

  const fields: JsonFieldDiff[] = [];
  collectDiffs(a, b, "", true, true, fields);
  for (const field of fields) {
    if (field.path === "") field.path = "$";
  }
  return { canCompare: true, fields, counts: countDiffs(fields) };
}

export function compareResponseHeaders(
  aHeaders: Readonly<Record<string, string>>,
  bHeaders: Readonly<Record<string, string>>,
): HeaderDiff[] {
  const aNormalized = new Map(Object.entries(aHeaders).map(([name, value]) => [name.toLowerCase(), value] as const));
  const bNormalized = new Map(Object.entries(bHeaders).map(([name, value]) => [name.toLowerCase(), value] as const));
  const names = [...new Set([...aNormalized.keys(), ...bNormalized.keys()])]
    .filter((name) => !VOLATILE_HEADER_NAMES.has(name))
    .sort();
  const diffs: HeaderDiff[] = [];
  for (const name of names) {
    const a = aNormalized.get(name);
    const b = bNormalized.get(name);
    if (a === undefined && b !== undefined) diffs.push({ name, kind: "added", b });
    else if (a !== undefined && b === undefined) diffs.push({ name, kind: "removed", a });
    else if (a !== b) diffs.push({ name, kind: "changed", a, b });
  }
  return diffs;
}
