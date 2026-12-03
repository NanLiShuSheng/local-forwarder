import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectFiles, encryptDirectory, planEncryptionOutputPaths } from "../../../src/core/encryption/encryptor";

const expectedRelativePaths = ["app.js", path.join("dist", "bundle.js"), path.join("nested", "page.html")].sort();

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      await access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function makeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-encryption-test-"));
  const inputDir = path.join(root, "input");
  const outputDir = path.join(root, "output");
  const tempRoot = path.join(root, "temp");
  const counterPath = path.join(root, "encoder-count");
  const encoderScriptPath = path.join(root, "fake-encoder.mjs");
  await mkdir(path.join(inputDir, "nested"), { recursive: true });
  await mkdir(path.join(inputDir, ".secret"), { recursive: true });
  await mkdir(path.join(inputDir, "node_modules"), { recursive: true });
  await mkdir(path.join(inputDir, "dist"), { recursive: true });
  await mkdir(tempRoot, { recursive: true });
  await writeFile(encoderScriptPath, [
    'import { appendFile, copyFile } from "node:fs/promises";',
    "const counterPath = process.argv[2];",
    "const sourcePath = process.argv[3];",
    'await appendFile(counterPath, "called\\n");',
    'await copyFile(sourcePath, sourcePath + ".d");',
  ].join("\n"));
  await writeFile(counterPath, "");
  await writeFile(path.join(inputDir, "app.js"), "console.log('app');");
  await writeFile(path.join(inputDir, "nested", "page.html"), "<main>page</main>");
  await writeFile(path.join(inputDir, "nested", "page.js.map"), "map");
  await writeFile(path.join(inputDir, ".hidden.js"), "hidden");
  await writeFile(path.join(inputDir, ".secret", "secret.js"), "secret");
  await writeFile(path.join(inputDir, "node_modules", "dep.js"), "dependency");
  await writeFile(path.join(inputDir, "dist", "bundle.js"), "bundle");
  return { root, inputDir, outputDir, tempRoot, counterPath, encoderPath: process.execPath, encoderArgs: [encoderScriptPath, counterPath] };
}

