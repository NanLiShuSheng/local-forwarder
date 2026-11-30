# Mock 数据复制到其他环境实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 把当前环境的全部 Mock 规则一次复制到一个或多个其他代理环境，并按规则 ID 合并。

**架构：** 共享纯函数负责按 ID 合并规则；主进程管理器负责读取源环境、逐个写入目标环境并返回部分失败结果；专用 IPC 与 Preload 暴露复制能力；Renderer 使用目标环境多选弹窗并复用现有保存与 Toast 流程。

**技术栈：** TypeScript、React、Electron IPC、Node.js test runner、现有 ProxyWorkspace 持久化。

---

## 文件结构

- 修改 `src/shared/mock-rules.ts`：增加无副作用的 Mock 规则合并函数。
- 修改 `src/shared/contracts.ts`：增加复制结果类型、API 方法和 IPC 通道。
- 修改 `src/core/runtime/forwarding-service-manager.ts`：校验实例并复制规则到多个目标。
- 修改 `electron/main.ts`：校验 IPC 参数并调用管理器。
- 修改 `electron/preload.ts`：暴露 `copyMockRules`。
- 修改 `src/shared/usage-events.ts`：增加 `mock_copy` 埋点。
- 创建 `src/renderer/components/CopyMockDialog.tsx`：目标环境多选弹窗与结果文案。
- 修改 `src/renderer/styles.css`：弹窗和目标列表样式。
- 修改 `src/renderer/components/MockPage.tsx`：按钮、保存后复制、Toast 与埋点。
- 修改 `src/renderer/App.tsx`：传入环境列表、当前环境 ID 和复制回调。
- 修改 `test/shared/mock-rules.test.ts`、`test/core/runtime/forwarding-service-manager.test.ts`、`test/electron/ipc-contract.test.ts`、`test/electron/preload-contract.test.ts`、`test/electron/proxy-instance-ipc.test.ts`、`test/shared/usage-events.test.ts`、`test/renderer/usage-tracking.test.ts`、`test/renderer/mock-page.test.ts`，创建 `test/renderer/copy-mock-dialog.test.ts`。

---

### 任务 1：共享规则合并函数

**文件：**
- 修改：`src/shared/mock-rules.ts`
- 测试：`test/shared/mock-rules.test.ts`

- [ ] **步骤 1：编写失败的测试**

在 `test/shared/mock-rules.test.ts` 的现有 Mock 规则导入中加入 `mergeMockRulesForEnvironment`：

```ts
import { MAX_MOCK_REQUEST_PARAMS_BYTES, canCreateMockRuleFromLogEntry, compactMockRequestParams, createMockRuleDraftFromLogEntry, createMockRuleFromLogEntry, formatMockRequestParams, getMockRuleHeaders, hydrateMockRuleReqxmlInputs, mergeMockRulesForEnvironment, mockRuleMatches, normalizeMockRequestParams, reqxmlMatchFromRequestParams, syncMockRuleReqxmlMatch } from "../../src/shared/mock-rules";
```

在 reqxml 同步测试之后增加：

```ts
test("merges source mock rules by id and preserves target-only rules", () => {
  const source = [
    rule({ id: "A", body: "source-a", headers: { "x-source": "a" } }),
    rule({ id: "B", body: "source-b" }),
    rule({ id: "C", body: "source-c" }),
  ];
  const target = [
    rule({ id: "B", body: "target-b", enabled: false }),
    rule({ id: "X", body: "target-x" }),
  ];

  const merged = mergeMockRulesForEnvironment(source, target);

  assert.deepEqual(merged.map((entry) => entry.id), ["A", "B", "C", "X"]);
  assert.equal(merged[1]?.body, "source-b");
  assert.equal(merged[1]?.enabled, true);
  assert.equal(merged[3]?.body, "target-x");
  assert.notEqual(merged[0], source[0]);
  assert.notEqual(merged[0]?.headers, source[0]?.headers);
  assert.notEqual(merged[3], target[1]);

  merged[0]!.headers["x-source"] = "changed";
  merged[3]!.body = "changed";
  assert.equal(source[0]?.headers["x-source"], "a");
  assert.equal(target[1]?.body, "target-x");
});

test("merges empty rule sets without sharing arrays or objects", () => {
  const targetOnly = [rule({ id: "target" })];
  const sourceOnly = [rule({ id: "source" })];
  const copiedTarget = mergeMockRulesForEnvironment([], targetOnly);
  const copiedSource = mergeMockRulesForEnvironment(sourceOnly, []);

  assert.deepEqual(copiedTarget, targetOnly);
  assert.notEqual(copiedTarget, targetOnly);
  assert.notEqual(copiedTarget[0], targetOnly[0]);
  assert.deepEqual(copiedSource, sourceOnly);
  assert.notEqual(copiedSource, sourceOnly);
  assert.notEqual(copiedSource[0], sourceOnly[0]);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --import tsx --test test/shared/mock-rules.test.ts`

