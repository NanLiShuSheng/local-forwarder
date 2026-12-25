import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { LogEntry, LogUpdate } from "../../src/shared/contracts";
import { workspaceGroups, workspaceIconPaths, workspaceRailGroups } from "../../src/renderer/workspace-navigation";

test("navigation exposes the redesign categories and their page order", () => {
  assert.deepEqual(workspaceRailGroups, ["run", "data", "build", "tools"]);
  assert.deepEqual(Object.keys(workspaceGroups), ["run", "data", "build", "tools", "settings"]);
  assert.deepEqual(workspaceGroups.run.items.map((item) => item.label), ["工作台", "请求调试", "日志", "JSON 可视化", "Mock 数据", "本地服务器"]);
  assert.equal("debug" in workspaceGroups, false);
  assert.equal(workspaceGroups.data.label, "缓存");
  assert.equal(workspaceGroups.data.title, "缓存");
  assert.deepEqual(workspaceGroups.data.items.map((item) => item.label), ["登录缓存", "本地缓存", "文件缓存", "原生缓存"]);
  assert.deepEqual(workspaceGroups.build.items.map((item) => item.label), ["资源构建", "任务记录"]);
  assert.deepEqual(workspaceGroups.tools.items.map((item) => item.label), ["响应对比", "字符串处理"]);
  assert.deepEqual(workspaceGroups.settings.items.map((item) => item.label), ["外观", "更新", "高级"]);
});

test("workspace navigation keeps accessible group and context labels", async () => {
  const source = await readFile("src/renderer/components/WorkspaceChrome.tsx", "utf8");
  assert.match(source, /<nav className="lf-rail" aria-label="工作区">/);
  assert.match(source, /<aside className="lf-context" aria-label=\{`\$\{group\.label\}导航`\}>/);
  assert.match(source, /<button className=\{`lf-rail-button/);
  assert.match(source, /<button className=\{`lf-context-item/);
});

test("every workspace group and page has a defined icon", () => {
  for (const group of Object.values(workspaceGroups)) {
    assert.ok(workspaceIconPaths[group.icon] !== undefined, `missing group icon: ${group.icon}`);
    for (const item of group.items) assert.ok(workspaceIconPaths[item.icon] !== undefined, `missing page icon: ${item.icon}`);
  }
});

test("run navigation places the local server after mock and Command shortcuts follow the top-level tab order", async () => {
  const source = await readFile("src/renderer/App.tsx", "utf8");
  assert.deepEqual(workspaceGroups.run.items.map((item) => item.route), ["workbench", "debug", "activity", "json", "mock", "local-service"]);
  assert.deepEqual(workspaceGroups.run.items[3], { route: "json", label: "JSON 可视化", icon: "json" });
  assert.deepEqual(workspaceGroups.run.items[5], { route: "local-service", label: "本地服务器", icon: "database" });
  assert.deepEqual(workspaceGroups.tools.items, [
    { route: "compare", label: "响应对比", icon: "compare" },
    { route: "string", label: "字符串处理", icon: "string" },
  ]);
  assert.match(source, /\^\[1-5\]\$/);
  assert.match(source, /const workspaceShortcutGroups: Record<string, WorkspaceGroupKey> = \{ "1": "run", "2": "data", "3": "build", "4": "tools", "5": "settings" \}/);
  assert.match(source, /workspaceGroups\[groupKey\]\.items\[0\]!\.route/);
  assert.match(source, /shortcut: index === 0 \? workspaceGroupShortcuts\[group\.key\] : undefined/);
  assert.doesNotMatch(source, /<LogPanel/);
  assert.doesNotMatch(source, /route === "logs"/);
  assert.match(source, /<PagePane active=\{route === "json"\}>/);
  assert.match(source, /<JsonPreviewPage prefillText=\{jsonPrefill\}/);
  assert.match(source, /<KeepAlivePane active=\{route === "json"\}><JsonPreviewPage/);
  assert.match(source, /<PagePane active=\{route === "string"\}>/);
  assert.match(source, /<PagePane active=\{route === "compare"\}>/);
  assert.match(source, /<ResponseComparePage/);
});

test("workbench integrates project directory and editable proxy settings", async () => {
  const [appSource, pageSource] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/WorkspacePages.tsx", "utf8"),
  ]);

  assert.doesNotMatch(pageSource, /lf-env-hero/);
  assert.doesNotMatch(pageSource, /export function EnvironmentPage/);
  assert.match(pageSource, /className="lf-panel lf-workbench-project-panel"/);
  assert.match(pageSource, /className="lf-panel lf-workbench-config"/);
  assert.match(pageSource, /className="lf-panel lf-address-panel"/);
  assert.match(pageSource, /onBlur=\{\(\) => void saveAddresses\(addressDrafts\)\}/);
  assert.match(pageSource, /aria-label="项目目录"/);
  assert.match(pageSource, /parseDirectoryInput\(projectPathDraft\)/);
  assert.match(pageSource, />选择项目目录<\/button>/);
  const projectButtonStart = pageSource.indexOf('className="lf-btn primary lf-workbench-project-select"');
  const projectButtonEnd = pageSource.indexOf("</button>", projectButtonStart);
  assert.ok(projectButtonStart >= 0);
  const projectButton = pageSource.slice(projectButtonStart, projectButtonEnd);
  assert.match(projectButton, />\s*选择项目目录\s*$/);
  assert.doesNotMatch(projectButton, /<WorkspaceIcon/);
  assert.ok(pageSource.indexOf("lf-workbench-project-input-shell") < pageSource.indexOf("监听主机"));
  assert.ok(pageSource.indexOf("lf-workbench-project-panel") < pageSource.indexOf("lf-address-panel"));
  assert.ok(pageSource.indexOf("lf-address-panel") < pageSource.indexOf("lf-workbench-config"));
  assert.ok(pageSource.indexOf("lf-workbench-config") < pageSource.indexOf("lf-workbench-stats"));
  assert.ok(pageSource.indexOf("lf-workbench-stats") < pageSource.indexOf("lf-workbench-activity-panel"));
  assert.match(appSource, /<WorkbenchPage[\s\S]*?onChooseProjectDirectory=\{chooseProjectDirectory\}/);
  assert.match(appSource, /<WorkbenchPage[\s\S]*?onChange=\{save\}/);
  assert.doesNotMatch(appSource, /EnvironmentPage|route === "environment"/);
});

