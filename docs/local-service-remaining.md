# 本地服务器实现与验证记录

更新时间：2026-12-14

## 实现状态

- 已新增 `src/core/local-service/`，实现 H5JY、PSWCode、路由地址和本地 HTTP 服务。
- 已内置 `resources/local-service/H5JY.ini` 和 `resources/local-service/PSWCode.ini`，不向用户暴露这两个配置文件。
- 本地服务界面只配置：
  - 加密目录
  - 路由地址
- 已接入 Electron IPC、preload、导航和运行时生命周期；启用后启动 App 会自动监听 `0.0.0.0:7778`。
- 已从“工具”Tab 移到“运行”Tab，位于“Mock 数据”之后，页面名称为“本地服务器”。
- 页面使用一个顶部开关统一启停；加密目录和路由地址修改后自动保存，运行中修改会自动重启服务。
- 页面提供局域网地址、在线连接表、实时日志；日志表格和详情弹窗与“活动”页一致，支持筛选/搜索、JSON 可视化和快速 Mock。
- 局域网地址按网卡类型标记为“WiFi 网卡”和“本地网卡”，并显示对应网卡名；WiFi 地址优先排列。
- 右上角使用文字按钮控制本地服务器：未开启时显示“打开服务”，开启后显示“关闭服务”。
- 连接列表按设备 IP 聚合，同一手机反复重连或并发建立多个 TCP socket 时只保留一条记录，并沿用原记录 ID。
- 同一设备的所有 socket 都关闭后才标记为“断开”；断开后保留在列表中，并冻结断开时的持续时间和流量，最多保留最近 100 台设备。
- 本地服务独立于代理实例的 8080/808x 监听；停止代理不会中断手机访问。
- 已修复：加密目录选择 `hscomm32/download`、`hscomm32/openssl` 或 `hscomm32/module` 时，统一按 `hscomm32` 根目录加载 `openssl/public*.txt` 和 `openssl/private*.pem`。
- 已修复：保存请求、Mock 等无关配置时，不再停止并重启正在运行的本地服务器；只有 `localService` 配置变化时才重启。

## 为什么 Win 版能连接、proxy 不能

- Win 版 `server.ini` 中配置的是 `Port=7778`，实际监听由 `TOLServer` 完成，不是普通 HTTP Server。
- Win 版日志包含 `TOLServer.DoAcceptEx`、`TOLServer.CheckAcceptEx`、`TOLServer.OnUserClose`，说明它走的是原始 TCP Accept 和 TZT 会话。
- 手机首包是 `DD 07 ...` 开头的 TZT 二进制帧；Win 版直接按 TZT 会话处理，所以能建立连接，手机端连接列表也会出现。
- 旧 proxy 在 7778 使用 `http.createServer`，Node HTTP parser 会把 `DD 07` 判为非法 HTTP 请求并直接断开。表现就是手机 TCP 能连上，但没有业务响应，也不会注册到连接列表。
- 现改为 `net.createServer` 首包分流：HTTP 方法请求转内部 `HttpProxy`，其他二进制首包原样转发到配置路由 `123.103.83.98:7777`。这与 Win 版 `TOLServer` 的行为一致，不需要额外补一份“连接列表数据”。

## 当前本机配置

- 配置文件：`/Users/hdw/Library/Application Support/local-forwarder/proxy-instances.json`
- 当前实例：`XET`
- 实例 ID：`proxy-9091e8a7-33cd-4f63-ae9c-1f1a34e02289`
- 代理端口：`8081`
- 本地服务：已启用
- 加密目录：`/Users/hdw/Desktop/hscomm32/download`
- 路由地址：`123.103.83.98:7777`
- 本机局域网地址：
  - `en0` → `192.168.70.214`（WiFi 网卡）
  - `en7` → `192.168.33.134`（本地网卡）

## 已验证

### 构建与安装

- `npm test`：784 项测试，783 通过，1 跳过，0 失败。
- `npm run package:x64`：成功。
- 产物：
  - `/Users/hdw/proxy/dist/mac/Local Forwarder.app`
  - `/Users/hdw/proxy/release/Local-Forwarder-3.1.8-mac.dmg`
- 已覆盖安装到 `/Applications/Local Forwarder.app`，安装后 `app.asar` 哈希与构建目录一致。
- 启动后 `lsof` 显示 `Local Forwarder` 监听 `*:7778`。

### 本地与局域网接口

