import { jsonPreviewType, type JsonPreviewType, type JsonPreviewValue } from "./json-preview";

/** 字符串化 JSON 在树中的虚拟路径段；layers 表示需要连续解析和回写的字符串层数。 */
export interface JsonStringPathSegment {
  readonly kind: "json-string";
  readonly layers: number;
}

/** JSON 树节点路径；对象键使用字符串，数组下标使用数字，字符串化 JSON 使用虚拟路径段。 */
export type JsonTreePath = readonly (string | number | JsonStringPathSegment)[];

/** 从字符串中解析出的 JSON 容器，保留层数用于写回时恢复原字符串形态。 */
export interface JsonStringContainer {
  /** 解析后最内层的 JSON 容器值。 */
  value: JsonPreviewValue;
  /** 外层字符串需要重新序列化的层数；1 表示单层字符串化 JSON。 */
  layers: number;
  /** 最内层容器的类型，仅可能是对象或数组。 */
  type: "object" | "array";
  /** 最内层容器的字段数或数组项数。 */
  size: number;
}

/** 树行展示的字符串化 JSON 摘要，不携带完整内部值，避免行列表复制大对象。 */
export interface JsonTreeEmbeddedJson {
  layers: number;
  type: "object" | "array";
  size: number;
}

/** JSON 树形编辑器中的一行可见节点。 */
export interface JsonTreeEditorRow {
  path: JsonTreePath;
  pathLabel: string;
  keyLabel: string;
  value: JsonPreviewValue;
  type: JsonPreviewType;
  depth: number;
  containerSize?: number;
  /** 当前字符串节点包含可展开的字符串化 JSON 时，提供其层数和容器摘要。 */
  embeddedJson?: JsonTreeEmbeddedJson;
}

/** JSON 树形编辑器的搜索结果，分别保存命中节点和需要自动展开的祖先路径。 */
export interface JsonTreeSearchResult {
  matchingPaths: Set<string>;
  expandedPaths: Set<string>;
}

/** JSON 树形编辑操作的统一返回值，失败时保留可直接展示给用户的中文原因。 */
export type JsonTreeMutationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export type JsonTreeDocumentParseResult =
  | { ok: true; value: JsonPreviewValue; formatted: string }
  | { ok: false; error: string };

export interface JsonTreeReplaceResult {
  root: JsonPreviewValue;
  selectedPath: JsonTreePath;
}

const IDENTIFIER_KEY_PATTERN = /^[A-Za-z_$][\w$]*$/;

/** 字符串化 JSON 的最大解析层数，避免异常数据导致递归解析失控。 */
const MAX_JSON_STRING_LAYERS = 4;

/** 单个字符串化 JSON 的最大字符数，超过后仍可按普通字符串编辑，但不做结构展开。 */
const MAX_JSON_STRING_TEXT_LENGTH = 200_000;

