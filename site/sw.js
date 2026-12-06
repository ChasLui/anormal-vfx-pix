/**
 * Subpath-safe versioned Service Worker for Anormal VFX Pix GitHub Pages.
 * - Scope-safe for /anormal-vfx-pix/ (uses self.registration.scope + relative URLs)
 * - Cache-first + background fill for immutable static assets
 * - Stale-while-revalidate for navigation / HTML requests so deploys update cleanly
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
const IMMUTABLE_EXT_RX = /\.(?:m?js|css|json|png|gif|jpe?g|webp|svg|wasm)$/i;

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

// @section is_static_asset | 判断请求路径是否命中不可变静态资源扩展名
function isStaticAsset(url) {
  return IMMUTABLE_EXT_RX.test(url.pathname);
}

// @section precache_shell | 安装时按当前作用域静默预热核心壳层资源
async function precacheShell() {
  const scopeHref = getScopeHref();
  const cache = await caches.open(CACHE_VERSION);
  await Promise.allSettled(
    PRECACHE_PATHS.map(async relPath => {
      const target = new URL(relPath, scopeHref);
      if (!isSafeSameOriginUrl(target, scopeHref)) return;
      const req = new Request(target.href, { method: "GET", credentials: "same-origin" });
      const res = await fetch(req);
      if (isCacheableResponse(res)) {
        await cache.put(req, res.clone());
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

// @section handle_static_asset | 静态资源走缓存优先并后台写入缓存
async function handleStaticAsset(request, event) {
  const cache = await caches.open(CACHE_VERSION);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (isCacheableResponse(response)) {
    const copy = response.clone();
    event.waitUntil(cache.put(request, copy).catch(() => {}));
  }
  return response;
}

// @section handle_navigation_or_html | 导航与 HTML 文档采用先返缓存并后台更新策略
async function handleNavigationOrHtml(request, url, event) {
  const cache = await caches.open(CACHE_VERSION);
  const cacheKey = new Request(url.origin + url.pathname, { method: "GET" });
  const cached = await cache.match(cacheKey);

  const networkPromise = fetch(request).then(async response => {
    if (isCacheableResponse(response)) {
      await cache.put(cacheKey, response.clone());
    }
    return response;
  });

  if (cached) {
    event.waitUntil(networkPromise.catch(() => {}));
    return cached;
  }

  try {
    return await networkPromise;
  } catch {
    if (request.mode === "navigate") {
      const fallback = await cache.match(new URL("./index.html", getScopeHref()).href);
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
  if (isStaticAsset(url)) {
    event.respondWith(handleStaticAsset(request, event));
  }
});