test("collectFiles recursively applies the reference exclusion rules", async () => {
  const fixture = await makeFixture();
  try {
    assert.deepEqual(
      (await collectFiles(fixture.inputDir)).map((filePath) => path.relative(fixture.inputDir, filePath)).sort(),
      expectedRelativePaths,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory preserves relative paths and appends .d after encoding", async () => {
  const fixture = await makeFixture();
  try {
    const result = await encryptDirectory({ ...fixture });
    assert.equal(result.totalFiles, 3);
    assert.deepEqual(result.files.map((file) => file.relativePath).sort(), expectedRelativePaths);
    assert.equal(await readFile(path.join(fixture.outputDir, "app.js.d"), "utf8"), "console.log('app');");
    assert.equal(await readFile(path.join(fixture.outputDir, "dist", "bundle.js.d"), "utf8"), "bundle");
    assert.equal(await readFile(path.join(fixture.outputDir, "nested", "page.html.d"), "utf8"), "<main>page</main>");
    assert.equal(JSON.parse(await readFile(path.join(fixture.outputDir, ".encrypt-cache.json"), "utf8")).files["app.js"].length, 64);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory lowercases every output directory and file segment when requested", async () => {
  const fixture = await makeFixture();
  try {
    await mkdir(path.join(fixture.inputDir, "Assets", "Images"), { recursive: true });
    await writeFile(path.join(fixture.inputDir, "Assets", "Images", "Logo.PNG"), "logo");

    const result = await encryptDirectory({ ...fixture, lowercaseOutput: true });
    const mixedCaseFile = result.files.find((file) => file.relativePath === path.join("Assets", "Images", "Logo.PNG"));

    assert.equal(result.totalFiles, 4);
    assert.notEqual(mixedCaseFile, undefined);
    assert.ok(mixedCaseFile!.outputPath.endsWith(path.join("assets", "images", "logo.png.d")));
    assert.equal(await readFile(mixedCaseFile!.outputPath, "utf8"), "logo");
    assert.deepEqual(await readdir(path.join(fixture.outputDir, "assets", "images")), ["logo.png.d"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("lowercase output planning rejects directory and file paths that collide after lowercasing", () => {
  assert.deepEqual(planEncryptionOutputPaths([path.join("Docs", "Guide", "ReadMe.TXT")], true), [{
    relativePath: path.join("Docs", "Guide", "ReadMe.TXT"),
    outputRelativePath: path.join("docs", "guide", "readme.txt"),
  }]);
  assert.throws(
    () => planEncryptionOutputPaths([path.join("Docs", "ReadMe.TXT"), path.join("docs", "readme.txt")], true),
    /小写文件输出路径冲突/,
  );
});

test("encryptDirectory normalizes the actual casing of existing output directories", async () => {
  const fixture = await makeFixture();
  try {
    await mkdir(path.join(fixture.inputDir, "Assets", "Images"), { recursive: true });
    await mkdir(path.join(fixture.outputDir, "Assets", "Images"), { recursive: true });
    await writeFile(path.join(fixture.inputDir, "Assets", "Images", "Logo.PNG"), "logo");

    await encryptDirectory({ ...fixture, lowercaseOutput: true });

    const outputEntries = await readdir(fixture.outputDir);
    assert.ok(outputEntries.includes("assets"));
    assert.ok(!outputEntries.includes("Assets"));
    assert.deepEqual(await readdir(path.join(fixture.outputDir, "assets", "images")), ["logo.png.d"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory normalizes the actual casing of existing output files", async () => {
  const fixture = await makeFixture();
  try {
    await mkdir(path.join(fixture.inputDir, "Assets", "Images"), { recursive: true });
    await mkdir(path.join(fixture.outputDir, "Assets", "Images"), { recursive: true });
    await writeFile(path.join(fixture.inputDir, "Assets", "Images", "Logo.PNG"), "logo");
    await writeFile(path.join(fixture.outputDir, "Assets", "Images", "Logo.PNG.d"), "old");

    await encryptDirectory({ ...fixture, lowercaseOutput: true });

    assert.deepEqual(await readdir(path.join(fixture.outputDir, "assets", "images")), ["logo.png.d"]);
    assert.equal(await readFile(path.join(fixture.outputDir, "assets", "images", "logo.png.d"), "utf8"), "logo");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory reports scan and per-file progress while it runs", async () => {
  const fixture = await makeFixture();
  try {
    const progress: Array<{ phase: string; status?: string; relativePath?: string; current: number; total: number }> = [];
    await encryptDirectory({ ...fixture, onProgress: (event: typeof progress[number]) => progress.push(event) } as any);
    assert.equal(progress[0]?.phase, "scanning");
    assert.equal(progress[1]?.phase, "processing");
    assert.deepEqual(progress.filter((event) => event.status === "encrypting").map((event) => event.relativePath).sort(), expectedRelativePaths);
    assert.equal(progress.at(-1)?.phase, "completed");
    assert.equal(progress.at(-1)?.current, 3);
    assert.equal(progress.at(-1)?.total, 3);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory always processes every eligible file and cleans temporary work directories", async () => {
  const fixture = await makeFixture();
  try {
    await encryptDirectory({ ...fixture });
    await encryptDirectory({ ...fixture });
    assert.equal((await readFile(fixture.counterPath, "utf8")).trim().split("\n").length, 6);
    assert.deepEqual(await readdir(fixture.tempRoot), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

/** 验证并发上限为 2 时至少两个编码器能同时运行，且所有文件最终仍完成编码。 */
test("encryptDirectory runs independent file encoders with bounded concurrency", async () => {
  const fixture = await makeFixture();
  try {
    const gatePath = path.join(fixture.root, "encoder-gate");
    const concurrentEncoder = path.join(fixture.root, "concurrent-encoder.mjs");
    await writeFile(gatePath, "");
    await writeFile(concurrentEncoder, [
      'import { appendFile, copyFile, readFile } from "node:fs/promises";',
      "const gatePath = process.argv[2];",
      "const sourcePath = process.argv[3];",
      'await appendFile(gatePath, "started\\n");',
      "let starts = 0;",
      "for (let attempt = 0; attempt < 100; attempt += 1) {",
      '  starts = (await readFile(gatePath, "utf8")).trim().split("\\n").filter(Boolean).length;',
      "  if (starts >= 2) break;",
      "  await new Promise((resolve) => setTimeout(resolve, 10));",
      "}",
      'if (starts < 2) throw new Error("encoders did not overlap");',
      'await copyFile(sourcePath, sourcePath + ".d");',
    ].join("\n"));

    const result = await encryptDirectory({
      ...fixture,
      encoderArgs: [concurrentEncoder, gatePath],
      concurrency: 2,
    });

    assert.equal(result.processedFiles, 3);
    assert.equal((await readFile(gatePath, "utf8")).trim().split("\n").length, 3);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

/** 验证取消信号会中止正在运行的编码器、停止后续文件，并清理临时文件；固定并发为 1 以隔离取消行为。 */
test("encryptDirectory aborts the active encoder and stops processing remaining files", async () => {
  const fixture = await makeFixture();
  try {
    const startedPath = path.join(fixture.root, "encoder-started");
    const waitingEncoder = path.join(fixture.root, "waiting-encoder.mjs");
    await writeFile(waitingEncoder, [
      'import { appendFile, copyFile, writeFile } from "node:fs/promises";',
      "const counterPath = process.argv[2];",
      "const sourcePath = process.argv[3];",
      'await appendFile(counterPath, "called\\n");',
      `await writeFile(${JSON.stringify(startedPath)}, "started");`,
      "await new Promise((resolve) => setTimeout(resolve, 5000));",
      'await copyFile(sourcePath, sourcePath + ".d");',
    ].join("\n"));
    const controller = new AbortController();
    const outcome = encryptDirectory({
      ...fixture,
      encoderPath: process.execPath,
      encoderArgs: [waitingEncoder, fixture.counterPath],
      signal: controller.signal,
      concurrency: 1,
    }).then(() => undefined, (error: unknown) => error);

    await waitForFile(startedPath);
    controller.abort();
    const error = await outcome;
    assert.ok(error instanceof Error);
    assert.equal(error.name, "AbortError");
    assert.equal((await readFile(fixture.counterPath, "utf8")).trim(), "called");
    assert.deepEqual(await readdir(fixture.outputDir), []);
    assert.deepEqual(await readdir(fixture.tempRoot), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("incremental encryption skips unchanged files and removes deleted outputs", async () => {
  const fixture = await makeFixture();
  try {
    const first = await encryptDirectory({ ...fixture, mode: "full" });
    assert.equal(first.processedFiles, 3);

    await writeFile(path.join(fixture.inputDir, "app.js"), "console.log('changed');");
    await rm(path.join(fixture.inputDir, "nested", "page.html"));
    await writeFile(path.join(fixture.inputDir, "new.js"), "console.log('new');");

    const second = await encryptDirectory({ ...fixture, mode: "incremental" });
    assert.equal(second.processedFiles, 2);
    assert.equal(second.skippedFiles, 1);
    assert.equal(second.removedFiles, 1);
    assert.deepEqual(second.logs, ["Encrypting app.js", "Encrypting new.js"]);
    assert.equal((await readFile(fixture.counterPath, "utf8")).trim().split("\n").length, 5);
    assert.equal(await readFile(path.join(fixture.outputDir, "app.js.d"), "utf8"), "console.log('changed');");
    assert.equal(await readFile(path.join(fixture.outputDir, "new.js.d"), "utf8"), "console.log('new');");
    await assert.rejects(() => readFile(path.join(fixture.outputDir, "nested", "page.html.d")));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("incremental encryption trusts source hashes and reports missing outputs without re-encrypting", async () => {
  const fixture = await makeFixture();
  try {
    const first = await encryptDirectory({ ...fixture, mode: "full" });
    assert.equal(first.processedFiles, 3);
    assert.equal(first.missingOutputFiles, 0);

    await rm(path.join(fixture.outputDir, "app.js.d"));
    const second = await encryptDirectory({ ...fixture, mode: "incremental" });
    assert.equal(second.processedFiles, 0);
    assert.equal(second.skippedFiles, 3);
    assert.equal(second.missingOutputFiles, 1);
    assert.equal(second.logs.length, 1);
    assert.match(second.logs[0]!, /Missing 1 output file/);
    assert.equal((await readFile(fixture.counterPath, "utf8")).trim().split("\n").length, 3);
    await assert.rejects(() => readFile(path.join(fixture.outputDir, "app.js.d")));

    const repair = await encryptDirectory({ ...fixture, mode: "full" });
    assert.equal(repair.processedFiles, 3);
    assert.equal(repair.missingOutputFiles, 0);
    assert.equal(await readFile(path.join(fixture.outputDir, "app.js.d"), "utf8"), "console.log('app');");
    assert.equal((await readFile(fixture.counterPath, "utf8")).trim().split("\n").length, 6);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory rejects invalid source, encoder, and unsafe output directories", async () => {
  const fixture = await makeFixture();
  try {
    await assert.rejects(
      encryptDirectory({ ...fixture, inputDir: path.join(fixture.root, "missing") }),
      /Input directory does not exist/,
    );
    await assert.rejects(
      encryptDirectory({ ...fixture, encoderPath: path.join(fixture.root, "missing-encoder") }),
      /Encoder does not exist or is not executable/,
    );
    await assert.rejects(
      encryptDirectory({ ...fixture, outputDir: fixture.inputDir }),
      /Output directory must be outside the input directory/,
    );
    await assert.rejects(
      encryptDirectory({ ...fixture, outputDir: path.join(fixture.inputDir, "encrypted") }),
      /Output directory must be outside the input directory/,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("encryptDirectory rejects an encoder that does not produce the .d file", async () => {
  const fixture = await makeFixture();
  try {
    const brokenEncoder = path.join(fixture.root, "broken-encoder.mjs");
    await writeFile(brokenEncoder, "process.exitCode = 0;\n");
    await assert.rejects(
      encryptDirectory({ ...fixture, encoderPath: process.execPath, encoderArgs: [brokenEncoder] }),
      /Failed to encrypt.*encoded output/,
    );
    assert.deepEqual(await readdir(fixture.tempRoot), []);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