test("App wires log clearing and JSON response fill actions", async () => {
  const source = await readFile("src/renderer/App.tsx", "utf8");

  assert.match(source, /const \[jsonPrefill, setJsonPrefill\] = useState<string>\(\);/);
  assert.match(source, /const clearLogs = async \(\): Promise<boolean> => \{/);
  assert.match(source, /const result = await window\.forwarder\.clearLogs\(\);/);
  assert.match(source, /setLogs\(\[\]\);/);
  assert.match(source, /return false;/);
  assert.match(source, /return true;/);
  assert.match(source, /const fillJsonPreview = \(text: string\) => \{[\s\S]*?setJsonPrefill\(responseTextToJsonPreview\(text\)\);[\s\S]*?navigate\("json"\);/);
  assert.match(source, /<JsonPreviewPage prefillText=\{jsonPrefill\} onPrefillApplied=\{\(\) => setJsonPrefill\(undefined\)\} \/>/);
  assert.match(source, /<RequestPage config=\{config\} active=\{route === "debug"\} onChange=\{save\} onSendRequest=\{sendRequest\} onFillJson=\{fillJsonPreview\}/);
  assert.match(source, /const \[selectedLog, setSelectedLog\] = useState<LogEntry>\(\);/);
  assert.match(source, /<WorkspaceDock logs=\{logs\} selected=\{selectedLog\} tab=\{dockTab\} onTabChange=\{setDockTab\} onSelectLog=\{setSelectedLog\}/);
});

test("App reports rejected log clearing IPC calls", async () => {
  const source = await readFile("src/renderer/App.tsx", "utf8");
  const clearLogs = source.match(/const clearLogs = async \(\): Promise<boolean> => \{([\s\S]*?)\n  \};/);

  assert.ok(clearLogs);
  assert.match(clearLogs[1], /try\s*\{[\s\S]*?await window\.forwarder\.clearLogs\(\)/);
  assert.match(clearLogs[1], /catch \(cause\)\s*\{[\s\S]*?notifyError\(cause, "日志清空失败"\);[\s\S]*?return false;/);
});

/** 验证请求发出后再 invalidate，旧响应不得写入日志状态。 */
test("versioned log reader ignores results from invalidated requests", async () => {
  const module = await import("../../src/renderer/App") as unknown as {
    createVersionedLogReader?: unknown;
  };
  assert.equal(typeof module.createVersionedLogReader, "function");
  const createVersionedLogReader = module.createVersionedLogReader as (
    readLogs: (revision: number) => Promise<LogUpdate>,
    applyLogs: (update: LogUpdate) => void,
  ) => { read: () => Promise<void>; invalidate: () => void };
  let resolveRead: (update: LogUpdate) => void = () => undefined;
  const applied: LogUpdate[] = [];
  const reader = createVersionedLogReader(() => new Promise((resolve) => { resolveRead = resolve; }), (update) => applied.push(update));

  const pending = reader.read();
  reader.invalidate();
  resolveRead({ revision: 1, entries: [], reset: true });
  await pending;

  assert.deepEqual(applied, []);
});

/** 验证两个重叠读取中，即使旧请求后返回，也只能应用最新请求的结果。 */
test("versioned log reader only applies the newest overlapping request", async () => {
  const module = await import("../../src/renderer/App") as unknown as {
    createVersionedLogReader?: unknown;
  };
  assert.equal(typeof module.createVersionedLogReader, "function");
  const createVersionedLogReader = module.createVersionedLogReader as (
    readLogs: (revision: number) => Promise<LogUpdate>,
    applyLogs: (update: LogUpdate) => void,
  ) => { read: () => Promise<void>; invalidate: () => void };
  let resolveFirst: (update: LogUpdate) => void = () => undefined;
  let resolveSecond: (update: LogUpdate) => void = () => undefined;
  let readCount = 0;
  const applied: LogUpdate[] = [];
  const reader = createVersionedLogReader(() => new Promise((resolve) => {
    if (readCount === 0) resolveFirst = resolve;
    else resolveSecond = resolve;
    readCount += 1;
  }), (update) => applied.push(update));

  const first = reader.read();
  const second = reader.read();
  const newest = { revision: 2, entries: [], reset: false };
  resolveSecond(newest);
  await second;
  resolveFirst({ revision: 1, entries: [], reset: false });
  await first;

  assert.deepEqual(applied, [newest]);
});

/** 验证连续读取使用上一次返回的 revision，invalidate 后归零以触发完整同步。 */
test("log reader requests deltas from the latest applied revision", async () => {
  const module = await import("../../src/renderer/App") as unknown as {
    createVersionedLogReader?: unknown;
  };
  assert.equal(typeof module.createVersionedLogReader, "function");
  const revisions: number[] = [];
  const applied: LogUpdate[] = [];
  const reader = module.createVersionedLogReader!(
    async (revision: number) => {
      revisions.push(revision);
      return { revision: revision + 1, entries: [], reset: false };
    },
    (update: LogUpdate) => applied.push(update),
  ) as { read: () => Promise<void>; invalidate: () => void };

  await reader.read();
  await reader.read();
  reader.invalidate();
  await reader.read();

  assert.deepEqual(revisions, [0, 1, 0]);
  assert.deepEqual(applied.map((update) => update.revision), [1, 2, 1]);
});

/** 验证空增量保持原数组引用、普通增量追加、reset 增量整体替换当前日志。 */
test("log updates append bounded deltas without replacing unchanged state", async () => {
  const module = await import("../../src/renderer/App") as unknown as {
    mergeLogUpdate?: unknown;
  };
  assert.equal(typeof module.mergeLogUpdate, "function");
  const mergeLogUpdate = module.mergeLogUpdate as (current: LogEntry[], update: LogUpdate) => LogEntry[];
  const first: LogEntry = { timestamp: "2026-12-03T00:00:00.000Z", level: "info", message: "first" };
  const second: LogEntry = { timestamp: "2026-12-03T00:00:01.000Z", level: "info", message: "second" };
  const current = [first];

  assert.equal(mergeLogUpdate(current, { revision: 1, entries: [], reset: false }), current);
  assert.deepEqual(mergeLogUpdate(current, { revision: 2, entries: [second], reset: false }), [first, second]);
  assert.deepEqual(mergeLogUpdate(current, { revision: 3, entries: [second], reset: true }), [second]);
});
