import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig, ProxyInstance, ProxyWorkspace } from "../../shared/contracts";
import { parseLocalCacheText } from "../../shared/local-cache";
import { ensureDefaultLocalValues } from "../../shared/local-values";
import { isValidProxyWorkspace } from "../../shared/validation";
import { createDefaultWorkspace } from "../config/model";
import { migrateLocalServiceConfig } from "../config/config-store";

function cloneWorkspace(workspace: ProxyWorkspace): ProxyWorkspace {
  return JSON.parse(JSON.stringify(workspace)) as ProxyWorkspace;
}

function migrateWorkspace(value: unknown): ProxyWorkspace {
  const source = value as ProxyWorkspace;
  const sharedValues = { ...(source.sharedValues ?? {}) };
  if (Object.keys(sharedValues).length === 0) {
    for (const instance of source.instances) {
      try {
        Object.assign(sharedValues, parseLocalCacheText(instance.config.localText ?? ""));
      } catch {
        // Keep malformed legacy text out of the new shared-variable store.
      }
    }
  }
  return {
    version: 1,
    selectedInstanceId: source.selectedInstanceId,
    sharedValues: ensureDefaultLocalValues(sharedValues),
    instances: source.instances.map((instance) => {
      const legacyValues = instance.loginCache ?? instance.config.localValues;
      const config = { ...instance.config, localValues: {} };
      return { ...(instance as ProxyInstance), config, loginCache: { ...legacyValues } };
    }),
  };
}

/** 在验证工作区之前迁移每个实例里的旧版本地服务配置。 */
function migrateWorkspaceLocalService(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const workspace = value as Record<string, unknown>;
  if (!Array.isArray(workspace.instances)) return value;
  return {
    ...workspace,
    instances: workspace.instances.map((instance) => {
      if (typeof instance !== "object" || instance === null || Array.isArray(instance)) return instance;
      const record = instance as Record<string, unknown>;
      if (typeof record.config !== "object" || record.config === null || Array.isArray(record.config)) return instance;
      const config = record.config as Record<string, unknown>;
      if (config.localService === undefined) return instance;
      return { ...record, config: { ...config, localService: migrateLocalServiceConfig(config.localService) } };
    }),
  };
}

export class ProxyWorkspaceStore {
  public constructor(private readonly filePath: string) {}

  public async load(fallback: () => Promise<AppConfig>): Promise<ProxyWorkspace> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const migrated = createDefaultWorkspace(await fallback());
      await this.save(migrated);
      return cloneWorkspace(migrated);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error("Invalid proxy workspace", { cause: error });
    }
    parsed = migrateWorkspaceLocalService(parsed);
    if (!isValidProxyWorkspace(parsed)) throw new Error("Invalid proxy workspace");
    const migrated = migrateWorkspace(parsed);
    await this.save(migrated);
    return cloneWorkspace(migrated);
  }

  public async save(workspace: ProxyWorkspace): Promise<void> {
    if (!isValidProxyWorkspace(workspace)) throw new Error("Invalid proxy workspace");
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(workspace, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporaryPath, this.filePath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}