function isJsonObject(value: JsonPreviewValue): value is { [key: string]: JsonPreviewValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonContainer(value: JsonPreviewValue): value is JsonPreviewValue[] | { [key: string]: JsonPreviewValue } {
  return Array.isArray(value) || isJsonObject(value);
}

function hasOwnObjectKey(value: { [key: string]: JsonPreviewValue }, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** 判断路径段是否为字符串化 JSON 的虚拟路径段。 */
export function isJsonStringPathSegment(segment: unknown): segment is JsonStringPathSegment {
  if (typeof segment !== "object" || segment === null) return false;
  const candidate = segment as { kind?: unknown; layers?: unknown };
  return candidate.kind === "json-string" && typeof candidate.layers === "number" && Number.isInteger(candidate.layers) && candidate.layers > 0;
}

function createJsonStringPathSegment(layers: number): JsonStringPathSegment {
  return { kind: "json-string", layers: Math.max(1, Math.trunc(layers)) };
}

function jsonStringPathSegmentKey(segment: JsonStringPathSegment): string {
  return `json-string:${segment.layers}`;
}

function sameJsonTreePathSegment(left: string | number | JsonStringPathSegment, right: string | number | JsonStringPathSegment): boolean {
  if (isJsonStringPathSegment(left) || isJsonStringPathSegment(right)) {
    return isJsonStringPathSegment(left) && isJsonStringPathSegment(right) && jsonStringPathSegmentKey(left) === jsonStringPathSegmentKey(right);
  }
  return left === right;
}

function looksLikeJsonStringContent(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"');
}

/**
 * 解析字符串节点的内部 JSON 容器。
 * 支持一层或多层字符串化 JSON，例如 `[{"a":1}]` 与 `"[{\"a\":1}]"`。
 * 超出层数、超过文本上限或不是对象/数组时返回 undefined，保持原字符串编辑能力。
 */
export function parseJsonStringContainer(value: JsonPreviewValue, maxLayers = MAX_JSON_STRING_LAYERS): JsonStringContainer | undefined {
  if (typeof value !== "string" || value.length > MAX_JSON_STRING_TEXT_LENGTH) return undefined;

  let current = value;
  const layerLimit = Math.max(1, Math.trunc(maxLayers));
  for (let layers = 1; layers <= layerLimit; layers += 1) {
    const text = current.trim();
    if (text.length === 0 || text.length > MAX_JSON_STRING_TEXT_LENGTH) return undefined;
    const first = text[0];
    // 只有对象、数组或 JSON 字符串可能继续解析，普通文本直接跳过，避免无意义的 JSON.parse。
    if (first !== "{" && first !== "[" && first !== '"') return undefined;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }

    if (typeof parsed === "string") {
      // 当前层仍然是字符串时继续向内解析，兼容后端返回的多层字符串化 JSON。
      if (!looksLikeJsonStringContent(parsed)) return undefined;
      current = parsed;
      continue;
    }

    if (Array.isArray(parsed)) {
      return { value: parsed as JsonPreviewValue, layers, type: "array", size: parsed.length };
    }
    if (typeof parsed === "object" && parsed !== null) {
      const objectValue = parsed as { [key: string]: JsonPreviewValue };
      return { value: objectValue, layers, type: "object", size: Object.keys(objectValue).length };
    }
    return undefined;
  }
  return undefined;
}

/** 将内部 JSON 容器按原字符串层数重新序列化，保证节点类型仍是字符串。 */
export function encodeJsonStringLayers(value: JsonPreviewValue, layers: number): string {
  const layerCount = Math.max(1, Math.trunc(layers));
  let encoded: JsonPreviewValue = value;
  for (let index = 0; index < layerCount; index += 1) encoded = JSON.stringify(encoded);
  return typeof encoded === "string" ? encoded : "";
}

/** 深拷贝 JSON 值，避免编辑弹窗直接修改父页面持有的响应体对象。 */
export function cloneJsonTreeValue(value: JsonPreviewValue): JsonPreviewValue {
  return JSON.parse(JSON.stringify(value)) as JsonPreviewValue;
}

/** 解析响应体为可编辑 JSON；空文本、非 JSON 和非法 JSON 都返回明确错误。 */
export function parseJsonTreeDocument(text: string): JsonTreeDocumentParseResult {
  if (text.trim() === "") return { ok: false, error: "响应体为空，无法进行树形编辑。" };
  try {
    const value = JSON.parse(text) as JsonPreviewValue;
    return { ok: true, value, formatted: JSON.stringify(value, null, 2) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "格式不正确";
    return { ok: false, error: `JSON 解析失败：${message}` };
  }
}

/** 将路径格式化为便于复制的 JSONPath，例如 $.data.list[0].name。 */
export function formatJsonTreePath(path: JsonTreePath): string {
  let result = "$";
  for (const segment of path) {
    if (isJsonStringPathSegment(segment)) {
      result += ".@json";
    } else if (typeof segment === "number") {
      result += `[${segment}]`;
    } else if (IDENTIFIER_KEY_PATTERN.test(segment)) {
      result += `.${segment}`;
    } else {
      result += `[${JSON.stringify(segment)}]`;
    }
  }
  return result;
}

/** 判断两个路径是否指向同一个节点，用于选中态和状态同步。 */
export function isSameJsonTreePath(left: JsonTreePath, right: JsonTreePath): boolean {
  return left.length === right.length && left.every((segment, index) => sameJsonTreePathSegment(segment, right[index]));
}

/** 按路径读取节点；路径不存在、类型不匹配或数组越界时返回错误。 */
export function getJsonTreeValueAtPath(root: JsonPreviewValue, path: JsonTreePath): JsonTreeMutationResult<JsonPreviewValue> {
  let current = root;
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index];
    if (isJsonStringPathSegment(segment)) {
      if (typeof current !== "string") return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, index + 1))} 的父节点不是 JSON 字符串。` };
      const embedded = parseJsonStringContainer(current, segment.layers);
      if (embedded === undefined || embedded.layers !== segment.layers) {
        return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, index + 1))} 的 JSON 字符串层数已变化。` };
      }
      current = embedded.value;
      continue;
    }
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, index + 1))} 不是数组节点。` };
      if (!Number.isInteger(segment) || segment < 0 || segment >= current.length) return { ok: false, error: `数组下标 ${segment} 超出范围。` };
      current = current[segment];
      continue;
    }
    if (!isJsonObject(current)) return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, index + 1))} 不是对象节点。` };
    if (!hasOwnObjectKey(current, segment)) return { ok: false, error: `字段 ${segment} 不存在。` };
    current = current[segment];
  }
  return { ok: true, value: current };
}

