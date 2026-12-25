# 应用启动与使用场景统计（自建 Umami）

应用启动成功且主窗口创建后，Electron 主进程向自建 Umami 发送一次 `/启动应用` 页面访问；进入工作区页面时发送 `/访问构建?route=build` 这类中文页面访问；核心功能操作发送 `/执行响应对比?result=success` 这类中文自定义事件。客户端使用持久化的匿名安装 UUID 作为 Umami 的独立访客 ID。

Umami 中展示的路径、标题和自定义事件名均为中文；`payload.data.event_name` 仍保留 `app_launch`、`page_view`、`compare_run` 等英文内部名，用于稳定查询，避免以后修改中文文案时破坏统计。

埋点只包含事件名、结果和页面路由，不上报账号、配置、Token、代理地址、请求参数、请求体、响应体、文件名、变量名或用户输入。

## 指标口径

| 指标 | 查看方式 | 口径 |
| --- | --- | --- |
| 每日启动次数 | Umami Pageviews，或下方 SQL | `/启动应用` 页面访问数 |
| 页面访问量 | Umami Pageviews，或下方 SQL | `/访问…` 页面访问数 |
| 功能使用次数 | Umami Events，或下方 SQL | 对应自定义事件数 |
| 月活设备数 | 下方 SQL | 近 30 天产生过 `/启动应用` 的不同 `distinct_id` |
| 版本分布 | 下方版本 SQL，或 Umami 事件属性 | 所有事件的 `app_version` 属性 |

- 同一设备一天启动多次会累计多次 Pageviews。
- Umami 后台的 Unique visitors 按会话去重，而会话 ID 会混入 IP、User-Agent 和轮换盐，因此它只是月活的近似值，不能当作精确设备数。
- 正式月活请使用 PostgreSQL 中 `session.distinct_id` 去重查询。
- 开发环境和 `--smoke` 模式不上报；macOS 点击 Dock 重新打开窗口不会重复统计。

## 在 Umami 后台查看

1. 网站选择 `Local Forwarder`，时间范围选择“今天”或“最近 24 小时”。
2. 查看 `页面`：会看到 `/启动应用`、`/访问构建`、`/访问响应对比` 等中文路径，不再是清一色的 `/page_view`。
3. 查看 `事件`：会看到 `启动代理`、`保存 Mock 规则`、`执行响应对比`、`执行加密` 等中文功能名。点击事件名可查看 `result` 分布。
4. 查看版本：进入 `事件` → `活动`，找到 `/启动应用`，点击右侧的数据图标查看 `app_version`；自定义事件可在 `事件` → `属性` 中选择事件名和 `app_version`。也可以使用下方版本分布 SQL。

页面访问与自定义事件在 Umami 中分类存储。页面访问继续计入 Pageviews、会话和活跃数据；功能操作作为自定义事件。若侧栏没有单独的“报告”入口，请在 `事件` 列表中点击具体事件查看属性，或使用下方 SQL。

页面访问在渲染器内按路由去重，React StrictMode 的重复 effect 不会重复计数；同一页面多次进入会分别计数。功能事件按操作结果上报 `success`、`failure` 或 `canceled`，其中 `canceled` 只用于用户明确取消的操作（如取消确认框、取消构建）。

### 按唯一 ID 查看全量活动历史

Umami 原生“活动”日志按单个 `session_id` 加载；同一安装 UUID 在不同日期或网络环境访问时会生成多个会话，因此单看活动日志只能看到当前会话。自建后台额外提供按 `session.distinct_id` 跨会话聚合的只读页面：

- 入口：`https://analytics.finbr.asia/activity-history/`，复用 Umami 后台的 Basic Auth。
- 列表页展示每个唯一 ID 的代理版本、会话数、事件数、首次和最近访问时间。
- 点击唯一 ID 可查看该安装的全部会话和全部事件明细，时间统一转换为 `Asia/Shanghai`，不截断历史记录。
- JSON 接口：`https://analytics.finbr.asia/activity-history/api/ids` 和 `https://analytics.finbr.asia/activity-history/api/history/<UUID>`。
- 页面和接口只读，服务只监听 `127.0.0.1:3001`，由 Caddy 做 HTTPS 与 Basic Auth；不会改变客户端埋点或安装包版本。

