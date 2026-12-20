# Weiqi Proxy

可自行部署的 Cloudflare Worker：通用透明字节代理 + WebSocket 信令服务。

## 接口

### 通用代理

```
GET|POST|PUT|PATCH|DELETE|HEAD  /?url=<encoded_url>
```

- 取回 `url` 指向的资源，按字节原样返回并保留原始状态码；不解析、不改写内容、不缓存、不落日志、不鉴权。
- 出站请求头按白名单透传：`Content-Type`、`Accept`、`Accept-Language`、`Authorization`、`AppKey`、`CheckSum`、`AccessToken`、`Nonce`、`CurTime`、`Timestamp`、`UserToken`、`Version`、`Platform`、`UUID`。
- `Referer` / `User-Agent` / `Cookie` 由请求端用 `X-Referer` / `X-User-Agent` / `X-Cookie` 指定；未指定就不发送，不注入默认值。白名单外的头一律丢弃。
- 响应头按白名单透传：`Content-Type`、`Content-Disposition`、`Content-Language`、`Content-Range`、`Accept-Ranges`、`ETag`、`Last-Modified`、`Cache-Control`、`Expires`、`Link`，并写入 `Access-Control-Expose-Headers`。
- 不透传 `Content-Encoding` / `Content-Length` / `Transfer-Encoding`（Workers 会自动解压），也不透传 `Set-Cookie` / `CF-*` / `Server`。上游未给 `Content-Type` 时不臆造默认值。
- `url` 只放行 `http/https`，拒绝环回与私网字面地址（RFC 1918 / 3927 / 5735）；域名解析到私网 IP 的场景由 Cloudflare 平台拦截。
- CORS 全开（`Access-Control-Allow-Origin: *`），`OPTIONS` 预检直接放行。
- 普通资源按字节缓冲透传；`Content-Type: text/event-stream` 的 SSE 响应直接透传 ReadableStream，不做全量缓冲，供 LLM 流式生成等场景使用。

### WebSocket 信令

```
/ws/signal?room=<roomId>&clientId=<stableClientId>
```

- 按 `room` 分配 Durable Object，房间内消息广播给其他客户端，`ping` 直接回 `pong`。
- 每个房间最多两个在线客户端；第三个新客户端连接时返回 HTTP `409 ROOM_FULL`。
- 创建方发送 `{ "type": "create" }`，加入方发送 `{ "type": "join" }`；Durable Object 分别登记唯一 host 和 guest，两个客户端同时点击创建也不会被误判为一对。
- 同一房间只允许一个创建方和一个加入方。重复创建会收到 `create-rejected`（`ROOM_ALREADY_CREATED`），重复加入会收到 `join-rejected`（`ROOM_ALREADY_JOINED`）；冲突连接随后被释放。加入方可以先连接并等待创建方。
- 只有 host 和 guest 都登记且在线时才广播 `ready`。连接时仍下发 `connected`（`clients` 数，配置 TURN 时另带 `turn`）。
- 携带稳定 `clientId` 的客户端在临时 WebSocket 断开后保留 60 秒恢复窗口；同一 `clientId` 重连会替换旧 socket，不向对端误报离开。创建方重连会重新声明创建权；超过窗口仍未恢复才释放创建权并广播 `disconnected`。
- 不携带 `clientId` 的旧客户端仍沿用立即断开通知；发送 `leave` 可立即退出并通知对端。
- 信令连接的临时检查在没有在线客户端后停止；**不会因房间空闲而删除持久化房间数据**。
- 每个 IP 每分钟最多 100 次信令请求（示例级内存计数，按 Worker 实例计，不构成安全边界）。

### 持久化房间状态

使用与 WebSocket 信令相同的房间号和 Durable Object，不需要创建新房间或额外数据库。房间状态保存在 Durable Object Storage 中，Worker 重启或房间暂时无人在线后仍然保留。

```
GET    /rooms/:roomId/state
PUT    /rooms/:roomId/state
DELETE /rooms/:roomId/state
```

- `GET` 返回当前数据和版本号；新房间初始版本为 `0`，数据为 `null`。
- `PUT` 请求体为 `{"expectedVersion":0,"data":{"...":"..."}}`。保存成功后版本号加一，并返回最新数据。
- `DELETE` 请求体为 `{"expectedVersion":1}`。删除后保留版本墓碑，避免旧客户端用过期版本重新覆盖。
- 写入和删除都必须携带读取时拿到的 `expectedVersion`。版本不匹配返回 `409` 和当前版本号，客户端应重新读取后再决定如何提交。
- 单次状态数据上限为 256 KiB；状态必须是 JSON 对象。
- 房间号就是访问入口，不额外做成员身份或角色认证。知道房间号的人都能读取、修改或删除数据，请仅用于熟人共识的房间，并谨慎分享房间号。
- 该接口只负责持久化状态，不提供发布订阅；客户端重新进入或刷新时通过 `GET` 同步最新状态。

## 部署

需要 Node.js 18+、Cloudflare 账户。统一开发环境会自动使用宿主机 `~/.config/weiqi-dev/.env`（容器内为 `/run/secrets/cloudflare.env`），不需要在本项目重复保存 Token。

```bash
bash scripts/deploy.sh
```

脚本会加载共享配置中的 Cloudflare API Token，并清除不需要的 R2 S3 凭证后再启动 Wrangler。独立环境仍兼容项目根目录的旧 `.env`。

`wrangler.toml` 已声明 `GameRoom` Durable Object（SQLite 免费计划适配）。默认域名形如 `https://<worker-name>.<account-subdomain>.workers.dev`，可在 Cloudflare Dashboard 绑定自定义域名。

本地开发：`wrangler dev`；查看日志：`wrangler tail`。

### 可选：TURN 中继

默认只做信令转发，WebRTC 走 STUN 直连。需要 TURN 时用 secret 配置（勿写入代码或 `.env`）：

```bash
wrangler secret put TURN_SECRET   # 与 coturn static-auth-secret 一致
wrangler secret put TURN_URLS     # 逗号分隔，如 turn:turn.example.com:3478?transport=udp
```

两项都配置后 `connected` 消息才带 `turn` 字段（HMAC-SHA1，4 小时有效）；未配置不下发凭据。仓库不内置任何 TURN 密钥或服务器地址。

## 文件

`index.js` 主代码 · `wrangler.toml` 配置 · `scripts/deploy.sh` 部署入口 · `.env.example` 旧版变量模板 · `.gitignore` · `README.md` · `LICENSE`

## 免责声明

无鉴权的开放代理，部署实例对外可被任何人访问。请仅用于你有权访问的数据与自有服务，遵守目标站点条款与 Cloudflare 可接受使用政策；上生产前自行加鉴权、域名白名单、速率限制与监控。软件按 MIT 许可证「按原样」提供，不附带任何担保。

## 许可证

MIT — 见 [LICENSE](LICENSE)。
