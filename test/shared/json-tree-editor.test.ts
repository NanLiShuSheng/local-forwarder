import assert from "node:assert/strict";
import test from "node:test";
import {
  addJsonTreeArrayItem,
  addJsonTreeObjectField,
  allJsonTreeContainerPaths,
  countJsonTreeNode,
  createJsonTreeValueForType,
  defaultJsonTreeExpandedPaths,
  deleteJsonTreeNode,
  encodeJsonStringLayers,
  findNearestJsonTreeContainer,
  flattenJsonTreeRows,
  formatJsonTreePath,
  getJsonTreeValueAtPath,
  jsonTreePrimitiveEditText,
  nextAvailableJsonTreeObjectKey,
  parseJsonTreeDocument,
  parseJsonTreePrimitiveEditText,
  parseJsonStringContainer,
  renameJsonTreeObjectKey,
  searchJsonTree,
  setJsonTreeValueAtPath,
} from "../../src/shared/json-tree-editor";

const document = {
  code: "0000",
  data: {
    customer: { name: "张三", level: "VIP" },
    items: [{ id: 1, name: "第一项" }, { id: 2, name: "needle" }],
  },
};

test("parses and formats a JSON document while reporting invalid input", () => {
  const parsed = parseJsonTreeDocument('{"code":"0000","items":[1,2]}');
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.formatted, '{\n  "code": "0000",\n  "items": [\n    1,\n    2\n  ]\n}');

  assert.deepEqual(parseJsonTreeDocument("   "), { ok: false, error: "响应体为空，无法进行树形编辑。" });
  const invalid = parseJsonTreeDocument('{"code":}');
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.error, /^JSON 解析失败：/);
});

test("formats JSON paths with identifiers, quoted keys and array indexes", () => {
  assert.equal(formatJsonTreePath([]), "$");
  assert.equal(formatJsonTreePath(["data", "items", 0, "customer-name"]), '$.data.items[0]["customer-name"]');
  assert.equal(formatJsonTreePath(["data", "服务"]), '$.data["服务"]');
});

test("reads and immutably replaces a nested node", () => {
  const current = getJsonTreeValueAtPath(document, ["data", "customer", "name"]);
  assert.deepEqual(current, { ok: true, value: "张三" });

  const replaced = setJsonTreeValueAtPath(document, ["data", "customer", "name"], "李四");
  assert.equal(replaced.ok, true);
  if (!replaced.ok) return;
  assert.equal((replaced.value as typeof document).data.customer.name, "李四");
  assert.equal(document.data.customer.name, "张三");

  assert.deepEqual(getJsonTreeValueAtPath(document, ["data", "items", 9]), { ok: false, error: "数组下标 9 超出范围。" });
  assert.deepEqual(getJsonTreeValueAtPath(document, ["missing"]), { ok: false, error: "字段 missing 不存在。" });
});

test("renames object keys and rejects empty or duplicate names", () => {
  const renamed = renameJsonTreeObjectKey(document, ["data", "customer", "level"], "customerLevel");
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  assert.deepEqual(renamed.value.selectedPath, ["data", "customer", "customerLevel"]);
  assert.equal((renamed.value.root as typeof document).data.customer.customerLevel, "VIP");

  assert.deepEqual(renameJsonTreeObjectKey(document, ["data", "customer", "level"], "name"), { ok: false, error: "字段 name 已存在。" });
  assert.deepEqual(renameJsonTreeObjectKey(document, ["data", "customer", "level"], "  "), { ok: false, error: "字段名不能为空。" });
  assert.deepEqual(renameJsonTreeObjectKey(document, ["data", "items", 0], "renamed"), { ok: false, error: "只有对象字段可以重命名。" });
});

test("adds and deletes object fields with stable selection results", () => {
  assert.equal(nextAvailableJsonTreeObjectKey({ newField: "", newField2: "" }), "newField3");
  const added = addJsonTreeObjectField(document, ["data", "customer"], "mobile", "13800000000");
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.deepEqual(added.value.selectedPath, ["data", "customer", "mobile"]);
  assert.equal((added.value.root as typeof document).data.customer.mobile, "13800000000");
  assert.deepEqual(addJsonTreeObjectField(document, ["data", "customer"], "name"), { ok: false, error: "字段 name 已存在。" });

  const deleted = deleteJsonTreeNode(document, ["data", "customer", "level"]);
  assert.equal(deleted.ok, true);
  if (!deleted.ok) return;
  assert.deepEqual(deleted.value.selectedPath, ["data", "customer"]);
  assert.equal("level" in (deleted.value.root as typeof document).data.customer, false);
  assert.deepEqual(deleteJsonTreeNode(document, ["data", "items", 0]), {
    ok: true,
    value: {
      root: { ...document, data: { ...document.data, items: [document.data.items[1]] } },
      selectedPath: ["data", "items", 0],
    },
  });
});

