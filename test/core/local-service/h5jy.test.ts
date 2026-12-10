import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadH5JyConfig, normalizeKeyId } from "../../../src/core/local-service/h5jy-config";
import { H5JyService } from "../../../src/core/local-service/h5jy-service";

interface RsaFixture {
  publicKey: string;
  privateKey: string;
  modulus: string;
}

function createRsaFixture(): RsaFixture {
  const pair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 1024,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const publicKey = String(pair.publicKey);
  const privateKey = String(pair.privateKey);
  const jwk = crypto.createPublicKey(publicKey).export({ format: "jwk" }) as { n?: string };
  assert.ok(jwk.n);
  return {
    publicKey,
    privateKey,
    modulus: Buffer.from(jwk.n, "base64url").toString("hex").toUpperCase(),
  };
}

function encrypt(fixture: RsaFixture, value: string): string {
  return crypto.publicEncrypt(
    { key: fixture.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(value, "utf8"),
  ).toString("hex").toUpperCase();
}

async function writeH5JyFixture(directory: string, publicKey: string, privateKey: string, modulus: string, id = "01"): Promise<string> {
  const moduleDirectory = path.join(directory, "module");
  const opensslDirectory = path.join(directory, "openssl");
  await mkdir(moduleDirectory, { recursive: true });
  await mkdir(opensslDirectory, { recursive: true });
  await writeFile(path.join(opensslDirectory, `public${id}.txt`), `Modulus=${modulus}\n`, "utf8");
  await writeFile(path.join(opensslDirectory, `private${id}.pem`), privateKey, "utf8");
  const iniPath = path.join(moduleDirectory, "H5JY.ini");
  await writeFile(iniPath, `[Modulus]\n${id}=..\\openssl\\public${id}.txt\n[PrivateKey]\n${id}=..\\openssl\\private${id}.pem\n`, "utf8");
  return iniPath;
}

test("normalizes numeric key identifiers without losing the original id", () => {
  assert.equal(normalizeKeyId("01"), "1");
  assert.equal(normalizeKeyId("1"), "1");
  assert.equal(normalizeKeyId(" 02 "), "2");
});

test("loads a generated RSA key pair and returns its modulus", async () => {
  const fixture = createRsaFixture();
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-h5jy-"));
  try {
    const iniPath = await writeH5JyFixture(directory, fixture.publicKey, fixture.privateKey, fixture.modulus);
    const loaded = await loadH5JyConfig(iniPath);
    assert.equal(loaded.error, undefined);
    assert.equal(loaded.modulusCount, 1);
    assert.equal(loaded.privateKeyCount, 1);
    assert.equal(loaded.pairs.length, 1);
    assert.equal(loaded.pairs[0]?.id, "01");
    assert.equal(loaded.pairs[0]?.modulusHex, fixture.modulus);

    const service = new H5JyService();
    service.configure(loaded);
    assert.deepEqual(service.generateModulusResponse(), {
      ErrorNo: "0",
      Modulus: fixture.modulus,
      Modulus_id: "01",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("decrypts password fields selected by Modulus_id and rewrites 40143 to 44050", async () => {
  const fixture = createRsaFixture();
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-h5jy-decrypt-"));
  try {
    const loaded = await loadH5JyConfig(await writeH5JyFixture(directory, fixture.publicKey, fixture.privateKey, fixture.modulus));
    const service = new H5JyService();
    service.configure(loaded);
    const encrypted = encrypt(fixture, "s3cret");

    const decrypted = service.decryptParams({ Action: "100", Modulus_id: "1", "5": encrypted, Keep: "value" });
    assert.equal(decrypted.error, undefined);
    assert.equal(decrypted.params["5"], "s3cret");
    assert.equal(decrypted.params.Keep, "value");
    assert.deepEqual(decrypted.decryptedFields, ["5"]);

    const checked = service.handleCheckPassword({ Action: "40143", Modulus_id: "01", "47": encrypted });
    assert.equal(checked.error, undefined);
    assert.equal(checked.params.Action, "44050");
    assert.equal(checked.params["47"], "s3cret");

    const invalid = service.decryptParams({ Action: "100", "5": "not-hex" });
    assert.match(invalid.error ?? "", /十六进制/);
    assert.equal(invalid.params["5"], "not-hex");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a modulus that does not match its private key", async () => {
  const first = createRsaFixture();
  const second = createRsaFixture();
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-h5jy-mismatch-"));
  try {
    const loaded = await loadH5JyConfig(await writeH5JyFixture(directory, first.publicKey, second.privateKey, first.modulus));
    assert.equal(loaded.pairs.length, 0);
    assert.match(loaded.error ?? "", /不匹配/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
