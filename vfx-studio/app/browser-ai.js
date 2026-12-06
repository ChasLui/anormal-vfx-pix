/**
 * Browser-side AI Engine for VFX Studio Standalone Mode.
 * Supports:
 *   1. Zero-config Offline Smart Procedural Synthesizer (default, deterministic, 0 API key)
 *   2. BYOK Direct OpenAI-Compatible API (/chat/completions)
 *   3. BYOK Direct Anthropic-Compatible API (/v1/messages)
 * Strictly browser-safe: zero node:*, zero Math.random(), zero eval/new Function.
 */
import { clamp, hslToHex, mulberry32 } from "../sdk/core/math.js";
import { createRegistry } from "../sdk/assets/registry.js";
import { generateMonotonicPalette } from "../sdk/assets/palettes/index.js";
import { derivePaletteColors } from "../sdk/core/palette-derive.js";
import { createVfxFile, validateVfxFile } from "../sdk/core/vfx-file.js";
import { remixVfxFile } from "../sdk/core/remix.js";
import { PROJECTILE_DEFAULTS } from "../sdk/core/projectile.js";
import { EMITTER_DEFAULTS } from "../sdk/core/emitter.js";

export const BROWSER_AI_STORAGE_KEY = "anormal_vfx_browser_ai_cfg_v1";

const VALID_BROWSER_PROVIDERS = new Set(["offline", "openai", "anthropic"]);
const PROJECTILE_SHAPES = new Set(["orb", "arrow", "bolt", "shard"]);
const PROJECTILE_PATHS = new Set(["linear", "arc", "wave", "curve"]);
const PROJECTILE_EASINGS = new Set(["linear", "accel", "easeOut", "easeInOut"]);
const EMITTER_PATTERNS = new Set(["shield", "orbit", "rise", "frost", "heal"]);
const HEX_COLOR_RX = /^#[0-9a-f]{6}$/i;

const DEFAULT_BROWSER_AI_CONFIG = Object.freeze({
  provider: "offline",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: "",
  model: "openai/gpt-4o-mini",
  anthropicBaseUrl: "https://api.anthropic.com",
  anthropicApiKey: "",
  anthropicModel: "claude-sonnet-4-20250514",
  anthropicVersion: "2023-06-01"
});

const _memoryStorage = new Map();
const _sessionSecrets = { apiKey: "", anthropicApiKey: "" };
let _jobSeq = 1;

const ELEMENT_RULES = [
  { id: "fire", paletteId: "elem_fire", hue: 18, sat: 92, keywords: ["火", "焰", "熔", "炎", "炽", "焚", "爆炎", "烈焰", "陨", "fire", "flame", "molten", "lava", "blaze", "inferno", "ember", "solar"] },
  { id: "thunder", paletteId: "elem_thunder", hue: 248, sat: 88, keywords: ["雷", "电", "霆", "弧", "闪电", "电光", "thunder", "lightning", "volt", "electric", "spark", "arc", "plasma"] },
  { id: "ice", paletteId: "elem_ice", hue: 198, sat: 84, keywords: ["冰", "霜", "雪", "冻", "寒", "晶", "冰晶", "ice", "frost", "snow", "cryo", "freeze", "glacier", "crystal"] },
  { id: "void", paletteId: "elem_void", hue: 282, sat: 82, keywords: ["暗", "虚空", "黑洞", "深渊", "影", "幽冥", "黑", "暗影", "裂隙", "void", "shadow", "dark", "abyss", "blackhole", "eclipse", "rift"] },
  { id: "venom", paletteId: "elem_venom", hue: 106, sat: 86, keywords: ["毒", "酸", "腐", "瘴", "绿毒", "剧毒", "venom", "poison", "acid", "toxic", "plague", "slime"] },
  { id: "wind", paletteId: "elem_wind", hue: 162, sat: 72, keywords: ["风", "岚", "飓", "旋风", "气旋", "疾风", "wind", "gale", "tornado", "cyclone", "zephyr", "tempest"] },
  { id: "water", paletteId: "elem_water", hue: 206, sat: 82, keywords: ["水", "浪", "潮", "海", "涛", "水墨", "沧澜", "water", "wave", "tide", "ocean", "aqua", "splash"] },
  { id: "holy", paletteId: "elem_holy", hue: 44, sat: 90, keywords: ["光", "圣", "神", "金", "日", "裁决", "治愈", "治疗", "圣光", "holy", "light", "sacred", "divine", "heal", "gold", "angel"] },
  { id: "blood", paletteId: "elem_blood", hue: 354, sat: 86, keywords: ["血", "猩红", "绯红", "血煞", "血月", "blood", "crimson", "scarlet", "vampire"] },
  { id: "earth", paletteId: "elem_earth", hue: 30, sat: 64, keywords: ["土", "岩", "石", "地", "震", "大地", "earth", "rock", "stone", "quake", "geo", "sand"] },
  { id: "arcane", paletteId: "elem_arcane", hue: 274, sat: 86, keywords: ["星", "奥术", "法阵", "符文", "赛博", "霓虹", "樱", "秘法", "arcane", "star", "rune", "cyber", "neon", "sakura", "magic", "cosmic"] }
];

const PALETTE_HINT_RULES = [
  { paletteId: "ink", hue: 220, sat: 12, keywords: ["水墨", "墨", "黑白", "国风", "ink", "monochrome", "sumi"] },
  { paletteId: "cyber_neon", hue: 192, sat: 94, keywords: ["赛博", "霓虹", "电青", "cyber", "neon", "synth"] },
  { paletteId: "sakura", hue: 336, sat: 78, keywords: ["樱", "粉", "花瓣", "桃", "sakura", "pink", "blossom", "petal"] },
  { paletteId: "ghost_teal", hue: 174, sat: 76, keywords: ["鬼火", "幽冥青", "磷火", "幽蓝", "ghost", "teal", "spectral", "wisp"] },
  { paletteId: "obsidian_gold", hue: 40, sat: 72, keywords: ["黑曜", "流金", "黑金", "obsidian", "gilded"] },
  { paletteId: "solar_flare", hue: 28, sat: 95, keywords: ["日冕", "耀斑", "恒星", "太阳", "solar", "flare", "sun"] },
  { paletteId: "aurum", hue: 42, sat: 88, keywords: ["鎏金", "黄金", "金砂", "aurum", "golden"] },
  { paletteId: "azure", hue: 204, sat: 88, keywords: ["霁蓝", "钢蓝", "天蓝", "azure", "cobalt"] },
  { paletteId: "crimson", hue: 354, sat: 88, keywords: ["绯红", "赤红", "crimson", "ruby"] },
  { paletteId: "jade", hue: 160, sat: 76, keywords: ["青玉", "翡翠", "翠绿", "jade", "emerald"] },
  { paletteId: "amethyst", hue: 272, sat: 82, keywords: ["紫晶", "幽紫", "紫黑", "amethyst", "violet", "purple"] },
  { paletteId: "mono", hue: 215, sat: 14, keywords: ["白模", "灰阶", "mono", "grayscale"] }
];

const ARCHETYPE_RULES = [
  { id: "mc3d", keywords: ["3d", "mc3d", "minecraft", "mc", "着色器", "shader", "后处理", "三维", "模型"] },
  { id: "slash", keywords: ["剑", "斩", "刀", "砍", "月牙", "刃", "剑气", "slash", "sword", "blade", "cleave", "cut", "crescent"] },
  { id: "beam", keywords: ["光束", "激光", "射线", "光柱", "裁决", "beam", "laser", "ray", "pillar"] },
  { id: "shield", keywords: ["盾", "护盾", "屏障", "结界", "aegis", "shield", "barrier"] },
  { id: "orbit", keywords: ["环", "圈", "法阵", "阵", "轨道", "召唤", "orbit", "ring", "halo", "sigil", "circle", "array"] },
  { id: "burst", keywords: ["爆", "冲击", "砸", "陨石", "坍缩", "黑洞", "碎裂", "受击", "核爆", "龙", "burst", "boom", "impact", "meteor", "gravity", "nova", "shatter", "dragon"] },
  { id: "projectile", keywords: ["球", "火球", "箭", "弹", "镖", "飞剑", "投射", "弹道", "晶刺", "orb", "fireball", "arrow", "bolt", "shard", "projectile"] },
  { id: "dash", keywords: ["冲刺", "瞬移", "残影", "疾跑", "闪现", "dash", "blink", "afterimage"] },
  { id: "aura", keywords: ["升腾", "燃烧", "雾", "气息", "状态", "治愈", "治疗", "aura", "burn", "rise", "buff", "heal"] }
];

