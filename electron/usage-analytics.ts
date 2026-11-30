import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  getUsageEventLabel,
  USAGE_APP_LAUNCH_LABEL,
  USAGE_FEATURE_EVENTS,
  USAGE_RESULT_LABELS,
  USAGE_ROUTE_LABELS,
  USAGE_ROUTES,
  type UsageFeatureEvent,
} from "../src/shared/usage-events";

export const DEFAULT_USAGE_ANALYTICS_ENDPOINT = "https://analytics.finbr.asia/api/send";
export const USAGE_ANALYTICS_WEBSITE_ID = "4071ca4f-68fe-46f6-a520-910960eb5841";
export const USAGE_ANALYTICS_TIMEOUT_MS = 3_000;

const INSTALL_ID_FILE_NAME = "usage-install-id";
const USAGE_ANALYTICS_USER_AGENT = "Mozilla/5.0 (compatible; LocalForwarder)";
const INSTALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USAGE_EVENT_NAMES = new Set<string>(USAGE_FEATURE_EVENTS);
const USAGE_EVENT_RESULTS = new Set<string>(["success", "failure", "canceled"]);
const USAGE_EVENT_ROUTES = new Set<string>(USAGE_ROUTES);

export interface UsageAnalyticsConfig {
  endpoint: string;
  websiteId: string;
}

export interface UsageAnalyticsDependencies {
  generateInstallId?: () => string;
  fetchImpl?: typeof fetch;
}

export interface AppLaunchInput {
  websiteId: string;
  installId: string;
  appVersion: string;
  platform: string;
  arch: string;
  osVersion: string;
  locale: string;
}

export interface UmamiEventRequest {
  type: "event";
  payload: {
    website: string;
    hostname: string;
    url: string;
    referrer: string;
    title: string;
    language: string;
    id: string;
    name?: string;
    data: Record<string, string>;
  };
}

export interface TrackAppLaunchOptions extends Omit<AppLaunchInput, "websiteId" | "installId"> {
  endpoint: string;
  websiteId: string;
  userDataPath: string;
  isPackaged: boolean;
  isSmokeMode: boolean;
  installId?: string;
  timeoutMs?: number;
  generateInstallId?: () => string;
  fetchImpl?: typeof fetch;
}

export interface TrackUsageEventOptions {
  endpoint: string;
  websiteId: string;
  userDataPath: string;
  isPackaged: boolean;
  isSmokeMode: boolean;
  event: UsageFeatureEvent;
  appVersion: string;
  locale?: string;
  installId?: string;
  timeoutMs?: number;
  generateInstallId?: () => string;
  fetchImpl?: typeof fetch;
}

export function getUsageAnalyticsConfig(env: NodeJS.ProcessEnv = process.env): UsageAnalyticsConfig {
  return {
    endpoint: env.LOCAL_FORWARDER_UMAMI_ENDPOINT?.trim() || DEFAULT_USAGE_ANALYTICS_ENDPOINT,
    websiteId: env.LOCAL_FORWARDER_UMAMI_WEBSITE_ID?.trim() || USAGE_ANALYTICS_WEBSITE_ID,
  };
}

export function getUsageInstallIdPath(userDataPath: string): string {
  return path.join(userDataPath, INSTALL_ID_FILE_NAME);
}

