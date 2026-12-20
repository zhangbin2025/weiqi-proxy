export default {
  async fetch(request, env, ctx) {
    // CORS 预检：允许客户端声明目标请求头；实际出站字段仍由 buildOutboundHeaders
    // 剥离代理控制字段后构造，不能直接透传代理自身的请求头。
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
          // web_fetch 的目标请求头通过 X-Target-Header-* 封装，名称可扩展；
          // 代理不携带浏览器凭据（credentials 未开启），允许客户端声明所需头。
          'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') || '*',
        }
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    // WebSocket 信令服务（WebRTC P2P），保持原有协议不变
    if (pathname === '/ws/signal') {
      return await handleWebSocketSignal(request, env);
    }

    // 页面卸载时的可靠离房通知：通过 keepalive/sendBeacon 释放指定连接。
    const roomLeaveMatch = pathname.match(/^\/rooms\/([^/]+)\/leave$/);
    if (roomLeaveMatch) {
      let roomId;
      try { roomId = decodeURIComponent(roomLeaveMatch[1]); }
      catch { return jsonError('Invalid room id', 400); }
      if (!roomId) return jsonError('Missing room id', 400);
      const id = env.ROOM.idFromName(roomId);
      return env.ROOM.get(id).fetch(request);
    }

    // 持久化房间状态接口：/rooms/:roomId/state
    const roomStateMatch = pathname.match(/^\/rooms\/([^/]+)\/state$/);
    if (roomStateMatch) {
      let roomId;
      try {
        roomId = decodeURIComponent(roomStateMatch[1]);
      } catch {
        return jsonError('Invalid room id', 400);
      }
      if (!roomId) return jsonError('Missing room id', 400);
      const id = env.ROOM.idFromName(roomId);
      return env.ROOM.get(id).fetch(request);
    }

    // 通用代理接口
    const targetUrl = url.searchParams.get('url');
    if (!targetUrl) {
      return jsonError('Missing url parameter', 400);
    }

    // url 由请求端提供（未来可由模型输出），属不可信输入：
    // 只放行 http/https，并显式拒绝环回/私网字面地址（SSRF 兜底）。
    const invalidReason = validateTargetUrl(targetUrl);
    if (invalidReason) {
      return jsonError(invalidReason, 400);
    }

    try {
      // 出站头由请求端指定，代理只做透传，不注入任何业务站点默认的
      // Referer / User-Agent。
      const proxyOptions = {
        method: request.method,
        headers: buildOutboundHeaders(request.headers),
      };

      // 有 body 的方法转发请求体
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        const body = await request.text();
        if (body) proxyOptions.body = body;
      }

      const response = await fetch(targetUrl, proxyOptions);

      const headers = buildResponseHeaders(response.headers);
      const isEventStream = (response.headers.get('content-type') || '')
        .toLowerCase().includes('text/event-stream');

      // SSE 必须直接透传 ReadableStream，不能像普通资源一样 arrayBuffer() 全量缓冲；
      // 否则浏览器虽然收到 200，仍要等模型生成结束才看到任何内容。
      if (isEventStream && !NO_BODY_STATUS.has(response.status)) {
        headers['Cache-Control'] = 'no-cache, no-transform';
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      // 普通资源全量按字节透传：不做 text() 的 UTF-8 解码/重编码往返。
      // Workers 的 fetch 已自动解压上游 gzip/br，这里拿到的是解压后的原始
      // 字节；HTML / JSON / 图片 / PDF / 字体 / wasm / 非 UTF-8 文本一律保真。
      const data = await response.arrayBuffer();
      const body = NO_BODY_STATUS.has(response.status) ? null : data;

      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch (error) {
      return jsonError(error.message, 500);
    }
  }
};

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

// ============ 目标 URL 校验（最小协议防护） ============

/**
 * url 参数是请求端可控的输入，开放代理不该被用作访问代理自身网络内的地址。
 *
 * 只做两件事：协议必须是 http/https；环回/私网字面地址直接拒绝。
 * 不查内容、不鉴权、不设域名白名单、不解析 DNS —— 域名解析到私网 IP 的
 * 场景仍由 Cloudflare 平台拦截（实测 1003 / 1016），此处是不依赖平台行为的
 * 显式兜底。IP 段取值来自 RFC 1918 / RFC 3927 / RFC 5735 的协议定义，
 * 不是可调的经验阈值。
 */
function validateTargetUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return 'Invalid url';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'Only http/https urls are allowed';
  }
  if (isPrivateHost(parsed.hostname)) {
    return 'Private or loopback targets are not allowed';
  }
  return null;
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase();
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;

  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local')) return true;
  if (bare === '::1' || bare.startsWith('::ffff:127.')) return true;
  if (bare.startsWith('fc') || bare.startsWith('fd') || bare.startsWith('fe80')) return true;

  const v4 = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    // RFC 5735 (0/8, 127/8, 224/4+), RFC 1918 (10/8, 172.16/12, 192.168/16),
    // RFC 3927 (169.254/16)
    if (a === 0 || a === 127 || a >= 224) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

// ============ 通用代理：出站请求头透传 ============

/**
 * 兼容既有请求端直接指定、按原名透传的请求头。
 * 新的通用 web_fetch 请求头通过 X-Target-Header-{name} 通道传递，见下方实现。
 * 代理控制字段（Host、Connection、CF-* 等）始终不向目标站点透传。
 */
const REQUEST_HEADER_PASSTHROUGH = [
  'content-type', 'accept', 'accept-language', 'authorization',
  'appkey', 'checksum', 'accesstoken', 'nonce', 'curtime',
  'timestamp', 'usertoken', 'version', 'platform', 'uuid',
];

/**
 * 浏览器不允许用 fetch 显式设置 Referer / User-Agent / Cookie（forbidden
 * header names），请求端改用 X- 前缀指定，代理在这里还原成标准头。
 * 只认显式指定：不回落到浏览器自动携带的 Referer/UA，避免代理替请求端
 * 决定来源（旧版曾写死业务站点来源的问题）。
 */
const PREFIXED_HEADER_MAP = {
  'x-referer': 'Referer',
  'x-user-agent': 'User-Agent',
  'x-cookie': 'Cookie',
};

function buildOutboundHeaders(incoming) {
  const headers = {};

  // 兼容既有显式透传头与 X-Referer / X-User-Agent / X-Cookie 约定。
  for (const name of REQUEST_HEADER_PASSTHROUGH) {
    const value = incoming.get(name);
    if (value) headers[name] = value;
  }
  for (const [prefixed, standard] of Object.entries(PREFIXED_HEADER_MAP)) {
    const value = incoming.get(prefixed);
    if (value) headers[standard] = value;
  }

  // 通用请求头通道：客户端将任意目标请求头封装为 X-Target-Header-{name}，
  // 避免浏览器 forbidden-header 限制，也避免把代理自身的 Host / CF / CORS 头透传。
  const transportPrefix = 'x-target-header-';
  const forbidden = new Set([
    'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade',
    'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer',
  ]);
  for (const [name, value] of incoming.entries()) {
    if (!name.startsWith(transportPrefix)) continue;
    const targetName = name.slice(transportPrefix.length);
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(targetName)) continue;
    const lowerName = targetName.toLowerCase();
    if (forbidden.has(lowerName) || lowerName.startsWith('proxy-')
      || lowerName.startsWith('cf-') || lowerName.startsWith(transportPrefix)) continue;
    headers[targetName] = value;
  }
  return headers;
}

// ============ 通用代理：上游响应头透传 ============

/** null body 状态码不允许带 body（Response 构造会抛） */
const NO_BODY_STATUS = new Set([204, 205, 304]);

/**
 * 透传给请求端的上游响应头（语义性头）。
 *
 * 刻意不透传以下两类，因为 Workers 运行时已让它们失效：
 *  1. 编码/长度类（content-encoding / content-length / transfer-encoding）：
 *     fetch 自动解压 gzip/br；普通响应会全量缓冲，SSE 则直接透传流。
 *     透传编码/长度会导致二次解压或长度不符，因此统一不转发这些头。
 *  2. hop-by-hop / 会话 / 平台内部头（connection / set-cookie / cf-* / server）：
 *     跨站 set-cookie 不生效且会泄漏上游会话；其余属传输层而非资源语义。
 *
 * 这份列表同时用作 Access-Control-Expose-Headers：否则浏览器 fetch 读不到
 * 非 safelisted 头（如 Content-Disposition / ETag），端侧拿不到完整元数据。
 */
