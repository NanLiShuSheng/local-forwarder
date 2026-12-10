/** 本地服务转发目标；只保留主机、端口和传输协议。 */
export interface LocalServiceRouteTarget {
  host: string;
  port: number;
  transport: "tcp" | "http";
}

export interface LocalServiceRouteParseResult {
  route?: LocalServiceRouteTarget;
  error?: string;
}

/**
 * 解析本地服务路由地址。
 * 支持 `host:port`、`tcp://host:port` 和 `http://host:port`；
 * 未写协议时按 TCP 处理，不允许携带路径、查询参数或凭据。
 */
export function parseLocalServiceRouteAddress(value: string): LocalServiceRouteParseResult {
  const trimmed = value.trim();
  if (trimmed === "") return { error: "路由地址不能为空" };

  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `tcp://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: `路由地址无效：${trimmed}` };
  }

  const transport = url.protocol.slice(0, -1).toLowerCase();
  if (transport !== "tcp" && transport !== "http") {
    return { error: "路由地址只支持 tcp:// 或 http:// 协议" };
  }
  if (url.username !== "" || url.password !== "") {
    return { error: "路由地址不能包含用户名或密码" };
  }
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    return { error: "路由地址不能包含路径、查询参数或片段" };
  }
  if (url.port === "") return { error: "路由地址必须包含端口" };

  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { error: "路由端口必须是 1-65535 的整数" };
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host.trim() === "") return { error: "路由地址必须包含主机名或 IP" };

  return {
    route: {
      host,
      port,
      transport,
    },
  };
}