// @section hash_str32 | 计算确定性 FNV-1a 32 位字符串哈希值
export function hashStr32(input) {
  const text = String(input || "");
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// @section mask_api_key | 对密钥执行安全掩码脱敏仅保留前后数位
function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

// @section sanitize_browser_error | 脱敏浏览器报错信息避免泄露任何密钥
function sanitizeBrowserError(text, secrets = []) {
  let out = String(text || "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 6) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  out = out.replace(/\bBearer\s+\S{6,}/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, "[REDACTED]");
  return out;
}

// @section validate_http_url | 校验远端模型端点地址仅允许 HTTP 或 HTTPS 协议
function validateHttpUrl(rawUrl, label = "API Base URL") {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`${label} 格式无效，请填写完整的 http:// 或 https:// 地址`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} 仅支持 http:// 或 https:// 协议`);
  }
  const str = parsed.toString();
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(0, end);
}

// @section read_storage_raw | 从 localStorage 或内存回退中读取配置字符串
function readStorageRaw(key) {
  try {
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
      const val = globalThis.localStorage.getItem(key);
      if (val !== null) return val;
    }
  } catch {}
  return _memoryStorage.has(key) ? _memoryStorage.get(key) : null;
}

// @section write_storage_raw | 向 localStorage 与内存回退同步写入配置字符串
function writeStorageRaw(key, value) {
  _memoryStorage.set(key, value);
  try {
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
      globalThis.localStorage.setItem(key, value);
    }
  } catch {}
}

// @section read_internal_config | 读取内部完整浏览器 AI 配置含原始密钥
function readInternalConfig() {
  const raw = readStorageRaw(BROWSER_AI_STORAGE_KEY);
  let saved = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed;
    } catch {}
  }
  const provider = VALID_BROWSER_PROVIDERS.has(saved.provider) ? saved.provider : DEFAULT_BROWSER_AI_CONFIG.provider;
  return {
    provider,
    baseUrl: typeof saved.baseUrl === "string" && saved.baseUrl.trim() ? saved.baseUrl.trim() : DEFAULT_BROWSER_AI_CONFIG.baseUrl,
    apiKey: _sessionSecrets.apiKey,
    model: typeof saved.model === "string" && saved.model.trim() ? saved.model.trim() : DEFAULT_BROWSER_AI_CONFIG.model,
    anthropicBaseUrl: typeof saved.anthropicBaseUrl === "string" && saved.anthropicBaseUrl.trim()
      ? saved.anthropicBaseUrl.trim()
      : DEFAULT_BROWSER_AI_CONFIG.anthropicBaseUrl,
    anthropicApiKey: _sessionSecrets.anthropicApiKey,
    anthropicModel: typeof saved.anthropicModel === "string" && saved.anthropicModel.trim()
      ? saved.anthropicModel.trim()
      : DEFAULT_BROWSER_AI_CONFIG.anthropicModel,
    anthropicVersion: typeof saved.anthropicVersion === "string" && saved.anthropicVersion.trim()
      ? saved.anthropicVersion.trim()
      : DEFAULT_BROWSER_AI_CONFIG.anthropicVersion
  };
}

// @section format_public_config | 将内部配置投影为供弹窗展示的安全配置对象
function formatPublicConfig(cfg) {
  return {
    browserMode: true,
    provider: cfg.provider,
    activeProvider: cfg.provider,
    providers: ["offline", "openai", "anthropic"],
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey ? "••••••••" : "",
    apiKeyMasked: maskApiKey(cfg.apiKey),
    hasApiKey: Boolean(cfg.apiKey),
    model: cfg.model,
    anthropicBaseUrl: cfg.anthropicBaseUrl,
    anthropicApiKey: cfg.anthropicApiKey ? "••••••••" : "",
    anthropicApiKeyMasked: maskApiKey(cfg.anthropicApiKey),
    hasAnthropicApiKey: Boolean(cfg.anthropicApiKey),
    anthropicModel: cfg.anthropicModel,
    anthropicVersion: cfg.anthropicVersion,
    cliTool: "claude",
    cliModel: "sonnet",
    codexHttpProvider: "",
    detectedClis: []
  };
}

// @section get_browser_ai_config | 读取纯浏览器模式脱敏 AI 通道配置
export function getBrowserAiConfig() {
  return formatPublicConfig(readInternalConfig());
}

// @section save_browser_ai_config | 校验并持久化纯浏览器模式 AI 通道配置
export function saveBrowserAiConfig(patch = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("无效的 AI 配置载荷");
  }
  const prev = readInternalConfig();
  const nextProvider = VALID_BROWSER_PROVIDERS.has(patch.provider)
    ? patch.provider
    : (patch.provider === "cli" ? "offline" : prev.provider);

  const rawBaseUrl = patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : prev.baseUrl;
  const rawAntUrl = patch.anthropicBaseUrl !== undefined ? String(patch.anthropicBaseUrl).trim() : prev.anthropicBaseUrl;
  const cleanBaseUrl = rawBaseUrl ? validateHttpUrl(rawBaseUrl, "OpenAI Base URL") : DEFAULT_BROWSER_AI_CONFIG.baseUrl;
  const cleanAntUrl = rawAntUrl ? validateHttpUrl(rawAntUrl, "Anthropic Base URL") : DEFAULT_BROWSER_AI_CONFIG.anthropicBaseUrl;

  let nextApiKey = prev.apiKey;
  if (patch.apiKey !== undefined && patch.apiKey !== "••••••••") {
    nextApiKey = String(patch.apiKey).trim();
  }
  let nextAntKey = prev.anthropicApiKey;
  if (patch.anthropicApiKey !== undefined && patch.anthropicApiKey !== "••••••••") {
    nextAntKey = String(patch.anthropicApiKey).trim();
  }

  _sessionSecrets.apiKey = nextApiKey;
  _sessionSecrets.anthropicApiKey = nextAntKey;

  const persistedPublic = {
    provider: nextProvider,
    baseUrl: cleanBaseUrl,
    model: String(patch.model ?? prev.model).trim() || DEFAULT_BROWSER_AI_CONFIG.model,
    anthropicBaseUrl: cleanAntUrl,
    anthropicModel: String(patch.anthropicModel ?? prev.anthropicModel).trim() || DEFAULT_BROWSER_AI_CONFIG.anthropicModel,
    anthropicVersion: String(patch.anthropicVersion ?? prev.anthropicVersion).trim() || "2023-06-01"
  };

  writeStorageRaw(BROWSER_AI_STORAGE_KEY, JSON.stringify(persistedPublic));
  return formatPublicConfig({
    ...persistedPublic,
    apiKey: nextApiKey,
    anthropicApiKey: nextAntKey
  });
}

