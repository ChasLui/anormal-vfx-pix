import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  createVfxWebMcp,
  WebMcpRuntime,
  detectModelContextHost,
  formatToolResult,
  validateInputAgainstSchema,
  WebMcpAccelerator,
  LruCache,
  fnv1a64Hex,
  stableHashObject,
  encodeBase64Fast,
  createCoreWebMcpTools
} from "./index.js";

import { createRegistry } from "../assets/registry.js";
import { createVfxFile, validateVfxFile, compileVfxFile } from "../core/vfx-file.js";
import { derivePaletteColors } from "../core/palette-derive.js";
import { renderClip, renderClipFrame, validateRenderDims } from "../core/pipeline.js";
import { inspectVfxRender } from "../core/inspector.js";
import { remixVfxFile } from "../core/remix.js";
import { composeRenderFramesRgba, encodeGifRgbaFrames } from "../export/gif.js";
import { encodePngRgba } from "../export/apng.js";
import { decodeZipEntries } from "../export/zip.js";
import {
  stripCommentsOnly,
  stripCommentsAndStrings,
  NODE_IMPORT_RX,
  hasUnguardedBufferRef
} from "../../../scripts/check-repo.mjs";

const WEBMCP_DIR = path.dirname(fileURLToPath(import.meta.url));
const SDK_DIR = path.resolve(WEBMCP_DIR, "..");
const REPO_ROOT = path.resolve(SDK_DIR, "..", "..");
const TEMPLATES_DIR = path.join(SDK_DIR, "templates");

const EXPECTED_CORE_TOOLS = [
  "vfx_catalog",
  "vfx_validate",
  "vfx_create",
  "vfx_derive_palette",
  "vfx_preview",
  "vfx_inspect",
  "vfx_remix",
  "vfx_export",
  "vfx_batch_execute",
  "vfx_webmcp_stats"
];