const RESPONSE_HEADER_PASSTHROUGH = [
  'content-type',
  'content-disposition',
  'content-language',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control',
  'expires',
  'link',
];

function buildResponseHeaders(upstream) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  const exposed = [];

  for (const name of RESPONSE_HEADER_PASSTHROUGH) {
    const value = upstream.get(name);
    if (value) {
      headers[name] = value;
      exposed.push(name);
    }
  }
  // 上游没给 Content-Type 时不臆造默认值：没给就是没给，由端侧决定。
  if (exposed.length) {
    headers['Access-Control-Expose-Headers'] = exposed.join(', ');
  }
  return headers;
}

// ============ WebSocket 信令服务 ============

// 处理 WebSocket 信令连接
async function handleWebSocketSignal(request, env) {
  // 速率限制
  const clientIP = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  if (!checkRateLimit(clientIP)) {
    return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  
  const url = new URL(request.url);
  const roomId = url.searchParams.get('room');
  
  if (!roomId) {
    return new Response(JSON.stringify({ error: 'Missing room parameter' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  
  // 获取或创建房间 Durable Object
  const id = env.ROOM.idFromName(roomId);
  const room = env.ROOM.get(id);
  
  // 转发请求到 Durable Object，传递 env
  return room.fetch(request, { env });
}

// ============ TURN 凭据生成 ============

// 速率限制（简单内存缓存）
const rateLimiter = new Map();
const RATE_LIMIT = 100;  // 每分钟最多100次请求
const RATE_WINDOW = 60000;  // 1分钟窗口

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimiter.get(ip);
  
  if (!entry || now - entry.timestamp > RATE_WINDOW) {
    rateLimiter.set(ip, { count: 1, timestamp: now });
    return true;
  }
  
  if (entry.count >= RATE_LIMIT) {
    return false;
  }
  
  entry.count++;
  return true;
}// ============ TURN 凭据生成（可选，全部由部署者配置） ============

/**
 * 本项目不内置任何 TURN 密钥，也不内置任何 TURN 服务器地址。
 * 部署者若需要 TURN 中继，通过 Worker secrets 提供：
 *   TURN_SECRET  TURN 服务器共享密钥（与 coturn 的 static-auth-secret 一致）
 *   TURN_URLS    逗号分隔的 TURN URL 列表，例如
 *                turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp
 * 未配置时不下发 turn 字段，WebRTC 仍可走 STUN 直连，也不会生成无效凭据。
 */
function getTurnConfig(env) {
  const secret = env?.TURN_SECRET;
  const urlsRaw = env?.TURN_URLS;
  if (!secret || !urlsRaw) return null;
  const urls = urlsRaw.split(',').map((v) => v.trim()).filter(Boolean);
  if (!urls.length) return null;
  return { secret, urls };
}

// 生成临时 TURN 凭据（4 小时有效）；未配置 TURN 时返回 null
async function generateTurnCredentials(env) {
  const config = getTurnConfig(env);
  if (!config) return null;

  const timestamp = Math.floor(Date.now() / 1000) + 14400;  // 4小时
  const username = `${timestamp}:weiqi`;

  // 使用 Web Crypto API (Cloudflare Workers 环境)
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(config.secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(username));
  const credential = btoa(String.fromCharCode(...new Uint8Array(signature)));

  return { urls: config.urls, username, credential };
}

// ============ 持久化房间状态 ============

const MAX_ROOM_STATE_BYTES = 256 * 1024;

function roomJson(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

// ============ GameRoom Durable Object ============

export class GameRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.clients = new Map();  // clientId -> WebSocket，允许同一会话恢复连接
    this.connectionIds = new Map(); // clientId -> 当前连接 ID
    this.disconnectTimers = new Map();
    this.hostClientId = null; // 房间唯一创建方；客户端重连时保持不变
    this.guestClientId = null; // 房间唯一加入方
    this.readyPairKey = null;
    this.roomEnded = false;
    this.lastActivity = Date.now();  // 最后活动时间
  }
  
  // 仅维护临时信令连接检查；房间业务数据必须持久保留，不能因空闲而删除。
  async alarm() {
    // 没有在线客户端时停止检查。持久化数据保留在 Durable Object Storage 中。
    if (this.clients.size === 0) return;
    await this.state.storage.setAlarm(Date.now() + 5 * 60 * 1000);
  }
  
  async fetch(request) {
    const url = new URL(request.url);

    // 已结束的业务房间不可复活；Durable Object 重启后也从持久化标记恢复。
    if (await this.state.storage.get('roomEnded')) {
      this.roomEnded = true;
      if (request.headers.get('Upgrade') === 'websocket') {
        return roomJson({ error: 'Room has ended', code: 'ROOM_ENDED' }, 410);
      }
    }

    // pagehide/unload 阶段使用的幂等离房接口。connectionId 是服务端签发的
    // 当前 socket 凭据；旧页面的 beacon 不得释放已经被新连接替换的席位。
    if (/^\/rooms\/[^/]+\/leave$/.test(url.pathname)) {
      return this.handleLeaveBeacon(request);
    }

    // WebSocket 升级请求
    const upgradeHeader = request.headers.get('Upgrade');
    if (upgradeHeader && upgradeHeader === 'websocket') {
      const requestedClientId = url.searchParams.get('clientId');
      const stableClientId = typeof requestedClientId === 'string'
        && /^[a-zA-Z0-9_-]{8,80}$/.test(requestedClientId)
        ? requestedClientId : null;
      // 默认保留既有稳定会话的恢复能力；按需隧道可显式 resume=0，
      // 页面退出后立即释放房间名额，避免下一次按需连接被旧会话占位。
      const resumeSession = Boolean(stableClientId) && url.searchParams.get('resume') !== '0';
      if (this.clients.size >= 2 && (!stableClientId || !this.clients.has(stableClientId))) {
        return roomJson({ error: 'Room is full', code: 'ROOM_FULL' }, 409);
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      await this.handleSession(server, requestedClientId, resumeSession);
      
      return new Response(null, {
        status: 101,
        webSocket: client
      });
    }
    
    // HTTP 请求：获取房间在线信息（保留旧接口）
    if (url.pathname === '/info') {
      return new Response(JSON.stringify({
        clients: this.clients.size,
        roomId: url.searchParams.get('room')
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // HTTP 请求：读取、保存或删除持久化房间状态
    if (/^\/rooms\/[^/]+\/state$/.test(url.pathname)) {
      return this.handleRoomState(request);
    }

    return new Response('Not Found', { status: 404 });
  }

  async handleLeaveBeacon(request) {
    if (request.method !== 'POST') return roomJson({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    let payload;
    try { payload = JSON.parse(await request.text()); }
    catch { return roomJson({ error: 'Invalid leave payload' }, 400); }
    const clientId = payload?.clientId;
    const connectionId = payload?.connectionId;
    if (typeof clientId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(clientId)
      || typeof connectionId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(connectionId)) {
      return roomJson({ error: 'Invalid client or connection ID' }, 400);
    }

    const ws = this.clients.get(clientId);
    if (!ws || this.connectionIds.get(clientId) !== connectionId) {
      return roomJson({ released: false });
    }

    const timer = this.disconnectTimers.get(clientId);
    if (timer) clearTimeout(timer);
    this.disconnectTimers.delete(clientId);
    this.clients.delete(clientId);
    this.connectionIds.delete(clientId);
    if (this.hostClientId === clientId) this.hostClientId = null;
    if (this.guestClientId === clientId) this.guestClientId = null;
    this.readyPairKey = null;
    this.lastActivity = Date.now();
    this.broadcast(JSON.stringify({ type: 'disconnected', clientId, connectionId, clients: this.clients.size, intentional: true }), ws);
    try { ws.close(1000, 'Client left'); } catch { /* 连接可能已经关闭 */ }
    return roomJson({ released: true });
  }

  async handleRoomState(request) {
    const url = new URL(request.url);
    const roomId = decodeURIComponent(url.pathname.split('/')[2] || '');
    const key = 'room:state:v1';

    if (request.method === 'GET') {
      const record = await this.state.storage.get(key);
      return roomJson({
        roomId,
        version: record?.version ?? 0,
        data: record?.deleted ? null : (record?.data ?? null),
        deleted: Boolean(record?.deleted),
        updatedAt: record?.updatedAt ?? null,
      });
    }

    if (request.method !== 'PUT' && request.method !== 'DELETE') {
      return roomJson({ error: 'Method not allowed' }, 405, {
        Allow: 'GET, PUT, DELETE, OPTIONS',
      });
    }

    let payload = {};
    if (request.method === 'PUT') {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > MAX_ROOM_STATE_BYTES) {
        return roomJson({ error: 'Room state is too large' }, 413);
      }
      try {
        payload = JSON.parse(raw);
      } catch {
        return roomJson({ error: 'Invalid JSON body' }, 400);
      }
      if (!payload || !Number.isSafeInteger(payload.expectedVersion)
        || payload.expectedVersion < 0
        || !payload.data || typeof payload.data !== 'object'
        || Array.isArray(payload.data)) {
        return roomJson({
          error: 'Expected { expectedVersion, data: object }',
        }, 400);
      }
    } else {
      try {
        payload = await request.json();
      } catch {
        return roomJson({ error: 'Invalid JSON body' }, 400);
      }
      if (!payload || !Number.isSafeInteger(payload.expectedVersion)
        || payload.expectedVersion < 0) {
        return roomJson({ error: 'Expected { expectedVersion }' }, 400);
      }
    }

    // 在 DO 存储事务中完成版本检查与写入，避免并发请求互相覆盖。
    return this.state.storage.transaction(async (txn) => {
      const current = await txn.get(key);
      const currentVersion = current?.version ?? 0;
      if (payload.expectedVersion !== currentVersion) {
        return roomJson({
          error: 'Version conflict',
          version: currentVersion,
        }, 409);
      }

      const nextVersion = currentVersion + 1;
      const updatedAt = new Date().toISOString();
      if (request.method === 'DELETE') {
        await txn.put(key, {
          version: nextVersion,
          deleted: true,
          updatedAt,
        });
        return roomJson({ roomId, version: nextVersion, deleted: true });
      }

      await txn.put(key, {
        version: nextVersion,
        data: payload.data,
        deleted: false,
        updatedAt,
      });
      return roomJson({
        roomId,
        version: nextVersion,
        data: payload.data,
        deleted: false,
        updatedAt,
      });
    });
  }
  
  async handleSession(ws, requestedClientId, resumeSession = true) {
    if (this.roomEnded || await this.state.storage.get('roomEnded')) {
      this.roomEnded = true;
      try { ws.close(4410, 'Room ended'); } catch { /* 已关闭 */ }
      return;
    }
    ws.accept();
    const hasStableClientId = typeof requestedClientId === 'string'
      && /^[a-zA-Z0-9_-]{8,80}$/.test(requestedClientId);
    // 逻辑身份始终由合法 clientId 决定；resumeSession 只控制断线后的宽限期。
    const supportsResume = hasStableClientId && resumeSession;
    const clientId = hasStableClientId ? requestedClientId : crypto.randomUUID();
    const connectionId = crypto.randomUUID();

    // 同一页面会话重连时，以稳定 clientId 替换旧 socket，不把替换误报为对方离开。
    const previous = this.clients.get(clientId);
    const pendingDisconnect = this.disconnectTimers.get(clientId);
    if (pendingDisconnect) {
      clearTimeout(pendingDisconnect);
      this.disconnectTimers.delete(clientId);
    }
    this.clients.set(clientId, ws);
    this.connectionIds.set(clientId, connectionId);
    if (previous && previous !== ws) {
      try { previous.close(4001, 'Session resumed'); } catch { /* 已关闭 */ }
    }
    this.lastActivity = Date.now();  // 更新活动时间
    
    // 设置定期清理检查（如果还没设置）
    const existingAlarm = await this.state.storage.getAlarm();
    if (!existingAlarm) {
      await this.state.storage.setAlarm(Date.now() + 5 * 60 * 1000);
    }
    
    // TURN 为可选能力：仅在部署者配置了 TURN_SECRET / TURN_URLS 时下发凭据。
    const turnCredentials = await generateTurnCredentials(this.env);
    const activeClients = [...this.clients.values()]
      .filter((client) => client.readyState === WebSocket.OPEN).length;
    const welcome = {
      type: 'connected',
      clients: activeClients,
      clientId,
      connectionId,
    };
    if (turnCredentials) welcome.turn = turnCredentials;

    // 发送欢迎消息
    ws.send(JSON.stringify(welcome));
    
    // 只有唯一创建方和另一个加入方都在线时，才启动 WebRTC 协商。
    this.maybeSignalReady();
    
    ws.addEventListener('message', (event) => {
      // 被新连接替换的旧 socket 不再拥有该逻辑客户端的发言权。
      if (this.clients.get(clientId) !== ws) return;
      this.lastActivity = Date.now();  // 更新活动时间
      try {
        const data = JSON.parse(event.data);
        
        // 心跳消息直接回复，不转发
        if (data.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
          return;
        }
        
        // 创建权由 Durable Object 仲裁：同一房间只允许一个 clientId 成为 host。
        if (data.type === 'create') {
          if ((this.hostClientId && this.hostClientId !== clientId)
            || this.guestClientId === clientId) {
            this.rejectSession(ws, clientId, connectionId,
              'create-rejected', 'ROOM_ALREADY_CREATED',
              '该房间已被其他客户端创建，请改为加入房间。');
            return;
          }
          this.hostClientId = clientId;
          ws.send(JSON.stringify({ type: 'role-accepted', role: 'host' }));
          this.maybeSignalReady();
          return;
        }

        // 加入方显式登记，避免把两个同时点击“创建”的客户端误判成一对 host/guest。
        if (data.type === 'join') {
          if ((this.guestClientId && this.guestClientId !== clientId)
            || this.hostClientId === clientId) {
            this.rejectSession(ws, clientId, connectionId,
              'join-rejected', 'ROOM_ALREADY_JOINED',
              '该房间已有人加入，请更换房间号。');
            return;
          }
          this.guestClientId = clientId;
          ws.send(JSON.stringify({ type: 'role-accepted', role: 'guest' }));
          this.maybeSignalReady();
          return;
        }

        // HH 对局结束时销毁整个业务房间，而不仅仅释放当前客户端名额。
        if (data.type === 'end-room') {
          this.endRoom(data).catch((error) => console.error('[GameRoom] end-room failed', error));
          return;
        }

        // 显式离开立即通知对端；只有带稳定 clientId 的小程序会话使用恢复宽限期。
        if (data.type === 'leave') {
          if (this.clients.get(clientId) === ws) {
            this.clients.delete(clientId);
            this.connectionIds.delete(clientId);
            if (this.hostClientId === clientId) this.hostClientId = null;
            if (this.guestClientId === clientId) this.guestClientId = null;
            this.readyPairKey = null;
            const timer = this.disconnectTimers.get(clientId);
            if (timer) clearTimeout(timer);
            this.disconnectTimers.delete(clientId);
            this.broadcast(JSON.stringify({ type: 'disconnected', clientId, connectionId, clients: this.clients.size, intentional: true }), ws);
          }
          return;
        }

        // 给转发消息附加发送者身份，供客户端校验迟到的离开通知。
        this.broadcast(JSON.stringify({ ...data, senderClientId: clientId, senderConnectionId: connectionId }), ws);
        
      } catch (e) {
        // Failed to parse message
      }
    });
    
    const releaseClient = (intentional = false) => {
      const existing = this.disconnectTimers.get(clientId);
      if (existing) clearTimeout(existing);
      this.disconnectTimers.delete(clientId);
      this.clients.delete(clientId);
      this.connectionIds.delete(clientId);
      if (this.hostClientId === clientId) this.hostClientId = null;
      if (this.guestClientId === clientId) this.guestClientId = null;
      this.readyPairKey = null;
      this.lastActivity = Date.now();
      this.broadcast(JSON.stringify({
        type: 'disconnected', clientId, connectionId, clients: this.clients.size, intentional,
      }));
    };

    const scheduleDisconnect = (intentional = false) => {
      // 只处理当前 clientId 对应的 socket；被恢复连接替换的旧 socket 不得影响新连接。
      if (this.clients.get(clientId) !== ws) return;
      // 正常关闭代表客户端主动退出（例如页面导航）；立即释放房间席位。
      // 异常断线仍保留恢复窗口，避免把短暂网络波动当作主动离开。
      if (intentional || !supportsResume) {
        releaseClient(intentional);
        return;
      }
      const existing = this.disconnectTimers.get(clientId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.disconnectTimers.delete(clientId);
        if (this.clients.get(clientId) !== ws) return;
        releaseClient();
      }, 60_000);
      this.disconnectTimers.set(clientId, timer);
    };

    ws.addEventListener('close', (event) => scheduleDisconnect(event.code === 1000));
    ws.addEventListener('error', () => scheduleDisconnect(false));
  }
  
  async endRoom(result = {}) {
    if (this.roomEnded) return;
    this.roomEnded = true;
    // 先持久化终态，再关闭连接，防止客户端在关闭竞态中重新创建同一房间。
    await this.state.storage.put('roomEnded', true);
    for (const timer of this.disconnectTimers.values()) clearTimeout(timer);
    this.disconnectTimers.clear();

    const clients = [...this.clients.values()];
    this.clients.clear();
    this.connectionIds.clear();
    this.hostClientId = null;
    this.guestClientId = null;
    this.readyPairKey = null;
    this.lastActivity = Date.now();

    for (const client of clients) {
      try {
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({
            type: 'room-ended',
            ...(result.winner ? { winner: result.winner } : {}),
            ...(result.reason ? { reason: result.reason } : {}),
            ...(typeof result.scoreLead === 'number' ? { scoreLead: result.scoreLead } : {}),
          }));
        }
        client.close(4410, 'Room ended');
      } catch { /* 连接可能已经关闭 */ }
    }
  }

  rejectSession(ws, clientId, connectionId, responseType, code, message) {
    ws.send(JSON.stringify({ type: responseType, code, message }));
    // 给客户端留出显示错误并主动 leave 的时间，再释放连接槽位。
    setTimeout(() => {
      if (this.clients.get(clientId) !== ws) return;
      this.clients.delete(clientId);
      this.connectionIds.delete(clientId);
      const pendingDisconnect = this.disconnectTimers.get(clientId);
      if (pendingDisconnect) clearTimeout(pendingDisconnect);
      this.disconnectTimers.delete(clientId);
      if (this.hostClientId === clientId) this.hostClientId = null;
      if (this.guestClientId === clientId) this.guestClientId = null;
      this.readyPairKey = null;
      this.broadcast(JSON.stringify({
        type: 'disconnected', clientId, connectionId, clients: this.clients.size,
      }), ws);
      try { ws.close(4409, code); } catch { /* 已关闭 */ }
    }, 1000);
  }

  maybeSignalReady() {
    if (!this.hostClientId || !this.guestClientId) return;
    const host = this.clients.get(this.hostClientId);
    const guest = this.clients.get(this.guestClientId);
    if (!host || host.readyState !== WebSocket.OPEN
      || !guest || guest.readyState !== WebSocket.OPEN) return;
    const guestClientId = this.guestClientId;
    const hostConnectionId = this.connectionIds.get(this.hostClientId);
    const guestConnectionId = this.connectionIds.get(guestClientId);
    if (!hostConnectionId || !guestConnectionId) return;

    const pairKey = [this.hostClientId, hostConnectionId, guestClientId, guestConnectionId].join(':');
    if (this.readyPairKey === pairKey) return;
    this.readyPairKey = pairKey;

    // sender 必须是 guest：host 通过 ready 获得对端身份，guest 忽略自己的身份。
    this.broadcast(JSON.stringify({
      type: 'ready',
      senderClientId: guestClientId,
      senderConnectionId: guestConnectionId,
    }));
  }

  // 广播消息给所有客户端（可选排除发送者）
  broadcast(message, exclude = null) {
    for (const client of this.clients.values()) {
      if (client !== exclude && client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }
}