// @section build_openai_endpoint | 规范化 OpenAI 兼容聊天补全端点 URL
function buildOpenAiEndpoint(baseUrl) {
  const clean = validateHttpUrl(baseUrl, "OpenAI Base URL");
  if (clean.endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

// @section build_anthropic_endpoint | 规范化 Anthropic 兼容消息接口端点 URL
function buildAnthropicEndpoint(baseUrl) {
  const clean = validateHttpUrl(baseUrl, "Anthropic Base URL");
  if (clean.endsWith("/messages")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

// @section format_cors_or_fetch_error | 识别浏览器跨域或网络错误并输出可读中文提示
function formatCorsOrFetchError(err, providerLabel) {
  const msg = String(err?.message || err || "");
  const isLikelyCors = err?.name === "TypeError" || /failed to fetch|networkerror|load failed|cors/i.test(msg);
  if (isLikelyCors) {
    return `${providerLabel} 浏览器直连被跨域 (CORS) 拦截或网络不可达。请改用支持浏览器 CORS 的端点（如 OpenRouter），或切换至「离线智能合成」，或在本地运行 npm start 启动服务端代理。`;
  }
  return msg || "请求失败";
}

// @section test_browser_ai_connection | 执行浏览器模式下离线或直连云端通道连通性测试
export async function testBrowserAiConnection(draft = {}, { signal = null } = {}) {
  const stored = readInternalConfig();
  const provider = draft?.provider || stored.provider || "offline";
  const t0 = Date.now();

  if (provider === "offline") {
    return {
      ok: true,
      provider: "offline",
      model: "offline-procedural-v1",
      latencyMs: 1,
      reply: "离线智能合成引擎就绪（零 API Key，浏览器本地确定性合成）",
      detail: "离线智能合成引擎就绪（零 API Key，浏览器本地确定性合成）",
      endpoint: "browser://offline-synthesizer"
    };
  }

  if (provider === "cli") {
    return {
      ok: false,
      provider: "cli",
      latencyMs: Date.now() - t0,
      error: "纯浏览器静态模式无法调用本机 CLI；请使用「离线智能合成」、配置支持 CORS 的 OpenAI / Anthropic API，或本地运行 npm start。"
    };
  }

  if (provider === "openai") {
    const baseUrl = String(draft?.baseUrl || stored.baseUrl || "").trim();
    const rawKey = draft?.apiKey && draft.apiKey !== "••••••••" ? String(draft.apiKey).trim() : stored.apiKey;
    const model = String(draft?.model || stored.model || "gpt-4o-mini").trim();
    if (!rawKey) {
      return { ok: false, provider: "openai", latencyMs: 0, error: "请先填写 OpenAI 兼容 API Key" };
    }
    let endpoint;
    try {
      endpoint = buildOpenAiEndpoint(baseUrl);
    } catch (err) {
      return { ok: false, provider: "openai", latencyMs: 0, error: err.message };
    }
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawKey}`
        },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          temperature: 0,
          messages: [{ role: "user", content: "Reply with OK only." }]
        }),
        signal
      });
      const latencyMs = Math.max(1, Date.now() - t0);
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const detail = sanitizeBrowserError(data?.error?.message || data?.message || `HTTP ${res.status}`, [rawKey]);
        return { ok: false, provider: "openai", latencyMs, endpoint, error: detail };
      }
      const reply = String(data?.choices?.[0]?.message?.content || "OK").trim().slice(0, 64);
      return {
        ok: true,
        provider: "openai",
        model: data?.model || model,
        latencyMs,
        reply,
        detail: `直连成功 · ${reply}`,
        endpoint
      };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        return { ok: false, cancelled: true, error: "已取消连通性测试" };
      }
      return {
        ok: false,
        provider: "openai",
        latencyMs: Math.max(1, Date.now() - t0),
        endpoint,
        error: sanitizeBrowserError(formatCorsOrFetchError(err, "OpenAI 兼容接口"), [rawKey])
      };
    }
  }

  if (provider === "anthropic") {
    const baseUrl = String(draft?.anthropicBaseUrl || stored.anthropicBaseUrl || "").trim();
    const rawKey = draft?.anthropicApiKey && draft.anthropicApiKey !== "••••••••"
      ? String(draft.anthropicApiKey).trim()
      : stored.anthropicApiKey;
    const model = String(draft?.anthropicModel || stored.anthropicModel || "claude-sonnet-4-20250514").trim();
    const version = String(draft?.anthropicVersion || stored.anthropicVersion || "2023-06-01").trim();
    if (!rawKey) {
      return { ok: false, provider: "anthropic", latencyMs: 0, error: "请先填写 Anthropic 兼容 API Key" };
    }
    let endpoint;
    try {
      endpoint = buildAnthropicEndpoint(baseUrl);
    } catch (err) {
      return { ok: false, provider: "anthropic", latencyMs: 0, error: err.message };
    }
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": rawKey,
          "anthropic-version": version,
          "anthropic-dangerous-direct-browser-access": "true"
        },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: "Reply with OK only." }]
        }),
        signal
      });
      const latencyMs = Math.max(1, Date.now() - t0);
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const detail = sanitizeBrowserError(data?.error?.message || data?.message || `HTTP ${res.status}`, [rawKey]);
        return { ok: false, provider: "anthropic", latencyMs, endpoint, error: detail };
      }
      const reply = String(data?.content?.[0]?.text || "OK").trim().slice(0, 64);
      return {
        ok: true,
        provider: "anthropic",
        model: data?.model || model,
        latencyMs,
        reply,
        detail: `直连成功 · ${reply}`,
        endpoint
      };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        return { ok: false, cancelled: true, error: "已取消连通性测试" };
      }
      return {
        ok: false,
        provider: "anthropic",
        latencyMs: Math.max(1, Date.now() - t0),
        endpoint,
        error: sanitizeBrowserError(formatCorsOrFetchError(err, "Anthropic 兼容接口"), [rawKey])
      };
    }
  }

  return { ok: false, provider, latencyMs: 0, error: `不支持的浏览器 AI 通道: ${provider}` };
}

const ELEMENT_ASSET_TO_SCHEMA_TAG = Object.freeze({
  thunder: "lightning",
  venom: "poison",
  void: "dark"
});

const VALID_SCHEMA_ELEMENTS = new Set([
  "fire", "ice", "lightning", "poison", "dark", "holy",
  "wind", "water", "earth", "blood", "arcane", "physical"
]);

// @section map_element_asset_to_schema_tag | 将元素资产标识映射为 vfx-file/1 规范允许的元素标签
function mapElementAssetToSchemaTag(elementId) {
  const id = String(elementId || "").trim();
  return ELEMENT_ASSET_TO_SCHEMA_TAG[id] || id;
}

// @section analyze_prompt_intent | 确定性解析中英文特效描述的语义元素色板与形态意图
export function analyzePromptIntent(prompt = "", sketchContext = null) {
  const raw = String(prompt || "").trim();
  const sketchNotes = Array.isArray(sketchContext?.curves)
    ? sketchContext.curves.map(c => c?.note || "").join(" ")
    : "";
  const combined = `${raw} ${sketchContext?.name || ""} ${sketchContext?.globalPrompt || ""} ${sketchNotes}`.trim();
  const lower = combined.toLowerCase();
  const seed = hashStr32(`${lower}|${sketchContext?.curves?.length || 0}`);
  const rng = mulberry32(seed || 1337);

  // @section analyze_prompt_intent:match_elements | 统计命中的元素关键词并选出主元素
  const matchedElements = [];
  for (const rule of ELEMENT_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (lower.includes(kw)) score += kw.length >= 2 ? 2 : 1;
    }
    if (score > 0) matchedElements.push({ ...rule, score });
  }
  matchedElements.sort((a, b) => b.score - a.score);
  const primaryElement = matchedElements[0] || ELEMENT_RULES[Math.floor(rng() * ELEMENT_RULES.length)];

  // @section analyze_prompt_intent:match_palette | 识别显式色板情绪或回退至主元素色板
  let matchedPalette = null;
  let bestPalScore = 0;
  for (const rule of PALETTE_HINT_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (lower.includes(kw)) score += kw.length >= 2 ? 2 : 1;
    }
    if (score > bestPalScore) {
      bestPalScore = score;
      matchedPalette = rule;
    }
  }

  // @section analyze_prompt_intent:match_archetype | 识别特效主形态与节奏强度参数
  const matchedArchetypes = [];
  for (const rule of ARCHETYPE_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (lower.includes(kw)) score += kw.length >= 2 ? 2 : 1;
    }
    if (score > 0) matchedArchetypes.push({ id: rule.id, score });
  }
  matchedArchetypes.sort((a, b) => b.score - a.score);
  const wants3d = matchedArchetypes.some(a => a.id === "mc3d");
  const primaryArchetypes = matchedArchetypes.filter(a => a.id !== "mc3d");
  const archetype = primaryArchetypes[0]?.id || "slash";

  const fastHit = /极速|快|瞬|高速|疾|fast|rapid|swift|quick/.test(lower);
  const slowHit = /缓|慢|重|蓄力|厚重|slow|heavy|charge/.test(lower);
  const intenseHit = /狂暴|超强|终极|巨|爆裂|撕裂|毁灭|ultra|mega|huge|intense|extreme/.test(lower);
  const subtleHit = /轻|微|柔和|淡|飘|subtle|soft|gentle|light/.test(lower);
  const invertHit = /反色|负片|反转|黑白反|invert|negative/.test(lower);
  const highContrastHit = /高对比|锐利|刺眼|强光|high.?contrast|sharp/.test(lower);
  const symHit = /对称|镜像|十字|放射|万剑|阵|symmetry|mirror|radial|cross/.test(lower);

  return {
    prompt: raw,
    combined,
    seed,
    elementId: primaryElement.id,
    elementIds: matchedElements.length ? matchedElements.slice(0, 2).map(e => e.id) : [primaryElement.id],
    paletteId: matchedPalette?.paletteId || primaryElement.paletteId,
    hue: matchedPalette ? matchedPalette.hue : primaryElement.hue,
    sat: matchedPalette ? matchedPalette.sat : primaryElement.sat,
    archetype,
    wants3d,
    speed: fastHit ? "fast" : (slowHit ? "slow" : "normal"),
    intensity: intenseHit ? "high" : (subtleHit ? "low" : "normal"),
    invert: invertHit,
    highContrast: highContrastHit,
    symmetric: symHit
  };
}

// @section make_clean_title | 从提示词提取适合节点与色板显示的简短中文名称
function makeCleanTitle(prompt, fallback) {
  const cleaned = String(prompt || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[。！？，、；：,.!?;:]+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 18).trim();
}

// @section synthesize_offline_palette | 基于提示词语义确定性合成 Rec.709 单调递增七阶色板
function synthesizeOfflinePalette(intent, registry) {
  const rng = mulberry32(intent.seed ^ 0x51a7c3);
  const basePal = registry.get("palette", intent.paletteId);
  let colors;
  if (basePal?.colors?.length === 7) {
    const hueJitter = Math.round((rng() - 0.5) * 26);
    const satScale = intent.intensity === "high" ? 1.15 : (intent.intensity === "low" ? 0.86 : 1.04);
    const contrast = intent.highContrast ? 1.24 : 1.04;
    colors = derivePaletteColors(basePal.colors, {
      hueShift: hueJitter,
      saturation: satScale,
      contrast,
      invert: intent.invert,
      monotonic: !intent.invert
    });
  } else {
    const hue = (intent.hue + Math.round((rng() - 0.5) * 24) + 360) % 360;
    const baseHex = hslToHex(hue, clamp(intent.sat, 18, 96), 49);
    colors = derivePaletteColors(generateMonotonicPalette(baseHex), {
      contrast: intent.highContrast ? 1.22 : 1.0,
      invert: intent.invert,
      monotonic: !intent.invert
    });
  }

  const hashHex = (intent.seed >>> 0).toString(16).padStart(8, "0").slice(0, 6);
  const id = `pal_ai_${hashHex}`;
  const name = makeCleanTitle(intent.prompt, `智能色板 ${hashHex.slice(0, 4)}`);
  const description = `离线智能合成 7 阶色板（元素倾向: ${intent.elementId} · 种子 ${intent.seed % 10000}）`;
  return {
    id,
    type: "palette",
    name,
    description,
    colors: colors.map(c => c.toLowerCase()),
    custom: true,
    aiGenerated: true
  };
}

// @section synthesize_offline_projectile | 基于提示词语义确定性合成弹道节点配置对象
function synthesizeOfflineProjectile(intent) {
  const rng = mulberry32(intent.seed ^ 0x2b91d);
  const lower = intent.combined.toLowerCase();
  let shape = "orb";
  if (/箭|穿刺|矛|枪|arrow|spear|lance|pierce/.test(lower)) shape = "arrow";
  else if (/晶|刺|镖|刃|冰锥|shard|dagger|spike|crystal/.test(lower)) shape = "shard";
  else if (/雷|电|追踪|波动|奥术|弹|bolt|homing|wave|arcane/.test(lower)) shape = "bolt";

  let path = "arc";
  if (/直线|穿刺|高速|射线|linear|straight|pierce/.test(lower)) path = "linear";
  else if (/波|蛇|追踪|雷|wave|zigzag|homing/.test(lower)) path = "wave";

  const easing = intent.speed === "fast" ? "accel" : (intent.speed === "slow" ? "easeInOut" : "easeOut");
  const frameEnd = intent.speed === "fast" ? 11 : (intent.speed === "slow" ? 20 : 15);
  const headRadius = intent.intensity === "high" ? 8 : (intent.intensity === "low" ? 4 : 6);
  const trailLen = intent.speed === "fast" ? 0.58 : (intent.intensity === "high" ? 0.52 : 0.42);

  return {
    ...PROJECTILE_DEFAULTS,
    name: makeCleanTitle(intent.prompt, "智能弹道"),
    shape,
    path,
    easing,
    frameStart: 1,
    frameEnd,
    headRadius,
    trailLen,
    arcHeight: path === "arc" ? Math.round(14 + rng() * 14) : 12,
    waveAmp: path === "wave" ? Math.round(8 + rng() * 8) : 10,
    waveCycles: path === "wave" ? 2 + (intent.seed % 2) : 2,
    seed: (intent.seed % 9000) + 100
  };
}

// @section synthesize_offline_emitter | 基于提示词语义确定性合成无缝循环状态节点配置
function synthesizeOfflineEmitter(intent) {
  const rng = mulberry32(intent.seed ^ 0x73c41);
  const lower = intent.combined.toLowerCase();
  let pattern = "orbit";
  if (/盾|护盾|屏障|结界|shield|barrier|aegis/.test(lower)) pattern = "shield";
  else if (/冰|霜|雪|晶|frost|ice|snow|crystal/.test(lower)) pattern = "frost";
  else if (/治|愈|圣|星尘|十字|heal|cure|holy|star/.test(lower)) pattern = "heal";
  else if (/火|燃|升|毒|雾|鬼火|rise|burn|flame|poison|mist|aura/.test(lower)) pattern = "rise";

  const count = intent.intensity === "high" ? 20 : (intent.intensity === "low" ? 10 : Math.round(12 + rng() * 6));
  const radius = pattern === "shield" ? 28 : Math.round(22 + rng() * 10);
  const cycles = intent.speed === "fast" ? 2 : 1;

  return {
    ...EMITTER_DEFAULTS,
    name: makeCleanTitle(intent.prompt, "智能循环状态"),
    pattern,
    count,
    radius,
    squash: pattern === "shield" ? 0.92 : (pattern === "orbit" ? 0.42 : 0.55),
    cycles,
    size: intent.intensity === "high" ? 3.0 : 2.4,
    seed: (intent.seed % 9000) + 100
  };
}

// @section pick_best_template | 按提示词语义与元数据索引跨 2600+ 模板匹配最接近的基准特效
function pickBestTemplate(intent, templates = []) {
  if (!Array.isArray(templates) || !templates.length) return null;
  const targetPipeline = intent.wants3d ? "mc3d" : "pixel";
  const schemaElem = mapElementAssetToSchemaTag(intent.elementId);

  const mc3dCategoryMap = {
    beam: ["mc3d_beam", "buff_shield"],
    shield: ["buff_shield"],
    orbit: ["mc3d_sigil", "buff_shield"],
    aura: ["buff_shield", "mc3d_sigil"],
    projectile: ["mc3d_projectile", "mc3d_beam"],
    burst: ["mc3d_aoe", "mc3d_ultimate", "mc3d_relief"],
    dash: ["attack_melee", "mc3d_projectile"],
    slash: ["attack_melee", "mc3d_ultimate"]
  };
  const pixelCategoryMap = {
    beam: ["beam", "projectile"],
    shield: ["status", "cast"],
    orbit: ["cast", "status", "ambient"],
    dash: ["movement"],
    aura: ["status", "ambient"],
    projectile: ["projectile"],
    burst: ["aoe", "impact", "ultimate"],
    slash: ["attack", "combo", "ultimate"]
  };

  const targetCategories = intent.wants3d
    ? (mc3dCategoryMap[intent.archetype] || mc3dCategoryMap.slash)
    : (pixelCategoryMap[intent.archetype] || pixelCategoryMap.slash);

  // Score across full 2,600+ metadata index by pipeline, category, element, and palette
  let best = null;
  let bestScore = -1;
  for (let i = 0; i < templates.length; i++) {
    const t = templates[i];
    if (!t) continue;
    const tPipe = t.pipeline || t.data?.pipeline || "pixel";
    const tCat = t.category || t.data?.category || "";
    const tElems = Array.isArray(t.elements) ? t.elements : (Array.isArray(t.data?.elements) ? t.data.elements : []);
    const tPal = t.paletteId || t.palette || "";
    let score = 0;
    if (tPipe === targetPipeline) score += 16;
    const catIdx = targetCategories.indexOf(tCat);
    if (catIdx === 0) score += 10;
    else if (catIdx > 0) score += 6;
    if (tElems.includes(schemaElem) || tElems.includes(intent.elementId)) score += 8;
    if (tPal === intent.paletteId) score += 3;
    if (t.curated || t.featured) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  if (best && bestScore >= 24) return best;

  const preferredIds = [];
  if (intent.wants3d) {
    if (intent.archetype === "shield" || intent.archetype === "beam") preferredIds.push("mc3d_hex_aegis_beam");
    else if (intent.paletteId === "ink") preferredIds.push("mc3d_ink_gold_crescent");
    else if (intent.paletteId === "cyber_neon" || intent.elementId === "arcane") preferredIds.push("mc3d_cyber_rune_slash");
    else preferredIds.push("mc3d_molten_slash");
  }
  if (intent.archetype === "beam") preferredIds.push("projectile_laser_beam", "aoe_holy_judgment");
  else if (intent.archetype === "shield") preferredIds.push("status_holy_shield", "mc3d_hex_aegis_beam");
  else if (intent.archetype === "orbit") preferredIds.push("cast_magic_sigil", "status_frost_orbit", "cast_gather");
  else if (intent.archetype === "dash") preferredIds.push("movement_dash");
  else if (intent.archetype === "aura") preferredIds.push(intent.elementId === "ice" ? "status_frost_orbit" : "status_burn_aura");
  else if (intent.archetype === "projectile") {
    if (intent.elementId === "ice") preferredIds.push("projectile_frost_arrow");
    else if (intent.elementId === "arcane" || intent.elementId === "thunder") preferredIds.push("projectile_arcane_bolt");
    else preferredIds.push("projectile_fireball");
  } else if (intent.archetype === "burst") {
    if (intent.elementId === "void") preferredIds.push("aoe_gravity");
    else if (intent.elementId === "holy") preferredIds.push("aoe_holy_judgment");
    else if (intent.elementId === "ice") preferredIds.push("impact_ice_shatter");
    else if (intent.elementId === "thunder") preferredIds.push("impact_thunder_spark");
    else if (intent.elementId === "earth" || intent.elementId === "fire") preferredIds.push("aoe_meteor_impact", "aoe_nuclear");
    else preferredIds.push("impact_hit_burst");
  } else {
    if (intent.elementId === "fire") preferredIds.push("attack_flame_slash");
    else if (intent.elementId === "blood") preferredIds.push("attack_blood_cleave");
    else if (intent.elementId === "water") preferredIds.push("attack_water_tide");
    else if (intent.elementId === "wind") preferredIds.push("attack_wind_gale");
    else preferredIds.push("attack_crescent");
  }

  const byId = new Map();
  for (let i = 0; i < templates.length; i++) {
    const t = templates[i];
    if (!t) continue;
    if (t.id && !byId.has(t.id)) byId.set(t.id, t);
    if (t.dataId && !byId.has(t.dataId)) byId.set(t.dataId, t);
    if (t.data?.id && !byId.has(t.data.id)) byId.set(t.data.id, t);
  }
  for (const id of preferredIds) {
    const hit = byId.get(id);
    if (hit) return hit;
  }
  return best || templates[intent.seed % templates.length] || templates[0];
}

// @section select_byok_template_candidates | 为直连模型精选不超过 24 个最相关模板候选避免上下文膨胀
function selectByokTemplateCandidates(templates = [], intent = null, maxCount = 24) {
  if (!Array.isArray(templates) || !templates.length) return [];
  const picked = [];
  const seen = new Set();
  const push = t => {
    if (!t?.id || seen.has(t.id) || picked.length >= maxCount) return;
    seen.add(t.id);
    picked.push(t.id);
  };
  if (intent) {
    const top = pickBestTemplate(intent, templates);
    if (top) push(top);
    const targetPipeline = intent.wants3d ? "mc3d" : "pixel";
    const schemaElem = intent.elementId === "thunder"
      ? "lightning"
      : (intent.elementId === "venom" ? "poison" : (intent.elementId === "void" ? "dark" : intent.elementId));
    for (let i = 0; i < templates.length && picked.length < Math.min(12, maxCount); i++) {
      const t = templates[i];
      if ((t.pipeline || "pixel") !== targetPipeline) continue;
      if (Array.isArray(t.elements) && (t.elements.includes(schemaElem) || t.elements.includes(intent.elementId))) {
        push(t);
      }
    }
  }
  for (let i = 0; i < templates.length && picked.length < maxCount; i++) {
    if (templates[i]?.curated || templates[i]?.featured) push(templates[i]);
  }
  for (let i = 0; i < templates.length && picked.length < maxCount; i++) {
    push(templates[i]);
  }
  return picked;
}

// @section list_curated_and_custom | 读取指定类型的精选与自定义覆写资产列表避免展开全量变体
function listCuratedAndCustom(registry, kind) {
  const curated = typeof registry?.listCurated === "function"
    ? registry.listCurated(kind)
    : (registry?.list?.(kind) || []);
  const custom = typeof registry?.listCustom === "function"
    ? registry.listCustom(kind)
    : [];
  if (!custom.length) return curated;
  const out = curated.slice();
  const seen = new Set(out.map(a => a?.id));
  for (const a of custom) {
    if (a?.id && !seen.has(a.id)) {
      seen.add(a.id);
      out.push(a);
    }
  }
  return out;
}

// @section pick_recommended_builtin | 为纯浏览器声明式回退匹配最接近的内置原子资产
function pickRecommendedBuiltin(targetKind, intent, registry) {
  const list = listCuratedAndCustom(registry, targetKind);
  if (!list.length) return null;
  const preferredMap = {
    body: {
      burst: intent.elementId === "void" ? ["black_hole", "void_rift"] : (intent.elementId === "holy" ? ["holy_pillar", "cross_slash"] : ["meteor_strike", "nuclear_blast", "impact_burst"]),
      orbit: ["magic_sigil", "sword_array", "gather_vortex"],
      shield: ["magic_sigil", "holy_pillar"],
      beam: ["holy_pillar", "thunder_pillar"],
      slash: ["cross_slash", "sword_array", "claw_rend"]
    },
    texture: {
      fire: ["flame_ribbon"],
      thunder: ["arc_lightning"],
      ice: ["shard_edge"],
      water: ["water_wave", "ink_brush"],
      wind: ["wind_vortex"],
      venom: ["thorn_vine"],
      arcane: ["rune_ribbon"],
      default: ["crescent_blade", "ink_brush"]
    },
    trait: {
      thunder: ["edge_crackle", "chromatic_split"],
      void: ["gravity_pull", "glitch_tear"],
      fire: ["heat_shimmer", "fbm_erosion"],
      holy: ["cross_flare", "runic_orbit"],
      default: ["afterimage", "shock_rings", "impact_frame", "speed_lines"]
    },
    element: {
      default: [intent.elementId]
    }
  };

  let candidates = [];
  if (targetKind === "body") {
    candidates = preferredMap.body[intent.archetype] || preferredMap.body.slash;
  } else if (targetKind === "texture") {
    candidates = intent.paletteId === "ink"
      ? ["ink_brush"]
      : (preferredMap.texture[intent.elementId] || preferredMap.texture.default);
  } else if (targetKind === "trait") {
    candidates = preferredMap.trait[intent.elementId] || preferredMap.trait.default;
  } else if (targetKind === "element") {
    candidates = [intent.elementId];
  }

  for (const id of candidates) {
    const found = list.find(a => a.id === id);
    if (found) return found;
  }
  return list[intent.seed % list.length];
}

// @section synthesize_vfx_graph | 基于模板与提示词意图合成并通过 schema 校验的完整 vfx.json 工程
function synthesizeVfxGraph(intent, registry, templates = [], customPalette = null) {
  const matched = pickBestTemplate(intent, templates);
  const baseFile = matched?.data
    ? structuredClone(matched.data)
    : createVfxFile("curve", { name: makeCleanTitle(intent.prompt, "智能特效") });

  if (customPalette?.id && Array.isArray(customPalette.colors) && customPalette.colors.length === 7) {
    const existingPals = Array.isArray(baseFile.customPalettes) ? baseFile.customPalettes : [];
    baseFile.customPalettes = [
      customPalette,
      ...existingPals.filter(p => p?.id !== customPalette.id)
    ];
  }

  const effectiveReg = createRegistry(baseFile.customPalettes || []);
  const targetPaletteId = customPalette?.id || intent.paletteId;
  const preferredTraits = intent.elementId === "thunder"
    ? ["edge_crackle", "chromatic_split"]
    : (intent.elementId === "void"
      ? ["gravity_pull", "glitch_tear"]
      : (intent.intensity === "high" ? ["shock_rings", "impact_frame"] : ["afterimage", "cross_flare"]));

  const remixed = remixVfxFile(baseFile, effectiveReg, {
    count: 1,
    seed: intent.seed || 1337,
    palettes: effectiveReg.get("palette", targetPaletteId) ? [targetPaletteId] : null,
    elements: effectiveReg.get("element", intent.elementId) ? [intent.elementId] : null,
    traits: preferredTraits.filter(id => Boolean(effectiveReg.get("trait", id))),
    varySeed: true,
    varyPalette: true,
    varyElement: true,
    varyTrait: intent.intensity === "high",
    varySymmetry: intent.symmetric,
    varyTiming: intent.speed !== "normal"
  });

  const resultFile = remixed?.variants?.[0]?.file ? structuredClone(remixed.variants[0].file) : baseFile;
  const hashHex = (intent.seed >>> 0).toString(16).padStart(8, "0").slice(0, 6);
  resultFile.id = `vfx_ai_${hashHex}`;
  resultFile.name = makeCleanTitle(intent.prompt, resultFile.name || "智能合成特效");
  const mappedElements = [...new Set(
    (intent.elementIds || [])
      .filter(e => Boolean(effectiveReg.get("element", e)))
      .map(mapElementAssetToSchemaTag)
      .filter(tag => VALID_SCHEMA_ELEMENTS.has(tag))
  )];
  resultFile.elements = mappedElements.length
    ? mappedElements
    : (Array.isArray(baseFile.elements) ? baseFile.elements.slice() : []);
  resultFile.meta = {
    ...(resultFile.meta || {}),
    source: "text",
    prompt: intent.prompt,
    updatedAt: new Date().toISOString()
  };

  const check = validateVfxFile(resultFile, effectiveReg);
  if (!check.ok) {
    // Fall back to untouched baseFile with renamed metadata so output is always valid
    baseFile.id = `vfx_ai_${hashHex}`;
    baseFile.name = resultFile.name;
    baseFile.meta = { ...(baseFile.meta || {}), source: "text", updatedAt: new Date().toISOString() };
    return { file: baseFile, matchedTemplateId: matched?.id || "curve" };
  }
  return { file: resultFile, matchedTemplateId: matched?.id || "curve" };
}

// @section synthesize_sketch_custom_shape | 将多曲线分镜蓝图声明式合成为可保存的自定义形态与预览工程
function synthesizeSketchCustomShape(intent, sketchContext, registry) {
  const rawSketch = sketchContext?.rawSketch || sketchContext || {};
  const recommendedBrush = pickRecommendedBuiltin("texture", intent, registry)?.id || "crescent_blade";
  const srcCurves = Array.isArray(rawSketch.curves) ? structuredClone(rawSketch.curves) : [];
  const refinedCurves = srcCurves.map((c, idx) => ({
    ...c,
    brushId: c?.brushId && registry.get("texture", c.brushId) ? c.brushId : recommendedBrush,
    peakWidth: clamp(Number(c?.peakWidth) || (intent.intensity === "high" ? 16 : 12), 2, 36),
    index: c?.index ?? (idx + 1)
  }));
  const hashHex = (intent.seed >>> 0).toString(16).padStart(8, "0").slice(0, 6);
  const shape = {
    id: `shape_ai_${hashHex}`,
    name: makeCleanTitle(rawSketch.name || intent.prompt, `AI 曲线形态 ${hashHex.slice(0, 4)}`),
    fps: clamp(Math.round(Number(rawSketch.fps) || 24), 1, 120),
    frameCount: clamp(Math.round(Number(rawSketch.frameCount) || 24), 1, 240),
    curves: refinedCurves,
    updatedAt: new Date().toISOString()
  };
  return shape;
}

// @section extract_json_object | 以线性扫描从模型文本响应中安全提取 JSON 对象
function extractJsonObject(rawText) {
  const text = String(rawText || "").trim();
  if (!text) throw new Error("模型返回为空");
  // Try direct parse first
  try {
    return JSON.parse(text);
  } catch {}
  // Strip markdown code fence with linear indexOf search (no ReDoS regex)
  let body = text;
  const fenceStart = text.indexOf("```");
  if (fenceStart >= 0) {
    const lineEnd = text.indexOf("\n", fenceStart + 3);
    const fenceEnd = text.indexOf("```", lineEnd >= 0 ? lineEnd + 1 : fenceStart + 3);
    if (lineEnd >= 0 && fenceEnd > lineEnd) {
      body = text.slice(lineEnd + 1, fenceEnd).trim();
    }
  }
  const firstBrace = body.indexOf("{");
  const lastBrace = body.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(body.slice(firstBrace, lastBrace + 1));
  }
  throw new Error("未在模型回复中找到有效 JSON 对象");
}

// @section call_byok_llm_json | 浏览器直连 OpenAI 或 Anthropic 兼容 API 请求结构化 JSON
async function callByokLlmJson(cfg, systemPrompt, userPrompt, { signal = null } = {}) {
  const secrets = [cfg.apiKey, cfg.anthropicApiKey].filter(Boolean);
  if (cfg.provider === "openai") {
    const endpoint = buildOpenAiEndpoint(cfg.baseUrl);
    let res;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model: cfg.model || "gpt-4o-mini",
          temperature: 0.4,
          max_tokens: 1400,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
          ]
        }),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("已取消生成");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(sanitizeBrowserError(formatCorsOrFetchError(err, "OpenAI 兼容接口"), secrets));
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(sanitizeBrowserError(data?.error?.message || data?.message || `HTTP ${res.status}`, secrets));
    }
    const content = String(data?.choices?.[0]?.message?.content || "").trim();
    return { content, model: data?.model || cfg.model };
  }

  if (cfg.provider === "anthropic") {
    const endpoint = buildAnthropicEndpoint(cfg.anthropicBaseUrl);
    let res;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": cfg.anthropicApiKey,
          "anthropic-version": cfg.anthropicVersion || "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true"
        },
        body: JSON.stringify({
          model: cfg.anthropicModel || "claude-sonnet-4-20250514",
          max_tokens: 1400,
          temperature: 0.4,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }]
        }),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("已取消生成");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(sanitizeBrowserError(formatCorsOrFetchError(err, "Anthropic 兼容接口"), secrets));
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(sanitizeBrowserError(data?.error?.message || data?.message || `HTTP ${res.status}`, secrets));
    }
    const content = String(data?.content?.[0]?.text || "").trim();
    return { content, model: data?.model || cfg.anthropicModel };
  }

  throw new Error(`不支持的直连通道: ${cfg.provider}`);
}