## 上报字段

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| `payload.id` | 匿名安装 UUID | Umami `distinct_id` |
| `payload.url` | `/启动应用?appVersion=2.1.17&platform=darwin&arch=arm64` | 页面访问标识 |
| `payload.title` | `启动应用` | 页面标题 |
| `payload.language` | `zh-CN` | 语言 |
| `payload.data.event_name` | `app_launch` | 稳定内部事件名 |
| `payload.data.event_label` | `启动应用` | 中文展示名 |
| `payload.data.app_version` | `2.1.17` | 版本分布 |
| `payload.data.platform` | `darwin` / `win32` | 平台分布 |
| `payload.data.arch` | `arm64` / `x64` | 架构分布 |
| `payload.data.os_version` | `15.2.0` | 系统版本分布 |
| `payload.data.locale` | `zh-CN` | 语言分布 |

页面访问事件：

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| `payload.url` | `/访问工作台?route=workbench` | 页面访问标识，Umami 页面报表显示中文路径 |
| `payload.title` | `访问工作台` | 页面标题 |
| `payload.data.event_name` | `page_view` | 稳定内部事件名 |
| `payload.data.event_label` | `访问工作台` | 中文展示名 |
| `payload.data.route` | `workbench` | 页面路由 |
| `payload.data.route_label` | `工作台` | 中文页面名 |
| `payload.data.app_version` | `2.1.17` | 版本分布 |

功能事件：

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| `payload.url` | `/保存 Mock 规则?result=success` | 自定义事件标识 |
| `payload.name` | `保存 Mock 规则` | Umami 自定义事件展示名 |
| `payload.data.event_name` | `mock_save` | 功能事件名 |
| `payload.data.event_label` | `保存 Mock 规则` | 中文展示名 |
| `payload.data.result` | `success` / `failure` / `canceled` | 操作结果 |
| `payload.data.result_label` | `成功` / `失败` / `已取消` | 中文结果 |
| `payload.data.app_version` | `2.1.17` | 版本分布 |

### 事件清单

| 分类 | 内部事件名（Umami 展示中文） |
| --- | --- |
| 页面 | `page_view` → `访问工作台`、`访问构建`、`访问响应对比` 等 |
| 代理 | `proxy_start` → `启动代理`，`proxy_stop` → `停止代理`，其余为 `启动全部代理`、`停止全部代理`、`新增代理环境`、`复制代理环境`、`重命名代理环境`、`删除代理环境`、`切换代理环境` |
| 请求 | `request_send` → `发送请求` |
| Mock | `mock_save` → `保存 Mock 规则`，`mock_test` → `测试 Mock 规则`，其余为新增、删除、启停、排序、清空和快速创建 |
| 缓存 | `cache_save` → `保存缓存`，`cache_add` → `新增缓存`，其余为删除、清空、导入和导出 |
| 构建 | `build_encrypt` → `执行加密`，`build_decrypt` → `执行解密`，`build_cancel` → `取消构建` |
| JSON | `json_import` → `导入 JSON`，`json_format` → `格式化 JSON`，其余为复制、清空和导出图片 |
| 响应对比 | `compare_run` → `执行响应对比`，`compare_export` → `导出对比结果` |
| 字符串 | `string_run` → `执行字符串处理`，`string_copy` → `复制字符串结果`，`string_clear` → `清空字符串` |
| 设置与更新 | `theme_change` → `切换主题`，`config_export` → `导出配置`，其余为检查、下载、安装和取消更新 |
| 活动日志 | `logs_clear` → `清空活动日志`，`logs_export` → `导出活动日志` |

Umami v3.5 的 `/api/send` 没有客户端 `sessionId` 字段；会话由服务端根据 `payload.id`、IP、User-Agent 等生成。请求 3 秒超时，失败静默丢弃，不重试，也不阻塞启动。

## 数据流

```text
Local Forwarder 主进程
  -> https://analytics.finbr.asia/api/send
  -> Caddy（后台页面 Basic Auth；API 由 Umami 自身鉴权）
  -> Umami 3.5.0 + PostgreSQL（Docker，仅绑定 127.0.0.1:3000）
  -> Umami 后台或 PostgreSQL 只读查询
```

## 部署 Umami

以下步骤从本地项目目录发起，容器运行在腾讯云生产服务器。服务器需要 Docker、Docker Compose v2、`curl`、`openssl` 和部署账号权限。

### 1. DNS 与网络

1. 添加 DNS A 记录：`analytics.finbr.asia` 指向 `43.142.243.244`。
2. 确认安全组已开放 `80/443`，但不要开放 Umami 的 `3000` 端口。
3. 确认部署账号可以执行 `docker compose`，或具备 `sudo -n docker` 免交互权限。部署脚本会在直接访问 Docker 失败时自动回退到 `sudo -n`。

