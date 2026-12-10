import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalService } from "../../../src/core/local-service/local-service";
import { createPswCodeToken, parsePswCodeToken } from "../../../src/core/local-service/pswcode-token";

interface LocalServiceFixture {
  configDirectory: string;
  encryptionDirectory: string;
  publicKey: string;
  encrypt: (value: string) => string;
}

async function createFixture(directory: string): Promise<LocalServiceFixture> {
  const pair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 1024,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const publicKey = String(pair.publicKey);
  const privateKey = String(pair.privateKey);
  const jwk = crypto.createPublicKey(publicKey).export({ format: "jwk" }) as { n?: string };
  assert.ok(jwk.n);
  const modulus = Buffer.from(jwk.n, "base64url").toString("hex").toUpperCase();

  const configDirectory = path.join(directory, "config");
  const encryptionDirectory = path.join(directory, "hscomm32");
  const opensslDirectory = path.join(encryptionDirectory, "openssl");
  await mkdir(configDirectory, { recursive: true });
  await mkdir(encryptionDirectory, { recursive: true });
  await mkdir(opensslDirectory, { recursive: true });
  await writeFile(path.join(opensslDirectory, "public01.txt"), `Modulus=${modulus}\n`, "utf8");
  await writeFile(path.join(opensslDirectory, "private01.pem"), privateKey, "utf8");
  await writeFile(path.join(configDirectory, "H5JY.ini"), "[Modulus]\n01=openssl/public01.txt\n[PrivateKey]\n01=openssl/private01.pem\n", "utf8");
  await writeFile(path.join(configDirectory, "PSWCode.ini"), "[system]\nAction=41092\nCodeType=1\nCodeLen=4\nAddLine=1\nIncludeBase64Head=1\nDebug=1\nTokenTime=300\n", "utf8");

  return {
    configDirectory,
    encryptionDirectory,
    publicKey,
    encrypt: (value) => crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(value, "utf8"),
    ).toString("hex").toUpperCase(),
  };
}