预期：FAIL，提示 `mergeMockRulesForEnvironment` 未导出。

- [ ] **步骤 3：实现最少代码**

在 `src/shared/mock-rules.ts` 的 `syncMockRuleReqxmlMatch` 之后增加：

```ts
function cloneMockRule(rule: MockRule): MockRule {
  return { ...rule, headers: { ...rule.headers } };
}

export function mergeMockRulesForEnvironment(
  sourceRules: readonly MockRule[],
  targetRules: readonly MockRule[],
): MockRule[] {
  const source = sourceRules.map(cloneMockRule);
  const sourceIds = new Set(source.map((rule) => rule.id));
  const targetOnly = targetRules.filter((rule) => !sourceIds.has(rule.id)).map(cloneMockRule);
  return [...source, ...targetOnly];
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --import tsx --test test/shared/mock-rules.test.ts`

预期：PASS，全部共享 Mock 规则测试通过。

- [ ] **步骤 5：Commit**

```bash
git add src/shared/mock-rules.ts test/shared/mock-rules.test.ts
git commit -m "feat: merge mock rules by id for environment copy"
```

---

### 任务 2：共享类型和管理器复制能力

**文件：**
- 修改：`src/shared/contracts.ts`
- 修改：`src/core/runtime/forwarding-service-manager.ts`
- 测试：`test/core/runtime/forwarding-service-manager.test.ts`

- [ ] **步骤 1：编写失败的测试**

在 `test/core/runtime/forwarding-service-manager.test.ts` 导入中加入 `MockRule`：

```ts
import type { AppConfig, LogEntry, MockRule, ProxyWorkspace, RuntimeStatus } from "../../../src/shared/contracts";
```

在 `workspaceWithTwoInstances` 后增加规则工厂：

```ts
function mockRule(id: string, body: string): MockRule {
  return {
    id,
    name: `Mock ${id}`,
    enabled: true,
    method: "POST",
    match: `/api/${id}`,
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json" },
    body,
  };
}
```

增加测试：

```ts
test("copies all mock rules to multiple environments and merges by id", async () => {
  const workspace = workspaceWithTwoInstances();
  const third = createDefaultConfig();
  third.server.port = 18082;
  workspace.instances.push({ id: "third", name: "测试代理", config: third, loginCache: {} });
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a"), mockRule("B", "source-b")];
  workspace.instances[1]!.config.mockRules = [mockRule("B", "target-b"), mockRule("X", "target-x")];
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async (next) => { savedWorkspace = next; } },
    serviceFactory: fakeFactory(),
  });

  const result = await manager.copyMockRules("first", ["second", "third"]);

  assert.equal(result.ok, true);
  assert.equal(result.copiedRuleCount, 2);
  assert.deepEqual(result.copiedInstanceIds, ["second", "third"]);
  assert.deepEqual(result.failedInstances, []);
  assert.deepEqual(manager.getConfig("second").mockRules?.map((entry) => entry.id), ["A", "B", "X"]);
  assert.equal(manager.getConfig("second").mockRules?.[1]?.body, "source-b");
  assert.deepEqual(manager.getConfig("third").mockRules?.map((entry) => entry.id), ["A", "B"]);
  assert.deepEqual(manager.getConfig("first").mockRules?.map((entry) => entry.id), ["A", "B"]);
  assert.deepEqual(savedWorkspace?.instances.find((entry) => entry.id === "second")?.config.mockRules?.map((entry) => entry.id), ["A", "B", "X"]);
});

test("copies mock rules into a running target without stopping it", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a")];
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });
  await manager.start("second");

  const result = await manager.copyMockRules("first", ["second"]);

  assert.equal(result.ok, true);
  assert.equal(manager.status("second").state, "running");
  assert.equal(manager.getConfig("second").mockRules?.[0]?.body, "source-a");
});

test("rejects invalid mock copy targets before writing", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a")];
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await assert.rejects(() => manager.copyMockRules("first", []), /请选择目标环境/);
  await assert.rejects(() => manager.copyMockRules("first", ["first"]), /源环境不能作为目标环境/);
  await assert.rejects(() => manager.copyMockRules("first", ["second", "second"]), /目标环境不能重复/);
  await assert.rejects(() => manager.copyMockRules("missing", ["second"]), /代理实例不存在/);
  await assert.rejects(() => manager.copyMockRules("first", ["missing"]), /代理实例不存在/);

  workspace.instances[0]!.config.mockRules = [];
  const emptyManager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });
  await assert.rejects(() => emptyManager.copyMockRules("first", ["second"]), /没有可复制的 Mock 规则/);
});

test("reports failed and unprocessed target environments", async () => {
  const workspace = workspaceWithTwoInstances();
  const third = createDefaultConfig();
  third.server.port = 18082;
  workspace.instances.push({ id: "third", name: "测试代理", config: third, loginCache: {} });
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a")];
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async () => undefined },
    serviceFactory: (config, persistence) => {
      const service = fakeFactory()(config, persistence);
      return config.server.port === 18081
        ? { ...service, saveConfig: async () => { throw new Error("磁盘写入失败"); } }
        : service;
    },
  });

  const result = await manager.copyMockRules("first", ["second", "third"]);

  assert.equal(result.ok, false);
  assert.deepEqual(result.copiedInstanceIds, []);
  assert.deepEqual(result.failedInstances?.map((entry) => [entry.id, entry.error]), [
    ["second", "磁盘写入失败"],
    ["third", "未执行"],
  ]);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --import tsx --test test/core/runtime/forwarding-service-manager.test.ts`

