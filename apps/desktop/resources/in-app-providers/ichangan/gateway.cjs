"use strict";
/**
 * pi-ichangan-connect —— 小i（iChangan）网关。
 *
 * 它是 PI-Desktop 的 in-app provider 网关，由 Electron utility process / fork 启动，
 * 与 WorkBuddy 的网关走同一套 shim 协议（start / ready / error / stop + /shutdown +
 * `/healthz` 自报 service）。对外暴露 OpenAI 兼容的 `/<product>/v1/...`，内部把请求
 * 翻译成 iChangan 服务端的 RAGFlow SSE 接口。
 *
 * 为什么需要网关：
 *
 * 1. 小i 的 AI 能力完全在服务端（mas.changan.com.cn），客户端只是浏览器外壳，
 *    没有本地可调用的能力，所以网关只能转发远程。
 * 2. 鉴权用的是**用户自己的 SSO 令牌**，而该令牌是内存会话 cookie，不落盘。
 *    唯一稳定的读取途径是 CDP，所以网关需要客户端带远程调试端口运行。
 * 3. 上游不是 OpenAI 协议：请求体是 Dify 风格、响应是自定义 SSE（正文在
 *    `type_name === "LLM_answer"` 的 `content` 里）。这一层翻译只在网关做。
 *
 * 有意不做的事：
 *
 * - 不杀、不重启用户的 iChangan。端口不通时只报告原因；要自动拉起必须显式设置
 *   PI_ICHANGAN_AUTOSTART=1（重启不会丢登录，但会打断用户当前窗口）。
 * - 不伪造积分余额（没有 credits 路由）。
 */
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const fs = require("node:fs");
const { execFile, spawn } = require("node:child_process");

const PRODUCT = "ichangan";
const SERVICE = "pi-ichangan-connect";
const OWNER = "in-app";

const UPSTREAM_HOST = "mas.changan.com.cn";
const CHAT_QUERY = "llm_type=iagent&api_type=&agent_type=&ignoreContext=false&multi_llm=";
const CHAT_PATH = `/iai/v1/chat-message?${CHAT_QUERY}`;
/** 只凭 EacToken 就能返回 {code:0} 的轻量探针，用来判断登录是否仍然有效。 */
const PROBE_PATH = "/iai/v1/session-running?llm_type=iagent";

/** 对外暴露的唯一模型 id；别名 iagent 也接受。 */
const MODEL_ID = "xiaoi";


const DEBUG_PORT = Number(process.env.PI_ICHANGAN_DEBUG_PORT || 9222);
/** 令牌缓存时长：偏短，过期后重新读一次即可，代价很低。 */
const TOKEN_TTL_MS = 5 * 60 * 1000;
/** 上游给 `user` 字段用的稳定标识：同一个会话归属，重启后仍一致。 */
const END_USER = process.env.PI_ICHANGAN_USER || "pi-desktop";

let key = "";
let server = null;
const tokenCache = { creds: null, at: 0 };
let lastStatus = { state: "unknown", reasonCode: "not-probed", reason: "尚未检查登录状态" };

// ---------------------------------------------------------------- shim 协议

const parentPort = process.parentPort || null;

function send(message) {
  try {
    if (parentPort) parentPort.postMessage(message);
    else if (typeof process.send === "function") process.send(message);
  } catch {
    /* 父进程已经走了 */
  }
}

function onParentMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "start") {
    key = typeof message.key === "string" ? message.key : "";
    const startPort = Number(message.port);
    listen(Number.isFinite(startPort) && startPort > 0 ? startPort : 0);
    return;
  }
  if (message.type === "stop") stop();
}

function stop() {
  if (!server) {
    process.exit(0);
    return;
  }
  server.close(() => process.exit(0));
  // 有挂着的 SSE 连接时 close 会等，这里兜一个硬超时。
  setTimeout(() => process.exit(0), 2000).unref?.();
}

// utilityProcess 的父通道是 `parentPort`，fork 的是 `process.send`；两边都要接。
if (parentPort) {
  parentPort.on("message", (event) => onParentMessage(event && "data" in event ? event.data : event));
} else {
  process.on("message", onParentMessage);
  if (typeof process.send === "function") process.on("disconnect", () => stop());
}