function updateJsonTreeValueAtPath(
  root: JsonPreviewValue,
  path: JsonTreePath,
  depth: number,
  update: (value: JsonPreviewValue) => JsonTreeMutationResult<JsonPreviewValue>,
): JsonTreeMutationResult<JsonPreviewValue> {
  if (depth === path.length) return update(root);
  const segment = path[depth];
  if (isJsonStringPathSegment(segment)) {
    if (typeof root !== "string") return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, depth + 1))} 的父节点不是 JSON 字符串。` };
    const embedded = parseJsonStringContainer(root, segment.layers);
    if (embedded === undefined || embedded.layers !== segment.layers) {
      return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, depth + 1))} 的 JSON 字符串层数已变化。` };
    }
    const childResult = updateJsonTreeValueAtPath(embedded.value, path, depth + 1, update);
    if (!childResult.ok) return childResult;
    return { ok: true, value: encodeJsonStringLayers(childResult.value, segment.layers) };
  }
  if (typeof segment === "number") {
    if (!Array.isArray(root)) return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, depth + 1))} 不是数组节点。` };
    if (!Number.isInteger(segment) || segment < 0 || segment >= root.length) return { ok: false, error: `数组下标 ${segment} 超出范围。` };
    const childResult = updateJsonTreeValueAtPath(root[segment], path, depth + 1, update);
    if (!childResult.ok) return childResult;
    const next = root.slice();
    next[segment] = childResult.value;
    return { ok: true, value: next };
  }
  if (!isJsonObject(root)) return { ok: false, error: `路径 ${formatJsonTreePath(path.slice(0, depth + 1))} 不是对象节点。` };
  if (!hasOwnObjectKey(root, segment)) return { ok: false, error: `字段 ${segment} 不存在。` };
  const childResult = updateJsonTreeValueAtPath(root[segment], path, depth + 1, update);
  if (!childResult.ok) return childResult;
  return { ok: true, value: { ...root, [segment]: childResult.value } };
}

/** 不可变地替换指定路径的节点值。 */
export function setJsonTreeValueAtPath(root: JsonPreviewValue, path: JsonTreePath, value: JsonPreviewValue): JsonTreeMutationResult<JsonPreviewValue> {
  return updateJsonTreeValueAtPath(root, path, 0, () => ({ ok: true, value }));
}

/** 删除对象字段或数组项，并在返回结果中选择删除位置附近仍然存在的节点。 */
export function deleteJsonTreeNode(root: JsonPreviewValue, path: JsonTreePath): JsonTreeMutationResult<JsonTreeReplaceResult> {
  if (path.length === 0) return { ok: false, error: "根节点不能删除。" };
  const parentPath = path.slice(0, -1);
  const parentResult = getJsonTreeValueAtPath(root, parentPath);
  if (!parentResult.ok) return parentResult;
  const parent = parentResult.value;
  const last = path[path.length - 1];
  if (typeof last === "number") {
    if (!Array.isArray(parent)) return { ok: false, error: "当前节点的父级不是数组。" };
    if (last < 0 || last >= parent.length) return { ok: false, error: "要删除的数组项不存在。" };
    const nextChildren = parent.slice();
    nextChildren.splice(last, 1);
    const rootResult = setJsonTreeValueAtPath(root, parentPath, nextChildren);
    if (!rootResult.ok) return rootResult;
    const nextIndex = nextChildren.length === 0 ? undefined : Math.min(last, nextChildren.length - 1);
    return { ok: true, value: { root: rootResult.value, selectedPath: nextIndex === undefined ? parentPath : [...parentPath, nextIndex] } };
  }
  if (isJsonStringPathSegment(last)) return { ok: false, error: "字符串化 JSON 的虚拟路径段不能直接删除。" };
  if (!isJsonObject(parent)) return { ok: false, error: "当前节点的父级不是对象。" };
  if (!hasOwnObjectKey(parent, last)) return { ok: false, error: `字段 ${last} 不存在。` };
  const nextParent = { ...parent };
  delete nextParent[last];
  const rootResult = setJsonTreeValueAtPath(root, parentPath, nextParent);
  if (!rootResult.ok) return rootResult;
  return { ok: true, value: { root: rootResult.value, selectedPath: parentPath } };
}

/** 重命名对象字段，并返回新的字段路径用于保持选中态。 */
export function renameJsonTreeObjectKey(root: JsonPreviewValue, path: JsonTreePath, nextKey: string): JsonTreeMutationResult<JsonTreeReplaceResult> {
  if (path.length === 0) return { ok: false, error: "根节点没有字段名。" };
  const last = path[path.length - 1];
  if (typeof last !== "string") return { ok: false, error: "只有对象字段可以重命名。" };
  const normalizedKey = nextKey.trim();
  if (normalizedKey === "") return { ok: false, error: "字段名不能为空。" };
  if (normalizedKey === last) return { ok: true, value: { root, selectedPath: path } };
  const parentPath = path.slice(0, -1);
  const parentResult = getJsonTreeValueAtPath(root, parentPath);
  if (!parentResult.ok) return parentResult;
  if (!isJsonObject(parentResult.value)) return { ok: false, error: "当前节点的父级不是对象。" };
  if (hasOwnObjectKey(parentResult.value, normalizedKey)) return { ok: false, error: `字段 ${normalizedKey} 已存在。` };
  const nextParent = Object.fromEntries(Object.entries(parentResult.value).map(([key, value]) => [key === last ? normalizedKey : key, value])) as { [key: string]: JsonPreviewValue };
  const rootResult = setJsonTreeValueAtPath(root, parentPath, nextParent);
  if (!rootResult.ok) return rootResult;
  return { ok: true, value: { root: rootResult.value, selectedPath: [...parentPath, normalizedKey] } };
}

/** 在对象末尾新增字段，并返回新字段路径。 */
export function addJsonTreeObjectField(
  root: JsonPreviewValue,
  objectPath: JsonTreePath,
  key: string,
  value: JsonPreviewValue = "",
): JsonTreeMutationResult<JsonTreeReplaceResult> {
  const normalizedKey = key.trim();
  if (normalizedKey === "") return { ok: false, error: "字段名不能为空。" };
  const objectResult = getJsonTreeValueAtPath(root, objectPath);
  if (!objectResult.ok) return objectResult;
  if (!isJsonObject(objectResult.value)) return { ok: false, error: "只能在对象节点中新增字段。" };
  if (hasOwnObjectKey(objectResult.value, normalizedKey)) return { ok: false, error: `字段 ${normalizedKey} 已存在。` };
  const rootResult = setJsonTreeValueAtPath(root, objectPath, { ...objectResult.value, [normalizedKey]: value });
  if (!rootResult.ok) return rootResult;
  return { ok: true, value: { root: rootResult.value, selectedPath: [...objectPath, normalizedKey] } };
}

/** 在数组末尾新增数组项，并返回新数组项路径。 */
export function addJsonTreeArrayItem(root: JsonPreviewValue, arrayPath: JsonTreePath, value: JsonPreviewValue = ""): JsonTreeMutationResult<JsonTreeReplaceResult> {
  const arrayResult = getJsonTreeValueAtPath(root, arrayPath);
  if (!arrayResult.ok) return arrayResult;
  if (!Array.isArray(arrayResult.value)) return { ok: false, error: "只能在数组节点中新增数组项。" };
  const next = [...arrayResult.value, value];
  const rootResult = setJsonTreeValueAtPath(root, arrayPath, next);
  if (!rootResult.ok) return rootResult;
  return { ok: true, value: { root: rootResult.value, selectedPath: [...arrayPath, next.length - 1] } };
}

/** 查找离当前节点最近的指定容器，供新增字段和数组项使用。 */
export function findNearestJsonTreeContainer(root: JsonPreviewValue, path: JsonTreePath, type: "object" | "array"): JsonTreePath | undefined {
  for (let length = path.length; length >= 0; length -= 1) {
    const candidatePath = path.slice(0, length);
    const candidate = getJsonTreeValueAtPath(root, candidatePath);
    if (!candidate.ok) continue;
    if (type === "object" && isJsonObject(candidate.value)) return candidatePath;
    if (type === "array" && Array.isArray(candidate.value)) return candidatePath;
  }
  return undefined;
}

/** 生成稳定且不冲突的对象字段名，避免新增字段时反复手动处理重名。 */
export function nextAvailableJsonTreeObjectKey(value: { [key: string]: JsonPreviewValue }, base = "newField"): string {
  if (!hasOwnObjectKey(value, base)) return base;
  let index = 2;
  while (hasOwnObjectKey(value, `${base}${index}`)) index += 1;
  return `${base}${index}`;
}

/** 返回容器节点的默认展开路径：根节点和第一层容器。 */
export function defaultJsonTreeExpandedPaths(root: JsonPreviewValue): Set<string> {
  const expanded = new Set<string>(["$"]);
  for (const [key, value] of childEntries(root, [])) {
    if (isJsonContainer(value)) expanded.add(formatJsonTreePath(key));
  }
  return expanded;
}

/** 收集全部容器路径，用户点击“展开全部”时才执行完整递归。 */
export function allJsonTreeContainerPaths(root: JsonPreviewValue): Set<string> {
  const result = new Set<string>(["$"]);
  const visit = (value: JsonPreviewValue, path: JsonTreePath) => {
    for (const [childPath, child] of traversalChildEntries(value, path)) {
      // 字符串化 JSON 也视为可展开容器，保证“展开全部”能覆盖内部字段。
      if (!isJsonContainer(child) && parseJsonStringContainer(child) === undefined) continue;
      result.add(formatJsonTreePath(childPath));
      visit(child, childPath);
    }
  };
  visit(root, []);
  return result;
}

function childEntries(value: JsonPreviewValue, parentPath: JsonTreePath): Array<[JsonTreePath, JsonPreviewValue]> {
  if (Array.isArray(value)) return value.map((child, index) => [[...parentPath, index], child] as [JsonTreePath, JsonPreviewValue]);
  if (isJsonObject(value)) return Object.entries(value).map(([key, child]) => [[...parentPath, key], child] as [JsonTreePath, JsonPreviewValue]);
  return [];
}

/** 返回节点的可遍历子项；字符串化 JSON 会先解析并插入虚拟路径段。 */
function traversalChildEntries(value: JsonPreviewValue, parentPath: JsonTreePath): Array<[JsonTreePath, JsonPreviewValue]> {
  const embedded = parseJsonStringContainer(value);
  if (embedded !== undefined) return childEntries(embedded.value, [...parentPath, createJsonStringPathSegment(embedded.layers)]);
  return childEntries(value, parentPath);
}

function rowKeyLabel(path: JsonTreePath): string {
  if (path.length === 0) return "$";
  const last = path[path.length - 1];
  if (isJsonStringPathSegment(last)) return "@json";
  return typeof last === "number" ? `[${last}]` : last;
}

function valuePreview(value: JsonPreviewValue): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.length} 项]`;
  if (isJsonObject(value)) return `{${Object.keys(value).length} 个字段}`;
  return String(value);
}

