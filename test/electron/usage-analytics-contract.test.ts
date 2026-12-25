import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("app launch analytics runs once after the first window is created", async () => {
  const main = await readFile("electron/main.ts", "utf8");
  const readyBlock = main.match(/app\.whenReady\(\)\.then\(\(\) => \{[\s\S]*?\n\}\);/)?.[0] ?? "";
  const activateBlock = main.match(/app\.on\("activate",[\s\S]*?\n  \}\);/)?.[0] ?? "";

  assert.match(main, /import \{ createUsageFeatureEvent, getUsageAnalyticsConfig, trackAppLaunch, trackUsageEvent \} from "\.\/usage-analytics";/);
  assert.match(readyBlock, /createWindow\(rendererSecurityPolicy\);[\s\S]*?startBackgroundCheck\(\);[\s\S]*?trackAppLaunch\(/);
  assert.equal((readyBlock.match(/trackAppLaunch\(/g) ?? []).length, 1);
  assert.match(readyBlock, /isPackaged: app\.isPackaged/);
  assert.match(readyBlock, /isSmokeMode: smokeMode/);
  assert.match(readyBlock, /userDataPath: app\.getPath\("userData"\)/);
  assert.doesNotMatch(activateBlock, /trackAppLaunch\(/);
  assert.match(main, /IPC_CHANNELS\.trackUsageEvent[\s\S]*?createUsageFeatureEvent\(input\)[\s\S]*?trackUsageEvent\(\{/);
  assert.match(main, /IPC_CHANNELS\.trackUsageEvent[\s\S]*?appVersion: app\.getVersion\(\)/);
});

test("self-hosted Umami keeps dashboards and full history private and exposes only ingestion", async () => {
  const [compose, caddy, docs, env, deployScript, historyServer, historyUnit] = await Promise.all([
    readFile("deploy/umami/docker-compose.yml", "utf8"),
    readFile("deploy/umami/Caddyfile.example", "utf8"),
    readFile("docs/usage-analytics.md", "utf8"),
    readFile("deploy/umami/.env.example", "utf8"),
    readFile("scripts/deploy-umami.sh", "utf8"),
    readFile("deploy/umami/history/server.py", "utf8"),
    readFile("deploy/umami/history/local-forwarder-umami-history.service", "utf8"),
  ]);

  assert.match(compose, /127\.0\.0\.1:3000:3000/);
  assert.match(compose, /postgres:16-alpine/);
  assert.match(compose, /umami-db-data/);
  assert.match(compose, /APP_SECRET: \$\{UMAMI_APP_SECRET\}/);
  assert.match(compose, /umamisoftware\/umami:3\.5\.0/);
  assert.match(compose, /\/api\/heartbeat/);
  assert.match(env, /TWO_FACTOR_ENCRYPTION_KEY/);
  assert.match(caddy, /@ingest \{[\s\S]*?path \/api\/send[\s\S]*?method POST[\s\S]*?\}/);
  assert.match(caddy, /basic_auth \{/);
  assert.equal((caddy.match(/basic_auth \{/g) ?? []).length, 2);
  assert.match(caddy, /@api path \/api\/\*/);
  assert.match(caddy, /@history path \/activity-history \/activity-history\/\*/);
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:3001/);
  assert.match(docs, /USAGE_ANALYTICS_WEBSITE_ID/);
  assert.match(docs, /近 30 天/);
  assert.match(docs, /count\(DISTINCT s\.distinct_id\)/);
  assert.match(docs, /page_view/);
  assert.match(docs, /proxy_start/);
  assert.match(docs, /事件清单/);
  assert.match(docs, /canceled/);
  assert.match(docs, /caddy hash-password/);
  assert.match(deployScript, /compose up -d/);
  assert.match(deployScript, /sudo -n docker info/);
  assert.match(deployScript, /Caddy was not modified/);
  assert.match(docs, /\/activity-history\//);
  assert.match(docs, /api\/history/);
  assert.match(historyServer, /DEFAULT_HOST = "127\.0\.0\.1"/);
  assert.match(historyServer, /DEFAULT_PORT = 3001/);
  assert.match(historyServer, /sql_literal/);
  assert.match(historyServer, /normalize_uuid/);
  assert.match(historyUnit, /User=deploy/);
  assert.match(historyUnit, /UMAMI_HISTORY_HOST=127\.0\.0\.1/);
  assert.match(historyUnit, /UMAMI_HISTORY_PORT=3001/);
  assert.match(historyUnit, /Restart=always/);
});