预期：FAIL，提示 `manager.copyMockRules` 不存在，或共享类型不存在。

- [ ] **步骤 3：增加共享类型和通道**

在 `src/shared/contracts.ts` 的 `ProxyInstanceSummary` 前增加：

```ts
export interface CopyMockRulesFailure {
  id: string;
  name: string;
  error: string;
}

export interface CopyMockRulesResult extends OperationResult {
  copiedRuleCount?: number;
  copiedInstanceIds?: string[];
  failedInstances?: CopyMockRulesFailure[];
}
```

在 `ForwarderApi` 的 `testMock` 后增加：

```ts
  copyMockRules(sourceInstanceId: string, targetInstanceIds: string[]): Promise<CopyMockRulesResult>;
```

在 `IPC_CHANNELS.testMock` 后增加：

```ts
  copyMockRules: "mock:copy",
```

- [ ] **步骤 4：实现管理器方法**

在 `src/core/runtime/forwarding-service-manager.ts` 的类型导入中加入 `CopyMockRulesResult`，并在 Mock 规则工具中导入合并函数：

```ts
import type { AppConfig, CopyMockRulesResult, LogEntry, ProxyInstance, ProxyInstanceSummary, ProxyWorkspace, RuntimeStatus } from "../../shared/contracts";
import { mergeMockRulesForEnvironment } from "../../shared/mock-rules";
```

在 `saveConfig` 后增加：

```ts
  public async copyMockRules(sourceInstanceId: string, targetInstanceIds: string[]): Promise<CopyMockRulesResult> {
    this.requireInstance(sourceInstanceId);
    if (targetInstanceIds.length === 0) throw new Error("请选择目标环境");
    if (targetInstanceIds.length > this.workspace.instances.length) throw new Error("目标环境数量无效");
    if (new Set(targetInstanceIds).size !== targetInstanceIds.length) throw new Error("目标环境不能重复");
    if (targetInstanceIds.includes(sourceInstanceId)) throw new Error("源环境不能作为目标环境");
    for (const id of targetInstanceIds) this.requireInstance(id);

    const sourceRules = clone(this.requireService(sourceInstanceId).getConfig().mockRules ?? []);
    if (sourceRules.length === 0) throw new Error("当前环境没有可复制的 Mock 规则");

    const copiedInstanceIds: string[] = [];
    const failedInstances: NonNullable<CopyMockRulesResult["failedInstances"]> = [];
    for (const [index, targetId] of targetInstanceIds.entries()) {
      const target = this.requireInstance(targetId);
      if (failedInstances.length > 0) {
        failedInstances.push({ id: targetId, name: target.name, error: "未执行" });
        continue;
      }
      try {
        const service = this.requireService(targetId);
        const targetConfig = service.getConfig();
        const mockRules = mergeMockRulesForEnvironment(sourceRules, targetConfig.mockRules ?? []);
        await service.saveConfig({ ...targetConfig, mockRules });
        copiedInstanceIds.push(targetId);
      } catch (error) {
        failedInstances.push({
          id: targetId,
          name: target.name,
          error: error instanceof Error ? error.message : `第 ${index + 1} 个目标环境保存失败`,
        });
      }
    }

    return {
      ok: failedInstances.length === 0,
      copiedRuleCount: sourceRules.length,
      copiedInstanceIds,
      failedInstances,
    };
  }
```