export async function readOrCreateUsageInstallId(
  installIdPath: string,
  dependencies: Pick<UsageAnalyticsDependencies, "generateInstallId"> = {},
): Promise<string> {
  try {
    const existing = (await readFile(installIdPath, "utf8")).trim();
    if (INSTALL_ID_PATTERN.test(existing)) return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const installId = (dependencies.generateInstallId ?? randomUUID)();
  if (!INSTALL_ID_PATTERN.test(installId)) throw new Error("Generated usage install id is not a UUID");

  await mkdir(path.dirname(installIdPath), { recursive: true });
  try {
    await writeFile(installIdPath, `${installId}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return installId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  const concurrentInstallId = (await readFile(installIdPath, "utf8")).trim();
  if (INSTALL_ID_PATTERN.test(concurrentInstallId)) return concurrentInstallId;

  await writeFile(installIdPath, `${installId}\n`, { encoding: "utf8", mode: 0o600 });
  return installId;
}

export function createAppLaunchRequest(input: AppLaunchInput): UmamiEventRequest {
  const query = new URLSearchParams({
    appVersion: input.appVersion,
    platform: input.platform,
    arch: input.arch,
  });
  const locale = input.locale || "unknown";
  const label = USAGE_APP_LAUNCH_LABEL;

  return {
    type: "event",
    payload: {
      website: input.websiteId,
      hostname: "local-forwarder",
      url: `/${label}?${query.toString()}`,
      referrer: "",
      title: label,
      language: locale,
      id: input.installId,
      data: {
        event_name: "app_launch",
        event_label: label,
        app_version: input.appVersion,
        platform: input.platform,
        arch: input.arch,
        os_version: input.osVersion || "unknown",
        locale,
      },
    },
  };
}

export function createUsageFeatureEvent(input: unknown): UsageFeatureEvent | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;

  const candidate = input as Record<string, unknown>;
  if (typeof candidate.name !== "string" || !USAGE_EVENT_NAMES.has(candidate.name)) return undefined;
  if (candidate.result !== undefined && (typeof candidate.result !== "string" || !USAGE_EVENT_RESULTS.has(candidate.result))) return undefined;
  if (candidate.route !== undefined && (typeof candidate.route !== "string" || !USAGE_EVENT_ROUTES.has(candidate.route))) return undefined;
  if (candidate.name === "page_view" && candidate.route === undefined) return undefined;

  return {
    name: candidate.name as UsageFeatureEvent["name"],
    ...(candidate.result === undefined ? {} : { result: candidate.result as NonNullable<UsageFeatureEvent["result"]> }),
    ...(candidate.route === undefined ? {} : { route: candidate.route as NonNullable<UsageFeatureEvent["route"]> }),
  };
}

export function createUsageEventRequest(input: {
  websiteId: string;
  installId: string;
  event: UsageFeatureEvent;
  appVersion: string;
  locale?: string;
}): UmamiEventRequest {
  const query = new URLSearchParams();
  if (input.event.route !== undefined) query.set("route", input.event.route);
  if (input.event.result !== undefined) query.set("result", input.event.result);
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  const locale = input.locale || "unknown";
  const label = getUsageEventLabel(input.event);
  const routeLabel = input.event.route === undefined ? undefined : USAGE_ROUTE_LABELS[input.event.route];
  const resultLabel = input.event.result === undefined ? undefined : USAGE_RESULT_LABELS[input.event.result];

  return {
    type: "event",
    payload: {
      website: input.websiteId,
      hostname: "local-forwarder",
      url: `/${label}${suffix}`,
      referrer: "",
      title: label,
      language: locale,
      id: input.installId,
      ...(input.event.name === "page_view" ? {} : { name: label }),
      data: {
        event_name: input.event.name,
        event_label: label,
        app_version: input.appVersion || "unknown",
        ...(input.event.route === undefined ? {} : { route: input.event.route, route_label: routeLabel! }),
        ...(input.event.result === undefined ? {} : { result: input.event.result, result_label: resultLabel! }),
      },
    },
  };
}

async function sendUmamiEvent(
  endpoint: string,
  request: UmamiEventRequest,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": USAGE_ANALYTICS_USER_AGENT,
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    if (!response.ok) return false;

    const result = await response.json().catch(() => null) as { sessionId?: unknown } | null;
    return typeof result?.sessionId === "string" && result.sessionId.length > 0;
  } finally {
    clearTimeout(timeout);
  }
}

export async function trackAppLaunch(options: TrackAppLaunchOptions): Promise<boolean> {
  if (!options.isPackaged || options.isSmokeMode) return false;

  const websiteId = options.websiteId.trim();
  const endpoint = options.endpoint.trim();
  if (!websiteId || !endpoint) return false;

  try {
    const installId = options.installId ?? await readOrCreateUsageInstallId(
      getUsageInstallIdPath(options.userDataPath),
      { generateInstallId: options.generateInstallId },
    );
    const request = createAppLaunchRequest({
      websiteId,
      installId,
      appVersion: options.appVersion,
      platform: options.platform,
      arch: options.arch,
      osVersion: options.osVersion,
      locale: options.locale,
    });
    return await sendUmamiEvent(
      endpoint,
      request,
      options.fetchImpl ?? fetch,
      options.timeoutMs ?? USAGE_ANALYTICS_TIMEOUT_MS,
    );
  } catch {
    return false;
  }
}

export async function trackUsageEvent(options: TrackUsageEventOptions): Promise<boolean> {
  if (!options.isPackaged || options.isSmokeMode) return false;

  const websiteId = options.websiteId.trim();
  const endpoint = options.endpoint.trim();
  const event = createUsageFeatureEvent(options.event);
  if (!websiteId || !endpoint || event === undefined) return false;

  try {
    const installId = options.installId ?? await readOrCreateUsageInstallId(
      getUsageInstallIdPath(options.userDataPath),
      { generateInstallId: options.generateInstallId },
    );
    const request = createUsageEventRequest({
      websiteId,
      installId,
      event,
      appVersion: options.appVersion,
      locale: options.locale,
    });
    return await sendUmamiEvent(
      endpoint,
      request,
      options.fetchImpl ?? fetch,
      options.timeoutMs ?? USAGE_ANALYTICS_TIMEOUT_MS,
    );
  } catch {
    return false;
  }
}