// @section load_template_fixture | 从模板目录读取并深拷贝确定性测试夹具
function loadTemplateFixture(fileName) {
  const full = path.join(TEMPLATES_DIR, fileName);
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

// @section decode_base64_bytes | 将 Base64 字符串解码为 Uint8Array 字节视图
function decodeBase64Bytes(b64) {
  assert.equal(typeof b64, "string", "Expected base64 string");
  assert.ok(b64.length > 0, "Expected non-empty base64 string");
  const clean = b64.replace(/^data:[^;]+;base64,/, "");
  const buf = Buffer.from(clean, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

// @section extract_result_base64 | 从工具返回体中提取二进制 Base64 载荷
function extractResultBase64(res) {
  const sc = res?.structuredContent;
  if (typeof sc?.base64 === "string" && sc.base64.length > 0) return sc.base64;
  if (typeof sc?.pngBase64 === "string" && sc.pngBase64.length > 0) return sc.pngBase64;
  if (typeof sc?.data?.base64 === "string" && sc.data.base64.length > 0) return sc.data.base64;
  if (Array.isArray(res?.content)) {
    const img = res.content.find(c => c && c.type === "image" && typeof c.data === "string");
    if (img) return img.data;
  }
  return null;
}

// @section parse_png_chunks | 校验 PNG 魔数并解析全部块列表
function parsePngChunks(bytes) {
  assert.ok(bytes instanceof Uint8Array, "PNG payload must be Uint8Array");
  assert.ok(bytes.length >= 33, `PNG too small: ${bytes.length}`);
  assert.deepEqual(
    Array.from(bytes.subarray(0, 8)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "Invalid PNG magic bytes"
  );
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let off = 8;
  while (off + 12 <= bytes.length) {
    const len = dv.getUint32(off, false);
    const type = String.fromCharCode(
      bytes[off + 4],
      bytes[off + 5],
      bytes[off + 6],
      bytes[off + 7]
    );
    const data = bytes.subarray(off + 8, off + 8 + len);
    chunks.push({ type, len, data });
    off += 12 + len;
    if (type === "IEND") break;
  }
  return chunks;
}

// @section paeth_predictor | 计算标准 PNG Paeth 扫描行滤波器预测值
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// @section decode_png_rgba | 无依赖解码 8 位 RGBA PNG 为原始像素数组
function decodePngRgba(bytes) {
  const chunks = parsePngChunks(bytes);
  const ihdr = chunks.find(c => c.type === "IHDR");
  assert.ok(ihdr, "PNG missing IHDR chunk");
  const idv = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
  const width = idv.getUint32(0, false);
  const height = idv.getUint32(4, false);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  assert.equal(bitDepth, 8, `Expected 8-bit PNG, got ${bitDepth}`);
  assert.equal(colorType, 6, `Expected RGBA PNG (colorType=6), got ${colorType}`);

  const idatParts = chunks.filter(c => c.type === "IDAT").map(c => Buffer.from(c.data));
  assert.ok(idatParts.length > 0, "PNG missing IDAT chunks");
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const bpp = 4;
  const stride = width * bpp;
  assert.equal(raw.length, height * (stride + 1), "Unexpected inflated PNG scanline size");

  const rgba = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1);
    const filterType = raw[rowIn];
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const filt = raw[rowIn + 1 + x];
      const a = x >= bpp ? rgba[rowOut + x - bpp] : 0;
      const b = y > 0 ? rgba[prevOut + x] : 0;
      const c = x >= bpp && y > 0 ? rgba[prevOut + x - bpp] : 0;
      let val;
      if (filterType === 0) val = filt;
      else if (filterType === 1) val = (filt + a) & 0xff;
      else if (filterType === 2) val = (filt + b) & 0xff;
      else if (filterType === 3) val = (filt + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter type: ${filterType}`);
      rgba[rowOut + x] = val;
    }
  }
  return { width, height, rgba };
}

// @section extract_catalog_ids | 从目录工具结构化响应中提取指定资产类型的 ID 集合
function extractCatalogIds(sc, kind) {
  const plural = kind === "body" ? "bodies" : `${kind}s`;
  const candidates = [
    sc?.[kind],
    sc?.[plural],
    sc?.catalog?.[kind],
    sc?.catalog?.[plural],
    sc?.assets?.[kind],
    sc?.assets?.[plural],
    sc?.data?.[kind],
    sc?.data?.[plural],
    Array.isArray(sc?.items) ? sc.items : null
  ];
  const arr = candidates.find(Array.isArray);
  assert.ok(Array.isArray(arr), `Could not find catalog array for "${kind}" in keys [${Object.keys(sc || {}).join(", ")}]`);
  return arr.map(item => (typeof item === "string" ? item : item?.id)).filter(Boolean);
}

// @section extract_vfx_file | 从工具结构化响应中提取 vfx-file/1 对象
function extractVfxFile(sc) {
  if (sc?.file?.format === "vfx-file/1") return sc.file;
  if (sc?.format === "vfx-file/1") return sc;
  return null;
}

// @section make_batch_step | 按工具 Schema 字段名构造批量执行步骤对象
function makeBatchStep(mcp, id, toolName, params) {
  const batchTool = mcp.getTools().find(t => t.name === "vfx_batch_execute");
  const itemProps = batchTool?.inputSchema?.properties?.steps?.items?.properties || {};
  const toolKey = "tool" in itemProps ? "tool" : ("name" in itemProps ? "name" : "tool");
  const inputKey = "input" in itemProps
    ? "input"
    : ("arguments" in itemProps ? "arguments" : ("args" in itemProps ? "args" : "input"));
  return { id, [toolKey]: toolName, [inputKey]: params };
}

// @section assert_w3c_envelope | 校验工具返回值符合 W3C WebMCP 响应信封契约
function assertW3cEnvelope(res, label = "tool") {
  assert.ok(res && typeof res === "object", `${label}: response must be an object`);
  assert.ok(Array.isArray(res.content), `${label}: response.content must be an array`);
  assert.ok(res.content.length >= 1, `${label}: response.content must be non-empty`);
  const textBlock = res.content.find(c => c && c.type === "text");
  assert.ok(textBlock && typeof textBlock.text === "string" && textBlock.text.length > 0, `${label}: missing text content block`);
  assert.ok("structuredContent" in res && res.structuredContent !== undefined, `${label}: missing structuredContent`);
}

// @section make_mock_host | 创建可记录调用与禁止废弃方法的模拟 ModelContext 宿主
function makeMockHost({ supportsSignal = true, rejectSecondArg = false, hasUnregister = true } = {}) {
  const registered = new Map();
  const unregistered = [];
  const registerCalls = [];
  const forbiddenCalls = [];

  const host = {
    registerTool(descriptor, options) {
      if (rejectSecondArg && arguments.length > 1 && options !== undefined) {
        throw new TypeError("registerTool does not accept options argument");
      }
      registerCalls.push({ name: descriptor.name, descriptor, options });
      registered.set(descriptor.name, { descriptor, signal: supportsSignal ? options?.signal : undefined });
    },
    provideContext() {
      forbiddenCalls.push("provideContext");
      throw new Error("Deprecated provideContext() must NEVER be called");
    },
    clearContext() {
      forbiddenCalls.push("clearContext");
      throw new Error("Deprecated clearContext() must NEVER be called");
    }
  };
  if (hasUnregister) {
    host.unregisterTool = name => {
      unregistered.push(name);
      registered.delete(name);
    };
  }
  return { host, registered, unregistered, registerCalls, forbiddenCalls };
}

// ============================================================================
// 1. W3C WebMCP Spec Compliance & Dual Host Priority
// ============================================================================

test("W3C Spec: document.modelContext takes priority over navigator.modelContext, uses registerTool({ signal }), and never calls provideContext/clearContext", () => {
  const docMock = makeMockHost({ supportsSignal: true, hasUnregister: true });
  const navMock = makeMockHost({ supportsSignal: false, hasUnregister: true });
  const env = {
    document: { modelContext: docMock.host },
    navigator: { modelContext: navMock.host }
  };

  const detected = detectModelContextHost(env);
  assert.equal(detected.kind, "document");
  assert.equal(detected.host, docMock.host);

  const mcp = createVfxWebMcp({ env, exposeGlobal: true, namespace: "vfx-test" });
  assert.equal(mcp.hostInfo.kind, "document");
  assert.equal(docMock.forbiddenCalls.length, 0);
  assert.equal(navMock.forbiddenCalls.length, 0);
  assert.equal(navMock.registerCalls.length, 0, "navigator.modelContext must not be used when document.modelContext exists");
  assert.equal(docMock.registerCalls.length, EXPECTED_CORE_TOOLS.length);

  for (const call of docMock.registerCalls) {
    assert.ok(call.options && call.options.signal instanceof AbortSignal, `Tool ${call.name} must pass { signal }`);
    assert.equal(call.options.signal.aborted, false, `Tool ${call.name} signal should start un-aborted`);
  }

  mcp.dispose();

  for (const call of docMock.registerCalls) {
    assert.equal(call.options.signal.aborted, true, `dispose() must abort signal for ${call.name}`);
  }
  // Idempotent second dispose
  assert.doesNotThrow(() => mcp.dispose());
});

test("W3C Spec: falls back cleanly to navigator.modelContext (no { signal } support) and unregisters all tools on dispose()", () => {
  const navMock = makeMockHost({ supportsSignal: false, rejectSecondArg: true, hasUnregister: true });
  const env = {
    document: {},
    navigator: { modelContext: navMock.host }
  };

  const mcp = createVfxWebMcp({ env, exposeGlobal: false });
  assert.equal(mcp.hostInfo.kind, "navigator");
  assert.equal(navMock.forbiddenCalls.length, 0);
  assert.equal(navMock.registerCalls.length, EXPECTED_CORE_TOOLS.length);
  assert.equal(env.__VFX_WEBMCP__, undefined, "exposeGlobal: false must not attach __VFX_WEBMCP__");

  mcp.dispose();
  assert.equal(navMock.unregistered.length, EXPECTED_CORE_TOOLS.length, "dispose() must call unregisterTool for every registered tool");
  for (const toolName of EXPECTED_CORE_TOOLS) {
    assert.ok(navMock.unregistered.includes(toolName), `Expected unregisterTool("${toolName}")`);
  }
});

test("W3C Spec: degrades cleanly when neither host exists, attaches __VFX_WEBMCP__, and NEVER mutates document/navigator.modelContext", async () => {
  const env = { document: {}, navigator: {} };
  const mcp = createVfxWebMcp({ env, exposeGlobal: true });

  assert.equal(mcp.hostInfo.kind, "none");
  assert.equal("modelContext" in env.document, false, "Must NEVER create document.modelContext");
  assert.equal("modelContext" in env.navigator, false, "Must NEVER create navigator.modelContext");
  assert.ok(env.__VFX_WEBMCP__, "Expected env.__VFX_WEBMCP__ to be exposed");

  const res = await mcp.executeTool("vfx_catalog", { type: "palette", compact: true });
  assertW3cEnvelope(res, "vfx_catalog(none host)");
  assert.notEqual(res.isError, true);

  mcp.dispose();
  assert.equal("modelContext" in env.document, false);
  assert.equal("modelContext" in env.navigator, false);
});

test("W3C Spec: all 10 core tool descriptors satisfy metadata, length, schema, and annotation contracts", async () => {
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });
  const tools = mcp.getTools();
  const names = tools.map(t => t.name);

  for (const expected of EXPECTED_CORE_TOOLS) {
    assert.ok(names.includes(expected), `Missing required core tool: ${expected}`);
  }
  assert.equal(tools.length, EXPECTED_CORE_TOOLS.length, `Expected exactly ${EXPECTED_CORE_TOOLS.length} core tools`);

  for (const tool of tools) {
    assert.equal(typeof tool.name, "string");
    assert.ok(tool.name.length > 0);
    assert.equal(typeof tool.description, "string", `${tool.name} must have description`);
    assert.ok(tool.description.length > 0 && tool.description.length <= 500, `${tool.name} description length ${tool.description.length} must be 1..500`);
    assert.ok(tool.inputSchema && typeof tool.inputSchema === "object", `${tool.name} missing inputSchema`);
    assert.equal(tool.inputSchema.type, "object", `${tool.name} inputSchema.type must be "object"`);
    assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} missing annotations`);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", `${tool.name} annotations.readOnlyHint must be boolean`);
  }

  // formatToolResult helper check
  const okWrapped = formatToolResult({ ok: true, count: 3 });
  assertW3cEnvelope(okWrapped, "formatToolResult(ok)");
  assert.equal(okWrapped.isError, undefined);
  assert.deepEqual(okWrapped.structuredContent, { ok: true, count: 3 });

  const errWrapped = formatToolResult({ ok: false, error: "bad input" }, { isError: true });
  assertW3cEnvelope(errWrapped, "formatToolResult(err)");
  assert.equal(errWrapped.isError, true);

  mcp.dispose();
});

test("W3C Spec: AbortSignal pre-aborted check, ModelContextClient forwarding, and schema rejection without crashing", async () => {
  let receivedClient = null;
  let customExecuted = 0;

  const mcp = createVfxWebMcp({
    env: {},
    exposeGlobal: false,
    extraTools: [
      {
        name: "test_echo_client",
        title: "Echo Client",
        description: "Test tool verifying ModelContextClient forwarding and schema validation.",
        inputSchema: {
          type: "object",
          properties: {
            message: { type: "string", minLength: 1, maxLength: 64 },
            count: { type: "integer", minimum: 1, maximum: 10 },
            mode: { type: "string", enum: ["a", "b"] }
          },
          required: ["message"],
          additionalProperties: false
        },
        annotations: { readOnlyHint: true, idempotentHint: true },
        async execute(input, client) {
          customExecuted++;
          receivedClient = client;
          return formatToolResult({ ok: true, echo: input.message, hasClient: Boolean(client) });
        }
      }
    ]
  });

  // 1. Pre-aborted AbortSignal must abort cleanly without executing the tool body
  const abortedCtrl = new AbortController();
  abortedCtrl.abort(new Error("caller cancelled"));
  const abortRes = await mcp.executeTool("test_echo_client", { message: "should-not-run" }, abortedCtrl.signal);
  assertW3cEnvelope(abortRes, "aborted tool call");
  assert.equal(abortRes.isError, true, "Already-aborted signal must return isError: true");
  assert.equal(abortRes.structuredContent?.ok, false);
  assert.equal(customExecuted, 0, "Tool body must not run when AbortSignal is already aborted");

  // 2. ModelContextClient object forwarding
  const liveCtrl = new AbortController();
  const mockClient = {
    signal: liveCtrl.signal,
    requestUserInteraction: async fn => fn()
  };
  const okRes = await mcp.executeTool("test_echo_client", { message: "hello", count: 3, mode: "a" }, mockClient);
  assertW3cEnvelope(okRes, "client forwarding");
  assert.notEqual(okRes.isError, true);
  assert.equal(customExecuted, 1);
  assert.equal(receivedClient, mockClient, "ModelContextClient must be forwarded intact");

  // 3. Schema validation rejections return { isError: true, content, structuredContent: { ok: false, ... } }
  const badCases = [
    {}, // missing required "message"
    { message: 123 }, // wrong type
    { message: "ok", count: 99 }, // above maximum
    { message: "ok", mode: "z" }, // invalid enum
    { message: "ok", extraField: true } // additionalProperties: false
  ];
  for (const badInput of badCases) {
    const rej = await mcp.executeTool("test_echo_client", badInput);
    assertW3cEnvelope(rej, `schema reject ${JSON.stringify(badInput)}`);
    assert.equal(rej.isError, true, `Invalid input ${JSON.stringify(badInput)} must return isError: true`);
    assert.equal(rej.structuredContent?.ok, false, "Schema rejection structuredContent.ok must be false");
  }
  assert.equal(customExecuted, 1, "Invalid schema calls must never invoke tool execute()");

  // 4. Direct validateInputAgainstSchema check
  const directInvalid = validateInputAgainstSchema(
    { message: "", count: 0 },
    {
      type: "object",
      properties: {
        message: { type: "string", minLength: 1 },
        count: { type: "integer", minimum: 1 }
      },
      required: ["message"]
    }
  );
  assert.equal(directInvalid.ok ?? directInvalid.valid, false);
  assert.ok(Array.isArray(directInvalid.errors) && directInvalid.errors.length >= 1);

  // 5. Unknown tool returns error envelope without throwing
  const unknownRes = await mcp.executeTool("nonexistent_tool_xyz", {});
  assertW3cEnvelope(unknownRes, "unknown tool");
  assert.equal(unknownRes.isError, true);
  assert.equal(unknownRes.structuredContent?.ok, false);

  mcp.dispose();
});

// ============================================================================
// 2. Accelerator Primitives & Zero-Stale-Cache Invariants
// ============================================================================

test("Accelerator primitives: fnv1a64Hex, stableHashObject mutation safety, encodeBase64Fast parity, and LruCache eviction", () => {
  // fnv1a64Hex determinism
  const h1 = fnv1a64Hex("anormal-vfx-pix");
  const h2 = fnv1a64Hex("anormal-vfx-pix");
  const h3 = fnv1a64Hex("anormal-vfx-pix!");
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.match(h1, /^[0-9a-f]{16}$/);

  // stableHashObject: key-order independence AND in-place mutation safety
  const objA = { a: 1, nested: { x: "foo", y: [1, 2, 3] } };
  const objB = { nested: { y: [1, 2, 3], x: "foo" }, a: 1 };
  const hashBefore = stableHashObject(objA);
  assert.equal(hashBefore, stableHashObject(objB), "Key order must not affect structural hash");

  // Mutate objA in-place (nested array & property) — hash MUST immediately change!
  objA.nested.y[1] = 999;
  const hashAfterArr = stableHashObject(objA);
  assert.notEqual(hashAfterArr, hashBefore, "In-place array mutation must invalidate structural hash");

  objA.nested.x = "bar";
  const hashAfterProp = stableHashObject(objA);
  assert.notEqual(hashAfterProp, hashAfterArr, "In-place nested property mutation must invalidate structural hash");

  // Frozen object remains stable
  const frozen = Object.freeze({ id: "frozen_1", v: 42 });
  assert.equal(stableHashObject(frozen), stableHashObject(frozen));

  // encodeBase64Fast byte-exact parity against Node Buffer across boundary sizes (including >16KB)
  for (const len of [0, 1, 2, 3, 4, 31, 1025, 16384, 40000]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = (i * 131 + 17) & 0xff;
    assert.equal(
      encodeBase64Fast(bytes),
      Buffer.from(bytes).toString("base64"),
      `encodeBase64Fast mismatch at length ${len}`
    );
  }

  // LruCache: entry eviction & byte budget eviction
  const lru = new LruCache({ maxEntries: 2, maxBytes: 100 });
  lru.set("k1", "v1", 30);
  lru.set("k2", "v2", 30);
  assert.equal(lru.get("k1"), "v1"); // refresh k1 so k2 becomes LRU
  lru.set("k3", "v3", 30); // should evict k2
  assert.equal(lru.has("k1"), true);
  assert.equal(lru.has("k2"), false);
  assert.equal(lru.has("k3"), true);

  lru.set("k4", "v4", 80); // exceeds maxBytes=100, must evict older entries
  assert.equal(lru.has("k4"), true);
  assert.ok(lru.stats().bytes <= 100);
  lru.clear();
  assert.equal(lru.stats().entries, 0);
});

// ============================================================================
// 3. Core Tool Functionality & Exact SDK Equivalence
// ============================================================================

test("Equivalence: vfx_catalog matches createRegistry() across all asset types, caps type='all' to curated+custom, and supports compact vs full", async () => {
  const reg = createRegistry();
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  const allCompact = await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
  const allFull = await mcp.executeTool("vfx_catalog", { type: "all", compact: false });
  assertW3cEnvelope(allCompact, "vfx_catalog(all, compact)");
  assertW3cEnvelope(allFull, "vfx_catalog(all, full)");
  assert.notEqual(allCompact.isError, true);
  assert.notEqual(allFull.isError, true);

  assert.equal(allCompact.structuredContent.catalog.assetCount, 8200);
  assert.equal(allCompact.structuredContent.catalog.assetStats.builtin, 8200);
  assert.equal(allCompact.structuredContent.catalog.assetStats.curated, 82);
  assert.ok(allCompact.structuredContent.catalog.mcPostFx.every(p => typeof p.stage === "string" && p.stage.length > 0));

  for (const kind of ["palette", "element", "trait", "texture", "body"]) {
    const expectedCuratedIds = reg.listCurated(kind).map(a => a.id).sort();
    const compactIds = extractCatalogIds(allCompact.structuredContent, kind).sort();
    assert.deepEqual(compactIds, expectedCuratedIds, `vfx_catalog(all) curated mismatch for ${kind}`);

    const curatedFiltered = await mcp.executeTool("vfx_catalog", { type: kind, compact: true, curatedOnly: true });
    assertW3cEnvelope(curatedFiltered, `vfx_catalog(${kind}, curatedOnly)`);
    const curatedIds = extractCatalogIds(curatedFiltered.structuredContent, kind).sort();
    assert.deepEqual(curatedIds, expectedCuratedIds, `vfx_catalog(${kind}, curatedOnly) mismatch`);

    const paged = await mcp.executeTool("vfx_catalog", { type: kind, compact: true, offset: 0, limit: 50 });
    assertW3cEnvelope(paged, `vfx_catalog(${kind}, paged)`);
    assert.equal(paged.structuredContent.catalog.total, reg.getStats().byType[kind].total);
    assert.equal(extractCatalogIds(paged.structuredContent, kind).length, 50);
    assert.equal(paged.structuredContent.catalog.hasMore, true);
  }

  assert.ok(
    allCompact.content[0].text.length <= allFull.content[0].text.length,
    "Compact catalog serialization should be <= full catalog size"
  );

  // Second call should hit cache
  const beforeHits = mcp.getMetrics().cacheHits;
  await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
  assert.ok(mcp.getMetrics().cacheHits > beforeHits, "Repeated vfx_catalog call must hit cache");

  mcp.dispose();
});

test("Equivalence & Cache Safety: vfx_create + vfx_validate round-trip and in-place mutation invalidation", async () => {
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  const created = await mcp.executeTool("vfx_create", { preset: "curve", name: "WebMCP Equivalence Slash" });
  assertW3cEnvelope(created, "vfx_create");
  assert.notEqual(created.isError, true);

  const file = extractVfxFile(created.structuredContent);
  assert.ok(file, "vfx_create must return a vfx-file/1 object");
  assert.equal(file.format, "vfx-file/1");

  const v1 = await mcp.executeTool("vfx_validate", { file });
  assertW3cEnvelope(v1, "vfx_validate(valid)");
  assert.equal(v1.structuredContent.ok, true);
  assert.deepEqual(v1.structuredContent.errors, []);

  // Mutate the EXACT SAME object in-place to verify zero stale-cache bug!
  const targetNode = file.graph.nodes.find(n => n?.data?.assetId);
  assert.ok(targetNode, "Expected at least one node with assetId in preset curve");
  targetNode.data.assetId = "nonexistent_invalid_asset_id_999";

  const v2 = await mcp.executeTool("vfx_validate", { file });
  assertW3cEnvelope(v2, "vfx_validate(mutated in-place)");
  assert.equal(v2.structuredContent.ok, false, "In-place mutation MUST invalidate validation cache and report ok: false");
  assert.ok(v2.structuredContent.errors.length > 0, "In-place mutation must report validation errors");

  mcp.dispose();
});

test("Equivalence: vfx_derive_palette matches derivePaletteColors exactly", async () => {
  const reg = createRegistry();
  const azure = reg.get("palette", "azure");
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  const deriveTool = mcp.getTools().find(t => t.name === "vfx_derive_palette");
  const props = deriveTool?.inputSchema?.properties || {};
  const baseKey = "baseId" in props ? "baseId" : ("paletteId" in props ? "paletteId" : null);

  const opts = { hueShift: 60, saturation: 1.15, contrast: 1.05 };
  const expected = derivePaletteColors(azure.colors, opts);

  const input1 = baseKey ? { [baseKey]: "azure", ...opts } : { colors: azure.colors, ...opts };
  const res1 = await mcp.executeTool("vfx_derive_palette", input1);
  assertW3cEnvelope(res1, "vfx_derive_palette(hueShift)");
  assert.notEqual(res1.isError, true);
  const actual1 = res1.structuredContent.colors ?? res1.structuredContent.palette?.colors;
  assert.deepEqual(actual1, expected, "Derived palette colors must match derivePaletteColors exactly");

  // Preset equivalence
  const expectedPreset = derivePaletteColors(azure.colors, { preset: "shift_warm" });
  const input2 = baseKey ? { [baseKey]: "azure", preset: "shift_warm" } : { colors: azure.colors, preset: "shift_warm" };
  const res2 = await mcp.executeTool("vfx_derive_palette", input2);
  assertW3cEnvelope(res2, "vfx_derive_palette(preset)");
  assert.notEqual(res2.isError, true);
  const actual2 = res2.structuredContent.colors ?? res2.structuredContent.palette?.colors;
  assert.deepEqual(actual2, expectedPreset, "Preset derived palette colors must match derivePaletteColors exactly");

  mcp.dispose();
});

test("Equivalence: vfx_preview single-frame PNG has valid magic bytes and pixel-exact match against renderClipFrame", async () => {
  const reg = createRegistry();
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");
  const compiled = compileVfxFile(crescent, reg);
  const { W: width, H: height } = validateRenderDims(compiled);
  const fps = compiled.clip?.fps || compiled.playback?.fps || 24;
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  // Verify both frameIndex 0 (start) and frameIndex 10 (peak active frame with rich pixels)
  for (const frameIndex of [0, 10]) {
    const res = await mcp.executeTool("vfx_preview", {
      file: crescent,
      frameIndex,
      scale: 1,
      includeBase64: true
    });
    assertW3cEnvelope(res, `vfx_preview(frameIndex=${frameIndex})`);
    assert.notEqual(res.isError, true);

    const b64 = extractResultBase64(res);
    assert.ok(b64, `vfx_preview(frameIndex=${frameIndex}) must include base64 PNG`);
    const pngBytes = decodeBase64Bytes(b64);
    const decoded = decodePngRgba(pngBytes);

    const refFrame = renderClipFrame(compiled, reg, frameIndex);
    const refRgba = composeRenderFramesRgba({
      width,
      height,
      frameCount: 1,
      fps,
      frames: [refFrame]
    })[0];

    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);
    assert.deepEqual(decoded.rgba, refRgba, `Pixel-exact RGBA mismatch on frameIndex=${frameIndex}`);

    if (frameIndex === 10) {
      let nonZeroAlpha = 0;
      for (let i = 3; i < decoded.rgba.length; i += 4) {
        if (decoded.rgba[i] > 0) nonZeroAlpha++;
      }
      assert.ok(nonZeroAlpha > 50, `Expected rich non-transparent pixels on peak frame 10, got ${nonZeroAlpha}`);
    }
  }

  // Contact-sheet preview (multi-frame)
  const sheetRes = await mcp.executeTool("vfx_preview", {
    file: crescent,
    frames: 4,
    cols: 2,
    scale: 1,
    includeBase64: true
  });
  assertW3cEnvelope(sheetRes, "vfx_preview(contact-sheet)");
  assert.notEqual(sheetRes.isError, true);
  const sheetPng = decodePngRgba(decodeBase64Bytes(extractResultBase64(sheetRes)));
  assert.equal(sheetPng.width, width * 2);
  assert.equal(sheetPng.height, height * 2);

  mcp.dispose();
});