test("adds array items and deletes the last item without leaving an invalid path", () => {
  const added = addJsonTreeArrayItem(document, ["data", "items"], { id: 3 });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.deepEqual(added.value.selectedPath, ["data", "items", 2]);
  assert.deepEqual((added.value.root as typeof document).data.items[2], { id: 3 });

  const singleItem = { items: [1] };
  const deleted = deleteJsonTreeNode(singleItem, ["items", 0]);
  assert.deepEqual(deleted, { ok: true, value: { root: { items: [] }, selectedPath: ["items"] } });
});

test("finds the nearest object and array containers for structure actions", () => {
  assert.deepEqual(findNearestJsonTreeContainer(document, ["data", "items", 0, "id"], "object"), ["data", "items", 0]);
  assert.deepEqual(findNearestJsonTreeContainer(document, ["data", "items", 0, "id"], "array"), ["data", "items"]);
  assert.deepEqual(findNearestJsonTreeContainer({ value: 1 }, ["value"], "array"), undefined);
});

test("builds sensible default expansion sets and counts every node", () => {
  assert.deepEqual([...defaultJsonTreeExpandedPaths(document)], ["$", "$.data"]);
  assert.deepEqual([...allJsonTreeContainerPaths(document)].sort(), ["$", "$.data", "$.data.customer", "$.data.items", "$.data.items[0]", "$.data.items[1]"]);
  assert.equal(countJsonTreeNode({ a: 1, b: [2, { c: true }] }), 6);
});

test("searches keys and values and keeps ancestor paths visible", () => {
  const byValue = searchJsonTree(document, "needle");
  assert.deepEqual([...byValue.matchingPaths].sort(), ["$", "$.data", "$.data.items", "$.data.items[1]", "$.data.items[1].name"]);
  assert.equal(byValue.expandedPaths.has("$.data.items"), true);

  const byKey = searchJsonTree(document, "CUSTOMER");
  assert.equal(byKey.matchingPaths.has("$.data.customer"), true);
  assert.equal(byKey.matchingPaths.has("$.data.customer.name"), true);
  assert.deepEqual(searchJsonTree(document, " "), { matchingPaths: new Set(), expandedPaths: new Set(["$"]) });
});

test("flattens only expanded and visible rows and enforces the row limit", () => {
  const expanded = new Set(["$", "$.data", "$.data.items"]);
  const rows = flattenJsonTreeRows(document, expanded);
  assert.deepEqual(rows.rows.map((row) => row.pathLabel), [
    "$",
    "$.code",
    "$.data",
    "$.data.customer",
    "$.data.items",
    "$.data.items[0]",
    "$.data.items[1]",
  ]);
  assert.equal(rows.truncated, false);

  const filtered = flattenJsonTreeRows(document, new Set(["$", "$.data", "$.data.items"]), new Set(["$", "$.data", "$.data.items", "$.data.items[1]", "$.data.items[1].name"]));
  assert.deepEqual(filtered.rows.map((row) => row.pathLabel), ["$", "$.data", "$.data.items", "$.data.items[1]"]);

  const limited = flattenJsonTreeRows({ items: [1, 2, 3] }, new Set(["$", "$.items"]), undefined, 3);
  assert.equal(limited.rows.length, 3);
  assert.equal(limited.truncated, true);
});

test("parses primitive editor text by type and creates type defaults", () => {
  assert.equal(jsonTreePrimitiveEditText("text"), "text");
  assert.equal(jsonTreePrimitiveEditText(false), "false");
  assert.equal(jsonTreePrimitiveEditText(null), "null");
  assert.deepEqual(parseJsonTreePrimitiveEditText("number", "12.5"), { ok: true, value: 12.5 });
  assert.deepEqual(parseJsonTreePrimitiveEditText("number", "abc"), { ok: false, error: "请输入有效数字。" });
  assert.deepEqual(parseJsonTreePrimitiveEditText("boolean", "TRUE"), { ok: true, value: true });
  assert.deepEqual(parseJsonTreePrimitiveEditText("boolean", "yes"), { ok: false, error: "布尔值只能是 true 或 false。" });
  assert.deepEqual(parseJsonTreePrimitiveEditText("null", "anything"), { ok: true, value: null });
  assert.deepEqual(parseJsonTreePrimitiveEditText("object", "{}"), { ok: false, error: "对象和数组请使用“替换子树”编辑。" });

  assert.equal(createJsonTreeValueForType("boolean", "true"), true);
  assert.equal(createJsonTreeValueForType("number", "42"), 42);
  assert.equal(createJsonTreeValueForType("string", false), "false");
  assert.deepEqual(createJsonTreeValueForType("array", { value: 1 }), []);
  assert.deepEqual(createJsonTreeValueForType("object", [1]), {});
});

