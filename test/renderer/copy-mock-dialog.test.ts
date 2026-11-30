import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProxyInstanceSummary } from "../../src/shared/contracts";
import { CopyMockDialog, formatCopyMockResult } from "../../src/renderer/components/CopyMockDialog";

const stopped = { state: "stopped" as const, requestCount: 0, tcpConnections: 0 };
const running = { state: "running" as const, requestCount: 3, tcpConnections: 0 };
const environments: ProxyInstanceSummary[] = [
  { id: "second", name: "测试环境", selected: false, bindHost: "127.0.0.1", port: 18081, target: "10.0.0.1:7779", loginCacheCount: 0, status: running },
  { id: "third", name: "回归环境", selected: false, bindHost: "127.0.0.1", port: 18082, target: "10.0.0.2:7779", loginCacheCount: 0, status: stopped },
];

test("copy mock dialog renders target environments and merge explanation", () => {
  const markup = renderToStaticMarkup(createElement(CopyMockDialog, {
    sourceName: "本地环境",
    ruleCount: 3,
    instances: environments,
    onClose: () => undefined,
    onCopy: async () => ({ ok: true }),
  }));

  assert.match(markup, /复制 Mock 数据到其他环境/);
  assert.match(markup, /将 本地环境 的 3 条规则复制到目标环境/);
  assert.match(markup, /相同 ID 更新，目标独有规则保留/);
  assert.match(markup, /测试环境/);
  assert.match(markup, /127\.0\.0\.1:18081/);
  assert.match(markup, /运行中/);
  assert.match(markup, /回归环境/);
  assert.match(markup, /已停止/);
  assert.match(markup, /aria-label="复制到 测试环境"/);
  assert.match(markup, />全选<\/button>/);
  assert.match(markup, />复制到 0 个环境<\/button>/);
});

test("copy mock dialog formats partial failures and isolates selection logic", async () => {
  assert.equal(formatCopyMockResult({ ok: false, error: "复制失败" }), "复制失败");
  assert.equal(formatCopyMockResult({
    ok: false,
    copiedInstanceIds: ["second"],
    failedInstances: [{ id: "third", name: "回归环境", error: "磁盘写入失败" }],
  }), "已复制到 1 个环境；回归环境：磁盘写入失败");

  const source = await readFile("src/renderer/components/CopyMockDialog.tsx", "utf8");
  assert.match(source, /setSelectedIds\(allSelected \? \[\] : instances\.map\(\(instance\) => instance\.id\)\)/);
  assert.match(source, /event\.key === "Escape"/);
  assert.match(source, /if \(result\.ok\) \{[\s\S]*?onClose\(true\)/);
});