test("Equivalence: vfx_inspect (fast & full) produces valid grade/metrics and matches inspectVfxRender", async () => {
  const reg = createRegistry();
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");
  const compiled = compileVfxFile(crescent, reg);
  const clip = renderClip(compiled, reg);
  const refFull = inspectVfxRender(clip, { project: compiled, registry: reg, perFrame: false });
  const refFast = inspectVfxRender(clip, { project: null, registry: null, perFrame: false });

  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  const fastRes = await mcp.executeTool("vfx_inspect", { file: crescent, mode: "fast", includeAudio: false });
  assertW3cEnvelope(fastRes, "vfx_inspect(fast)");
  assert.notEqual(fastRes.isError, true);
  const fastReport = fastRes.structuredContent.report ?? fastRes.structuredContent;
  assert.ok(["S", "A", "B", "C", "D"].includes(fastReport.grade), `Invalid fast grade: ${fastReport.grade}`);
  assert.equal(fastReport.width, refFast.width);
  assert.equal(fastReport.height, refFast.height);
  assert.equal(fastReport.frameCount, refFast.frameCount);
  assert.equal(fastReport.score, refFast.score);

  const fullRes = await mcp.executeTool("vfx_inspect", { file: crescent, mode: "full", includeAudio: false });
  assertW3cEnvelope(fullRes, "vfx_inspect(full)");
  assert.notEqual(fullRes.isError, true);
  const fullReport = fullRes.structuredContent.report ?? fullRes.structuredContent;
  assert.ok(["S", "A", "B", "C", "D"].includes(fullReport.grade), `Invalid full grade: ${fullReport.grade}`);
  assert.equal(fullReport.grade, refFull.grade, "vfx_inspect(full) grade must match inspectVfxRender");
  assert.equal(fullReport.score, refFull.score, "vfx_inspect(full) score must match inspectVfxRender");
  assert.deepEqual(fullReport.visual.levelHistogram, refFull.visual.levelHistogram);

  mcp.dispose();
});