test("detects single-layer and multi-layer stringified JSON containers", () => {
  const single = parseJsonStringContainer('[{"zzhbz":"1","zhzt":"0"}]');
  assert.deepEqual(single, {
    value: [{ zzhbz: "1", zhzt: "0" }],
    layers: 1,
    type: "array",
    size: 1,
  });

  const doubleEncoded = JSON.stringify('[{"zzhbz":"1","zhzt":"0"}]');
  const double = parseJsonStringContainer(doubleEncoded);
  assert.equal(double?.layers, 2);
  assert.equal(double?.type, "array");
  assert.equal(parseJsonStringContainer("普通文本"), undefined);
  assert.equal(parseJsonStringContainer('"普通字符串"'), undefined);
});

test("re-encodes edited embedded JSON with the original string layer count", () => {
  const value = [{ zzhbz: "1", zhzt: "0" }];
  const single = encodeJsonStringLayers(value, 1);
  assert.equal(single, '[{"zzhbz":"1","zhzt":"0"}]');
  assert.equal(parseJsonStringContainer(single)?.layers, 1);

  const double = encodeJsonStringLayers(value, 2);
  assert.equal(parseJsonStringContainer(double)?.layers, 2);
  assert.deepEqual(JSON.parse(JSON.parse(double)), value);
});

test("reads and updates fields inside a stringified JSON node without changing its type", () => {
  const root = { CZZJMMZH: '[{"zzhbz":"1","zhzt":"0"}]' };
  const path = ["CZZJMMZH", { kind: "json-string", layers: 1 } as const, 0, "zhzt"] as const;
  assert.deepEqual(getJsonTreeValueAtPath(root, path), { ok: true, value: "0" });

  const updated = setJsonTreeValueAtPath(root, path, "1");
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  const updatedRoot = updated.value as typeof root;
  assert.equal(typeof updatedRoot.CZZJMMZH, "string");
  assert.deepEqual(JSON.parse(updatedRoot.CZZJMMZH), [{ zzhbz: "1", zhzt: "1" }]);
});

test("updates fields inside a multi-layer stringified JSON node", () => {
  const root = { payload: encodeJsonStringLayers([{ zhzt: "0" }], 2) };
  const path = ["payload", { kind: "json-string", layers: 2 } as const, 0, "zhzt"] as const;
  const updated = setJsonTreeValueAtPath(root, path, "1");
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  const payload = (updated.value as typeof root).payload;
  assert.equal(typeof payload, "string");
  assert.deepEqual(JSON.parse(JSON.parse(payload)), [{ zhzt: "1" }]);
});

test("flattens and searches fields inside stringified JSON nodes", () => {
  const root = { CZZJMMZH: '[{"zzhbz":"1","zhzt":"0"}]' };
  const expanded = new Set(["$", "$.CZZJMMZH", "$.CZZJMMZH.@json", "$.CZZJMMZH.@json[0]"]);
  const flattened = flattenJsonTreeRows(root, expanded);
  const embeddedRow = flattened.rows.find((row) => row.pathLabel === "$.CZZJMMZH");
  assert.deepEqual(embeddedRow?.embeddedJson, { layers: 1, type: "array", size: 1 });
  assert.equal(flattened.rows.some((row) => row.pathLabel === "$.CZZJMMZH.@json[0].zhzt" && row.value === "0"), true);

  const found = searchJsonTree(root, "zhzt");
  assert.equal(found.matchingPaths.has("$.CZZJMMZH"), true);
  assert.equal(found.matchingPaths.has("$.CZZJMMZH.@json[0].zhzt"), true);
  assert.equal(found.expandedPaths.has("$.CZZJMMZH"), true);
  assert.equal(allJsonTreeContainerPaths(root).has("$.CZZJMMZH"), true);
});