- [ ] **步骤 5：运行测试验证通过**

运行：`node --import tsx --test test/core/runtime/forwarding-service-manager.test.ts test/shared/mock-rules.test.ts`

预期：PASS。

- [ ] **步骤 6：Commit**

```bash
git add src/shared/contracts.ts src/core/runtime/forwarding-service-manager.ts test/core/runtime/forwarding-service-manager.test.ts
git commit -m "feat: copy mock rules between proxy instances"
```

---

### 任务 3：IPC 与 Preload 接线

**文件：**
- 修改：`electron/main.ts`
- 修改：`electron/preload.ts`
- 测试：`test/electron/ipc-contract.test.ts`
- 测试：`test/electron/preload-contract.test.ts`
- 测试：`test/electron/proxy-instance-ipc.test.ts`

- [ ] **步骤 1：编写失败的契约测试**

在 `test/electron/ipc-contract.test.ts` 的期望对象中，于 `testMock: "mock:test",` 后增加：

```ts
    copyMockRules: "mock:copy",
```

在 `test/electron/preload-contract.test.ts` 中增加：

```ts
  assert.match(preload, /copyMockRules: \(sourceInstanceId, targetInstanceIds\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.copyMockRules, sourceInstanceId, targetInstanceIds\)/);
```

在 `test/electron/proxy-instance-ipc.test.ts` 的主进程测试中增加：

```ts
  assert.match(source, /IPC_CHANNELS\.copyMockRules/);
  assert.match(source, /manager\.copyMockRules\(sourceInstanceId, targetInstanceIds\)/);
```

- [ ] **步骤 2：运行测试验证失败**

运行：`npm test`

预期：FAIL，缺少 `copyMockRules` 通道或 Preload 方法。

- [ ] **步骤 3：实现主进程 IPC**

在 `electron/main.ts` 的本地 `IPC_CHANNELS` 对象中 `testMock` 后增加：

```ts
  copyMockRules: "mock:copy",
```

在 `IPC_CHANNELS.testMock` 注册之后增加：

```ts
  registerIpcHandler(policy, IPC_CHANNELS.copyMockRules, async (_event, sourceInstanceId, targetInstanceIds) => {
    if (typeof sourceInstanceId !== "string" || sourceInstanceId.length === 0) return { ok: false, error: "源环境参数无效" };
    if (!Array.isArray(targetInstanceIds) || targetInstanceIds.length === 0) return { ok: false, error: "请选择目标环境" };
    const targetIds = targetInstanceIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (targetIds.length !== targetInstanceIds.length) return { ok: false, error: "目标环境参数无效" };
    if (new Set(targetIds).size !== targetIds.length) return { ok: false, error: "目标环境不能重复" };
    if (targetIds.length > manager.list().length) return { ok: false, error: "目标环境数量无效" };
    try {
      return await manager.copyMockRules(sourceInstanceId, targetIds);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "复制 Mock 数据失败" };
    }
  });
```

- [ ] **步骤 4：实现 Preload**

在 `electron/preload.ts` 的本地 `IPC_CHANNELS` 对象中 `testMock` 后增加：

```ts
  copyMockRules: "mock:copy",
```

在 API 对象的 `testMock` 后增加：

```ts
  copyMockRules: (sourceInstanceId: string, targetInstanceIds: string[]) => ipcRenderer.invoke(IPC_CHANNELS.copyMockRules, sourceInstanceId, targetInstanceIds),
```

- [ ] **步骤 5：运行完整测试验证通过**

运行：`npm test`

预期：PASS，IPC 和 Preload 契约通过。

- [ ] **步骤 6：Commit**

```bash
git add electron/main.ts electron/preload.ts test/electron/ipc-contract.test.ts test/electron/preload-contract.test.ts test/electron/proxy-instance-ipc.test.ts
git commit -m "feat: expose mock copy over IPC"
```

---

### 任务 4：使用埋点

**文件：**
- 修改：`src/shared/usage-events.ts`
- 测试：`test/shared/usage-events.test.ts`
- 测试：`test/renderer/usage-tracking.test.ts`

- [ ] **步骤 1：编写失败的测试**

在 `test/renderer/usage-tracking.test.ts` 的 `expected` Mock 事件行中加入 `mock_copy`：

```ts
    "mock_save", "mock_add", "mock_delete", "mock_toggle", "mock_move", "mock_test", "mock_clear", "mock_quick_create", "mock_copy",
```