/** 对字段名、路径和当前节点值做不区分大小写搜索，并返回需要展开的祖先链。 */
export function searchJsonTree(root: JsonPreviewValue, search: string): JsonTreeSearchResult {
  const needle = search.trim().toLocaleLowerCase();
  const matchingPaths = new Set<string>();
  const expandedPaths = new Set<string>(["$"]);
  if (needle === "") return { matchingPaths, expandedPaths };

  const visit = (value: JsonPreviewValue, path: JsonTreePath, keyLabel: string): boolean => {
    const pathLabel = formatJsonTreePath(path);
    const selfMatches = `${keyLabel} ${pathLabel} ${valuePreview(value)}`.toLocaleLowerCase().includes(needle);
    let childMatches = false;
    for (const [childPath, child] of traversalChildEntries(value, path)) {
      if (visit(child, childPath, rowKeyLabel(childPath))) childMatches = true;
    }
    const matches = selfMatches || childMatches;
    if (matches) {
      matchingPaths.add(pathLabel);
      // 字符串化 JSON 命中内部字段时也要自动展开，否则用户看不到命中的子节点。
      if (isJsonContainer(value) || parseJsonStringContainer(value) !== undefined) expandedPaths.add(pathLabel);
    }
    return matches;
  };

  visit(root, [], "$");
  return { matchingPaths, expandedPaths };
}