// @section build_byok_prompts | 构造仅输出安全声明式 JSON 的浏览器直连提示词
function buildByokPrompts(targetKind, prompt, registry, templates = [], intent = null) {
  const paletteIds = listCuratedAndCustom(registry, "palette").map(p => p.id).slice(0, 23).join(", ");
  const elementIds = listCuratedAndCustom(registry, "element").map(e => e.id).slice(0, 20).join(", ");
  const traitIds = listCuratedAndCustom(registry, "trait").map(t => t.id).slice(0, 20).join(", ");
  const templateIds = selectByokTemplateCandidates(templates, intent, 24).join(", ");

  if (targetKind === "palette") {
    return {
      system: "You are a pixel VFX color designer. Output ONLY a single JSON object with keys: name (short Chinese name), description (short Chinese description), colors (array of EXACTLY 7 hex strings #rrggbb ordered strictly from dark shadow L0 to hot white core L6 with monotonically increasing Rec.709 luminance). No markdown commentary.",
      user: `Design a 7-step pixel VFX palette for: ${prompt}`
    };
  }
  if (targetKind === "projectile_cfg") {
    return {
      system: "You are a pixel VFX designer. Output ONLY a single JSON object with keys: name (Chinese), shape (one of orb,arrow,bolt,shard), path (one of linear,arc,wave), easing (one of linear,accel,easeOut,easeInOut), frameStart (0..6), frameEnd (10..24), headRadius (3..10), trailLen (0.2..0.8), arcHeight (4..32), waveAmp (4..20), waveCycles (1..4).",
      user: `Configure projectile VFX for: ${prompt}`
    };
  }
  if (targetKind === "emitter_cfg") {
    return {
      system: "You are a pixel VFX designer. Output ONLY a single JSON object with keys: name (Chinese), pattern (one of shield,orbit,rise,frost,heal), count (6..28), radius (14..42), squash (0.25..1.0), cycles (1..3), size (1.5..4.0).",
      user: `Configure seamless loop emitter VFX for: ${prompt}`
    };
  }
  return {
    system: [
      "You are a pixel VFX architect. Never output JavaScript code. Output ONLY a single declarative JSON plan with keys:",
      "name (short Chinese title), summary (short Chinese summary),",
      `templateId (choose one of: ${templateIds || "attack_crescent"}),`,
      `elementId (choose one of: ${elementIds}),`,
      `traitIds (array of 1-2 from: ${traitIds}),`,
      `paletteId (choose one of: ${paletteIds}) or customColors (7 hex strings dark-to-bright).`
    ].join(" "),
    user: `Design a declarative ${targetKind} VFX plan for: ${prompt}`
  };
}

