import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { FileCache, decodeCachedResource, rewriteLegacyNavigationScript } from "../../../src/core/cache/file-cache";

test("rejects traversal and serves a cached file without downloading", async () => {
  const cache = new FileCache({ rootDir: await mkdtemp(path.join(os.tmpdir(), "forwarder-cache-")) });
  assert.throws(() => cache.resolve("../secret.js"), /outside cache root/);
  await cache.write("app.js", Buffer.from("cached"));
  const result = await cache.getOrDownload("app.js", async () => { throw new Error("download must not run"); });
  assert.equal(result.source, "cache");
  assert.equal(result.data.toString(), "cached");
});

test("deduplicates concurrent downloads and cleans failed temporary files", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-cache-"));
  const cache = new FileCache({ rootDir });
  let calls = 0;
  const results = await Promise.all(Array.from({ length: 4 }, () => cache.getOrDownload("nested/app.js", async () => {
    calls += 1;
    return Buffer.from("downloaded");
  })));
  assert.equal(calls, 1);
  assert.equal(results[0].source, "download");
  assert.equal((await readFile(path.join(rootDir, "nested/app.js"))).toString(), "downloaded");
  await assert.rejects(() => cache.getOrDownload("broken.js", async () => { throw new Error("network failed"); }), /network failed/);
  assert.deepEqual((await readdir(rootDir, { recursive: true })).filter((item) => String(item).includes(".tmp")), []);
});

/** 验证内存缓存命中复用同一 Buffer，且磁盘 mtime/大小变化后会重新读取而不是返回旧副本。 */
test("keeps a bounded in-memory copy without hiding changes on disk", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-cache-"));
  const cache = new FileCache({ rootDir, memoryCacheBytes: 1024 });
  await writeFile(path.join(rootDir, "app.js"), "first");

  const first = await cache.get("app.js");
  const second = await cache.get("app.js");
  assert.equal(first?.toString(), "first");
  assert.equal(second, first);

  await writeFile(path.join(rootDir, "app.js"), "second-version");
  assert.equal((await cache.get("app.js"))?.toString(), "second-version");
});

test("decodes encrypted and gzipped .d scripts while keeping binary assets unchanged", async () => {
  const codec = { rc4: (data: Uint8Array) => Buffer.from(data).map((value) => value ^ 0xff) };
  const encryptedScript = Buffer.concat([codec.rc4(gzipSync(Buffer.from("console.log('ok')"))), Buffer.from([1, 2, 3, 4])]);
  assert.equal((await decodeCachedResource("TZT.js.d", encryptedScript, codec, true)).toString(), "console.log('ok')");
  const image = Buffer.from([0, 255, 1]);
  assert.deepEqual(await decodeCachedResource("image.png.d", image, codec, true), image);
});

test("rewrites the TZT native navigation callback for local browser navigation", () => {
  const source = Buffer.from([
    "window.onJsOverrideUrlLoading = function(str, checkFlag){",
    "window.MyWebView.onJsOverrideUrlLoading(str)",
  ].join("\n"));
  const rewritten = rewriteLegacyNavigationScript("TZT.js", source).toString();
  assert.match(rewritten, /window\.location\.href = str;/);
  assert.doesNotMatch(rewritten, /window\.MyWebView\.onJsOverrideUrlLoading/);
  assert.ok(rewritten.includes("str = str.replace('http:/','')"));
});
