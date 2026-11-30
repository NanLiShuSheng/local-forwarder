import assert from "node:assert/strict";
import test from "node:test";
import {
  getUsageEventLabel,
  USAGE_EVENT_LABELS,
  USAGE_FEATURE_EVENTS,
  USAGE_PAGE_VIEW_LABELS,
  USAGE_RESULT_LABELS,
  USAGE_ROUTE_LABELS,
  USAGE_ROUTES,
} from "../../src/shared/usage-events";

const containsChinese = /[\u3400-\u9fff]/;

test("every analytics event and route has a distinct Chinese label", () => {
  for (const event of USAGE_FEATURE_EVENTS) {
    assert.match(USAGE_EVENT_LABELS[event], containsChinese, `event label is not Chinese: ${event}`);
  }
  for (const route of USAGE_ROUTES) {
    assert.match(USAGE_ROUTE_LABELS[route], containsChinese, `route label is not Chinese: ${route}`);
    assert.match(USAGE_PAGE_VIEW_LABELS[route], containsChinese, `page view label is not Chinese: ${route}`);
  }
  assert.equal(new Set(USAGE_FEATURE_EVENTS.map((event) => USAGE_EVENT_LABELS[event])).size, USAGE_FEATURE_EVENTS.length);
  assert.equal(new Set(USAGE_ROUTES.map((route) => USAGE_PAGE_VIEW_LABELS[route])).size, USAGE_ROUTES.length);
});

test("builds readable labels for page and feature events", () => {
  assert.equal(getUsageEventLabel({ name: "page_view", route: "build" }), "访问构建");
  assert.equal(getUsageEventLabel({ name: "mock_save", result: "success" }), "保存 Mock 规则");
  assert.equal(getUsageEventLabel({ name: "mock_copy", result: "success" }), "复制 Mock 数据到环境");
  assert.equal(getUsageEventLabel({ name: "build_encrypt", result: "success" }), "执行加密");
  assert.equal(USAGE_RESULT_LABELS.success, "成功");
  assert.equal(USAGE_RESULT_LABELS.failure, "失败");
  assert.equal(USAGE_RESULT_LABELS.canceled, "已取消");
});