if (!parentPort && typeof process.send !== "function") {
  // 本地手跑调试：node gateway.cjs --port 18805
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--port");
  if (at >= 0) listen(Number(argv[at + 1]));
  if (argv.includes("--key")) key = argv[argv.indexOf("--key") + 1] || "";
}

// ---------------------------------------------------------------- HTTP 工具

function httpJsonOnce(port, pathname, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** 对一个 CDP target 发一条命令，用完即关。 */
function cdpCommand(wsUrl, method, params) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error("运行时没有 WebSocket，无法通过 CDP 读取登录态"));
      return;
    }
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error("CDP 命令超时")), 8000);
    ws.addEventListener("open", () => {
      try {
        ws.send(JSON.stringify({ id: 1, method, params }));
      } catch (error) {
        finish(reject, error);
      }
    });
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message || message.id !== 1) return;
      if (message.error) finish(reject, new Error(message.error.message || "CDP 出错"));
      else finish(resolve, message.result);
    });
    ws.addEventListener("error", () => finish(reject, new Error("CDP WebSocket 连接失败")));
  });
}

// ---------------------------------------------------------------- 令牌获取

/**
 * 从运行中的 iChangan 读一对凭据（都在 cookie 里，只能走 CDP）：
 * - EacAccessToken → 请求头 EacToken
 * - IcaClientToken → 请求头 identityToken
 * 实测两者必须同时发送：只带 EacToken 时上游一律回 401 unauthorized。
 */
async function readTokenFromClient() {
  const version = await httpJsonOnce(DEBUG_PORT, "/json/version");
  if (!version) throw new Error("debug-port-unreachable");

  const targets = (await httpJsonOnce(DEBUG_PORT, "/json/list")) || [];
  const withWs = targets.filter((t) => t && t.webSocketDebuggerUrl);
  if (withWs.length === 0) throw new Error("no-cdp-target");
  // 优先挑 AI 应用所在的页面，其次任意页面：cookie 是按域取的，与页面无关。
  const target =
    withWs.find((t) => /mas\.changan\.com\.cn/.test(t.url || "")) ||
    withWs.find((t) => /changan\.com\.cn/.test(t.url || "")) ||
    withWs[0];

  const result = await cdpCommand(target.webSocketDebuggerUrl, "Network.getCookies", {
    urls: [`https://${UPSTREAM_HOST}`],
  });
  const cookies = result && result.cookies ? result.cookies : [];
  const eac = cookies.find((c) => c.name === "EacAccessToken");
  const identity = cookies.find((c) => c.name === "IcaClientToken");
  if (!eac || typeof eac.value !== "string" || eac.value.length === 0) return null;
  return {
    eac: eac.value,
    identity: identity && typeof identity.value === "string" ? identity.value : "",
  };
}

/** 可选：把客户端带着调试端口拉起来。默认关闭，只有显式开启才会动用户的进程。 */
async function maybeAutostartClient() {
  if (process.env.PI_ICHANGAN_AUTOSTART !== "1") return false;
  const exe = findClientExe();
  if (!exe) return false;
  try {
    execFile("taskkill", ["/IM", "iChangan.exe", "/F"], { windowsHide: true }, () => {});
  } catch {
    /* 没在跑也无所谓 */
  }
  await new Promise((r) => setTimeout(r, 2500));
  try {
    spawn(exe, [`--remote-debugging-port=${DEBUG_PORT}`], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    }).unref();
  } catch {
    return false;
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await httpJsonOnce(DEBUG_PORT, "/json/version")) return true;
  }
  return false;
}

function findClientExe() {
  const candidates = [];
  if (process.env.PI_ICHANGAN_EXE) candidates.push(process.env.PI_ICHANGAN_EXE);
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, "C:\\Program Files (x86)"];
  for (const root of roots) {
    if (!root) continue;
    candidates.push(path.join(root, "Weaver", "iChangan", "iChangan.exe"));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return "";
}

