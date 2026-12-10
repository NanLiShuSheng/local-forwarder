import type { LocalServiceConfig, LocalServiceStatus, LocalServiceTestRequest, LocalServiceTestResponse } from "../../shared/contracts";
import { DEFAULT_LOCAL_SERVICE_ROUTE_ADDRESS } from "../../shared/config-defaults";
import path from "node:path";
import { H5JyService } from "./h5jy-service";
import { H5JY_LOGIN_ACTIONS, loadH5JyConfig } from "./h5jy-config";
import { getParam, maskSensitiveParams, setParam } from "./params";
import { loadPswCodeConfig } from "./pswcode-config";
import { PswCodeService } from "./pswcode-service";
import { parseLocalServiceRouteAddress, type LocalServiceRouteTarget } from "./route-address";

export type LocalServiceInterceptResult =
  | { response: Record<string, unknown> }
  | { params: Record<string, string>; modified: boolean; decryptedFields?: string[]; route?: LocalServiceRouteTarget };

export interface LocalServiceInterceptOptions {
  login?: boolean;
}

/** 本地服务的运行参数；内置配置目录由 Electron 主进程或测试显式传入。 */
export interface LocalServiceOptions {
  configDirectory?: string;
}

function normalizeConfig(config: LocalServiceConfig | undefined): LocalServiceConfig {
  return {
    enabled: config?.enabled === true,
    encryptionDirectory: typeof config?.encryptionDirectory === "string" ? config.encryptionDirectory.trim() : "",
    routeAddress: typeof config?.routeAddress === "string" ? config.routeAddress.trim() : DEFAULT_LOCAL_SERVICE_ROUTE_ADDRESS,
  };
}

/**
 * 从用户选择的加密目录推导 hscomm32 资源根目录。
 * 兼容选择 hscomm32 根目录、openssl 子目录、module 子目录或 download 目录。
 */
export function resolveLocalServiceProjectPath(encryptionDirectory: string | undefined): string | undefined {
  const trimmed = encryptionDirectory?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  let candidate = path.resolve(trimmed);
  if (["openssl", "module", "download"].includes(path.basename(candidate).toLowerCase())) {
    candidate = path.dirname(candidate);
  }
  return candidate;
}

function emptyStatus(config: LocalServiceConfig): LocalServiceStatus {
  const route = parseLocalServiceRouteAddress(config.routeAddress);
  return {
    enabled: config.enabled,
    routeAddress: config.routeAddress,
    ...(route.error === undefined ? {} : { routeError: route.error }),
    h5jy: { configured: false, modulusCount: 0, privateKeyCount: 0, error: "尚未加载" },
    pswCode: { configured: false, error: "尚未加载" },
  };
}

/**
 * 本地服务统一入口：按 Action 分发 H5JY 与 PSWCode。
 * 只有 enabled=true 时参与请求拦截；测试接口不受启用开关限制。
 */
export class LocalService {
  private config: LocalServiceConfig;
  private readonly h5jy = new H5JyService();
  private readonly pswCode = new PswCodeService();
  private statusSnapshot: LocalServiceStatus;
  private loaded = false;
  private readonly configDirectory: string;
  private route: LocalServiceRouteTarget | undefined;
  private routeError: string | undefined;
  private reloadQueue: Promise<LocalServiceStatus> = Promise.resolve(emptyStatus(normalizeConfig(undefined)));

  public constructor(config?: LocalServiceConfig, options: LocalServiceOptions = {}) {
    this.config = normalizeConfig(config);
    this.configDirectory = path.resolve(options.configDirectory ?? path.resolve(process.cwd(), "resources", "local-service"));
    this.statusSnapshot = emptyStatus(this.config);
    void this.reload().catch(() => undefined);
  }

  /** 替换配置并重新读取内置 INI 与加密目录；配置错误只体现在状态中。 */
  public configure(config: LocalServiceConfig | undefined): Promise<LocalServiceStatus> {
    this.config = normalizeConfig(config);
    this.loaded = false;
    return this.reload();
  }

