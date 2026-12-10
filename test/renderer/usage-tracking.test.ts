import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { USAGE_FEATURE_EVENTS, USAGE_ROUTES, type UsageFeatureEvent } from "../../src/shared/usage-events";
import { createUsageTracker } from "../../src/renderer/usage-tracking";
import { workspaceGroups, workspaceRouteMeta } from "../../src/renderer/workspace-navigation";

test("page views are deduplicated and feature outcomes are forwarded", () => {
  const events: UsageFeatureEvent[] = [];
  const tracker = createUsageTracker(() => ({
    trackUsageEvent(event) {
      events.push(event);
      return Promise.resolve(true);
    },
  }));

  tracker.pageView("workbench");
  tracker.pageView("workbench");
  tracker.pageView("mock");
  tracker.track("mock_save", "success");
  tracker.track("request_send", "failure");

  assert.deepEqual(events, [
    { name: "page_view", route: "workbench" },
    { name: "page_view", route: "mock" },
    { name: "mock_save", result: "success" },
    { name: "request_send", result: "failure" },
  ]);
});

test("usage tracking never throws when the bridge is missing, failing, or rejected", async () => {
  const missing = createUsageTracker(() => undefined);
  missing.pageView("workbench");
  missing.track("theme_change", "success");

  const failing = createUsageTracker(() => ({
    trackUsageEvent() {
      throw new Error("bridge unavailable");
    },
  }));
  failing.track("logs_clear", "failure");

  const rejecting = createUsageTracker(() => ({
    trackUsageEvent() {
      return Promise.reject(new Error("offline"));
    },
  }));
  rejecting.pageView("advanced");
  await new Promise((resolve) => setImmediate(resolve));
});

test("route whitelist stays in sync with every workspace page", () => {
  const workspaceRoutes = [
    ...Object.values(workspaceGroups).flatMap((group) => group.items.map((item) => item.route)),
    ...Object.keys(workspaceRouteMeta),
  ];
  assert.deepEqual([...new Set(workspaceRoutes)].sort(), [...USAGE_ROUTES].sort());
});

test("core feature events stay in the analytics whitelist", () => {
  const expected = [
    "page_view",
    "proxy_start", "proxy_stop", "proxy_start_all", "proxy_stop_all",
    "proxy_instance_create", "proxy_instance_duplicate", "proxy_instance_rename", "proxy_instance_delete", "proxy_instance_select",
    "request_send",
    "mock_save", "mock_add", "mock_delete", "mock_toggle", "mock_move", "mock_test", "mock_clear", "mock_quick_create", "mock_copy",
    "cache_save", "cache_add", "cache_delete", "cache_clear", "cache_import", "cache_export",
    "build_encrypt", "build_decrypt", "build_cancel",
    "json_import", "json_format", "json_copy", "json_clear", "json_export_image",
    "compare_run", "compare_export",
    "string_run", "string_copy", "string_clear",
    "theme_change", "config_export",
    "update_check", "update_download", "update_install", "update_cancel",
    "logs_clear", "logs_export",
  ];
  for (const event of expected) assert.ok(USAGE_FEATURE_EVENTS.includes(event as never), `missing event: ${event}`);
});

test("page navigation and core page actions are instrumented", async () => {
  const [app, mockPage, dataPage, buildPage, jsonPage, comparePage, stringPage, localServicePage, workspacePages] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("src/renderer/components/DataBrowserPage.tsx", "utf8"),
    readFile("src/renderer/components/BuildPage.tsx", "utf8"),
    readFile("src/renderer/components/JsonPreviewPage.tsx", "utf8"),
    readFile("src/renderer/components/ResponseComparePage.tsx", "utf8"),
    readFile("src/renderer/components/StringToolPage.tsx", "utf8"),
    readFile("src/renderer/components/LocalServicePage.tsx", "utf8"),
    readFile("src/renderer/components/WorkspacePages.tsx", "utf8"),
  ]);

  assert.match(app, /usageTracker\.pageView\(route\)/);
  assert.match(app, /"proxy_stop" : "proxy_start"/);
  assert.match(app, /usageTracker\.track\(eventName/);
  for (const event of ["proxy_start_all", "proxy_stop_all", "request_send", "update_check", "config_export", "logs_clear"]) {
    assert.match(app, new RegExp(`track\\(\\"${event}\\"`), `App missing ${event}`);
  }
  for (const event of ["mock_save", "mock_add", "mock_delete", "mock_toggle", "mock_move", "mock_test", "mock_clear", "mock_copy"]) {
    assert.match(mockPage, new RegExp(`trackUsage\\(\\"${event}\\"`), `MockPage missing ${event}`);
  }
  for (const event of ["cache_save", "cache_add", "cache_delete", "cache_clear", "cache_import", "cache_export"]) {
    assert.match(dataPage, new RegExp(`trackUsage\\(\\"${event}\\"`), `DataBrowserPage missing ${event}`);
  }
  for (const event of ["build_encrypt", "build_decrypt", "build_cancel"]) {
    assert.match(buildPage, new RegExp(`trackUsage\\(\\"${event}\\"`), `BuildPage missing ${event}`);
  }
  for (const event of ["json_import", "json_format", "json_copy", "json_clear", "json_export_image"]) {
    assert.match(jsonPage, new RegExp(`trackUsage\\(\\"${event}\\"`), `JsonPreviewPage missing ${event}`);
  }
  assert.match(comparePage, /trackUsage\("compare_run"/);
  assert.match(comparePage, /trackUsage\("compare_export"/);
  assert.match(stringPage, /trackUsage\("string_run"/);
  assert.match(stringPage, /trackUsage\("string_copy"/);
  assert.match(stringPage, /trackUsage\("string_clear"/);
  assert.match(localServicePage, /trackUsage\("local_service_save"/);
  assert.match(localServicePage, /trackUsage\("local_service_start"/);
  assert.match(localServicePage, /trackUsage\("local_service_stop"/);
  assert.match(workspacePages, /trackUsage\("logs_export"/);
  assert.match(workspacePages, /trackUsage\("logs_clear"/);
});
