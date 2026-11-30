import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ResponseCompareSide } from "../../src/shared/contracts";
import { CompareResponsePanels, ResponseComparePage } from "../../src/renderer/components/ResponseComparePage";
import { ToastProvider } from "../../src/renderer/components/ToastProvider";

test("renders manually entered send addresses, one shared request editor, and the compare action", () => {
  const markup = renderToStaticMarkup(createElement(ToastProvider, null, createElement(ResponseComparePage, {
    initialParamsText: "Action=49055\nserviceId=esb.demo",
    onCompare: async () => ({ ok: true }),
    onFillJson: () => undefined,
  })));

  assert.match(markup, /多环境响应对比/);
  assert.match(markup, /发送地址 A/);
  assert.match(markup, /发送地址 B/);
  assert.match(markup, /value="123\.103\.83\.82:6064"/);
  assert.match(markup, /value="123\.103\.83\.82:6061"/);
  assert.match(markup, /手动输入两个发送地址/);
  assert.doesNotMatch(markup, /对比环境/);
  assert.doesNotMatch(markup, /至少需要两个代理环境/);
  assert.match(markup, /aria-label="对比请求参数"/);
  assert.match(markup, />开始对比<\/button>/);
  assert.match(markup, /同一份请求参数会并发发送/);
});

test("renders both response bodies even when the data is identical", () => {
  const side: ResponseCompareSide = {
    ok: true,
    target: { address: "http://10.0.0.1:7001", host: "10.0.0.1", port: 7001, transport: "http" },
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: '{"ERRORNO":"0","message":"same"}',
    bodyBytes: 34,
    durationMs: 12,
  };
  const markup = renderToStaticMarkup(createElement(CompareResponsePanels, {
    sideA: side,
    sideB: { ...side, target: { ...side.target, address: "http://10.0.0.2:7002", host: "10.0.0.2", port: 7002 } },
    onFillJson: () => undefined,
  }));

  assert.equal(markup.match(/same/g)?.length, 2);
  assert.match(markup, /A 应答/);
  assert.match(markup, /B 应答/);
  assert.match(markup, /无论两侧数据是否一致/);
});

test("places the complete response panels before the comparison summaries", async () => {
  const source = await readFile("src/renderer/components/ResponseComparePage.tsx", "utf8");
  const responseIndex = source.indexOf("className=\"lf-panel lf-compare-responses-panel\"");
  const summaryIndex = source.indexOf("className=\"lf-compare-summary\"");

  assert.ok(responseIndex > 0);
  assert.ok(summaryIndex > responseIndex);
  assert.doesNotMatch(source, /<details/);
});
