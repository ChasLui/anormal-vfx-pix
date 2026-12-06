/**
 * Subpath-safe versioned Service Worker for Anormal VFX Pix GitHub Pages.
 * - Scope-safe for /anormal-vfx-pix/ (uses self.registration.scope + relative URLs)
 * - Cache-busting precache (`cache: "reload"`) so GitHub Pages max-age HTTP cache never poisons new deploys
 * - Network-first (`cache: "no-cache"`) with offline cache fallback for HTML and unhashed JS/CSS/JSON so new deploys take effect immediately with zero version skew
 * - Cache-first with background fill for binary media/WASM assets
 * - Never intercepts non-GET, cross-origin, Range, /api/, or sw.js requests
 */

const CACHE_PREFIX = "vfx-pages-";
const CACHE_VERSION = "vfx-pages-dev";
const PRECACHE_PATHS = [
  "./",
  "./index.html",
  "./site.css",
  "./site.js",
  "./sdk/templates/bundle.json"
];
const MUTABLE_CODE_EXT_RX = /\.(?:m?js|css|json)$/i;
const BINARY_ASSET_EXT_RX = /\.(?:png|gif|jpe?g|webp|svg|wasm)$/i;

// @section get_scope_href | 解析当前 Service Worker 注册作用域的规范基址
function getScopeHref() {
  const raw = (self.registration && self.registration.scope) || self.location.href;
  return new URL("./", raw).href;
}

// @section is_safe_same_origin_url | 校验同源协议与作用域边界并跳过接口和脚本自身
function isSafeSameOriginUrl(url, scopeHref) {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.origin !== self.location.origin) return false;
  if (!url.href.startsWith(scopeHref)) return false;
  if (url.pathname.includes("/api/")) return false;
  if (url.pathname.endsWith("/sw.js")) return false;
  return true;
}

// @section is_cacheable_response | 仅允许缓存无重定向的同源成功响应
function isCacheableResponse(response) {
  return Boolean(
    response
    && response.ok
    && response.status === 200
    && response.type === "basic"
    && !response.redirected
  );
}

// @section is_navigation_or_html | 识别导航与静态 HTML 文档请求
function isNavigationOrHtml(request, url) {
  if (request.mode === "navigate") return true;
  return url.pathname.endsWith("/") || /\.html?$/i.test(url.pathname);
}

// @section is_mutable_code_asset | 判断请求路径是否命中未带内容哈希的脚本样式与清单资源
function isMutableCodeAsset(url) {
  return MUTABLE_CODE_EXT_RX.test(url.pathname);
}

// @section is_binary_asset | 判断请求路径是否命中图片或二进制静态资源
function isBinaryAsset(url) {
  return BINARY_ASSET_EXT_RX.test(url.pathname);
}

// @section precache_shell | 安装时绕过浏览器 HTTP 缓存预热最新核心壳层资源
async function precacheShell() {
  const scopeHref = getScopeHref();
  const cache = await caches.open(CACHE_VERSION);
  await Promise.allSettled(
    PRECACHE_PATHS.map(async relPath => {
      const target = new URL(relPath, scopeHref);
      if (!isSafeSameOriginUrl(target, scopeHref)) return;
      const cacheKey = new Request(target.href, { method: "GET", credentials: "same-origin" });
      const fetchReq = new Request(target.href, { method: "GET", credentials: "same-origin", cache: "reload" });
      const res = await fetch(fetchReq);
      if (isCacheableResponse(res)) {
        await cache.put(cacheKey, res.clone());
      }
    })
  );
}

// @section cleanup_old_caches | 激活时清理历史版本的页面缓存桶
async function cleanupOldCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_VERSION)
      .map(key => caches.delete(key))
  );
}

// @section handle_mutable_code_asset | 未带哈希的 JS CSS JSON 走网络优先校验 ETag 并保留离线缓存兜底
async function handleMutableCodeAsset(url, event) {
  const cache = await caches.open(CACHE_VERSION);
  const cacheKey = new Request(url.href, { method: "GET", credentials: "same-origin" });
  const networkReq = new Request(url.href, { method: "GET", credentials: "same-origin", cache: "no-cache" });

  try {
    const response = await fetch(networkReq);
    if (isCacheableResponse(response)) {
      const copy = response.clone();
      event.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
    }
    return response;
  } catch {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    return new Response("Offline", { status: 503, statusText: "Service Unavailable" });
  }
}

// @section handle_binary_asset | 媒体与二进制静态资源走缓存优先并绕过过期 HTTP 缓存补填
async function handleBinaryAsset(url, event) {
  const cache = await caches.open(CACHE_VERSION);
  const cacheKey = new Request(url.href, { method: "GET", credentials: "same-origin" });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const networkReq = new Request(url.href, { method: "GET", credentials: "same-origin", cache: "no-cache" });
  const response = await fetch(networkReq);
  if (isCacheableResponse(response)) {
    const copy = response.clone();
    event.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
  }
  return response;
}

// @section handle_navigation_or_html | 导航与 HTML 文档采用网络优先校验 ETag 并在离线时回退缓存
async function handleNavigationOrHtml(request, url, event) {
  const cache = await caches.open(CACHE_VERSION);
  const cacheKey = new Request(url.origin + url.pathname, { method: "GET", credentials: "same-origin" });
  const networkReq = new Request(url.href, { method: "GET", credentials: "same-origin", cache: "no-cache" });

  try {
    const response = await fetch(networkReq);
    if (isCacheableResponse(response)) {
      const copy = response.clone();
      event.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
    }
    return response;
  } catch {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    if (request.mode === "navigate") {
      const scopeHref = getScopeHref();
      const fallbackPath = url.pathname.includes("/studio") ? "./studio/index.html" : "./index.html";
      const fallback = await cache.match(new URL(fallbackPath, scopeHref).href)
        || await cache.match(new URL("./index.html", scopeHref).href);
      if (fallback) return fallback;
    }
    return new Response("Offline", { status: 503, statusText: "Service Unavailable" });
  }
}

// @section sw_lifecycle_events | 绑定 Service Worker 安装激活与拦截事件
self.addEventListener("install", event => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(cleanupOldCaches().then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET" || request.headers.has("range")) return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (!isSafeSameOriginUrl(url, getScopeHref())) return;

  if (isNavigationOrHtml(request, url)) {
    event.respondWith(handleNavigationOrHtml(request, url, event));
    return;
  }
  if (isMutableCodeAsset(url)) {
    event.respondWith(handleMutableCodeAsset(url, event));
    return;
  }
  if (isBinaryAsset(url)) {
    event.respondWith(handleBinaryAsset(url, event));
  }
});