/** 统计节点总数，用于弹窗头部摘要。 */
export function countJsonTreeNode(root: JsonPreviewValue): number {
  let count = 1;
  for (const [, child] of traversalChildEntries(root, [])) count += countJsonTreeNode(child);
  return count;
}

/** 将树按展开状态压平为可见行，并限制最大行数避免超大 JSON 卡住页面。 */
export function flattenJsonTreeRows(
  root: JsonPreviewValue,
  expandedPaths: ReadonlySet<string>,
  visiblePaths?: ReadonlySet<string>,
  maxRows = 1_200,
): { rows: JsonTreeEditorRow[]; truncated: boolean } {
  const rows: JsonTreeEditorRow[] = [];
  let truncated = false;
  const visit = (value: JsonPreviewValue, path: JsonTreePath, depth: number) => {
    if (rows.length >= maxRows) {
      truncated = true;
      return;
    }
    const pathLabel = formatJsonTreePath(path);
    if (visiblePaths !== undefined && !visiblePaths.has(pathLabel)) return;
    const type = jsonPreviewType(value);
    const embedded = parseJsonStringContainer(value);
    const containerSize = Array.isArray(value) ? value.length : isJsonObject(value) ? Object.keys(value).length : embedded?.size;
    rows.push({
      path,
      pathLabel,
      keyLabel: rowKeyLabel(path),
      value,
      type,
      depth,
      ...(containerSize === undefined ? {} : { containerSize }),
      ...(embedded === undefined ? {} : { embeddedJson: { layers: embedded.layers, type: embedded.type, size: embedded.size } }),
    });
    if (embedded !== undefined) {
      if (!expandedPaths.has(pathLabel)) return;
      const embeddedPath = [...path, createJsonStringPathSegment(embedded.layers)];
      for (const [childPath, child] of childEntries(embedded.value, embeddedPath)) visit(child, childPath, depth + 1);
      return;
    }
    if (!isJsonContainer(value) || !expandedPaths.has(pathLabel)) return;
    for (const [childPath, child] of childEntries(value, path)) visit(child, childPath, depth + 1);
  };
  visit(root, [], 0);
  return { rows, truncated };
}

