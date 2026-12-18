import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("local server log rows reuse the activity table, detail dialog and mock actions", async () => {
  const [source, app] = await Promise.all([
    readFile("src/renderer/components/LocalServicePage.tsx", "utf8"),
    readFile("src/renderer/App.tsx", "utf8"),
  ]);

  assert.match(source, /localServerLogToActivityEntry/);
  assert.match(source, /<ActivityDetailDialog/);
  assert.match(source, /<LogRowLabel message=\{entry\.message\} requestParams=\{entry\.requestParams\} hideMethod \/>/);
  assert.match(source, /JSON 可视化/);
  assert.match(source, /快速 Mock/);
  assert.match(app, /onQuickMock=\{setQuickMockEntry\}/);
  assert.doesNotMatch(source, /label: "应答"/);
  assert.doesNotMatch(source, /local-server-json-preview/);
});