test("Equivalence: vfx_remix produces deterministic variants matching remixVfxFile", async () => {
  const reg = createRegistry();
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");
  const ref = remixVfxFile(crescent, reg, { count: 4, seed: 42 });

  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });
  const r1 = await mcp.executeTool("vfx_remix", { file: crescent, count: 4, seed: 42 });
  const r2 = await mcp.executeTool("vfx_remix", { file: crescent, count: 4, seed: 42 });
  assertW3cEnvelope(r1, "vfx_remix #1");
  assertW3cEnvelope(r2, "vfx_remix #2");
  assert.notEqual(r1.isError, true);

  const v1 = r1.structuredContent.variants;
  const v2 = r2.structuredContent.variants;
  assert.ok(Array.isArray(v1) && v1.length === 4, "Expected 4 variants");
  assert.deepEqual(v1, v2, "vfx_remix must be deterministic");
  assert.equal(v1.length, ref.variants.length);
  for (let i = 0; i < ref.variants.length; i++) {
    assert.equal(v1[i].seed, ref.variants[i].seed);
    assert.deepEqual(v1[i].file, ref.variants[i].file);
  }

  mcp.dispose();
});

test("Equivalence: vfx_export produces valid binary signatures and manifests for png, gif, apng, atlas, mc3d, wav", async () => {
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");
  const mc3dTpl = loadTemplateFixture("mc3d_molten_slash.vfx.json");
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  // PNG
  const pngRes = await mcp.executeTool("vfx_export", { file: crescent, format: "png", scale: 1, includeBase64: true });
  assertW3cEnvelope(pngRes, "vfx_export(png)");
  assert.notEqual(pngRes.isError, true);
  const pngBytes = decodeBase64Bytes(extractResultBase64(pngRes));
  parsePngChunks(pngBytes);

  // GIF89a
  const gifRes = await mcp.executeTool("vfx_export", { file: crescent, format: "gif", scale: 1, includeBase64: true });
  assertW3cEnvelope(gifRes, "vfx_export(gif)");
  assert.notEqual(gifRes.isError, true);
  const gifBytes = decodeBase64Bytes(extractResultBase64(gifRes));
  assert.equal(String.fromCharCode(...gifBytes.subarray(0, 6)), "GIF89a", "GIF must start with GIF89a");

  // APNG
  const apngRes = await mcp.executeTool("vfx_export", { file: crescent, format: "apng", scale: 1, includeBase64: true });
  assertW3cEnvelope(apngRes, "vfx_export(apng)");
  assert.notEqual(apngRes.isError, true);
  const apngBytes = decodeBase64Bytes(extractResultBase64(apngRes));
  const apngChunks = parsePngChunks(apngBytes);
  assert.ok(apngChunks.some(c => c.type === "acTL"), "APNG must contain acTL chunk");

  // Atlas (Aseprite)
  const atlasRes = await mcp.executeTool("vfx_export", {
    file: crescent,
    format: "atlas",
    engine: "aseprite",
    trim: true,
    scale: 1,
    includeBase64: true
  });
  assertW3cEnvelope(atlasRes, "vfx_export(atlas)");
  assert.notEqual(atlasRes.isError, true);
  const atlasB64 = extractResultBase64(atlasRes);
  if (atlasB64) parsePngChunks(decodeBase64Bytes(atlasB64));
  const rawManifest = atlasRes.structuredContent.manifest ?? atlasRes.structuredContent.manifests;
  assert.ok(rawManifest, "Atlas export must return a manifest");
  const parsedManifest = typeof rawManifest === "string" ? JSON.parse(rawManifest) : rawManifest;
  assert.ok(parsedManifest && typeof parsedManifest === "object", "Atlas manifest must be valid JSON/object");

  // MC3D ZIP
  const mc3dRes = await mcp.executeTool("vfx_export", { file: mc3dTpl, format: "mc3d", includeBase64: true });
  assertW3cEnvelope(mc3dRes, "vfx_export(mc3d)");
  assert.notEqual(mc3dRes.isError, true);
  const zipBytes = decodeBase64Bytes(extractResultBase64(mc3dRes));
  assert.deepEqual(Array.from(zipBytes.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04], "MC3D export must have ZIP PK\\x03\\x04 header");
  const zipEntries = decodeZipEntries(zipBytes);
  assert.ok(zipEntries.length > 0, "MC3D ZIP must contain files");

  // WAV
  const wavRes = await mcp.executeTool("vfx_export", { file: crescent, format: "wav", includeBase64: true });
  assertW3cEnvelope(wavRes, "vfx_export(wav)");
  assert.notEqual(wavRes.isError, true);
  const wavBytes = decodeBase64Bytes(extractResultBase64(wavRes));
  assert.equal(String.fromCharCode(...wavBytes.subarray(0, 4)), "RIFF", "WAV must start with RIFF");
  assert.equal(String.fromCharCode(...wavBytes.subarray(8, 12)), "WAVE", "WAV must contain WAVE format tag");

  mcp.dispose();
});

