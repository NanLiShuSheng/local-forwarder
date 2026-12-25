/**
 * 代理应用日期选择器回归测试。
 * 覆盖文本输入与日历入口、月历网格计算、主题样式适配以及长期有效入口的静态契约。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ProxyDatePicker,
  buildCalendarGrid,
  shiftCalendarMonth,
} from "../../src/renderer/components/ProxyDatePicker";

/**
 * 验证日期选择器在不打开弹层时也提供可编辑输入框和日历入口，且不依赖浏览器原生日期控件。
 */
test("renders a proxy-styled date input and calendar trigger without native date controls", () => {
  const markup = renderToStaticMarkup(createElement(ProxyDatePicker, {
    ariaLabel: "有效期止",
    value: "20300615",
    onChange: () => undefined,
    allowLongTerm: true,
    suggestedValue: "20300615",
  }));

  assert.match(markup, /class="lf-date-picker"/);
  assert.match(markup, /<input[^>]*type="text"/);
  assert.match(markup, /aria-label="有效期止"/);
  assert.match(markup, /placeholder="YYYYMMDD 或 长期"/);
  assert.match(markup, /aria-haspopup="dialog"/);
  assert.match(markup, /aria-expanded="false"/);
  assert.match(markup, /aria-label="打开有效期止日历"/);
  assert.match(markup, /data-allow-long-term="true"/);
  assert.doesNotMatch(markup, /<select/);
  assert.doesNotMatch(markup, /type="date"/);
});

/**
 * 月历必须始终生成周一开始的 6×7 网格，并正确处理跨月补位、闰年二月和跨年切月。
 */
test("builds Monday-first calendar grids across leap months and year boundaries", () => {
  const february2026 = buildCalendarGrid(2026, 2);
  assert.equal(february2026.length, 42);
  assert.equal(february2026[0]?.compact, "20260126");
  assert.equal(february2026[6]?.compact, "20260201");
  assert.equal(february2026[33]?.compact, "20260228");
  assert.equal(february2026[34]?.compact, "20260301");
  assert.equal(february2026.filter((cell) => cell.inCurrentMonth).length, 28);

  const february2024 = buildCalendarGrid(2024, 2);
  assert.equal(february2024.length, 42);
  assert.equal(february2024[3]?.compact, "20240201");
  assert.equal(february2024[31]?.compact, "20240229");
  assert.equal(february2024[32]?.compact, "20240301");
  assert.equal(february2024.filter((cell) => cell.inCurrentMonth).length, 29);

  assert.deepEqual(shiftCalendarMonth(2026, 1, -1), { year: 2025, month: 12 });
  assert.deepEqual(shiftCalendarMonth(2026, 12, 1), { year: 2027, month: 1 });
  assert.deepEqual(shiftCalendarMonth(2026, 6, 8), { year: 2027, month: 2 });
});

/**
 * 组件必须复用代理应用主题变量和 portal 定位，并暴露长期有效、建议值及键盘关闭能力。
 */
test("matches proxy theme tokens and keeps long-term and suggested-value interactions wired", async () => {
  const [source, styles] = await Promise.all([
    readFile("src/renderer/components/ProxyDatePicker.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);

  assert.match(source, /createPortal/);
  assert.match(source, /normalizeTestIdCardDateInput/);
  assert.match(source, /suggestedValue/);
  assert.match(source, /长期有效/);
  assert.match(source, /event\.key === "Escape"/);
  assert.match(source, /role="dialog"/);
  assert.match(source, /onFocus/);
  assert.doesNotMatch(source, /<select/);
  assert.doesNotMatch(source, /type="date"/);

  assert.match(styles, /\.lf-date-picker\s*\{[^}]*display:\s*grid;/);
  assert.match(styles, /\.lf-date-picker-popover\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*180;/);
  assert.match(styles, /\.lf-date-picker-popover\s*\{[^}]*background:\s*var\(--surface-elevated-background\);/);
  assert.match(styles, /\.lf-date-picker-popover\s*\{[^}]*box-shadow:[^;]*var\(--shadow-strong\)/);
  assert.match(styles, /\.lf-date-picker-day\.suggested\s*\{/);
  assert.match(styles, /\.lf-date-picker-weekdays\s*\{[^}]*font-size:\s*11px;/);
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.lf-date-picker-popover/);
});