test("only intercepts enabled local actions and leaves other requests unchanged", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-"));
  try {
    const fixture = await createFixture(directory);
    const config = { enabled: false, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" };
    const service = new LocalService(config, { configDirectory: fixture.configDirectory });
    await service.reload();

    assert.deepEqual(service.intercept({ Action: "40141" }), { params: { Action: "40141" }, modified: false });

    const status = await service.configure({ ...config, enabled: true });
    assert.equal(status.enabled, true);
    assert.equal(status.h5jy.configured, true);
    assert.equal(status.pswCode.configured, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("dispatches H5JY modulus, password decryption, and login actions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-actions-"));
  try {
    const fixture = await createFixture(directory);
    const service = new LocalService({ enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" }, { configDirectory: fixture.configDirectory });
    await service.reload();
    const encrypted = fixture.encrypt("s3cret");

    const modulus = service.intercept({ Action: "40141" });
    assert.ok("response" in modulus);
    assert.equal(modulus.response.ErrorNo, "0");

    const checked = service.intercept({ Action: "40143", Modulus_id: "01", "5": encrypted });
    assert.ok("params" in checked);
    assert.equal(checked.params.Action, "44050");
    assert.equal(checked.params["5"], "s3cret");
    assert.deepEqual(checked.decryptedFields, ["5"]);
    assert.deepEqual(checked.route, { host: "123.103.83.98", port: 7777, transport: "tcp" });

    const token = createPswCodeToken("1234", "1234");
    const login = service.intercept({ Action: "100", Modulus_id: "1", CheckCode: "1234", CodeToken: token, "5": encrypted });
    assert.ok("params" in login);
    assert.equal(login.params["5"], "s3cret");

    const rejected = service.intercept({ Action: "100", Modulus_id: "1", CheckCode: "0000", CodeToken: token, "5": encrypted });
    assert.ok("response" in rejected);
    assert.equal(rejected.response.ErrorNo, "-1");

    const optionLogin = service.intercept({ Action: "105", Modulus_id: "1", "5": encrypted });
    assert.ok("params" in optionLogin);
    assert.equal(optionLogin.params["5"], "s3cret");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("dispatches PSWCode generation and verification actions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-pswcode-"));
  try {
    const fixture = await createFixture(directory);
    const service = new LocalService({ enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" }, { configDirectory: fixture.configDirectory });
    await service.reload();

    const generated = service.intercept({ Action: "41092" });
    assert.ok("response" in generated);
    assert.equal(generated.response.ErrorNo, "0");
    const token = String(generated.response.CodeToken);
    const parsed = parsePswCodeToken(token);
    assert.equal(parsed.ok, true);

    const verified = service.intercept({ Action: "41093", CheckCode: parsed.answer!, CodeToken: token });
    assert.ok("response" in verified);
    assert.equal(verified.response.ErrorNo, "0");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("masks decrypted password fields in local test output", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-test-"));
  try {
    const fixture = await createFixture(directory);
    const service = new LocalService({ enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" }, { configDirectory: fixture.configDirectory });
    await service.reload();
    const result = await service.test({ action: "40143", params: { Modulus_id: "01", "5": fixture.encrypt("s3cret") } });

    assert.equal(result.ok, true);
    assert.equal(result.modified, true);
    assert.match(result.body ?? "", /"5": "\*\*\*"/);
    assert.match(result.body ?? "", /"Action": "44050"/);
    assert.doesNotMatch(result.body ?? "", /s3cret/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("returns an explicit error when H5JY is not configured", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-empty-"));
  const service = new LocalService(
    { enabled: true, encryptionDirectory: "", routeAddress: "123.103.83.98:7777" },
    { configDirectory: directory },
  );
  await service.reload();
  const result = service.intercept({ Action: "40141" });
  assert.ok("response" in result);
  assert.equal(result.response.ErrorNo, "-1");
  assert.match(String(result.response.ErrorMessage), /H5JY|加密目录/);
  await rm(directory, { recursive: true, force: true });
});

test("supports selecting the openssl subdirectory and rejects an invalid route", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-route-"));
  try {
    const fixture = await createFixture(directory);
    const service = new LocalService(
      { enabled: true, encryptionDirectory: path.join(fixture.encryptionDirectory, "openssl"), routeAddress: "tcp://127.0.0.1:9000" },
      { configDirectory: fixture.configDirectory },
    );
    const status = await service.reload();
    assert.equal(status.h5jy.configured, true);
    assert.equal(status.routeError, undefined);
    const checked = service.intercept({ Action: "40143", Modulus_id: "01", "5": fixture.encrypt("s3cret") });
    assert.ok("params" in checked);
    assert.deepEqual(checked.route, { host: "127.0.0.1", port: 9000, transport: "tcp" });

    const invalid = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "127.0.0.1" },
      { configDirectory: fixture.configDirectory },
    );
    const invalidStatus = await invalid.reload();
    assert.match(invalidStatus.routeError ?? "", /端口/);
    const blocked = invalid.intercept({ Action: "40143", Modulus_id: "01", "5": fixture.encrypt("s3cret") });
    assert.ok("response" in blocked);
    assert.equal(blocked.response.ErrorNo, "-1");
    assert.match(String(blocked.response.ErrorMessage), /路由/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("resolves the hscomm32 root when the selected directory is download or module", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-service-subdirectory-"));
  try {
    const fixture = await createFixture(directory);
    for (const subdirectory of ["download", "module"]) {
      const service = new LocalService(
        { enabled: true, encryptionDirectory: path.join(fixture.encryptionDirectory, subdirectory), routeAddress: "123.103.83.98:7777" },
        { configDirectory: fixture.configDirectory },
      );
      const status = await service.reload();
      assert.equal(status.h5jy.configured, true);
      const modulus = service.intercept({ Action: "40141" });
      assert.ok("response" in modulus);
      assert.equal(modulus.response.ErrorNo, "0");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