test("Batch & Security: vfx_batch_execute sequential ($prev/$steps), parallel fan-out, prototype pollution blocking, and recursion rejection", async () => {
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");

  // 1. Sequential pipeline with $prev and $steps.<id>
  const createProbe = await mcp.executeTool("vfx_create", { preset: "curve" });
  const filePathSuffix = createProbe.structuredContent?.file ? ".file" : "";

  const seqRes = await mcp.executeTool("vfx_batch_execute", {
    steps: [
      makeBatchStep(mcp, "gen", "vfx_create", { preset: "curve", name: "Batch Created Slash" }),
      makeBatchStep(mcp, "val", "vfx_validate", { file: `$prev${filePathSuffix}` }),
      makeBatchStep(mcp, "ins", "vfx_inspect", { file: `$steps.gen${filePathSuffix}`, mode: "fast", includeAudio: false })
    ]
  });
  assertW3cEnvelope(seqRes, "vfx_batch_execute(sequential)");
  assert.notEqual(seqRes.isError, true);
  const seqSteps = seqRes.structuredContent.results ?? seqRes.structuredContent.steps;
  assert.ok(Array.isArray(seqSteps) && seqSteps.length === 3, "Expected 3 sequential step results");
  const valStepSc = seqSteps[1]?.structuredContent ?? seqSteps[1]?.result ?? seqSteps[1]?.output ?? seqSteps[1];
  assert.equal(valStepSc?.ok, true, "Step 2 ($prev) validation must succeed");
  const insStepSc = seqSteps[2]?.structuredContent ?? seqSteps[2]?.result ?? seqSteps[2]?.output ?? seqSteps[2];
  const insReport = insStepSc?.report ?? insStepSc;
  assert.ok(["S", "A", "B", "C", "D"].includes(insReport?.grade), "Step 3 ($steps.gen) inspect must return valid grade");

  // 2. Parallel fan-out
  const parRes = await mcp.executeTool("vfx_batch_execute", {
    parallel: true,
    steps: [
      makeBatchStep(mcp, "cat", "vfx_catalog", { type: "palette", compact: true }),
      makeBatchStep(mcp, "val", "vfx_validate", { file: crescent }),
      makeBatchStep(mcp, "rem", "vfx_remix", { file: crescent, count: 2, seed: 7 })
    ]
  });
  assertW3cEnvelope(parRes, "vfx_batch_execute(parallel)");
  assert.notEqual(parRes.isError, true);
  const parSteps = parRes.structuredContent.results ?? parRes.structuredContent.steps;
  assert.ok(Array.isArray(parSteps) && parSteps.length === 3);

  // 3. Security: Prototype-pollution path blocking (__proto__, constructor, prototype)
  const protoRes = await mcp.executeTool("vfx_batch_execute", {
    steps: [
      makeBatchStep(mcp, "seed", "vfx_catalog", { type: "palette", compact: true }),
      makeBatchStep(mcp, "evil1", "vfx_validate", { file: "$prev.__proto__" }),
      makeBatchStep(mcp, "evil2", "vfx_validate", { file: "$steps.seed.constructor.prototype" })
    ]
  });
  assertW3cEnvelope(protoRes, "vfx_batch_execute(proto pollution)");
  assert.equal(({}).polluted, undefined, "Object.prototype must remain clean");
  const protoSteps = protoRes.structuredContent?.results ?? protoRes.structuredContent?.steps ?? [];
  const blockedProto = protoRes.isError === true
    || protoRes.structuredContent?.ok === false
    || protoSteps.slice(1).every(s => s?.ok === false || s?.isError === true || s?.error);
  assert.equal(blockedProto, true, "Prototype-pollution reference paths (__proto__/constructor/prototype) must be blocked");

  // 4. Security: Recursive vfx_batch_execute must be rejected
  const recRes = await mcp.executeTool("vfx_batch_execute", {
    steps: [
      makeBatchStep(mcp, "nested", "vfx_batch_execute", { steps: [] })
    ]
  });
  assertW3cEnvelope(recRes, "vfx_batch_execute(recursion)");
  const recSteps = recRes.structuredContent?.results ?? recRes.structuredContent?.steps ?? [];
  const blockedRec = recRes.isError === true
    || recRes.structuredContent?.ok === false
    || recSteps.some(s => s?.ok === false || s?.isError === true || s?.error);
  assert.equal(blockedRec, true, "Recursive vfx_batch_execute must be rejected");

  // 5. vfx_webmcp_stats reports accurate counters & speedup estimate
  const statsRes = await mcp.executeTool("vfx_webmcp_stats", {});
  assertW3cEnvelope(statsRes, "vfx_webmcp_stats");
  assert.notEqual(statsRes.isError, true);
  const metrics = statsRes.structuredContent.metrics ?? statsRes.structuredContent;
  assert.ok(metrics.calls >= 5, `Expected calls >= 5, got ${metrics.calls}`);
  assert.ok(metrics.hitRate >= 0 && metrics.hitRate <= 1, `Invalid hitRate: ${metrics.hitRate}`);
  assert.ok(typeof metrics.speedupEstimate === "number" && Number.isFinite(metrics.speedupEstimate));

  mcp.dispose();
});

