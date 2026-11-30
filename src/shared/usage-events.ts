export const USAGE_ROUTES = [
  "workbench",
  "activity",
  "debug",
  "mock",
  "session",
  "kv",
  "files",
  "variables",
  "build",
  "jobs",
  "json",
  "compare",
  "string",
  "appearance",
  "update",
  "advanced",
] as const;

export type UsageRoute = (typeof USAGE_ROUTES)[number];

export const USAGE_FEATURE_EVENTS = [
  "page_view",
  "proxy_start",
  "proxy_stop",
  "proxy_start_all",
  "proxy_stop_all",
  "proxy_instance_create",
  "proxy_instance_duplicate",
  "proxy_instance_rename",
  "proxy_instance_delete",
  "proxy_instance_select",
  "request_send",
  "mock_save",
  "mock_add",
  "mock_delete",
  "mock_toggle",
  "mock_move",
  "mock_test",
  "mock_clear",
  "mock_quick_create",
  "cache_save",
  "cache_add",
  "cache_delete",
  "cache_clear",
  "cache_import",
  "cache_export",
  "build_encrypt",
  "build_decrypt",
  "build_cancel",
  "json_import",
  "json_format",
  "json_copy",
  "json_clear",
  "json_export_image",
  "compare_run",
  "compare_export",
  "string_run",
  "string_copy",
  "string_clear",
  "theme_change",
  "config_export",
  "update_check",
  "update_download",
  "update_install",
  "update_cancel",
  "logs_clear",
  "logs_export",
] as const;

export type UsageFeatureEventName = (typeof USAGE_FEATURE_EVENTS)[number];
export type UsageFeatureResult = "success" | "failure" | "canceled";

export interface UsageFeatureEvent {
  name: UsageFeatureEventName;
  result?: UsageFeatureResult;
  route?: UsageRoute;
}

export const USAGE_APP_LAUNCH_LABEL = "启动应用";

export const USAGE_ROUTE_LABELS: Record<UsageRoute, string> = {
  workbench: "工作台",
  activity: "活动",
  debug: "请求调试",
  mock: "Mock 数据",
  session: "登录缓存",
  kv: "本地缓存",
  files: "文件缓存",
  variables: "原生缓存",
  build: "构建",
  jobs: "任务记录",
  json: "JSON 可视化",
  compare: "响应对比",
  string: "字符串处理",
  appearance: "外观",
  update: "更新",
  advanced: "高级",
};

export const USAGE_PAGE_VIEW_LABELS: Record<UsageRoute, string> = {
  workbench: "访问工作台",
  activity: "访问活动",
  debug: "访问请求调试",
  mock: "访问 Mock 数据",
  session: "访问登录缓存",
  kv: "访问本地缓存",
  files: "访问文件缓存",
  variables: "访问原生缓存",
  build: "访问构建",
  jobs: "访问任务记录",
  json: "访问 JSON 可视化",
  compare: "访问响应对比",
  string: "访问字符串处理",
  appearance: "访问外观",
  update: "访问更新",
  advanced: "访问高级",
};

export const USAGE_EVENT_LABELS: Record<UsageFeatureEventName, string> = {
  page_view: "访问页面",
  proxy_start: "启动代理",
  proxy_stop: "停止代理",
  proxy_start_all: "启动全部代理",
  proxy_stop_all: "停止全部代理",
  proxy_instance_create: "新增代理环境",
  proxy_instance_duplicate: "复制代理环境",
  proxy_instance_rename: "重命名代理环境",
  proxy_instance_delete: "删除代理环境",
  proxy_instance_select: "切换代理环境",
  request_send: "发送请求",
  mock_save: "保存 Mock 规则",
  mock_add: "新增 Mock 规则",
  mock_delete: "删除 Mock 规则",
  mock_toggle: "启用或停用 Mock 规则",
  mock_move: "调整 Mock 规则顺序",
  mock_test: "测试 Mock 规则",
  mock_clear: "清空 Mock 规则",
  mock_quick_create: "快速创建 Mock 规则",
  cache_save: "保存缓存",
  cache_add: "新增缓存",
  cache_delete: "删除缓存",
  cache_clear: "清空缓存",
  cache_import: "导入缓存",
  cache_export: "导出缓存",
  build_encrypt: "执行加密",
  build_decrypt: "执行解密",
  build_cancel: "取消构建",
  json_import: "导入 JSON",
  json_format: "格式化 JSON",
  json_copy: "复制 JSON",
  json_clear: "清空 JSON",
  json_export_image: "导出 JSON 图片",
  compare_run: "执行响应对比",
  compare_export: "导出对比结果",
  string_run: "执行字符串处理",
  string_copy: "复制字符串结果",
  string_clear: "清空字符串",
  theme_change: "切换主题",
  config_export: "导出配置",
  update_check: "检查更新",
  update_download: "下载更新",
  update_install: "安装更新",
  update_cancel: "取消更新",
  logs_clear: "清空活动日志",
  logs_export: "导出活动日志",
};

export const USAGE_RESULT_LABELS: Record<UsageFeatureResult, string> = {
  success: "成功",
  failure: "失败",
  canceled: "已取消",
};

export function getUsageEventLabel(event: UsageFeatureEvent): string {
  if (event.name === "page_view" && event.route !== undefined) return USAGE_PAGE_VIEW_LABELS[event.route];
  return USAGE_EVENT_LABELS[event.name];
}