### 2. 一键部署容器

在项目根目录执行：

```bash
TENCENT_SSH_HOST=43.142.243.244 \
TENCENT_SSH_USER=deploy \
TENCENT_SSH_KEY="$HOME/.ssh/finbr_update_deploy_20261114_ed25519" \
./scripts/deploy-umami.sh
```

脚本会写入 `/srv/local-forwarder-umami/`，生成权限为 `0600` 的 `.env`，固定使用 `umamisoftware/umami:3.5.0`，启动 PostgreSQL 和 Umami，并轮询 `/api/heartbeat` 与数据库健康状态最多 30 次。它不会修改生产 Caddyfile。

如需换目录，设置 `UMAMI_DEPLOY_ROOT`。首次部署后请备份 `.env`；`POSTGRES_PASSWORD` 丢失后不能直接重新生成。

默认使用 Docker Hub 的 `umamisoftware/umami:3.5.0`，可通过腾讯云 Docker Hub 镜像加速拉取。如该镜像也不可用，再把 `.env` 的 `UMAMI_IMAGE` 换成可访问的 Umami 3.5.x 镜像。不要使用 MySQL 或 SQLite 变体。

手工部署时可把 `deploy/umami/` 上传到该目录，复制 `.env.example` 为 `.env`，并生成三个密钥：

```bash
openssl rand -hex 24  # POSTGRES_PASSWORD
openssl rand -hex 32  # UMAMI_APP_SECRET
openssl rand -hex 32  # UMAMI_TWO_FACTOR_ENCRYPTION_KEY
docker compose up -d
```

### 3. Caddy 反向代理与后台密码

把 `deploy/umami/Caddyfile.example` 的站点块加入现有 Caddyfile。先在服务器生成后台密码哈希：

```bash
caddy hash-password --plaintext '替换成你的后台密码'
```

把完整输出（以 `$2a$` 开头）替换模板里的 `REPLACE_WITH_CADDY_PASSWORD_HASH`，然后校验并重载：

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

Basic Auth 只保护后台页面和静态资源；`/api/*` 直接交给 Umami 自身鉴权，其中 `POST /api/send` 是客户端唯一无需 Umami 登录的采集端点。`/api/send` 还限制了 16 KB 请求体。

### 4. 创建 Umami 网站

1. 打开 `https://analytics.finbr.asia`，首次登录默认账号为 `admin`、密码为 `umami`，登录后立即修改密码。
2. 新增网站，名称填写 `Local Forwarder`，域名填写 `local-forwarder.local`。
3. 复制该网站的 Website ID（UUID）。

### 5. 写入 Website ID 并重新打包

把 Website ID 填入 `electron/usage-analytics.ts` 的 `USAGE_ANALYTICS_WEBSITE_ID`，然后重新构建安装包。该值留空时生产环境不会发起上报。

临时验证已打包应用时，可以在启动进程的环境中设置 `LOCAL_FORWARDER_UMAMI_WEBSITE_ID` 和 `LOCAL_FORWARDER_UMAMI_ENDPOINT` 覆盖配置。这两个变量在运行时读取，不会在 `npm run build` 时写入安装包；正式发布仍应填写 `USAGE_ANALYTICS_WEBSITE_ID` 常量并重新打包。

## 部署全量活动历史服务

历史页面是独立的本机只读服务，源码和 systemd 单元位于：

- `deploy/umami/history/server.py`
- `deploy/umami/history/local-forwarder-umami-history.service`

服务以 `deploy` 用户运行，通过 `sudo -n docker compose exec` 查询现有 `database` 容器，只绑定 `127.0.0.1:3001`。它不复制数据库密码，不提供写入接口，并在查询前严格校验 `distinct_id` 为 UUID。

```bash
# 在本地上传文件和安装 systemd 单元
scp deploy/umami/history/server.py \
  deploy@43.142.243.244:/srv/local-forwarder-umami/history/server.py
scp deploy/umami/history/local-forwarder-umami-history.service \
  deploy@43.142.243.244:/tmp/local-forwarder-umami-history.service
ssh deploy@43.142.243.244 \
  'sudo -n install -m 0644 /tmp/local-forwarder-umami-history.service /etc/systemd/system/ && sudo -n systemctl daemon-reload && sudo -n systemctl enable --now local-forwarder-umami-history'
```

在 `analytics.finbr.asia` 站点块中增加历史路由；`deploy/umami/Caddyfile.example` 中有两处 `REPLACE_WITH_CADDY_PASSWORD_HASH`，都要替换成与 Umami 后台相同的密码哈希：