/**
 * 拿到一对可用凭据。返回 { eac, identity } 或 { error, detail }。
 * 两个头缺一个上游就回 401，所以缺 IcaClientToken 时直接报清楚。
 */
async function resolveToken({ force = false } = {}) {
  if (!force && tokenCache.creds && Date.now() - tokenCache.at < TOKEN_TTL_MS) {
    return tokenCache.creds;
  }
  try {
    let creds = await readTokenFromClient();
    if (!creds && (await maybeAutostartClient())) creds = await readTokenFromClient();
    if (!creds) {
      return { error: "token-missing", detail: "已在调试端口读到目标页面，但没有 EacAccessToken cookie（可能未登录）" };
    }
    if (!creds.identity) {
      return {
        error: "identity-missing",
        detail: "读到 EacAccessToken 但缺少 IcaClientToken：请在长安客户端里打开小i，再回来点「重新检查」",
      };
    }
    tokenCache.creds = creds;
    tokenCache.at = Date.now();
    return creds;
  } catch (error) {
    const reason = String(error && error.message ? error.message : error);
    if (reason === "debug-port-unreachable") {
      return {
        error: "debug-port-unreachable",
        detail: `iChangan 未在 ${DEBUG_PORT} 端口提供调试接口；需以 --remote-debugging-port=${DEBUG_PORT} 启动客户端`,
      };
    }
    if (reason === "no-cdp-target") {
      return { error: "no-cdp-target", detail: "调试端口开了但还没有可用的页面目标" };
    }
    return { error: "token-unreadable", detail: reason };
  }
}

// ---------------------------------------------------------------- 上游调用

/** 探活：带上两个头调一次轻量接口，能返回 code:0 就算登录有效。 */
function probeLogin(creds) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: UPSTREAM_HOST,
        port: 443,
        path: PROBE_PATH,
        method: "GET",
        headers: {
          Accept: "application/json, text/plain, */*",
          EacToken: creds.eac,
          identityToken: creds.identity,
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve({ ok: false, status: res.statusCode, detail: data.slice(0, 200) });
            return;
          }
          let parsed = null;
          try {
            parsed = JSON.parse(data);
          } catch {
            /* ignore */
          }
          resolve({ ok: Boolean(parsed && (parsed.code === 0 || parsed.code === "0")), status: 200, detail: "" });
        });
      },
    );
    req.on("error", (error) => resolve({ ok: false, status: 0, detail: error.message }));
    req.setTimeout(8000, () => {
      req.destroy();
      resolve({ ok: false, status: 0, detail: "超时" });
    });
    req.end();
  });
}

/** 把 OpenAI 的 messages 压成小i 上游要的单轮 query。 */
function buildQuery(messages) {
  if (!Array.isArray(messages)) return "";
  const textOf = (message) => {
    const content = message && message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("\n");
    }
    return "";
  };
  const system = messages
    .filter((m) => m && m.role === "system")
    .map(textOf)
    .filter(Boolean)
    .join("\n")
    .trim();
  const turns = messages.filter((m) => m && m.role !== "system" && textOf(m));
  if (turns.length === 0) return system;
  if (turns.length === 1) return system ? `${system}\n\n${textOf(turns[0])}` : textOf(turns[0]);
  const lines = turns.map((m) => `${m.role === "assistant" ? "助手" : "用户"}：${textOf(m)}`);
  return `${system ? system + "\n\n" : ""}${lines.join("\n")}\n助手：`;
}

/** 向上游发起一次对话，返回 200 的 IncomingMessage（SSE）。 */
function openUpstream({ eac, identity, query, conversationId }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      inputs: {},
      query,
      response_mode: "streaming",
      user: END_USER,
      conversation_id: conversationId || "",
    });
    const req = https.request(
      {
        host: UPSTREAM_HOST,
        port: 443,
        path: CHAT_PATH,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          EacToken: eac,
          identityToken: identity,
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        if (res.statusCode === 200) {
          resolve(res);
          return;
        }
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          const error = new Error(`上游 HTTP ${res.statusCode}: ${data.slice(0, 300)}`);
          error.statusCode = res.statusCode;
          reject(error);
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(120000, () => {
      req.destroy(new Error("上游超时"));
    });
    req.write(payload);
    req.end();
  });
}

