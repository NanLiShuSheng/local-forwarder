import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  decodeIniBuffer,
  extractModulusHex,
  IniDocument,
  normalizeHex,
  resolveConfiguredPath,
} from "../../../src/core/local-service/ini";

test("decodes UTF-8 and GBK INI bytes", () => {
  assert.equal(decodeIniBuffer(Buffer.from("中文配置", "utf8")), "中文配置");
  assert.equal(decodeIniBuffer(Buffer.from([0xd6, 0xd0, 0xce, 0xc4])), "中文");
});

test("parses INI sections and keys case-insensitively", () => {
  const ini = IniDocument.parse("\uFEFF[System]\r\nAction = 41092\r\n; comment\r\n# another comment\r\n[Modulus]\r\n01 = public01.txt\r\n01 = public02.txt\r\n");
  assert.equal(ini.get("system", "action"), "41092");
  assert.equal(ini.get("MODULUS", "01"), "public02.txt");
  assert.deepEqual(Object.entries(ini.section("modulus")), [["01", "public02.txt"]]);
  assert.deepEqual(Object.entries(ini.section("missing")), []);
});

test("maps Windows hscomm32 paths onto the local module layout", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-ini-path-"));
  const moduleDirectory = path.join(root, "module");
  const opensslDirectory = path.join(root, "openssl");
  const iniPath = path.join(moduleDirectory, "H5JY.ini");
  const keyPath = path.join(opensslDirectory, "public01.txt");
  try {
    await mkdir(moduleDirectory, { recursive: true });
    await mkdir(opensslDirectory, { recursive: true });
    await writeFile(iniPath, "", "utf8");
    await writeFile(keyPath, "Modulus=AB", "utf8");

    const resolved = await resolveConfiguredPath("D:\\Users\\demo\\hscomm32\\openssl\\public01.txt", iniPath);
    assert.equal(resolved, keyPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extracts the last OpenSSL modulus and rejects malformed hex", () => {
  assert.equal(extractModulusHex("Modulus=AB\nModulus = cd\n"), "CD");
  assert.equal(extractModulusHex("Modulus=AB CD"), undefined);
  assert.equal(normalizeHex("0a"), "0A");
  assert.equal(normalizeHex("abc"), undefined);
  assert.equal(normalizeHex("zz"), undefined);
  assert.equal(normalizeHex(""), undefined);
});
