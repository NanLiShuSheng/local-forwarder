import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ForwardingAddressSelect,
  nextForwardingAddressHistoryIndex,
} from "../../src/renderer/components/ForwardingAddressSelect";

const history = [
  "tcp://10.20.18.91:9101",
  "tcp://10.20.18.91:9102",
  "tcp://10.20.18.91:9103",
];

test("forwarding address history keyboard navigation enters and cycles through options", () => {
  assert.equal(nextForwardingAddressHistoryIndex(history, -1, 1), 0);
  assert.equal(nextForwardingAddressHistoryIndex(history, -1, -1), 2);
  assert.equal(nextForwardingAddressHistoryIndex(history, 0, 1), 1);
  assert.equal(nextForwardingAddressHistoryIndex(history, 1, 1), 2);
  assert.equal(nextForwardingAddressHistoryIndex(history, 2, 1), 0);
  assert.equal(nextForwardingAddressHistoryIndex(history, 0, -1), 2);
  assert.equal(nextForwardingAddressHistoryIndex([], -1, 1), -1);
});

test("renders an editable project-styled forwarding address combobox without native typeahead", () => {
  const markup = renderToStaticMarkup(createElement(ForwardingAddressSelect, {
    ariaLabel: "hq 转发地址",
    className: "lf-address-input",
    value: history[0]!,
    placeholder: "tcp://10.20.18.91:9101",
    options: history,
    open: false,
    onOpen: () => undefined,
    onClose: () => undefined,
    onChange: () => undefined,
    onSelect: () => undefined,
    onBlur: () => undefined,
  }));

  assert.match(markup, /class="lf-address-select"/);
  assert.match(markup, /<input[^>]*class="lf-address-input"[^>]*role="combobox"/);
  assert.match(markup, /aria-autocomplete="list"/);
  assert.match(markup, /aria-haspopup="listbox"/);
  assert.match(markup, /aria-expanded="false"/);
  assert.match(markup, /class="lf-address-select-toggle"/);
  assert.match(markup, /aria-label="hq 转发地址历史列表"/);
  assert.doesNotMatch(markup, /<select\b|<datalist\b/);
});

test("workbench uses the custom forwarding selector and shared project select styling", async () => {
  const [workspace, selector, styles] = await Promise.all([
    readFile("src/renderer/components/WorkspacePages.tsx", "utf8"),
    readFile("src/renderer/components/ForwardingAddressSelect.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);
  const workbench = workspace.match(/export function WorkbenchPage[\s\S]*?export interface ActivityPageProps/)?.[0] ?? "";

  assert.match(workspace, /import \{ ForwardingAddressSelect, type ForwardingAddressSelectHandle \} from "\.\/ForwardingAddressSelect"/);
  assert.match(workbench, /<ForwardingAddressSelect/);
  assert.match(workbench, /className="lf-address-list"/);
  assert.match(workbench, /className="lf-address-row"/);
  assert.doesNotMatch(workbench, /lf-address-side|lf-address-state|lf-address-last/);
  assert.doesNotMatch(workbench, /lf-address-grid|lf-address-field/);
  assert.match(workbench, /firstAddressSelectRef\.current\?\.focusAndOpen\(\)/);
  assert.doesNotMatch(workbench, /<datalist\b|\blist=|showPicker/);
  assert.match(selector, /createPortal/);
  assert.match(selector, /<span ref=\{anchorRef\} className="lf-address-select">/);
  assert.match(selector, /onChange\(event\.target\.value\)/);
  assert.match(selector, /role="listbox"/);
  assert.match(selector, /role="option"/);
  assert.match(selector, /event\.key === "ArrowDown" \|\| event\.key === "ArrowUp"/);
  assert.match(selector, /event\.key === "Escape"/);
  assert.match(selector, /className="h5-select-popover lf-address-select-popover"/);
  assert.match(selector, /h5-select-option-check/);
  assert.doesNotMatch(workbench, /<WorkspaceIcon name="link" className="lf-icon lf-icon-sm" \/>/);
  assert.doesNotMatch(styles, /\.lf-address-input-row > \.lf-icon\s*\{/);
  assert.match(styles, /\.lf-address-row\s*\{[^}]*grid-template-columns:\s*38px minmax\(0, 1fr\)/);
  assert.doesNotMatch(styles, /\.lf-address-side|\.lf-address-state|\.lf-address-last/);
  assert.match(styles, /\.lf-address-select\s*\{[^}]*height:\s*36px/);
  assert.match(styles, /\.lf-address-select-toggle\s*\{[^}]*display:\s*grid/);
  assert.match(styles, /\.lf-address-select-toggle\[aria-expanded="true"\]/);
  assert.match(styles, /\.h5-select-popover\.lf-address-select-popover\s*\{[^}]*min-width:\s*240px/);
  assert.match(styles, /\.h5-select-option\.lf-address-select-option\s*\{[^}]*font-family:\s*var\(--lf-mono\)/);
});

test("forwarding address dropdown opens only from its toggle button", async () => {
  const selector = await readFile("src/renderer/components/ForwardingAddressSelect.tsx", "utf8");
  const inputTag = selector.match(/<input[\s\S]*?\/>/)?.[0] ?? "";
  const toggleClick = selector.match(/className="lf-address-select-toggle"[\s\S]*?onClick=\{\(\) => \{([\s\S]*?)\n\s*\}\}/)?.[1] ?? "";
  const changeHandler = selector.match(/onChange=\{\(event\) => \{([\s\S]*?)\n\s*\}\}/)?.[1] ?? "";

  assert.doesNotMatch(inputTag, /onFocus=|onClick=/);
  assert.doesNotMatch(changeHandler, /onOpen|updatePosition/);
  assert.match(toggleClick, /if \(open\)/);
  assert.match(toggleClick, /openMenu\(\)/);
  assert.doesNotMatch(selector, /openMenu\(direction\)/);
});