```caddyfile
@history path /activity-history /activity-history/*
handle @history {
	basic_auth {
		admin <与 Umami 后台相同的密码哈希>
	}
	reverse_proxy 127.0.0.1:3001
}
```

校验并重载：

```bash
sudo -n caddy validate --config /etc/caddy/Caddyfile
sudo -n systemctl reload caddy
```

上线验证：

```bash
# 应返回 401
curl -I https://analytics.finbr.asia/activity-history/

# 带上现有后台 Basic Auth 后应返回 200
curl -fsS -u 'admin:<后台密码>' https://analytics.finbr.asia/activity-history/api/ids
curl -fsS -u 'admin:<后台密码>' \
  https://analytics.finbr.asia/activity-history/api/history/ecf29cce-23c1-4318-8a94-741854f0bff0
```

## 上线验证

服务端接收验证（Website ID 换成实际值）：

```bash
curl -i -X POST https://analytics.finbr.asia/api/send \
  -A 'Mozilla/5.0 (compatible; LocalForwarder)' \
  -H 'content-type: application/json' \
  -d '{"type":"event","payload":{"website":"<WEBSITE_ID>","hostname":"local-forwarder","url":"/启动应用?appVersion=2.1.17&platform=darwin&arch=arm64","referrer":"","title":"启动应用","language":"zh-CN","id":"00000000-0000-4000-8000-000000000001","data":{"event_name":"app_launch","event_label":"启动应用","app_version":"2.1.17","platform":"darwin","arch":"arm64","os_version":"15.2.0","locale":"zh-CN"}}}'
```

正常返回 `200`，并包含服务端生成的 `sessionId` 和 `visitId`。Umami 默认过滤机器人 User-Agent；直接用 curl 或 Node 的默认 UA 可能只返回 `{"beep":"boop"}` 而不入库，所以验证请求必须使用上面的 `-A`。随后检查最新记录：

```bash
cd /srv/local-forwarder-umami
docker compose exec -T database psql -U umami -d umami -c \
  "SELECT url_path, url_query, created_at FROM website_event ORDER BY created_at DESC LIMIT 5;"
```

安装包验证时启动应用，确认用户数据目录下生成 `usage-install-id`，并且后台 Pageviews 增加一次。再次启动会增加 Pageviews，但不会改变该安装的 UUID。

## 常用查询

在服务器执行：

```bash
cd /srv/local-forwarder-umami
docker compose exec -T database psql -U umami -d umami
```

以下查询把 `<WEBSITE_ID>` 替换为实际 UUID 后执行。

### 近 30 天每日启动次数

```sql
SELECT (e.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
       count(*)::int AS launches
FROM website_event e
WHERE e.website_id = '<WEBSITE_ID>'
  AND EXISTS (
    SELECT 1 FROM event_data launch
    WHERE launch.website_event_id = e.event_id
      AND launch.website_id = e.website_id
      AND launch.data_key = 'event_name'
      AND launch.string_value = 'app_launch'
  )
  AND e.created_at >= now() - interval '30 days'
GROUP BY 1
ORDER BY 1;
```

### 近 30 天页面访问分布

```sql
SELECT d.string_value AS route,
       count(*)::int AS views,
       count(DISTINCT s.distinct_id)::int AS devices
FROM website_event e
JOIN "session" s
  ON s.session_id = e.session_id
 AND s.website_id = e.website_id
JOIN event_data d
  ON d.website_event_id = e.event_id
 AND d.website_id = e.website_id
WHERE e.website_id = '<WEBSITE_ID>'
  AND EXISTS (
    SELECT 1 FROM event_data page_view
    WHERE page_view.website_event_id = e.event_id
      AND page_view.website_id = e.website_id
      AND page_view.data_key = 'event_name'
      AND page_view.string_value = 'page_view'
  )
  AND e.created_at >= now() - interval '30 days'
  AND d.data_key = 'route'
GROUP BY d.string_value
ORDER BY views DESC;
```

### 近 30 天功能事件次数与结果

```sql
SELECT event_name.string_value AS event_name,
       coalesce(result.string_value, 'none') AS result,
       count(*)::int AS events,
       count(DISTINCT s.distinct_id)::int AS devices
FROM website_event e
JOIN "session" s
  ON s.session_id = e.session_id
 AND s.website_id = e.website_id
JOIN event_data event_name
  ON event_name.website_event_id = e.event_id
 AND event_name.website_id = e.website_id
 AND event_name.data_key = 'event_name'
LEFT JOIN event_data result
  ON result.website_event_id = e.event_id
 AND result.website_id = e.website_id
 AND result.data_key = 'result'
WHERE e.website_id = '<WEBSITE_ID>'
  AND event_name.string_value NOT IN ('app_launch', 'page_view')
  AND e.created_at >= now() - interval '30 days'
GROUP BY event_name.string_value, result.string_value
ORDER BY events DESC;
```

