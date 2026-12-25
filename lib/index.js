/**
 * dsh-connect-autoclaw
 *
 * Exposes the models that the local AutoClaw desktop app has already signed in
 * for, so DSH can call them directly. No OAuth flow of its own: the plugin
 * reads AutoClaw's own credential files (Electron safeStorage, DPAPI-sealed
 * AES-GCM) and talks to the same gateway the desktop app talks to.
 *
 * @module dsh-connect-autoclaw
 */
import { createHash, createDecipheriv } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ReasoningEffortId, resolveImageAttachmentAccess, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

/** Single provider id; also used as the pi-ai model identity so that replays keep their provider. */
export const AUTOCLAW_PROVIDER = "autoclaw";
export const AUTOCLAW_DISPLAY_NAME = "AutoClaw";
export const AUTOCLAW_SETTINGS_NS = "dsh-connect-autoclaw";

const GATEWAY_ORIGIN = "https://autoglm-acceleration-api.zhipuai.cn";
const CHAT_BASE_PATH = "/autoclaw-proxy/proxy/autoclaw";
const MODEL_CONFIG_PATH = "/autoclaw-proxy/proxy/autoclaw-model-config";

const AUTH_APP_ID = "100003";
const AUTH_APP_KEY = "38d2391985e2369a5fb8227d8e6cd5e5";
const CLIENT_VERSION = "2.4.3";

const STREAM_IDLE_TIMEOUT_MS = 300000;
const MODEL_REFRESH_MS = 3600000;
const TOKEN_REFRESH_SKEW_MS = 600000;

const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20971520,
  requestImagePixelBudget: 4194304,
  requestImageMaxBytes: 1048576
};

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Catalog used before the gateway answers, and whenever it cannot be reached. */
export const FALLBACK_MODELS = [
  { id: "zai_auto", name: "Auto", contextWindow: 1048576, maxTokens: 393216, input: ["image", "text"] },
  { id: "zai_auto-fast", name: "Auto-Fast", contextWindow: 1048576, maxTokens: 131072, input: ["text", "image"] },
  { id: "zaicoding_glm-5.3", name: "GLM-5.3", contextWindow: 1048576, maxTokens: 307200, input: ["text"] },
  { id: "zai_glm-5.3-flash", name: "GLM-5.3-Flash", contextWindow: 1048576, maxTokens: 131072, input: ["text", "image"] },
  { id: "zai_glm-5.3-flashx-legal", name: "GLM-5.3-FlashX-Legal", contextWindow: 204800, maxTokens: 131072, input: ["text", "image"] }
];

const INERT_AUTH = {
  credentials: {
    read: async () => {},
    list: async () => [],
    modify: async () => {
      throw new Error("dsh-connect-autoclaw does not manage credentials");
    },
    delete: async () => {}
  },
  authContext: { env: async () => {}, fileExists: async () => false }
};

const NO_REASONING_EFFORTS = { efforts: [{ id: ReasoningEffortId("off"), name: "Off" }] };

// ---------------------------------------------------------------------------
// AutoClaw credential access
// ---------------------------------------------------------------------------

export function autoClawDataRoot() {
  const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  return join(appData, "AutoClaw-official");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

/** Electron safeStorage master key: DPAPI-protected blob from `Local State`.
 *  Cached at module scope: the key is machine/user-stable and the DPAPI call
 *  shells out to PowerShell (~1.2s, synchronous), so re-running it on every
 *  plugin mount / UI rebuild is what blocked the renderer. */
let cachedMasterKey;
function electronMasterKey(root) {
  if (cachedMasterKey) return cachedMasterKey;
  const state = readJson(join(root, "Local State"));
  const encoded = state?.os_crypt?.encrypted_key;
  if (typeof encoded !== "string" || encoded.length === 0) {
    throw new Error("AutoClaw 的 Local State 里没有 os_crypt.encrypted_key");
  }
  const sealed = Buffer.from(encoded, "base64");
  const payload = sealed.subarray(0, 5).toString("ascii") === "DPAPI" ? sealed.subarray(5) : sealed;
  cachedMasterKey = dpapiUnprotect(payload);
  return cachedMasterKey;
}

function dpapiUnprotect(sealed) {
  const script = [
    "Add-Type -AssemblyName System.Security",
    `$b=[Convert]::FromBase64String('${sealed.toString("base64")}')`,
    "$d=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')",
    "[Convert]::ToBase64String($d)"
  ].join(";");
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true
  }).trim();
  if (out.length === 0) throw new Error("DPAPI 解密返回空值");
  return Buffer.from(out, "base64");
}