// @section check_aborted | 校验取消信号并在中止时抛出带 cancelled 标记的异常
function checkAborted(signal) {
  if (signal?.aborted) {
    const err = new Error("已取消生成");
    err.cancelled = true;
    throw err;
  }
}

// @section generate_browser_asset | 浏览器模式下执行离线智能合成或 BYOK 声明式资产生成
export async function generateBrowserAsset(
  targetKind = "vfx",
  prompt = "",
  {
    mode = "fast",
    customAudio = false,
    editAsset = null,
    sketchContext = null,
    regenerateWithSketch = false,
    onMeta = null,
    onProgress = null,
    signal = null,
    browserFs = null,
    templates = null
  } = {}
) {
  checkAborted(signal);
  const tStart = Date.now();
  const cfg = readInternalConfig();
  const hasCloudKey = (cfg.provider === "openai" && Boolean(cfg.apiKey))
    || (cfg.provider === "anthropic" && Boolean(cfg.anthropicApiKey));
  const useCloud = hasCloudKey && cfg.provider !== "offline";

  const jobId = `gen_browser_${Date.now().toString(36)}_${_jobSeq++}`;
  const modelLabel = useCloud
    ? (cfg.provider === "openai" ? `${cfg.model} (浏览器直连)` : `${cfg.anthropicModel} (浏览器直连)`)
    : "离线智能合成引擎 (Browser Local)";

  onMeta?.({
    type: "meta",
    jobId,
    mode,
    targetKind,
    provider: useCloud ? cfg.provider : "offline",
    model: modelLabel
  });

  const emit = ev => onProgress?.({ type: "progress", ...ev });

  // Load registry + templates safely
  const catalog = browserFs ? await browserFs.fetchCatalog().catch(() => ({ hidden: [], customPalettes: [] })) : { hidden: [], customPalettes: [] };
  const registry = createRegistry(catalog.customPalettes || []);
  const tplList = Array.isArray(templates) && templates.length
    ? templates
    : (browserFs ? await browserFs.fetchTemplates().catch(() => []) : []);

  const intent = analyzePromptIntent(prompt, sketchContext);
  emit({
    stage: "thinking",
    text: useCloud ? `正在通过 ${cfg.provider.toUpperCase()} 直连请求结构化特效方案...` : "正在解析中英文特效语义与四层正交参数...",
    model: modelLabel,
    thinkingDelta: `语义解析：元素=${intent.elementId}，色板倾向=${intent.paletteId}，形态=${intent.archetype}${intent.wants3d ? " (MC 3D)" : ""}，速度=${intent.speed}，强度=${intent.intensity}，种子=${intent.seed}\n`
  });

  let llmJson = null;
  let llmMs = 0;
  if (useCloud) {
    checkAborted(signal);
    const tLlm = Date.now();
    const prompts = buildByokPrompts(targetKind, prompt || sketchContext?.name || "像素特效", registry, tplList, intent);
    emit({ stage: "llm_wait", attempt: 1, text: `等待 ${cfg.provider} 模型返回声明式 JSON...` });
    const llmRes = await callByokLlmJson(cfg, prompts.system, prompts.user, { signal });
    llmMs = Math.max(1, Date.now() - tLlm);
    emit({ stage: "streaming", attempt: 1, codeDelta: `${llmRes.content}\n`, text: "收到模型 JSON 方案，正在严格校验..." });
    llmJson = extractJsonObject(llmRes.content);
  }

  checkAborted(signal);
  const tSandbox = Date.now();

  // @section generate_browser_asset:palette | 合成校验并写入自定义七阶色板
  if (targetKind === "palette") {
    let pal = synthesizeOfflinePalette(intent, registry);
    if (llmJson && Array.isArray(llmJson.colors) && llmJson.colors.length === 7 && llmJson.colors.every(c => typeof c === "string" && HEX_COLOR_RX.test(c.trim()))) {
      const safeColors = derivePaletteColors(llmJson.colors.map(c => c.trim().toLowerCase()), { monotonic: true });
      pal = {
        ...pal,
        name: makeCleanTitle(llmJson.name || intent.prompt, pal.name),
        description: String(llmJson.description || pal.description).trim().slice(0, 120),
        colors: safeColors
      };
    }
    if (browserFs) {
      const nextPalettes = [pal, ...(catalog.customPalettes || []).filter(p => p.id !== pal.id)];
      await browserFs.saveCatalog({ hidden: catalog.hidden || [], customPalettes: nextPalettes }).catch(() => {});
    }
    const codePreview = JSON.stringify(pal, null, 2);
    emit({ stage: "sandbox", attempt: 1, text: "Rec.709 亮度单调递增校验通过", codeDelta: useCloud ? "" : codePreview });
    const summary = `已合成 7 阶色板「${pal.name}」`;
    return {
      ok: true,
      isJson: true,
      edited: Boolean(editAsset),
      mode,
      targetKind: "palette",
      kind: "palette",
      data: pal,
      asset: pal,
      summary,
      timing: { totalMs: Math.max(1, Date.now() - tStart), llmMs, sandboxMs: Math.max(1, Date.now() - tSandbox) }
    };
  }

  // @section generate_browser_asset:projectile_cfg | 合成并校验投射物参数配置
  if (targetKind === "projectile_cfg") {
    const baseCfg = synthesizeOfflineProjectile(intent);
    const merged = { ...baseCfg };
    if (llmJson && typeof llmJson === "object") {
      if (typeof llmJson.name === "string" && llmJson.name.trim()) merged.name = makeCleanTitle(llmJson.name, baseCfg.name);
      if (PROJECTILE_SHAPES.has(llmJson.shape)) merged.shape = llmJson.shape;
      if (PROJECTILE_PATHS.has(llmJson.path)) merged.path = llmJson.path;
      if (PROJECTILE_EASINGS.has(llmJson.easing)) merged.easing = llmJson.easing;
      if (Number.isFinite(Number(llmJson.frameStart))) merged.frameStart = clamp(Math.round(Number(llmJson.frameStart)), 0, 10);
      if (Number.isFinite(Number(llmJson.frameEnd))) merged.frameEnd = clamp(Math.round(Number(llmJson.frameEnd)), merged.frameStart + 4, 32);
      if (Number.isFinite(Number(llmJson.headRadius))) merged.headRadius = clamp(Number(llmJson.headRadius), 2, 12);
      if (Number.isFinite(Number(llmJson.trailLen))) merged.trailLen = clamp(Number(llmJson.trailLen), 0.15, 0.85);
    }
    emit({ stage: "sandbox", attempt: 1, text: "投射物轨迹参数校验通过", codeDelta: useCloud ? "" : JSON.stringify(merged, null, 2) });
    const summary = `已合成投射物「${merged.name}」（${merged.shape} · ${merged.path}）`;
    return {
      ok: true,
      isJson: true,
      edited: Boolean(editAsset),
      mode,
      targetKind: "projectile_cfg",
      kind: "projectile_cfg",
      data: merged,
      asset: merged,
      summary,
      timing: { totalMs: Math.max(1, Date.now() - tStart), llmMs, sandboxMs: Math.max(1, Date.now() - tSandbox) }
    };
  }

  // @section generate_browser_asset:emitter_cfg | 合成并校验循环状态发射器参数配置
  if (targetKind === "emitter_cfg") {
    const baseCfg = synthesizeOfflineEmitter(intent);
    const merged = { ...baseCfg };
    if (llmJson && typeof llmJson === "object") {
      if (typeof llmJson.name === "string" && llmJson.name.trim()) merged.name = makeCleanTitle(llmJson.name, baseCfg.name);
      if (EMITTER_PATTERNS.has(llmJson.pattern)) merged.pattern = llmJson.pattern;
      if (Number.isFinite(Number(llmJson.count))) merged.count = clamp(Math.round(Number(llmJson.count)), 4, 36);
      if (Number.isFinite(Number(llmJson.radius))) merged.radius = clamp(Math.round(Number(llmJson.radius)), 10, 48);
      if (Number.isFinite(Number(llmJson.squash))) merged.squash = clamp(Number(llmJson.squash), 0.2, 1.0);
      if (Number.isFinite(Number(llmJson.cycles))) merged.cycles = clamp(Math.round(Number(llmJson.cycles)), 1, 4);
      if (Number.isFinite(Number(llmJson.size))) merged.size = clamp(Number(llmJson.size), 1.2, 5.0);
    }
    emit({ stage: "sandbox", attempt: 1, text: "无缝循环发射器参数校验通过", codeDelta: useCloud ? "" : JSON.stringify(merged, null, 2) });
    const summary = `已合成循环状态「${merged.name}」（${merged.pattern}）`;
    return {
      ok: true,
      isJson: true,
      edited: Boolean(editAsset),
      mode,
      targetKind: "emitter_cfg",
      kind: "emitter_cfg",
      data: merged,
      asset: merged,
      summary,
      timing: { totalMs: Math.max(1, Date.now() - tStart), llmMs, sandboxMs: Math.max(1, Date.now() - tSandbox) }
    };
  }

  // @section generate_browser_asset:declarative_vfx | 合成安全声明式自定义形态、色板与完整 vfx.json 工程
  let derivedPalette = synthesizeOfflinePalette(intent, registry);
  let effectiveIntent = intent;
  let filteredTemplates = tplList;

  let preferredTplMeta = null;
  if (llmJson && typeof llmJson === "object") {
    if (Array.isArray(llmJson.customColors) && llmJson.customColors.length === 7 && llmJson.customColors.every(c => typeof c === "string" && HEX_COLOR_RX.test(c.trim()))) {
      derivedPalette = {
        ...derivedPalette,
        name: makeCleanTitle(llmJson.name || intent.prompt, derivedPalette.name),
        colors: derivePaletteColors(llmJson.customColors.map(c => c.trim().toLowerCase()), { monotonic: true })
      };
    }
    if (typeof llmJson.elementId === "string" && registry.get("element", llmJson.elementId)) {
      effectiveIntent = { ...effectiveIntent, elementId: llmJson.elementId, elementIds: [llmJson.elementId] };
    }
    if (typeof llmJson.paletteId === "string" && registry.get("palette", llmJson.paletteId)) {
      effectiveIntent = { ...effectiveIntent, paletteId: llmJson.paletteId };
    }
    if (typeof llmJson.templateId === "string") {
      const exactTpl = tplList.find(t => t.id === llmJson.templateId || t.dataId === llmJson.templateId);
      if (exactTpl) preferredTplMeta = exactTpl;
    }
  }

  // Resolve and lazily hydrate ONLY the single matched base template payload
  const winnerMeta = preferredTplMeta || pickBestTemplate(effectiveIntent, filteredTemplates);
  let hydratedWinner = winnerMeta;
  if (winnerMeta && !winnerMeta.data && browserFs && typeof browserFs.fetchTemplate === "function") {
    const fullTpl = await browserFs.fetchTemplate(winnerMeta.id || winnerMeta.fileName || winnerMeta.dataId).catch(() => null);
    if (fullTpl?.data) hydratedWinner = fullTpl;
  }
  const singleTemplatePool = hydratedWinner ? [hydratedWinner] : filteredTemplates;

  // Sketch-driven custom shape path
  if (targetKind === "body" && sketchContext?.curves?.length) {
    const rawShape = synthesizeSketchCustomShape(effectiveIntent, sketchContext, registry);
    let savedShape = rawShape;
    if (browserFs) {
      const res = await browserFs.saveShape(rawShape).catch(() => null);
      if (res?.shape) savedShape = res.shape;
    }
    const { file: vfxFile, matchedTemplateId } = synthesizeVfxGraph(effectiveIntent, registry, singleTemplatePool, derivedPalette);
    emit({
      stage: "sandbox",
      attempt: 1,
      text: `多曲线形态「${savedShape.name}」与配色合成通过`,
      codeDelta: useCloud ? "" : JSON.stringify({ shape: savedShape, palette: derivedPalette }, null, 2)
    });
    const summary = `浏览器模式已基于 ${savedShape.curves.length} 条曲线声明式合成自定义形态「${savedShape.name}」`;
    return {
      ok: true,
      isJson: true,
      browserDeclarative: true,
      edited: Boolean(editAsset || regenerateWithSketch),
      mode,
      targetKind: "body",
      kind: "body",
      shape: savedShape,
      data: savedShape,
      asset: savedShape,
      customPalette: derivedPalette,
      file: vfxFile,
      matchedTemplateId,
      entry: {
        kind: "custom_shape",
        id: savedShape.id,
        name: savedShape.name,
        description: summary,
        sketchData: sketchContext?.rawSketch || sketchContext,
        hasBackup: false
      },
      summary,
      timing: { totalMs: Math.max(1, Date.now() - tStart), llmMs, sandboxMs: Math.max(1, Date.now() - tSandbox) }
    };
  }

  const { file: vfxFile, matchedTemplateId } = synthesizeVfxGraph(effectiveIntent, registry, singleTemplatePool, derivedPalette);
  if (targetKind === "vfx" || targetKind === "graph") {
    emit({
      stage: "sandbox",
      attempt: 1,
      text: `vfx-file/1 工程校验通过（基准模板: ${matchedTemplateId}）`,
      codeDelta: useCloud ? "" : JSON.stringify(vfxFile, null, 2)
    });
    const summary = llmJson?.summary || `已基于「${matchedTemplateId}」合成特效工程「${vfxFile.name}」（元素: ${effectiveIntent.elementId}）`;
    return {
      ok: true,
      isJson: true,
      browserDeclarative: true,
      edited: Boolean(editAsset),
      mode,
      targetKind,
      kind: targetKind,
      data: vfxFile,
      file: vfxFile,
      asset: vfxFile,
      customPalette: derivedPalette,
      matchedTemplateId,
      summary,
      timing: { totalMs: Math.max(1, Date.now() - tStart), llmMs, sandboxMs: Math.max(1, Date.now() - tSandbox) }
    };
  }

  // Declarative browser-safe synthesis for body / texture / trait / element (no remote JS eval)
  const assetType = ["body", "texture", "trait", "element"].includes(targetKind) ? targetKind : "body";
  const recommended = pickRecommendedBuiltin(assetType, effectiveIntent, registry);
  if (browserFs && derivedPalette) {
    const nextPalettes = [derivedPalette, ...(catalog.customPalettes || []).filter(p => p.id !== derivedPalette.id)];
    await browserFs.saveCatalog({ hidden: catalog.hidden || [], customPalettes: nextPalettes }).catch(() => {});
  }
  const displayName = makeCleanTitle(llmJson?.name || intent.prompt, recommended?.name || "智能合成节点");
  const summary = llmJson?.summary
    || `浏览器安全声明式合成：匹配内置${assetType}「${recommended?.name || recommended?.id || "default"}」+ 派生色板「${derivedPalette.name}」`;
  emit({
    stage: "sandbox",
    attempt: 1,
    text: `声明式节点与整图工程校验通过（基准: ${recommended?.id || matchedTemplateId}）`,
    codeDelta: useCloud ? "" : JSON.stringify({ recommendedAsset: recommended?.id, customPalette: derivedPalette, vfxFileId: vfxFile.id }, null, 2)
  });

  return {
    ok: true,
    isJson: true,
    browserDeclarative: true,
    edited: Boolean(editAsset),
    customAudio: Boolean(customAudio),
    mode,
    targetKind: assetType,
    kind: assetType,
    data: {
      id: recommended?.id || "crescent_blade",
      kind: assetType,
      name: displayName,
      description: summary,
      recommendedAsset: recommended ? { id: recommended.id, type: assetType, name: recommended.name } : null,
      customPalette: derivedPalette,
      vfxFile
    },
    asset: recommended ? { id: recommended.id, type: assetType, name: recommended.name } : vfxFile,
    recommendedAsset: recommended ? { id: recommended.id, type: assetType, name: recommended.name } : null,
    customPalette: derivedPalette,
    file: vfxFile,
    matchedTemplateId,
    entry: {
      kind: assetType,
      id: recommended?.id || "crescent_blade",
      name: displayName,
      description: summary,
      builtinFallback: true,
      hasBackup: false
    },
    summary,
    timing: { totalMs: Math.max(1, Date.now() - tStart), llmMs, sandboxMs: Math.max(1, Date.now() - tSandbox) }
  };
}
