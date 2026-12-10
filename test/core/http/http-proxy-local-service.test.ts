import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HttpProxy, type TcpBridgeLike } from "../../../src/core/http/http-proxy";
import { LocalService } from "../../../src/core/local-service/local-service";

interface CapturedRequest {
  target: { host: string; port: number };
  query: Record<string, string>;
}

function request(port: number, target: string): Promise<{ statusCode?: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: target }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks) }));
    });
    req.once("error", reject);
    req.end();
  });
}

test("serves local actions without forwarding and forwards decrypted 40143 parameters", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-http-local-service-"));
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
  await writeFile(path.join(configDirectory, "PSWCode.ini"), "[system]\nAction=41092\n", "utf8");

  const captured: CapturedRequest[] = [];
  const bridge: TcpBridgeLike = {
    request: async (target, query) => {
      captured.push({ target, query });
      return { ErrorNo: "0", Forwarded: "1" };
    },
  };
  const localService = new LocalService(
    { enabled: true, encryptionDirectory, routeAddress: "123.103.83.98:7777" },
    { configDirectory },
  );
  await localService.reload();
  const proxy = new HttpProxy({
    bindHost: "127.0.0.1",
    port: 0,
    rules: [],
    timeoutMs: 1_000,
    tcpTargets: [{ id: "jy", name: "jy", host: "127.0.0.1", port: 1, enabled: true }],
    tcpBridge: bridge,
    localService,
  });

  try {
    const address = await proxy.start();
    const modulusResponse = await request(address.port, "/reqxml?Action=40141");
    assert.equal(modulusResponse.statusCode, 200);
    assert.deepEqual(JSON.parse(modulusResponse.body.toString("utf8")), {
      ErrorNo: "0",
      Modulus: modulus,
      Modulus_id: "01",
    });
    assert.equal(captured.length, 0);

    const encrypted = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from("s3cret", "utf8"),
    ).toString("hex").toUpperCase();
    const forwarded = await request(address.port, `/reqxml?Action=40143&Modulus_id=01&5=${encrypted}`);
    assert.equal(forwarded.statusCode, 200);
    assert.deepEqual(JSON.parse(forwarded.body.toString("utf8")), { ERRORNO: "0", FORWARDED: "1" });
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]?.target, { host: "123.103.83.98", port: 7777 });
    assert.equal(captured[0]?.query.Action, "44050");
    assert.equal(captured[0]?.query["5"], "s3cret");
  } finally {
    await proxy.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