在 `test/shared/usage-events.test.ts` 的 Mock 标签测试中增加：

```ts
  assert.equal(getUsageEventLabel({ name: "mock_copy", result: "success" }), "复制 Mock 数据到环境");
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --import tsx --test test/shared/usage-events.test.ts test/renderer/usage-tracking.test.ts`

预期：FAIL，`mock_copy` 不在白名单或标签映射中。

- [ ] **步骤 3：增加事件与中文标签**

在 `src/shared/usage-events.ts` 的 Mock 事件列表中加入：

```ts
  "mock_copy",
```

在 `USAGE_EVENT_LABELS` 中加入：

```ts
  mock_copy: "复制 Mock 数据到环境",
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --import tsx --test test/shared/usage-events.test.ts test/renderer/usage-tracking.test.ts`

预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/shared/usage-events.ts test/shared/usage-events.test.ts test/renderer/usage-tracking.test.ts
git commit -m "feat: track mock copy usage"
```

---

### 任务 5：复制目标环境弹窗

**文件：**
- 创建：`src/renderer/components/CopyMockDialog.tsx`
- 修改：`src/renderer/styles.css`
- 测试：`test/renderer/copy-mock-dialog.test.ts`

- [ ] **步骤 1：编写失败的测试**

创建 `test/renderer/copy-mock-dialog.test.ts`：

```ts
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
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --import tsx --test test/renderer/copy-mock-dialog.test.ts`

预期：FAIL，`CopyMockDialog.tsx` 不存在。

- [ ] **步骤 3：实现弹窗组件**

创建 `src/renderer/components/CopyMockDialog.tsx`：

```tsx
import { useEffect, useMemo, useState } from "react";
import type { CopyMockRulesResult, ProxyInstanceSummary, RuntimeState } from "../../shared/contracts";
import { WorkspaceIcon } from "./WorkspaceChrome";

export interface CopyMockDialogProps {
  sourceName: string;
  ruleCount: number;
  instances: readonly ProxyInstanceSummary[];
  onClose: (copied?: boolean) => void;
  onCopy: (targetInstanceIds: string[]) => Promise<CopyMockRulesResult>;
}

const stateLabels: Record<RuntimeState, string> = {
  stopped: "已停止",
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  error: "异常",
};

export function formatCopyMockResult(result: CopyMockRulesResult): string {
  const copied = result.copiedInstanceIds?.length ?? 0;
  const failures = result.failedInstances ?? [];
  if (failures.length === 0) return result.error ?? "复制失败，请稍后重试。";
  const details = failures.map((failure) => `${failure.name}：${failure.error}`).join("；");
  return copied > 0 ? `已复制到 ${copied} 个环境；${details}` : `复制失败：${details}`;
}

