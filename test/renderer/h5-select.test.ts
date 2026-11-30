import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  H5Select,
  edgeEnabledOptionIndex,
  nextEnabledOptionIndex,
  resolveInitialHighlightIndex,
  type H5SelectOption,
} from "../../src/renderer/components/H5Select";

const options: H5SelectOption[] = [
  { value: "GET", label: "GET" },
  { value: "POST", label: "POST" },
  { value: "DELETE", label: "DELETE", disabled: true },
  { value: "PUT", label: "PUT" },
];

test("moves keyboard highlight across enabled select options", () => {
  assert.equal(nextEnabledOptionIndex(options, -1, 1), 0);
  assert.equal(nextEnabledOptionIndex(options, 1, 1), 3);
  assert.equal(nextEnabledOptionIndex(options, 3, 1), 0);
  assert.equal(nextEnabledOptionIndex(options, 1, -1), 0);
  assert.equal(nextEnabledOptionIndex(options, 0, -1), 3);
  assert.equal(edgeEnabledOptionIndex(options, "first"), 0);
  assert.equal(edgeEnabledOptionIndex(options, "last"), 3);
  assert.equal(resolveInitialHighlightIndex(options, "POST"), 1);
  assert.equal(resolveInitialHighlightIndex(options, "DELETE"), 0);
  assert.equal(nextEnabledOptionIndex([{ value: "GET", label: "GET", disabled: true }], -1, 1), -1);
});

test("renders an accessible H5 select trigger without a native select", () => {
  const markup = renderToStaticMarkup(createElement(H5Select, {
    ariaLabel: "请求方法",
    value: "POST",
    options,
    onChange: () => undefined,
  }));

  assert.match(markup, /class="h5-select h5-select-sm"/);
  assert.match(markup, /class="h5-select-trigger"/);
  assert.match(markup, /role="combobox"/);
  assert.match(markup, /aria-label="请求方法"/);
  assert.match(markup, /aria-haspopup="listbox"/);
  assert.match(markup, /aria-expanded="false"/);
  assert.match(markup, />POST</);
  assert.doesNotMatch(markup, /<select/);
});

test("renderer source uses the H5 select instead of native selects", async () => {
  const rendererRoot = path.resolve("src/renderer");
  const files = await collectSourceFiles(rendererRoot);
  const offenders: string[] = [];
  for (const file of files) {
    const source = await readFile(file, "utf8");
    if (/<select[\s>]/.test(source)) offenders.push(path.relative(rendererRoot, file));
  }
  assert.deepEqual(offenders, []);
});

async function collectSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectSourceFiles(entryPath));
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) files.push(entryPath);
  }
  return files;
}