// ============================================================================
// 4. Browser-Safe & Lazy Code-Splitting Boundary
// ============================================================================

test("Boundary: sdk/webmcp/*.js are strictly browser-safe, deterministic, annotated, and lazy-load heavy SDK modules", async () => {
  const coreFiles = ["index.js", "accelerator.js", "runtime.js", "tools.js"];
  const heavyModules = [
    "clip-audio.js",
    "export/index.js",
    "export/gif.js",
    "export/apng.js",
    "inspector.js",
    "remix.js",
    "mc3d/pack-builder.js"
  ];
  const staticImportRx = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;

  for (const name of coreFiles) {
    const fp = path.join(WEBMCP_DIR, name);
    assert.ok(fs.existsSync(fp), `Missing required WebMCP core file: ${name}`);
    const src = fs.readFileSync(fp, "utf8");
    const noComments = stripCommentsOnly(src);
    const stripped = stripCommentsAndStrings(src);

    assert.equal(NODE_IMPORT_RX.test(noComments), false, `${name} must NOT import node:* modules`);
    assert.equal(hasUnguardedBufferRef(stripped), false, `${name} must NOT contain unguarded Buffer references`);
    assert.equal(/\bMath\.random\s*\(/.test(stripped), false, `${name} must NOT call Math.random()`);
    assert.ok(/\/\/\s*@section\b/.test(src), `${name} must contain // @section anchor markers`);

    staticImportRx.lastIndex = 0;
    let m;
    while ((m = staticImportRx.exec(noComments)) !== null) {
      const spec = m[1];
      for (const heavy of heavyModules) {
        assert.equal(
          spec.endsWith(heavy),
          false,
          `${name} must NOT statically eager-import heavy module "${spec}" (use dynamic import() inside async functions)`
        );
      }
    }
  }

  // Verify Studio & Site bridges (when present) are also browser-safe and export expected init entrypoints
  const bridgeSpecs = [
    { rel: "vfx-studio/app/webmcp-bridge.js", exportName: "initStudioWebMcp" },
    { rel: "site/webmcp-bridge.js", exportName: "initSiteWebMcp" }
  ];
  for (const { rel, exportName } of bridgeSpecs) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    const noComments = stripCommentsOnly(src);
    const stripped = stripCommentsAndStrings(src);
    assert.equal(NODE_IMPORT_RX.test(noComments), false, `${rel} must NOT import node:* modules`);
    assert.equal(hasUnguardedBufferRef(stripped), false, `${rel} must NOT contain unguarded Buffer references`);
    assert.equal(/\bMath\.random\s*\(/.test(stripped), false, `${rel} must NOT call Math.random()`);
    assert.ok(
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${exportName}\\b|export\\s*\\{[^}]*\\b${exportName}\\b`).test(noComments),
      `${rel} must export ${exportName}`
    );
  }
});

// ============================================================================
// 5. Performance Assertions & In-Flight Coalescing
// ============================================================================

test("Performance: cold-boot registration of all 10 tools completes in < 50ms", () => {
  const docMock = makeMockHost({ supportsSignal: true, hasUnregister: true });
  const env = { document: { modelContext: docMock.host } };

  const t0 = performance.now();
  const mcp = createVfxWebMcp({ env, exposeGlobal: false });
  const elapsedMs = performance.now() - t0;

  assert.equal(docMock.registerCalls.length, EXPECTED_CORE_TOOLS.length);
  assert.ok(elapsedMs < 50, `Cold-boot registration took ${elapsedMs.toFixed(2)}ms (limit: 50ms)`);
  mcp.dispose();
});

test("Performance: 16x concurrent identical vfx_inspect and vfx_preview bursts coalesce to 1 underlying render (coalescedHits >= 15)", async () => {
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");
  let underlyingRenderCalls = 0;

  const bakeProvider = {
    async renderClipAsync(project, registry) {
      underlyingRenderCalls++;
      await Promise.resolve(); // Yield one microtask so concurrent callers overlap in-flight
      return { render: renderClip(project, registry), audio: null };
    }
  };

  // 16x concurrent vfx_inspect burst
  const mcpInspect = createVfxWebMcp({ env: {}, exposeGlobal: false, bakeProvider });
  const inspectResults = await Promise.all(
    Array.from({ length: 16 }, () => mcpInspect.executeTool("vfx_inspect", {
      file: crescent,
      mode: "fast",
      includeAudio: false
    }))
  );
  assert.equal(inspectResults.length, 16);
  for (const r of inspectResults) {
    assert.notEqual(r.isError, true);
    assert.deepEqual(r.structuredContent.report ?? r.structuredContent, inspectResults[0].structuredContent.report ?? inspectResults[0].structuredContent);
  }
  assert.equal(underlyingRenderCalls, 1, `Expected exactly 1 underlying render for 16 concurrent calls, got ${underlyingRenderCalls}`);
  const inspectMetrics = mcpInspect.getMetrics();
  assert.ok(
    inspectMetrics.coalescedHits >= 15,
    `Expected coalescedHits >= 15 for 16x concurrent vfx_inspect, got ${inspectMetrics.coalescedHits}`
  );
  mcpInspect.dispose();

  // 16x concurrent vfx_preview burst (default accelerator without custom bakeProvider)
  const mcpPreview = createVfxWebMcp({ env: {}, exposeGlobal: false });
  const previewResults = await Promise.all(
    Array.from({ length: 16 }, () => mcpPreview.executeTool("vfx_preview", {
      file: crescent,
      frameIndex: 10,
      scale: 1,
      includeBase64: true
    }))
  );
  assert.equal(previewResults.length, 16);
  const firstB64 = extractResultBase64(previewResults[0]);
  assert.ok(firstB64);
  for (const r of previewResults) {
    assert.notEqual(r.isError, true);
    assert.equal(extractResultBase64(r), firstB64);
  }
  const previewMetrics = mcpPreview.getMetrics();
  assert.ok(
    previewMetrics.coalescedHits >= 15 || (previewMetrics.coalescedHits + previewMetrics.cacheHits) >= 15,
    `Expected >= 15 coalesced/cached hits for 16x concurrent vfx_preview, got coalesced=${previewMetrics.coalescedHits}, cacheHits=${previewMetrics.cacheHits}`
  );
  assert.ok(
    previewMetrics.cacheMisses <= 1,
    `Expected at most 1 cold miss for 16x concurrent vfx_preview, got ${previewMetrics.cacheMisses}`
  );
  mcpPreview.dispose();
});

test("Performance: warm accelerated WebMCP achieves >= 20x CI threshold (typically >100x) over naive uncached baseline", async t => {
  const crescent = loadTemplateFixture("attack_crescent.vfx.json");
  const N = 12;

  // Warmup JIT
  {
    const r = createRegistry();
    const c = compileVfxFile(crescent, r);
    const clip = renderClip(c, r);
    inspectVfxRender(clip, { project: c, registry: r, perFrame: false });
    const rgba = composeRenderFramesRgba(clip);
    encodePngRgba(rgba[10], clip.width, clip.height);
    encodeGifRgbaFrames(rgba, clip.width, clip.height, { fps: clip.fps });
  }

  // Naive uncached baseline: fresh registry + validate + compile + render + inspect + preview + gif + JSON per call
  const tBase0 = performance.now();
  for (let i = 0; i < N; i++) {
    const reg = createRegistry();
    const catJson = JSON.stringify({
      palettes: reg.list("palette").map(a => a.id),
      elements: reg.list("element").map(a => a.id),
      traits: reg.list("trait").map(a => a.id),
      textures: reg.list("texture").map(a => a.id),
      bodies: reg.list("body").map(a => a.id)
    });
    const val = validateVfxFile(crescent, reg);
    const comp = compileVfxFile(crescent, reg);
    const clip = renderClip(comp, reg);
    const rep = inspectVfxRender(clip, { project: comp, registry: reg, perFrame: false });
    const rgba = composeRenderFramesRgba(clip);
    const png = encodePngRgba(rgba[10], clip.width, clip.height);
    const gif = encodeGifRgbaFrames(rgba, clip.width, clip.height, { fps: clip.fps });
    const payload = JSON.stringify({
      catLen: catJson.length,
      ok: val.ok,
      grade: rep.grade,
      pngLen: png.length,
      gifLen: gif.length
    });
    assert.ok(payload.length > 0);
  }
  const baselineMs = performance.now() - tBase0;

  // Accelerated WebMCP runtime (1 warm-up pass + N warm cached passes)
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });
  await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
  await mcp.executeTool("vfx_validate", { file: crescent });
  await mcp.executeTool("vfx_preview", { file: crescent, frameIndex: 10, scale: 1, includeBase64: true });
  await mcp.executeTool("vfx_inspect", { file: crescent, mode: "fast", includeAudio: false });
  await mcp.executeTool("vfx_export", { file: crescent, format: "gif", scale: 1, includeBase64: true });

  const tAccel0 = performance.now();
  for (let i = 0; i < N; i++) {
    const rCat = await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
    const rVal = await mcp.executeTool("vfx_validate", { file: crescent });
    const rPre = await mcp.executeTool("vfx_preview", { file: crescent, frameIndex: 10, scale: 1, includeBase64: true });
    const rIns = await mcp.executeTool("vfx_inspect", { file: crescent, mode: "fast", includeAudio: false });
    const rGif = await mcp.executeTool("vfx_export", { file: crescent, format: "gif", scale: 1, includeBase64: true });
    assert.notEqual(rCat.isError, true);
    assert.notEqual(rVal.isError, true);
    assert.notEqual(rPre.isError, true);
    assert.notEqual(rIns.isError, true);
    assert.notEqual(rGif.isError, true);
  }
  const accelMs = Math.max(0.001, performance.now() - tAccel0);
  const speedup = baselineMs / accelMs;

  t.diagnostic(`WebMCP warm vs naive (${N}x full suite): baseline=${baselineMs.toFixed(2)}ms, accel=${accelMs.toFixed(2)}ms, speedup=${speedup.toFixed(1)}x`);
  assert.ok(
    speedup >= 20,
    `Expected warm WebMCP speedup >= 20x over naive baseline, got ${speedup.toFixed(1)}x (baseline=${baselineMs.toFixed(2)}ms, accel=${accelMs.toFixed(2)}ms)`
  );

  mcp.dispose();
});

test("WebMCP: vfx_catalog(type='template') supports 2,600+ filtered/paginated templates and vfx_create({ template }) resolves directly", async () => {
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  // type='all' (default) also exposes templateCount, templateStats, templatePagination, and filtered/paginated templates
  const allFiltered = await mcp.executeTool("vfx_catalog", { type: "all", q: "fire", pipeline: "mc3d", limit: 5 });
  assertW3cEnvelope(allFiltered, "vfx_catalog(all+filter)");
  assert.notEqual(allFiltered.isError, true);
  assert.ok(allFiltered.structuredContent.catalog.templateCount >= 2600);
  assert.ok(allFiltered.structuredContent.catalog.templateStats?.mc3d >= 400);
  assert.equal(allFiltered.structuredContent.catalog.templatePagination?.limit, 5);
  assert.ok(Array.isArray(allFiltered.structuredContent.catalog.templates) && allFiltered.structuredContent.catalog.templates.length <= 5 && allFiltered.structuredContent.catalog.templates.length > 0);
  assert.ok(allFiltered.structuredContent.catalog.templates.every(t => t.pipeline === "mc3d"));

  const page1 = await mcp.executeTool("vfx_catalog", { type: "template", pipeline: "mc3d", limit: 12, offset: 0 });
  assertW3cEnvelope(page1, "vfx_catalog(template)");
  assert.notEqual(page1.isError, true);
  assert.ok(page1.structuredContent.catalog.templateCount >= 2600);
  assert.ok(page1.structuredContent.catalog.filtered >= 400);
  assert.equal(page1.structuredContent.catalog.templates.length, 12);
  assert.equal(page1.structuredContent.catalog.hasMore, true);
  assert.ok(page1.structuredContent.catalog.templates.every(t => t.pipeline === "mc3d"));

  // Repeated identical template query hits envelope cache
  const page1Cached = await mcp.executeTool("vfx_catalog", { type: "template", pipeline: "mc3d", limit: 12, offset: 0 });
  assert.equal(page1Cached.structuredContent.cached, true);

  // vfx_create({ template }) works without host getTemplateByFile callback
  const targetId = page1.structuredContent.catalog.templates[5].id;
  const created = await mcp.executeTool("vfx_create", { template: targetId, name: "WebMCP 3D 模板实例" });
  assertW3cEnvelope(created, "vfx_create(template)");
  assert.notEqual(created.isError, true);
  assert.equal(created.structuredContent.ok, true);
  assert.equal(created.structuredContent.file.name, "WebMCP 3D 模板实例");
  assert.equal(created.structuredContent.file.pipeline, "mc3d");

  mcp.dispose();
});

test("WebMCP: vfx_catalog supports 8,200+ asset search, family/tag filters, pagination, and custom overlays", async () => {
  const customPalettes = [
    { id: "webmcp_custom_pal", name: "WebMCP 定制青金", colors: ["#080a10", "#162030", "#283c58", "#42648a", "#6e98c0", "#aad0ec", "#f2fbff"] }
  ];
  const mcp = createVfxWebMcp({
    env: {},
    exposeGlobal: false,
    getCustomPalettes: () => customPalettes
  });

  const allRes = await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
  assertW3cEnvelope(allRes, "vfx_catalog(all, 8200+)");
  assert.equal(allRes.structuredContent.catalog.assetCount, 8201);
  assert.equal(allRes.structuredContent.catalog.assetStats.custom, 1);
  assert.ok(allRes.structuredContent.catalog.palettes.some(p => p.id === "webmcp_custom_pal"));
  assert.equal(allRes.structuredContent.catalog.palettes.length, 24);
  assert.equal(allRes.structuredContent.catalog.bodies.length, 14);

  const palQuery = await mcp.executeTool("vfx_catalog", {
    type: "palette",
    family: "azure",
    tag: "razor",
    offset: 0,
    limit: 6
  });
  assertW3cEnvelope(palQuery, "vfx_catalog(palette, family+tag)");
  assert.notEqual(palQuery.isError, true);
  const palCat = palQuery.structuredContent.catalog;
  assert.equal(palCat.total, 2301);
  assert.ok(palCat.filtered > 0 && palCat.filtered <= 100);
  assert.ok(palCat.palettes.length > 0 && palCat.palettes.length <= 6);
  assert.ok(palCat.palettes.every(p => p.family === "azure" && p.id.includes("razor")));

  const palQueryCached = await mcp.executeTool("vfx_catalog", {
    type: "palette",
    family: "azure",
    tag: "razor",
    offset: 0,
    limit: 6
  });
  assert.equal(palQueryCached.structuredContent.cached, true);

  const postfxQuery = await mcp.executeTool("vfx_catalog", {
    type: "mc_postfx",
    family: "mc_bloom",
    q: "flare",
    limit: 5,
    compact: false
  });
  assertW3cEnvelope(postfxQuery, "vfx_catalog(mc_postfx, family+q)");
  assert.notEqual(postfxQuery.isError, true);
  const pfCat = postfxQuery.structuredContent.catalog;
  assert.equal(pfCat.total, 600);
  assert.ok(pfCat.mcPostFx.length > 0 && pfCat.mcPostFx.length <= 5);
  assert.ok(pfCat.mcPostFx.every(p => p.stage === "bloom" && p.family === "mc_bloom"));

  mcp.dispose();
});

test("WebMCP regressions: cache key delimiter safety, pagination boundaries, and type='all' cold template cache flag", async () => {
  const acc = new WebMcpAccelerator();

  // 1. Pipe delimiter in q vs family must never collide in catalog cache
  const pipeQ = acc.getCatalogSnapshot("palette", { q: "|azure", family: "", limit: 5 });
  const famOnly = acc.getCatalogSnapshot("palette", { q: "", family: "azure", limit: 5 });
  assert.notEqual(pipeQ.cacheKey, famOnly.cacheKey);
  assert.equal(famOnly.cached, false);
  assert.equal(pipeQ.data.filtered, 0);
  assert.equal(famOnly.data.filtered, 100);
  assert.equal(famOnly.data.palettes.length, 5);

  // 2. limit: "" defaults to 50 (not 0)
  const emptyLimit = acc.getCatalogSnapshot("palette", { limit: "" });
  assert.equal(emptyLimit.data.limit, 50);
  assert.equal(emptyLimit.data.palettes.length, 50);
  assert.equal(emptyLimit.data.hasMore, true);

  // 3. Huge offset overflowing to +Infinity clamps to end (never wraps to page 0)
  const hugeOff = acc.getCatalogSnapshot("palette", { offset: "9".repeat(310), limit: 10 });
  assert.equal(hugeOff.data.offset, hugeOff.data.filtered);
  assert.equal(hugeOff.data.palettes.length, 0);
  assert.equal(hugeOff.data.hasMore, false);

  // 4. limit: 0 reports hasMore: true when matching items remain
  const zeroLimit = acc.getCatalogSnapshot("palette", { limit: 0 });
  assert.equal(zeroLimit.data.limit, 0);
  assert.equal(zeroLimit.data.palettes.length, 0);
  assert.equal(zeroLimit.data.hasMore, true);

  // 5. type: "all" cold template query returns cached: false even after base snapshot is warm
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });
  const all1 = await mcp.executeTool("vfx_catalog", { type: "all", q: "fire", limit: 4 });
  assert.equal(all1.structuredContent.cached, false);
  const all2Cold = await mcp.executeTool("vfx_catalog", { type: "all", q: "ice", limit: 4 });
  assert.equal(all2Cold.structuredContent.cached, false, "Cold template query in type='all' must report cached: false");
  const all2Warm = await mcp.executeTool("vfx_catalog", { type: "all", q: "ice", limit: 4 });
  assert.equal(all2Warm.structuredContent.cached, true, "Repeated identical type='all' query must hit envelope cache");

  // 6. After accelerator.clearCaches(), vfx_catalog(type='all') must report cached: false on cold miss, then cached: true
  mcp.accelerator.clearCaches();
  const afterClearCold = await mcp.executeTool("vfx_catalog", { type: "all", q: "ice", limit: 4 });
  assert.equal(afterClearCold.structuredContent.cached, false, "type='all' after clearCaches() must report cached: false");
  const afterClearWarm = await mcp.executeTool("vfx_catalog", { type: "all", q: "ice", limit: 4 });
  assert.equal(afterClearWarm.structuredContent.cached, true, "Subsequent type='all' call must hit cache");
  mcp.dispose();
});