export function CopyMockDialog({ sourceName, ruleCount, instances, onClose, onCopy }: CopyMockDialogProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allSelected = instances.length > 0 && instances.every((instance) => selectedSet.has(instance.id));

  useEffect(() => {
    setSelectedIds((current) => current.filter((id) => instances.some((instance) => instance.id === id)));
  }, [instances]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose]);

  const toggleInstance = (id: string) => {
    setSelectedIds((current) => current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]);
  };

  const toggleAll = () => setSelectedIds(allSelected ? [] : instances.map((instance) => instance.id));

  const copy = async () => {
    if (busy || selectedIds.length === 0) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await onCopy(selectedIds);
      if (result.ok) {
        onClose(true);
        return;
      }
      setError(formatCopyMockResult(result));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "复制失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  };

  return <div className="lf-quick-mock-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(false); }}>
    <section className="lf-quick-mock-dialog lf-copy-mock-dialog" role="dialog" aria-modal="true" aria-labelledby="copy-mock-title" aria-describedby="copy-mock-description" aria-busy={busy}>
      <header className="lf-quick-mock-head">
        <span className="lf-quick-mock-icon"><WorkspaceIcon name="mock" /></span>
        <div className="lf-quick-mock-heading">
          <p>Runtime · Copy Mock</p>
          <h2 id="copy-mock-title">复制 Mock 数据到其他环境</h2>
          <p id="copy-mock-description">将 {sourceName} 的 {ruleCount} 条规则复制到目标环境；相同 ID 更新，目标独有规则保留。</p>
        </div>
        <button className="lf-quick-mock-close" type="button" aria-label="关闭复制 Mock" disabled={busy} onClick={() => onClose(false)}>×</button>
      </header>

      <div className="lf-quick-mock-content lf-copy-mock-content">
        <div className="lf-copy-mock-toolbar"><span>选择目标环境</span><button className="lf-text-button" type="button" disabled={busy || instances.length === 0} onClick={toggleAll}>{allSelected ? "取消全选" : "全选"}</button></div>
        <div className="lf-copy-mock-list">
          {instances.length === 0 ? <p className="lf-copy-mock-empty">没有其他环境。请先新增一个代理环境。</p> : instances.map((instance) => <label className={`lf-copy-mock-option${selectedSet.has(instance.id) ? " selected" : ""}`} key={instance.id}>
            <input type="checkbox" checked={selectedSet.has(instance.id)} disabled={busy} aria-label={`复制到 ${instance.name}`} onChange={() => toggleInstance(instance.id)} />
            <span className="lf-copy-mock-copy"><strong>{instance.name}</strong><code>{instance.bindHost}:{instance.port}</code></span>
            <span className={`lf-copy-mock-status ${instance.status.state}`}>{stateLabels[instance.status.state]}</span>
          </label>)}
        </div>
        {error !== undefined && <p className="lf-quick-mock-error" role="alert">{error}</p>}
      </div>

      <footer className="lf-quick-mock-foot">
        <span>已选择 {selectedIds.length} 个环境；复制不会修改当前环境。</span>
        <div className="lf-quick-mock-actions">
          <button className="lf-btn" type="button" disabled={busy} onClick={() => onClose(false)}>取消</button>
          <button className="lf-btn primary" type="button" disabled={busy || selectedIds.length === 0} onClick={() => void copy()}>{busy ? "复制中…" : `复制到 ${selectedIds.length} 个环境`}</button>
        </div>
      </footer>
    </section>
  </div>;
}
```

- [ ] **步骤 4：增加样式**

在 `src/renderer/styles.css` 的 Quick Mock dialog 样式之后增加：

```css
.lf-copy-mock-dialog { width: min(640px, 100%); }
.lf-copy-mock-content { display: grid; gap: 10px; }
.lf-copy-mock-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; color: var(--text-subtle); font-size: 11.5px; }
.lf-copy-mock-list { max-height: min(420px, 50vh); overflow-y: auto; display: grid; gap: 7px; }
.lf-copy-mock-option { min-height: 54px; display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; gap: 10px; align-items: center; border: 1px solid var(--border-subtle); border-radius: 9px; padding: 9px 11px; background: var(--lf-panel-2); cursor: pointer; }
.lf-copy-mock-option:hover { border-color: var(--lf-accent-line); background: var(--accent-soft); }
.lf-copy-mock-option.selected { border-color: var(--accent); background: var(--accent-soft); }
.lf-copy-mock-option input { width: 15px; height: 15px; margin: 0; }
.lf-copy-mock-copy { min-width: 0; display: grid; gap: 4px; }
.lf-copy-mock-copy strong { overflow: hidden; color: var(--text-primary); font-size: 12.5px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.lf-copy-mock-copy code { overflow: hidden; color: var(--text-subtle); font: 11px var(--lf-mono); text-overflow: ellipsis; white-space: nowrap; }
.lf-copy-mock-status { border-radius: 999px; padding: 3px 7px; color: var(--text-subtle); background: var(--panel-background); font-size: 10.5px; }
.lf-copy-mock-status.running { color: var(--accent-hover); background: var(--accent-soft); }
.lf-copy-mock-status.starting,
.lf-copy-mock-status.stopping { color: var(--warning); background: var(--lf-warning-soft); }
.lf-copy-mock-status.error { color: var(--danger); background: var(--lf-danger-soft); }
.lf-copy-mock-empty { margin: 0; border: 1px dashed var(--border-default); border-radius: 9px; padding: 28px 16px; color: var(--text-subtle); text-align: center; font-size: 11.5px; }
```

- [ ] **步骤 5：运行测试验证通过**

运行：`node --import tsx --test test/renderer/copy-mock-dialog.test.ts`

预期：PASS。

- [ ] **步骤 6：Commit**

```bash
git add src/renderer/components/CopyMockDialog.tsx src/renderer/styles.css test/renderer/copy-mock-dialog.test.ts
git commit -m "feat: add copy mock environment dialog"
```

---

### 任务 6：Mock 页面和 App 接入

**文件：**
- 修改：`src/renderer/components/MockPage.tsx`
- 修改：`src/renderer/App.tsx`
- 测试：`test/renderer/mock-page.test.ts`
- 测试：`test/renderer/usage-tracking.test.ts`

- [ ] **步骤 1：编写失败的测试**

在 `test/renderer/mock-page.test.ts` 的导入中加入 `CopyMockRulesResult` 和 `ProxyInstanceSummary`：

```ts
import type { CopyMockRulesResult, LogEntry, MockRule, ProxyInstanceSummary } from "../../src/shared/contracts";
```

把 `renderMockPage` 改为接收目标环境并传入新属性：

```ts
const environment = (id: string, name: string, port: number): ProxyInstanceSummary => ({
  id,
  name,
  selected: false,
  bindHost: "127.0.0.1",
  port,
  target: "10.0.0.1:7779",
  loginCacheCount: 0,
  status: stopped,
});

function renderMockPage(mockRules: MockRule[] = [], logs: LogEntry[] = [], targets: ProxyInstanceSummary[] = [environment("second", "测试环境", 18081)]): string {
  return renderToStaticMarkup(createElement(ToastProvider, null, createElement(MockPage, {
    config: { ...createDefaultConfig(), mockRules },
    status: stopped,
    instanceId: "first",
    instanceName: "本地环境",
    instances: [environment("first", "本地环境", 18080), ...targets],
    logs,
    onSaveConfig: async () => true,
    onCopyMockRules: async (): Promise<CopyMockRulesResult> => ({ ok: true, copiedRuleCount: mockRules.length, copiedInstanceIds: ["second"] }),
    onTestMock: async () => ({ ok: true }),
    onFillJson: () => undefined,
    onNavigate: () => undefined,
    onFocusLog: () => undefined,
  })));
}
```

在现有空状态测试中增加按钮断言：

```ts
  assert.match(empty, />复制到环境<\/button>/);
  assert.match(empty, /title="当前没有可复制的 Mock 规则"[\s\S]*?>复制到环境<\/button>/);
  assert.match(populated, />复制到环境<\/button>/);
  assert.doesNotMatch(populated, /disabled=""[^>]*>复制到环境/);
```

增加集成契约测试：

```ts
test("mock page saves dirty rules before copying and exposes the environment dialog", async () => {
  const [appSource, mockSource, usageSource] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("test/renderer/usage-tracking.test.ts", "utf8"),
  ]);

  assert.match(appSource, /instanceId=\{selectedInstance\?\.id \?\? ""\}/);
  assert.match(appSource, /instances=\{instances\}/);
  assert.match(appSource, /onCopyMockRules=\{\(sourceInstanceId, targetInstanceIds\) => window\.forwarder\.copyMockRules\(sourceInstanceId, targetInstanceIds\)\}/);
  assert.match(mockSource, /const copyRulesToEnvironments = async \(targetIds: string\[\]\): Promise<CopyMockRulesResult>/);
  assert.match(mockSource, /if \(dirtyRef\.current && !await saveDraft\(\)\)/);
  assert.match(mockSource, /onCopyMockRules\(instanceId, targetIds\)/);
  assert.match(mockSource, /trackUsage\("mock_copy", "success"\)/);
  assert.match(mockSource, /trackUsage\("mock_copy", "failure"\)/);
  assert.match(mockSource, /trackUsage\("mock_copy", "canceled"\)/);
  assert.match(mockSource, /<CopyMockDialog/);
  assert.match(usageSource, /"mock_copy"/);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --import tsx --test test/renderer/mock-page.test.ts test/renderer/usage-tracking.test.ts`

预期：FAIL，缺少新属性、按钮或复制流程。

- [ ] **步骤 3：接入 MockPage**

在 `src/renderer/components/MockPage.tsx` 的导入中加入：

```ts
import type { AppConfig, CopyMockRulesResult, LogEntry, MockRule, MockRuleMethod, MockTestRequest, MockTestResponse, ProxyInstanceSummary, RuntimeStatus } from "../../shared/contracts";
import { CopyMockDialog } from "./CopyMockDialog";
```

扩展 `MockPageProps`：

```ts
  instanceId: string;
  instances: ProxyInstanceSummary[];
  onCopyMockRules: (sourceInstanceId: string, targetInstanceIds: string[]) => Promise<CopyMockRulesResult>;
```

扩展函数参数：

```ts
export function MockPage({ config, status, instanceId, instanceName, instances, logs, focusRuleId, onFocusHandled, onSaveConfig, onCopyMockRules, onTestMock, onFillJson, onNavigate, onFocusLog }: MockPageProps) {
```

在组件状态中加入：

```ts
  const [copyDialogOpen, setCopyDialogOpen] = useState(false);
  const otherInstances = useMemo(() => instances.filter((instance) => instance.id !== instanceId), [instanceId, instances]);
```

在 `saveDraft` 之后增加：

```ts
  const copyRulesToEnvironments = async (targetIds: string[]): Promise<CopyMockRulesResult> => {
    if (dirtyRef.current && !await saveDraft()) {
      trackUsage("mock_copy", "failure");
      return { ok: false, error: "当前环境 Mock 规则保存失败，未执行复制。" };
    }
    try {
      const result = await onCopyMockRules(instanceId, targetIds);
      if (result.ok) {
        trackUsage("mock_copy", "success");
        notify({ kind: "success", message: `已复制 ${result.copiedRuleCount ?? rules.length} 条规则到 ${result.copiedInstanceIds?.length ?? targetIds.length} 个环境` });
      } else {
        trackUsage("mock_copy", "failure");
      }
      return result;
    } catch (error) {
      trackUsage("mock_copy", "failure");
      return { ok: false, error: error instanceof Error ? error.message : "复制 Mock 数据失败" };
    }
  };

  const closeCopyDialog = (copied = false) => {
    if (!copied) trackUsage("mock_copy", "canceled");
    setCopyDialogOpen(false);
  };
```

在 `WorkspacePageHeader` 的 actions 中，把“新增 Mock”前插入复制按钮，并把整个 actions 替换为：

```tsx
      actions={<><button className="lf-btn" type="button" disabled={rules.length === 0 || otherInstances.length === 0 || saving} title={rules.length === 0 ? "当前没有可复制的 Mock 规则" : otherInstances.length === 0 ? "至少需要一个其他环境" : undefined} onClick={() => setCopyDialogOpen(true)}>复制到环境</button><button className="lf-btn danger" type="button" disabled={rules.length === 0 || saving} onClick={() => void clearMockRules()}>清空 Mock 数据</button><button className="lf-btn primary" type="button" onClick={() => void addMockRule()}><WorkspaceIcon name="mock" className="lf-icon lf-icon-sm" />新增 Mock</button></>}
```

在页面根 `return` 的末尾、最后一个 `</section>` 前增加：

```tsx
    {copyDialogOpen && <CopyMockDialog sourceName={instanceName} ruleCount={rules.length} instances={otherInstances} onClose={closeCopyDialog} onCopy={copyRulesToEnvironments} />}
```

- [ ] **步骤 4：接入 App**

在 `src/renderer/App.tsx` 的 MockPage 属性中加入：

```tsx
            <MockPage key={selectedInstance?.id ?? "default"} config={config} status={selectedInstance?.status ?? status} instanceId={selectedInstance?.id ?? ""} instanceName={selectedInstance?.name ?? "当前环境"} instances={instances} logs={logs} focusRuleId={mockFocusRuleId} onFocusHandled={clearMockFocusRule} onSaveConfig={save} onCopyMockRules={(sourceInstanceId, targetInstanceIds) => window.forwarder.copyMockRules(sourceInstanceId, targetInstanceIds)} onTestMock={(request) => window.forwarder.testMock(request)} onFillJson={fillJsonPreview} onNavigate={navigate} onFocusLog={focusActivityLog} />
```

- [ ] **步骤 5：更新埋点集成测试**

在 `test/renderer/usage-tracking.test.ts` 的 MockPage 事件数组中增加：

```ts
  for (const event of ["mock_save", "mock_add", "mock_delete", "mock_toggle", "mock_move", "mock_test", "mock_clear", "mock_copy"]) {
    assert.match(mockPage, new RegExp(`trackUsage\\(\\"${event}\\"`), `MockPage missing ${event}`);
  }
```

- [ ] **步骤 6：运行目标测试**

运行：`node --import tsx --test test/renderer/mock-page.test.ts test/renderer/copy-mock-dialog.test.ts test/renderer/usage-tracking.test.ts`

预期：PASS。

- [ ] **步骤 7：运行完整测试**

运行：`npm test`

预期：PASS，现有 718 项测试加新增测试全部通过。

- [ ] **步骤 8：Commit**

```bash
git add src/renderer/components/MockPage.tsx src/renderer/App.tsx test/renderer/mock-page.test.ts test/renderer/usage-tracking.test.ts
git commit -m "feat: copy mock data to selected environments"
```

---

## 自检记录

- 规格覆盖：共享合并、专用 IPC、多目标、运行中热更新、未保存先保存、部分失败、埋点、按钮禁用、弹窗和测试均有对应任务。
- 类型一致性：统一使用 `CopyMockRulesResult`、`CopyMockRulesFailure`、`copyMockRules(sourceInstanceId, targetInstanceIds)` 和 `mock_copy`。
- 范围检查：只修改 Mock 规则，不触碰其他环境配置，不实现单条复制、导出或持续同步。