/**
 * 读上游 SSE，每拿到一段正文回调一次。
 * 正文只在 type_name === 'LLM_answer' 的 content 里；其余是 run_timing / token_usage 等元数据。
 * token_usage 的 content 原样带回，交给调用方转成 OpenAI 的 usage。
 */
function pumpAnswer(upstream, onDelta) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let conversationId = "";
    let usage = "";
    upstream.setEncoding("utf8");
    upstream.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith("data:")) continue;
        const body = line.slice(5).trim();
        if (!body || body === "[DONE]") continue;
        let event;
        try {
          event = JSON.parse(body);
        } catch {
          continue;
        }
        if (event.conversation_id) conversationId = event.conversation_id;
        if (event.type_name === "LLM_answer" && typeof event.content === "string" && event.content) {
          onDelta(event.content);
        }
        if (event.type_name === "token_usage" && typeof event.content === "string") {
          usage = event.content;
        }
      }
    });
    upstream.on("end", () => resolve({ conversationId, usage }));
    upstream.on("error", reject);
  });
}

/**
 * token_usage 的 content 是 JSON 字符串，形如 {"delta":{...},"cumulative":{...}}，
 * 里面只有 token 数没有模型名。取 cumulative（缺失时退回 delta）转成 OpenAI usage。
 */