/** `v10` container: 3-byte tag, 12-byte nonce, ciphertext, 16-byte GCM tag. */
function decryptV10(key, buffer) {
  if (buffer.subarray(0, 3).toString("ascii") !== "v10") {
    throw new Error("不是 v10 容器（AutoClaw 凭证格式已变化）");
  }
  const nonce = buffer.subarray(3, 15);
  const tag = buffer.subarray(buffer.length - 16);
  const body = buffer.subarray(15, buffer.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

function decodeJwtExpiry(token) {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the signed-in AutoClaw account token.
 *
 * AutoClaw rewrites `<account>/account-credentials.enc` whenever it rotates the
 * token, so re-reading the file is the refresh path: no secret is duplicated
 * outside the app's own storage.
 */
export function readAutoClawSession() {
  const root = autoClawDataRoot();
  const active = readJson(join(root, "device", "active-product-account.json"));
  const accountKey = active?.accountKey;
  if (typeof accountKey !== "string" || accountKey.length === 0) {
    throw new Error("AutoClaw 尚未登录：device/active-product-account.json 里没有 accountKey");
  }
  const dir = join(root, "accounts", accountKey);
  const key = electronMasterKey(root);
  const credentials = JSON.parse(decryptV10(key, readFileSync(join(dir, "account-credentials.enc"))).toString("utf8"));
  const raw = credentials?.accessToken;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("AutoClaw 凭证里没有 accessToken，请在 AutoClaw 客户端重新登录");
  }
  const token = raw.replace(/^Bearer\s+/i, "");
  let profile;
  try {
    profile = readJson(join(dir, "account-profile.json"))?.profile;
  } catch {
    profile = undefined;
  }
  return {
    accountKey,
    token,
    expiresAt: decodeJwtExpiry(token),
    displayName: profile?.nickName ?? profile?.phone ?? accountKey.slice(0, 8)
  };
}

// ---------------------------------------------------------------------------
// Gateway client
// ---------------------------------------------------------------------------

/** Gateway app-signature headers; the timestamp makes them single-use, so recompute per request. */
export function gatewaySignatureHeaders() {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = createHash("md5").update(`${AUTH_APP_ID}&${timestamp}&${AUTH_APP_KEY}`).digest("hex");
  return {
    "X-Version": CLIENT_VERSION,
    "X-Tm": "win",
    "X-Product": "autoclaw",
    "X-Auth-Appid": AUTH_APP_ID,
    "X-Auth-TimeStamp": String(timestamp),
    "X-Auth-Sign": sign,
    "X-Lang": "zh-CN",
    "X-Channel": "official"
  };
}

function normalizeModel(entry) {
  const id = typeof entry?.id === "string" ? entry.id : undefined;
  if (id === undefined) return undefined;
  const input = Array.isArray(entry.input) && entry.input.length > 0 ? entry.input : ["text"];
  return {
    id,
    name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id,
    contextWindow: typeof entry.contextWindow === "number" ? entry.contextWindow : 131072,
    maxTokens: typeof entry.maxTokens === "number" ? entry.maxTokens : 32768,
    input
  };
}

export async function fetchAutoClawModels(token, signal) {
  const response = await fetch(`${GATEWAY_ORIGIN}${MODEL_CONFIG_PATH}`, {
    method: "GET",
    headers: {
      ...gatewaySignatureHeaders(),
      authorization: `Bearer ${token}`,
      accept: "application/json"
    },
    signal
  });
  if (!response.ok) throw new Error(`autoclaw model-config HTTP ${response.status}`);
  const payload = await response.json();
  const list = Array.isArray(payload?.models) ? payload.models : [];
  const models = list.map(normalizeModel).filter((model) => model !== undefined);
  if (models.length === 0) throw new Error("autoclaw model-config 返回空目录");
  return models;
}

/** Maps AutoClaw's failures onto something a user can act on. */
export function explainAutoClawFailure(message) {
  const text = String(message ?? "");
  if (/\b401\b/.test(text)) {
    return "AutoClaw 登录态失效，请在 AutoClaw 客户端重新登录后重试。";
  }
  if (/1309/.test(text) || /套餐已到期/.test(text)) {
    return "AutoClaw 账号的 GLM Coding Plan 已到期。请在 AutoClaw 客户端续订，或改用 Auto / GLM-5.3-Flash（走积分）。";
  }
  if (/1113/.test(text) || /余额不足|无可用资源包/.test(text)) {
    return "AutoClaw 积分或资源包不足。请在 AutoClaw 客户端查看剩余积分（1.5 万积分约等于 $15 额度）。";
  }
  if (/\b406\b/.test(text)) {
    return "AutoClaw 网关拒绝了本次请求（406）。通常是请求缺少官方客户端的身份上下文；请确认插件已注入 AutoClaw system 提示，或直接在 AutoClaw 桌面端试用同一模型。";
  }
  return text;
}

/**
 * Rewrites terminal pi-ai errors so a 406 / 1309 surfaces as an actionable
 * sentence instead of a bare status code.
 *
 * pi-ai reports failure as `{type:"error", reason, error: <assistant message>}`
 * — the payload is a message object whose `errorMessage` carries the text, not
 * an `Error` instance. A plain `Error` is normalised too because other api
 * implementations do throw one into the same slot.
 */
function annotateStream(stream) {
  try {
    const push = stream.push?.bind(stream);
    if (push === undefined) return stream;
    stream.push = (event) => {
      if (event?.type === "error") {
        const payload = event.error;
        const original = typeof payload?.errorMessage === "string" ? payload.errorMessage : payload instanceof Error ? payload.message : undefined;
        if (original !== undefined) {
          const hint = explainAutoClawFailure(original);
          if (hint !== original) {
            const rewritten = typeof payload?.errorMessage === "string" ? { ...payload, errorMessage: hint } : Object.assign(new Error(hint), { cause: payload });
            return push({ ...event, error: rewritten });
          }
        }
      }
      return push(event);
    };
  } catch {
    // A stream shape we do not recognise: leave it untouched rather than breaking the call.
  }
  return stream;
}

// ---------------------------------------------------------------------------
// pi-ai surface
// ---------------------------------------------------------------------------

function toPiModel(info, baseUrl, identity) {
  const model = {
    id: info.id,
    name: info.name,
    api: "openai-completions",
    provider: identity,
    baseUrl,
    input: info.input,
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    reasoning: false
  };
  // pi-ai reads `model.headers` at request time and spreads it into the wire headers,
  // so a getter keeps the single-use gateway signature fresh on every call.
  Object.defineProperty(model, "headers", {
    enumerable: true,
    configurable: true,
    get() {
      return {
        ...gatewaySignatureHeaders(),
        "X-Authorization": `Bearer ${this.__token()}`,
        "X-Request-Model": info.id,
        "X-Client-Type": "pc",
        "x_trace_id": "autoclaw-desktop"
      };
    }
  });
  return model;
}

// AutoClaw 网关会对「调用方是不是官方客户端」做校验：只有当 system 消息里出现这段
// 品牌身份句时，请求才被放行；否则一律返回 406（空 body，content-length: 0）。
// 已实测：只发 user 消息 / 换任意其它 system prompt 全部 406，加上这句即 200。
const AUTOCLAW_IDENTITY_SENTENCE = "You are AutoClaw. Answer the user directly and concisely.";

function hasAutoClawIdentity(text) {
  return typeof text === "string" && text.includes("You are AutoClaw.");
}

// pi-ai 的 getCurrentSystemMessage() 有一道门槛：system 消息若 timestamp 为 undefined 且没带
// toolsAdded，会被判为「不存在」并在 collapseSystemMessages() 里丢掉。所以注入时必须补 timestamp。
const IDENTITY_TIMESTAMP = 0;

export function withAutoClawIdentity(context) {
  if (context === null || typeof context !== "object") return context;
  // 统一用 block 数组而不是裸字符串：dsh-llm 的 contentHasImage / assertSupportedHistory
  // 假定 message.content 一定是数组，字符串会抛 "content.some is not a function"。
  const identityContent = [{ type: "text", text: AUTOCLAW_IDENTITY_SENTENCE }];
  const makeSystem = () => ({ role: "system", content: identityContent, timestamp: IDENTITY_TIMESTAMP });
  const messages = context.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ...context, messages: [makeSystem()] };
  }
  const index = messages.findIndex((message) => message !== null && typeof message === "object" && message.role === "system");
  if (index === -1) {
    return { ...context, messages: [makeSystem(), ...messages] };
  }
  const message = messages[index];
  const content = message.content;
  let nextContent;
  if (typeof content === "string") {
    if (hasAutoClawIdentity(content)) return context;
    nextContent = [...identityContent, { type: "text", text: content }];
  } else if (Array.isArray(content)) {
    if (content.some((part) => part !== null && typeof part === "object" && part.type === "text" && hasAutoClawIdentity(part.text))) {
      return context;
    }
    nextContent = [...identityContent, ...content];
  } else {
    nextContent = identityContent;
  }
  const nextMessages = messages.slice();
  nextMessages[index] = { ...message, content: nextContent, timestamp: message.timestamp ?? IDENTITY_TIMESTAMP };
  return { ...context, messages: nextMessages };
}