### 近 30 天月活设备数

```sql
SELECT count(DISTINCT s.distinct_id)::int AS monthly_active_devices
FROM "session" s
JOIN website_event e
  ON e.session_id = s.session_id
 AND e.website_id = s.website_id
WHERE s.website_id = '<WEBSITE_ID>'
  AND EXISTS (
    SELECT 1 FROM event_data launch
    WHERE launch.website_event_id = e.event_id
      AND launch.website_id = e.website_id
      AND launch.data_key = 'event_name'
      AND launch.string_value = 'app_launch'
  )
  AND e.created_at >= now() - interval '30 days'
  AND s.distinct_id IS NOT NULL;
```

如需统计自然月，把时间条件改为：

```sql
e.created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'
```

### 近 30 天版本分布

```sql
SELECT version.string_value AS app_version,
       count(*)::int AS launches,
       count(DISTINCT s.distinct_id)::int AS devices
FROM website_event e
JOIN "session" s
  ON s.session_id = e.session_id
 AND s.website_id = e.website_id
JOIN event_data version
  ON version.website_event_id = e.event_id
 AND version.website_id = e.website_id
 AND version.data_key = 'app_version'
WHERE e.website_id = '<WEBSITE_ID>'
  AND EXISTS (
    SELECT 1 FROM event_data launch
    WHERE launch.website_event_id = e.event_id
      AND launch.website_id = e.website_id
      AND launch.data_key = 'event_name'
      AND launch.string_value = 'app_launch'
  )
  AND e.created_at >= now() - interval '30 days'
GROUP BY version.string_value
ORDER BY launches DESC;
```

如果只想看某个版本的功能使用情况，在功能事件查询中加入：

```sql
AND EXISTS (
  SELECT 1 FROM event_data version
  WHERE version.website_event_id = e.event_id
    AND version.website_id = e.website_id
    AND version.data_key = 'app_version'
    AND version.string_value = '2.1.17'
)
```

### 启动画像分布

```sql
SELECT d.data_key,
       d.string_value,
       count(*)::int AS launches,
       count(DISTINCT s.distinct_id)::int AS devices
FROM website_event e
JOIN "session" s
  ON s.session_id = e.session_id
 AND s.website_id = e.website_id
JOIN event_data d
  ON d.website_event_id = e.event_id
 AND d.website_id = e.website_id
WHERE e.website_id = '<WEBSITE_ID>'
  AND EXISTS (
    SELECT 1 FROM event_data launch
    WHERE launch.website_event_id = e.event_id
      AND launch.website_id = e.website_id
      AND launch.data_key = 'event_name'
      AND launch.string_value = 'app_launch'
  )
  AND e.created_at >= now() - interval '30 days'
  AND d.data_key IN ('app_version', 'platform', 'arch', 'os_version', 'locale')
GROUP BY d.data_key, d.string_value
ORDER BY d.data_key, launches DESC;
```

## 运维

```bash
cd /srv/local-forwarder-umami
docker compose ps
docker compose logs --tail=100 umami
docker compose restart umami
docker compose exec -T database pg_dump -U umami umami > umami-backup.sql
```

升级 Umami 时先确认新镜像标签可用，再修改 `.env` 的 `UMAMI_IMAGE`，执行 `docker compose pull && docker compose up -d`，最后确认 `/api/heartbeat` 和后台登录正常。不要改成 MySQL 或 SQLite 镜像。

## 隐私边界

- 客户端只发送随机安装 UUID、版本、平台、架构、系统版本、语言，以及白名单事件名、操作结果和页面路由。
- 请求使用固定的 `User-Agent: Mozilla/5.0 (compatible; LocalForwarder)`，不回传浏览器或系统原始 User-Agent，并避免被 Umami 的机器人过滤静默丢弃。
- 不发送账号、设备名、硬件指纹、配置、Token、代理地址，也不发送被调试请求的请求头、请求体或响应内容。
- 删除 `usage-install-id` 或重装应用会被视为新的安装设备。
- Umami 服务端仍会看到连接 IP；如启用 GeoIP 或边缘地区头，会记录粗粒度地区。自定义上报字段中不包含 IP 或原始 User-Agent。