- `GET/POST http://127.0.0.1:7778/reqxml?Action=40141`：HTTP 200，返回 `ErrorNo: "0"` 和 `Modulus`。
- `http://192.168.70.131:7778/reqxml?Action=40141`：HTTP 200，返回 `ErrorNo: "0"` 和 `Modulus`。
- `GET http://127.0.0.1:7778/DownLoad/.project.d`：HTTP 200，`content-type: application/binary`，667 字节。
- 已用 `public01.txt` 的模数和 `RSA_PKCS1_PADDING` 构造 `40143` 请求，本地成功解密并改写为 `Action=44050`，随后转发到 `123.103.83.98:7777`。
- 远端返回 `ACTION=44050`、`ERRORNO=-989930`、`ERRORMESSAGE=连接不通畅，请稍后重试！[S5551]`。该响应证明请求已经到达配置的远端路由；这是远端业务响应，不是本地解密或转发失败。
- `nc -vz 123.103.83.98 7777` 连接成功。该端口是原始 TCP 协议，直接对它执行 HTTP `curl` 超时属于预期现象。
- `41092`：HTTP 200，返回验证码 PNG、`CodeToken` 和 `CheckKEY`；用令牌中的答案调用 `41093` 返回 `ErrorNo: "0"`。

### 原始 TCP 转发

- 本地服务测试 7/7 通过，包含 `DD 07` 二进制首包透传、连接聚合和请求日志用例。
- 安装 3.1.8 后，`lsof` 观察到 `Local Forwarder` 监听 `*:7778`，并同时存在：
  - `192.168.70.131:7778 -> 192.168.70.63:65048`（手机到本地服务）
  - `192.168.33.134:55109 -> 123.103.83.98:7777`（本地服务到真实路由）
- 这两条 ESTABLISHED 连接说明手机 TCP 已经由 proxy 转发到真实路由；本地服务器连接列表按客户端 IP 聚合展示，不再依赖上游 TZT 会话注册。

### 连接列表去重

- 旧实现每接受一个 TCP socket 就新建一条连接记录，手机端并行请求或重连时会不断新增记录。
- 现实现以规范化后的客户端 IP 作为设备键，记录内维护同一设备的 socket 集合。
- 同一 IP 首次接入、断开后重连、同时建立多个请求连接，都复用同一条设备记录。
- 连接时间按最近一次接入刷新；所有 socket 关闭后才显示“断开”，流量和持续时间在断开时冻结。

### 请求日志