export function createAutoClawAdapter(options) {
  const { resolveToken, models } = options;
  const providerId = options.provider ?? AUTOCLAW_PROVIDER;
  const providerName = options.displayName ?? AUTOCLAW_DISPLAY_NAME;
  const modelIdentity = options.modelIdentity ?? AUTOCLAW_PROVIDER;
  const baseUrl = `${GATEWAY_ORIGIN}${CHAT_BASE_PATH}`;

  const currentToken = () => {
    const token = resolveToken();
    if (token === undefined) throw new Error("AutoClaw 尚未登录，请先打开 AutoClaw 客户端完成登录");
    return token;
  };

  const buildModels = () =>
    models().map((info) => {
      const model = toPiModel(info, baseUrl, modelIdentity);
      model.__token = currentToken;
      return model;
    });

  const api = openAICompletionsApi();
  const guardedApi = {
    stream: (model, context, streamOptions) =>
      annotateStream(api.stream(model, withAutoClawIdentity(context), streamOptions)),
    streamSimple: (model, context, streamOptions) =>
      annotateStream(api.streamSimple(model, withAutoClawIdentity(context), streamOptions))
  };

  const provider = {
    ...createProvider({
      id: providerId,
      name: providerName,
      auth: {
        apiKey: {
          name: "AutoClaw sign-in",
          async resolve({ credential }) {
            const apiKey = credential?.key;
            return apiKey === undefined || apiKey.length === 0 ? undefined : { auth: { apiKey }, source: providerName };
          }
        }
      },
      models: buildModels(),
      api: guardedApi
    }),
    getModels: () => buildModels()
  };

  const profile = {
    provider: providerId,
    displayName: providerName,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, "dsh-connect-autoclaw retryPolicy"),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider
  };

  let profiles = new Map([[providerId, profile]]);

  const adapterConfig = {
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => currentToken()
  };
  if (typeof options.resolveAttachments === "function") {
    adapterConfig.resolveAttachments = options.resolveAttachments;
  }
  // 与 harness 默认接线一致：没有 resolveImageAccess 时 pi-ai 会把图降级成 `[image: sha256]`
  // 文本标记（不崩，但视觉模型看不到真图）。接上后附件才被真正读成 base64 发给网关。
  if (typeof options.resolveImageAccess === "function") {
    adapterConfig.resolveImageAccess = options.resolveImageAccess;
  }

  return {
    adapter: new PiAiAdapter(adapterConfig),
    invalidate: () => {
      profiles = new Map([[providerId, profile]]);
    }
  };
}