  public reload(): Promise<LocalServiceStatus> {
    const operation = async (): Promise<LocalServiceStatus> => {
      const current = this.config;
      const route = parseLocalServiceRouteAddress(current.routeAddress);
      const projectDirectory = resolveLocalServiceProjectPath(current.encryptionDirectory);
      const [h5jy, pswCode] = await Promise.all([
        loadH5JyConfig(path.join(this.configDirectory, "H5JY.ini"), projectDirectory),
        loadPswCodeConfig(path.join(this.configDirectory, "PSWCode.ini")),
      ]);
      this.h5jy.configure(h5jy);
      this.pswCode.configure(pswCode);
      this.route = route.route;
      this.routeError = route.error;
      this.statusSnapshot = {
        enabled: current.enabled,
        routeAddress: current.routeAddress,
        ...(route.error === undefined ? {} : { routeError: route.error }),
        h5jy: {
          configured: h5jy.pairs.length > 0 && h5jy.error === undefined,
          modulusCount: h5jy.modulusCount,
          privateKeyCount: h5jy.privateKeyCount,
          ...(h5jy.error === undefined ? {} : { error: h5jy.error }),
        },
        pswCode: this.pswCode.status(),
      };
      this.loaded = true;
      return this.status();
    };
    const result = this.reloadQueue.then(operation, operation);
    this.reloadQueue = result.catch(() => emptyStatus(this.config));
    return result;
  }

  public status(): LocalServiceStatus {
    return JSON.parse(JSON.stringify(this.statusSnapshot)) as LocalServiceStatus;
  }

  public getConfig(): LocalServiceConfig {
    return { ...this.config };
  }

  public projectDirectory(): string | undefined {
    return resolveLocalServiceProjectPath(this.config.encryptionDirectory);
  }

  /** 代理请求入口；禁用或未命中本地 Action 时原样返回参数。 */
  public intercept(params: Record<string, string>, _options: LocalServiceInterceptOptions = {}): LocalServiceInterceptResult {
    if (!this.config.enabled) return { params, modified: false };
    return this.dispatch(params);
  }

  private dispatch(params: Record<string, string>): LocalServiceInterceptResult {
    const action = getParam(params, "Action")?.trim();
    if (action === undefined || action === "") return { params, modified: false };
    if (action === this.pswCode.generateAction()) return { response: this.pswCode.generateResponse() };
    if (action === this.pswCode.verifyAction()) return { response: this.pswCode.verifyResponse(params) };
    if (action === "40141") return { response: this.h5jy.generateModulusResponse() };
    if (action === "40143") {
      const checked = this.h5jy.handleCheckPassword(params);
      if (checked.error !== undefined) return { response: { ErrorNo: "-1", ErrorMessage: checked.error } };
      if (this.route === undefined) return { response: this.routeErrorResponse() };
      return { params: checked.params, modified: true, decryptedFields: checked.decryptedFields, route: this.route };
    }
    if (H5JY_LOGIN_ACTIONS.has(action)) {
      if (action === "100" || action === "104") {
        const verification = this.pswCode.verifyResponse(params);
        if (verification.ErrorNo !== "0") return { response: verification };
      }
      const decrypted = this.h5jy.decryptParams(params);
      if (decrypted.error !== undefined) return { response: { ErrorNo: "-1", ErrorMessage: decrypted.error } };
      if (this.route === undefined) return { response: this.routeErrorResponse() };
      return {
        params: decrypted.params,
        modified: decrypted.decryptedFields.length > 0,
        decryptedFields: decrypted.decryptedFields,
        route: this.route,
      };
    }
    return { params, modified: false };
  }

  private routeErrorResponse(): Record<string, unknown> {
    return { ErrorNo: "-1", ErrorMessage: this.routeError ?? "路由地址未配置" };
  }

  /** 测试接口：不实际转发，返回本地响应或改写后的参数（密码字段脱敏）。 */
  public async test(request: LocalServiceTestRequest): Promise<LocalServiceTestResponse> {
    const started = Date.now();
    if (!this.loaded) await this.reload();
    const params = { ...request.params };
    setParam(params, "Action", request.action);
    const result = this.dispatch(params);
    if ("response" in result) {
      const errorNo = typeof result.response.ErrorNo === "string" ? result.response.ErrorNo : undefined;
      const ok = errorNo === undefined || errorNo === "0";
      return {
        ok,
        ...(ok ? {} : { error: typeof result.response.ErrorMessage === "string" ? result.response.ErrorMessage : "本地服务器返回失败" }),
        action: request.action,
        modified: false,
        body: JSON.stringify(result.response, null, 2),
        durationMs: Date.now() - started,
      };
    }
    return {
      ok: true,
      action: request.action,
      modified: result.modified,
      body: JSON.stringify(maskSensitiveParams(result.params), null, 2),
      decryptedFields: result.decryptedFields,
      durationMs: Date.now() - started,
    };
  }
}