- 旧安装包在日志 JSON 中写入 `frameHex` 和 `framePreview`，页面会显示二进制十六进制内容。
- 现实现按 TZT 帧头中的 payload 长度聚合 TCP chunk，只记录完整请求帧。
- 支持 `B707`、`DD07` 和 `E007` 帧头；手机真实业务帧使用 `DD07/E007`。
- 已还原 Win 版 `DD07/E007` 业务 Body 的加密格式：4 字节随机数 + 3 字节校验 + RC4 密文 + 3 字节尾部校验；明文的 K/V 可能是 zlib 压缩，两种形式都会自动识别。
- Body 头尾不是随机数：对 RC4 密文计算标准 CRC32 后，头部 3 字节分别为 `crc[0]^0x5f`、`swapNibble(crc[1])`、`swapNibble(crc[2])`，尾部 3 字节分别为 `crc[1]^0x74`、`crc[2]^0x7a`、`crc[3]^0x74`。该算法已在 Mac 版带符号 `tztMacOSBase` 的 `tztEncryptData2013` 中确认，并用真实 Win 请求样本逐字节验证。
- RC4 不是标准初态：Win 版初始化 `S[i] = i + 1`，等价于把标准的 `0..255` 状态整体旋转一位；使用标准 RC4 会得到乱码。
- 请求密钥把 Body 前 4 个随机字节写入基础密钥的位置 `1/2/4/7`；应答密钥写入位置 `0/2/3/6`。基础密钥为 `30123986980765266589765895232064`，已内置，不需要用户配置。
- 请求 `Action` 以帧头为准；`Reqno` 优先取 K/V 中的 `Reqno/ReqNo`，否则取 `ReqTag` 第二个 `=` 分段。日志 JSON 的 `request` 中包含 `Action`、`Reqno` 和全部解密后的业务入参。
- `B707` 继续走内置 TZT codec 兼容解析；`DD07/E007` 不套用 `B707` 的编码格式。
- `DD07/E007 Action=46` 是链路控制帧，不进入请求日志，帧仍按原协议正常转发。
- `DD07/E007 Action=255` 是客户端页面资源下载，由本地服务器直接读取所选加密目录下的 `DownLoad`，不回源；文件不存在或目录缺失时返回 `ErrorNo=-202007`。该 Action 不进入请求日志。
- `Action=255` 成功应答必须与 Win 版完全一致：DD07/E007 应答头 offset 6 仍为 `255`；业务 K/V 顺序为 `Action、Reqno、ErrorNo、BinData、Volume、iPhoneKey`；`ErrorNo` 是完整 `.d` 文件长度；`BinData` 是完整 `.d` 文件（包括末尾 4 字节 CRC32）的 Base64；`Volume` 是完整 `.d` 文件的 CRC32，正常资源固定为 `558161692`；`Reqno` 原样回传请求中的完整值，不能取第二个 `=` 分段；请求中的 `IphoneKey` 以 `iPhoneKey` 原样回传。
- `.d` 文件末尾 4 字节是资源内容的 CRC32，不是要从应答中删除的额外数据。Win 版日志 `2021-07-26.txt` 中的 `yanjiu-banner.png.d` 应答长度 `39972` 与文件长度、Base64 解码后的 SHA-256 完全一致，已据此验证。
- Win 版 `DD07` 应答中 Data 后的 6 字节元数据为 `00 00` + 小端 u32 的压缩前 K/V 长度；未压缩时为全零。Mac 版 `tztConvertStreamToStruct2013` 会读取该长度决定是否解压。真实 `Reqno` 形如 `4437009312=0=0=0=0=9366.843==/vue/...=9=4`，必须整串回传。
- `B707` 与 HTTP 静态文件仍按原协议处理。启动、连接、断开、上游连接等系统日志也全部不进入请求日志。
- 上游应答同样解密；找到同一连接、同一 `Reqno` 的请求时，应答会合并回请求日志（`responseData`），并计算 `durationMs`，页面一条记录即可同时查看请求参数和应答数据。找不到请求的应答仍作为独立 `kind: "response"` 日志保留。
- 日志表格列为“时间 / 级别 / 事件 / 状态 / 耗时 / 操作”，筛选为“全部 / 请求 / 错误”；点击任意一行打开与活动页相同的详情弹窗，支持上一条/下一条、全屏、复制、JSON 可视化和快速 Mock，命中 Mock 的请求显示 MOCK 标记。
- 日志主信息格式为 `TZT 请求 · Action=3010 · Reqno=6` 和 `TZT 应答 · Action=3010 · Reqno=6 · ErrorNo=0`；不再显示帧类型、字节数、元数据或任何密文/十六进制内容。
- 帧跨多个 chunk 时等待完整帧后再记录；一个 chunk 包含多帧时逐帧记录；连接关闭时残留数据只记录一条“帧不完整”。
- 页面仍只记录手机发起的请求，不记录启动、连接、停止等系统日志。

### 重启恢复

- 退出 App 后 7778 释放。
- 重新启动 App 后 7778 自动恢复监听，`40141` 继续返回 HTTP 200。

## 可选后续

- 用真实手机连接同一 WiFi 重连 `192.168.70.131:7778`，确认手机端连接列表出现；如果仍不出现，先彻底退出 Win 版 `HSComm32`/`DBMiddleWare32.exe`，避免两边争用 7778，再检查 macOS 防火墙是否允许 `Local Forwarder` 接受传入连接。
- 如需验证完整登录业务，需要使用真实客户端请求参数和账号密码构造 `40143`；当前已验证本地 RSA 解密、动作改写和远端转发链路。
- 当前本地服务按代理实例保存配置，但端口固定为 7778。若多个实例同时启用本地服务，需要补充切换实例或删除实例时停止旧本地服务器的处理，避免端口冲突。

## 注意

- 不要参考或恢复 10 月 30 日旧实现：
  - `~/Library/Application Support/local-forwarder/local-server.json`
  - `~/Library/Application Support/local-forwarder/local-server-www`
- 不要把 `H5JY.ini`、`PSWCode.ini` 改回用户配置项。
- 默认沙箱内访问本机端口可能报 `Couldn't connect to server`；验证本机服务时要使用沙箱外 `curl`。
- 测试 proxy 的 7778 前必须彻底退出 Win 版；Win 日志中的 `TOLServer.DoAcceptEx ... 10022` 就是接受循环/端口冲突的表现之一。
- 当前工作区有大量未提交修改，不要回滚。