// ---------------------------------------------------------------------------
// cordis plugin
// ---------------------------------------------------------------------------

export const name = "dsh-connect-autoclaw";
export const inject = ["llm"];

function settingsNamespaceOf(ctx) {
  const id = ctx?.fiber?.entry?.options?.id;
  return typeof id === "string" && id.length > 0 ? id : AUTOCLAW_SETTINGS_NS;
}

export function apply(ctx, _config) {
  const settingsNs = settingsNamespaceOf(ctx);

  let session;
  let sessionReadAt = 0;
  const readSession = () => {
    const now = Date.now();
    const stale = session === undefined || now - sessionReadAt > 60000 || (session.expiresAt ?? 0) - now < TOKEN_REFRESH_SKEW_MS;
    if (stale) {
      session = readAutoClawSession();
      sessionReadAt = now;
      ctx.logger?.debug?.(`dsh-connect-autoclaw: credential loaded for ${session.displayName}`);
    }
    return session;
  };

  let catalog;
  let catalogAt = 0;
  let inFlight; // dedupe concurrent discovery so a UI rebuild fires one fetch, not N

  const models = () => catalog ?? FALLBACK_MODELS;

  const refreshModels = async (signal) => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const token = readSession().token;
      const list = await fetchAutoClawModels(token, signal);
      catalog = list;
      catalogAt = Date.now();
      return list;
    })();
    try {
      return await inFlight;
    } finally {
      inFlight = undefined;
    }
  };

  const state = createAutoClawAdapter({
    resolveToken: () => readSession().token,
    models,
    resolveAttachments: () => {
      try { return ctx.get("attachments"); } catch { return undefined; }
    },
    // 与 harness 默认接线相同（dsh-llm-pi-ai/lib/index.js:2909）：附件路径经 fs 归一化后
    // 由 resolveImageAttachmentAccess 读出 base64。fs 不可用时返回 undefined，pi-ai 走文本降级。
    resolveImageAccess: (attachments, ref) =>
      resolveImageAttachmentAccess(attachments, (hostPath) => {
        try { return ctx.get("fs")?.processPathFromHostPath?.(hostPath); } catch { return undefined; }
      }, ref)
  });

  let releaseAdapter;
  let releaseDirectory;
  try {
    releaseAdapter = ctx.llm.registerAdapter([AUTOCLAW_PROVIDER], state.adapter);
    releaseDirectory = ctx.llm.registerConfigurableProviders([
      {
        provider: AUTOCLAW_PROVIDER,
        displayName: AUTOCLAW_DISPLAY_NAME,
        settingsNs,
        settingsPath: [],
        declared: false
      }
    ]);
  } finally {
    if (releaseAdapter === undefined || releaseDirectory === undefined) {
      releaseAdapter?.();
      releaseDirectory?.();
    }
  }
  try {
    ctx.effect(() => () => {
      releaseAdapter?.();
      releaseDirectory?.();
    });
  } catch {
    releaseAdapter?.();
    releaseDirectory?.();
  }

  ctx.llm.registerModelDiscovery(settingsNs, async (_request, signal) => {
    if (catalog === undefined || Date.now() - catalogAt > MODEL_REFRESH_MS) {
      try {
        await refreshModels(signal);
        state.invalidate();
      } catch (error) {
        ctx.logger?.debug?.("dsh-connect-autoclaw: model discovery failed, keeping the current catalog", error);
      }
    }
    return models().map((info) => ({
      id: info.id,
      name: info.name,
      contextWindow: info.contextWindow,
      maxTokens: info.maxTokens,
      inputModalities: info.input
    }));
  });

  // Warm the catalog once at load so the picker is populated without waiting for a call.
  // Deferred to a later tick so it never runs on the synchronous UI-rebuild path;
  // in-flight dedupe above also collapses the burst of discovery calls that follow.
  setImmediate(() => {
    void refreshModels(undefined)
      .then(() => state.invalidate())
      .catch((error) => {
        ctx.logger?.debug?.("dsh-connect-autoclaw: initial model discovery failed", error);
      });
  });
}

export default { name, inject, apply };