function toOpenAiUsage(raw) {
  if (!raw) return null;
  let parsed = null;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  const box = (parsed && (parsed.cumulative || parsed.delta)) || {};
  const prompt = Number(box.inputTokens);
  const completion = Number(box.outputTokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  const promptTokens = Number.isFinite(prompt) ? prompt : 0;
  const completionTokens = Number.isFinite(completion) ? completion : 0;
  const total = Number(box.totalTokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: Number.isFinite(total) ? total : promptTokens + completionTokens,
  };
}

// ---------------------------------------------------------------- 路由

function json(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function openAiError(res, statusCode, message, code) {
  json(res, statusCode, { error: { message, type: "ichangan_error", code: code || "upstream_error" } });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      data += c;
      if (data.length > 8 * 1024 * 1024) reject(new Error("请求体过大"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function authorized(req) {
  if (!key) return true;
  const header = req.headers.authorization || "";
  return header === `Bearer ${key}`;
}

async function readStatusPayload(force) {
  const resolved = await resolveToken({ force: Boolean(force) });
  if (resolved.error) {
    lastStatus = {
      state: "unknown",
      reasonCode: resolved.error,
      reason: resolved.detail || "无法读取 iChangan 登录态",
    };
    return lastStatus;
  }
  const probe = await probeLogin(resolved);
  if (probe.ok) {
    lastStatus = {
      state: "signed-in",
      reasonCode: "ok",
      reason: `已登录 iChangan（令牌 …${resolved.eac.slice(-6)}）`,
    };
    return lastStatus;
  }
  // 探针拒绝基本等于凭据过期：清掉缓存，下次重新读。
  tokenCache.creds = null;
  tokenCache.at = 0;
  const rejected = probe.status === 401 || probe.status === 403;
  lastStatus = {
    state: "signed-out",
    reasonCode: "token-rejected",
    reason: rejected
      ? `iChangan 登录已过期（HTTP ${probe.status}）：请在长安客户端里打开小i 或重新登录，然后回来点「重新检查」`
      : `iChangan 令牌未被接受（HTTP ${probe.status}${probe.detail ? "：" + probe.detail : ""}）`,
  };
  return lastStatus;
}

async function handleChat(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    openAiError(res, 400, "请求体不是合法 JSON：" + error.message, "invalid_request");
    return;
  }
  const query = buildQuery(body.messages);
  if (!query) {
    openAiError(res, 400, "messages 里没有可用内容", "invalid_request");
    return;
  }
  const wantsStream = body.stream !== false;
  const conversationId =
    (typeof body.conversation_id === "string" && body.conversation_id) ||
    (typeof req.headers["x-ichangan-conversation"] === "string" ? req.headers["x-ichangan-conversation"] : "");

  const attempt = async (force) => {
    const resolved = await resolveToken({ force });
    if (resolved.error) {
      const error = new Error(resolved.detail || resolved.error);
      error.statusCode = 503;
      error.code = resolved.error;
      throw error;
    }
    return openUpstream({ eac: resolved.eac, identity: resolved.identity, query, conversationId });
  };

  let upstream;
  try {
    try {
      upstream = await attempt(false);
    } catch (error) {
      // 令牌可能在缓存期内过期：401/403 时强制刷新一次再试。
      if (error.statusCode !== 401 && error.statusCode !== 403) throw error;
      upstream = await attempt(true);
    }
  } catch (error) {
    const status = error.statusCode === 401 || error.statusCode === 403 ? 401 : 503;
    const message =
      status === 401
        ? "iChangan 登录已过期（上游 HTTP 401）：请在长安客户端里打开小i 或重新登录，然后到设置里点「重新检查」"
        : error.message;
    openAiError(res, status, message, error.code);
    return;
  }

  const model = typeof body.model === "string" && body.model ? body.model : MODEL_ID;
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-ichangan-${created}-${Math.random().toString(36).slice(2, 8)}`;

  if (!wantsStream) {
    let answer = "";
    let usage = null;
    try {
      const result = await pumpAnswer(upstream, (delta) => (answer += delta));
      usage = toOpenAiUsage(result.usage);
    } catch (error) {
      openAiError(res, 502, error.message, "stream_error");
      return;
    }
    json(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: answer },
          finish_reason: "stop",
        },
      ],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    return;
  }


  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const write = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  write({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });
  let usage = null;
  try {
    const result = await pumpAnswer(upstream, (delta) => {
      write({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
      });
    });
    usage = toOpenAiUsage(result.usage);
  } catch (error) {
    write({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  write({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  // OpenAI 流式约定：finish_reason 之后、[DONE] 之前补一个只带 usage 的 chunk。
  if (usage) write({ id, object: "chat.completion.chunk", created, model, choices: [], usage });
  res.write("data: [DONE]\n\n");
  res.end();
}

async function route(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  // healthz 不鉴权：adoption 用它确认这个端口是不是我们的进程。
  if (pathname === "/healthz") {
    json(res, 200, { ok: true, service: SERVICE, product: PRODUCT, owner: OWNER });
    return;
  }
  if (pathname === "/shutdown") {
    json(res, 200, { ok: true });
    stop();
    return;
  }
  if (!authorized(req)) {
    openAiError(res, 401, "网关密钥不匹配", "unauthorized");
    return;
  }

  const base = `/${PRODUCT}/v1`;
  // 也接受不带 product 前缀的路径，方便手工 curl。
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\/v1/, "");

  if (rest === "/models" && req.method === "GET") {
    json(res, 200, {
      object: "list",
      data: [
        {
          id: MODEL_ID,
          object: "model",
          created: 0,
          owned_by: PRODUCT,
          name: "小i",
        },
      ],
    });
    return;
  }

  if (rest === "/status" && req.method === "GET") {
    // ?refresh=1 跳过令牌缓存重新读一次，给手工排查和设置页的「重新检查」用。
    json(res, 200, await readStatusPayload(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (rest === "/chat/completions" && req.method === "POST") {
    await handleChat(req, res);
    return;
  }

  openAiError(res, 404, `没有这个接口：${pathname}`, "not_found");
}

// ---------------------------------------------------------------- 启动

function listen(port) {
  if (server) return;
  server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (!res.headersSent) openAiError(res, 500, String(error && error.message ? error.message : error));
      else res.end();
    });
  });
  // SSE 是长连接，放宽到 10 分钟。
  server.setTimeout(600000);
  server.requestTimeout = 0;
  server.on("error", (error) => {
    send({ type: "error", message: String(error && error.message ? error.message : error) });
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    const actual = server.address().port;
    send({ type: "ready", port: actual });
    // 启动即探一次登录，让设置页第一时间有状态可显示。
    readStatusPayload().catch(() => {});
  });
}

module.exports = { buildQuery, findClientExe, readTokenFromClient, probeLogin, MODEL_ID };