/** 将原始值转换成右侧值编辑器中的文本。 */
export function jsonTreePrimitiveEditText(value: JsonPreviewValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/** 将右侧输入框文本按当前 JSON 类型解析，避免把数字或布尔值误保存成字符串。 */
export function parseJsonTreePrimitiveEditText(type: JsonPreviewType, text: string): JsonTreeMutationResult<JsonPreviewValue> {
  if (type === "string") return { ok: true, value: text };
  if (type === "number") {
    const trimmed = text.trim();
    if (trimmed === "") return { ok: false, error: "数字不能为空。" };
    const value = Number(trimmed);
    return Number.isFinite(value) ? { ok: true, value } : { ok: false, error: "请输入有效数字。" };
  }
  if (type === "boolean") {
    const normalized = text.trim().toLocaleLowerCase();
    if (normalized === "true") return { ok: true, value: true };
    if (normalized === "false") return { ok: true, value: false };
    return { ok: false, error: "布尔值只能是 true 或 false。" };
  }
  if (type === "null") return { ok: true, value: null };
  return { ok: false, error: "对象和数组请使用“替换子树”编辑。" };
}

/** 切换节点类型时生成合理默认值，尽量保留可以无损转换的原始内容。 */
export function createJsonTreeValueForType(type: JsonPreviewType, current: JsonPreviewValue): JsonPreviewValue {
  if (type === "object") return isJsonObject(current) ? current : {};
  if (type === "array") return Array.isArray(current) ? current : [];
  if (type === "null") return null;
  if (type === "boolean") {
    if (typeof current === "boolean") return current;
    if (typeof current === "string") return current.trim().toLocaleLowerCase() === "true";
    return typeof current === "number" ? current !== 0 : false;
  }
  if (type === "number") {
    if (typeof current === "number") return current;
    if (typeof current === "string" && current.trim() !== "") {
      const parsed = Number(current);
      if (Number.isFinite(parsed)) return parsed;
    }
    return typeof current === "boolean" ? (current ? 1 : 0) : 0;
  }
  if (typeof current === "string") return current;
  if (typeof current === "number" || typeof current === "boolean") return String(current);
  return "";
}

