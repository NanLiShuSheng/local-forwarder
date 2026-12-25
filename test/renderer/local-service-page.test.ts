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

test("local server LAN addresses display only the IP and port", async () => {
  const [source, styles] = await Promise.all([
    readFile("src/renderer/components/LocalServicePage.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);

  assert.match(source, /endpoint: `\$\{entry\.address\}:\$\{port\}`/);
  assert.match(source, /<code title=\{entry\.endpoint\}>\{entry\.endpoint\}<\/code>/);
  assert.match(source, /copyAddress\(entry\.endpoint\)/);
  assert.doesNotMatch(source, /entry\.url|scopeLabel|local-server-lan-badge|entry\.interfaceName/);
  assert.doesNotMatch(source, /\/DownLoad\/`/);
  assert.doesNotMatch(styles, /\.local-server-lan-badge|\.local-server-lan-address small/);
});
