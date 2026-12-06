import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BrowserProjectFS,
  BUILTIN_TEMPLATE_FILES,
  DEFAULT_STARTER_SAMPLES,
  normalizeVirtualPath,
  isValidCustomPalette
} from "./app/browser-fs.js";
import {
  getBrowserAiConfig,
  saveBrowserAiConfig,
  testBrowserAiConnection,
  generateBrowserAsset,
  analyzePromptIntent
} from "./app/browser-ai.js";
import { ProjectFS } from "./app/project-fs.js";
import {
  BakePool,
  splitFrameChunks,
  mergeChunkRenders,
  computeBakeCacheKey,
  resolveDefaultWorkerCount
} from "./app/bake-pool.js";
import { formatAiButtonBadge } from "./app/ai-config-modal.js";
import { decodeZipEntries } from "./sdk/export/zip.js";
import { createRegistry } from "./sdk/assets/registry.js";
import { renderClip, renderClipFrames } from "./sdk/core/pipeline.js";
import { bakeClipAudio } from "./sdk/audio/clip-audio.js";
import { createVfxFile, validateVfxFile } from "./sdk/core/vfx-file.js";
import { compileFile } from "./app/graph-state.js";

const STUDIO_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(STUDIO_DIR, "sdk", "templates");

// @section load_local_template | 从本地模板目录直接读取并解析单个内置模板文件
function loadLocalTemplate(fileName) {
  const safeName = path.basename(String(fileName || ""));
  if (!safeName.endsWith(".vfx.json")) return null;
  const fullPath = path.join(TEMPLATES_DIR, safeName);
  try {
    return JSON.parse(fs.readFileSync(fullPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

// @section make_memory_browser_fs | 创建带本地模板加载器的纯内存浏览器虚拟文件系统实例
function makeMemoryBrowserFs(extraOpts = {}) {
  return new BrowserProjectFS({
    forceMemory: true,
    templateLoader: loadLocalTemplate,
    ...extraOpts
  });
}

// @section rec709_luminance | 计算十六进制颜色的 Rec.709 相对亮度
function rec709Luminance(hex) {
  const clean = String(hex || "").replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// @section with_mocked_fetch | 安全替换并在结束时恢复全局 fetch 函数
async function withMockedFetch(mockFn, run) {
  const hadOwnFetch = Object.prototype.hasOwnProperty.call(globalThis, "fetch");
  const prevFetch = globalThis.fetch;
  globalThis.fetch = mockFn;
  try {
    return await run();
  } finally {
    if (hadOwnFetch) {
      globalThis.fetch = prevFetch;
    } else {
      delete globalThis.fetch;
    }
  }
}

test("BrowserProjectFS: first-boot seeds starter samples and fetchTree returns valid folder/file structure", async () => {
  const bfs = makeMemoryBrowserFs();
  const tree = await bfs.fetchTree();

  assert.ok(Array.isArray(tree));
  assert.equal(tree.length, 1);
  const samplesDir = tree[0];
  assert.equal(samplesDir.type, "folder");
  assert.equal(samplesDir.kind, "dir");
  assert.equal(samplesDir.name, "samples");
  assert.equal(samplesDir.path, "samples");
  assert.equal(samplesDir.children.length, DEFAULT_STARTER_SAMPLES.length);

  const samplePaths = new Set(samplesDir.children.map(c => c.path));
  for (const name of DEFAULT_STARTER_SAMPLES) {
    assert.ok(samplePaths.has(`samples/${name}`), `Missing starter sample: samples/${name}`);
  }

  for (const child of samplesDir.children) {
    assert.equal(child.type, "file");
    assert.equal(child.kind, "file");
    assert.ok(child.fileName.endsWith(".vfx.json"));
    assert.ok(typeof child.name === "string" && child.name.length > 0);
    assert.ok(typeof child.updatedAt === "string" && child.updatedAt.length > 0);
    assert.ok(child.meta && typeof child.meta === "object");
    assert.ok(typeof child.meta.pipeline === "string" && child.meta.pipeline.length > 0);
    assert.ok(Number.isInteger(child.meta.nodes) && child.meta.nodes > 0);
  }

  // Fallback seeding when templateLoader returns null still yields a valid starter file
  const offlineFallbackFs = new BrowserProjectFS({
    forceMemory: true,
    templateLoader: () => null
  });
  const fallbackTree = await offlineFallbackFs.fetchTree();
  assert.equal(fallbackTree.length, 1);
  assert.equal(fallbackTree[0].children.length, 1);
  assert.equal(fallbackTree[0].children[0].path, "samples/attack_crescent.vfx.json");
});

test("BrowserProjectFS: fetchTemplates loads all 26 built-in templates with valid metadata and schema", async () => {
  const bfs = makeMemoryBrowserFs();
  const templates = await bfs.fetchTemplates();
  const reg = createRegistry();

  assert.equal(BUILTIN_TEMPLATE_FILES.length, 26);
  assert.equal(templates.length, 26);

  let mc3dCount = 0;
  let pixelCount = 0;
  for (const tpl of templates) {
    assert.ok(typeof tpl.id === "string" && tpl.id.length > 0);
    assert.ok(typeof tpl.name === "string" && tpl.name.length > 0);
    assert.ok(tpl.fileName.endsWith(".vfx.json"));
    assert.ok(tpl.pipeline === "pixel" || tpl.pipeline === "mc3d");
    assert.ok(tpl.data && typeof tpl.data === "object");
    const check = validateVfxFile(tpl.data, reg);
    assert.equal(check.ok, true, `Template ${tpl.id} failed validation: ${check.errors.join("; ")}`);
    if (tpl.pipeline === "mc3d") mc3dCount++;
    else pixelCount++;
  }
  assert.equal(pixelCount, 22);
  assert.equal(mc3dCount, 4);
});

test("BrowserProjectFS: CRUD lifecycle, schema validation, path traversal guard, and resetBrowserWorkspace", async () => {
  const bfs = makeMemoryBrowserFs();
  await bfs.init();

  // Valid writeFile & readFile round-trip with automatic ancestor folder creation
  const validFile = createVfxFile("curve", { name: "单元测试斩击" });
  const writeRes = await bfs.writeFile("custom/nested/test_slash.vfx.json", validFile);
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.path, "custom/nested/test_slash.vfx.json");
  assert.ok(typeof writeRes.updatedAt === "string");

  const loaded = await bfs.readFile("custom/nested/test_slash.vfx.json");
  assert.equal(loaded.name, "单元测试斩击");
  assert.equal(loaded.format, "vfx-file/1");
  // Returned copy must be isolated from stored state
  loaded.name = "mutated_locally";
  const reloaded = await bfs.readFile("custom/nested/test_slash.vfx.json");
  assert.equal(reloaded.name, "单元测试斩击");

  // Reject invalid schema / missing graph / invalid extension
  await assert.rejects(
    () => bfs.writeFile("custom/bad_schema.vfx.json", { format: "vfx-file/1", name: "Broken" }),
    /graph|node|invalid|missing/i
  );
  await assert.rejects(
    () => bfs.writeFile("custom/not_vfx.json", validFile),
    /Only \.vfx\.json files are permitted/
  );

  // mkdir & file/folder move
  const mkRes = await bfs.mkdir("archive/2026");
  assert.equal(mkRes.ok, true);
  assert.equal(mkRes.path, "archive/2026");

  const moveFileRes = await bfs.move("custom/nested/test_slash.vfx.json", "archive/2026/renamed_slash.vfx.json");
  assert.equal(moveFileRes.ok, true);
  await assert.rejects(() => bfs.readFile("custom/nested/test_slash.vfx.json"), /File not found/);
  const movedRead = await bfs.readFile("archive/2026/renamed_slash.vfx.json");
  assert.equal(movedRead.name, "单元测试斩击");

  const moveDirRes = await bfs.move("archive", "moved_archive");
  assert.equal(moveDirRes.ok, true);
  const movedDirRead = await bfs.readFile("moved_archive/2026/renamed_slash.vfx.json");
  assert.equal(movedDirRead.name, "单元测试斩击");

  // Reject moving folder into itself
  await assert.rejects(
    () => bfs.move("moved_archive", "moved_archive/sub"),
    /Cannot move folder into itself/
  );

  // Path traversal and forbidden path rejections
  const badPaths = [
    "../evil.vfx.json",
    "samples/../../evil.vfx.json",
    "/etc/passwd.vfx.json",
    "C:\\evil.vfx.json",
    ".hidden/secret.vfx.json",
    "samples/CON.vfx.json",
    "samples/bad\x00name.vfx.json"
  ];
  for (const bad of badPaths) {
    assert.throws(() => normalizeVirtualPath(bad, { requireVfxExt: true }), /Forbidden|Path is required/);
    await assert.rejects(() => bfs.writeFile(bad, validFile), /Forbidden|Path is required/);
    await assert.rejects(() => bfs.readFile(bad), /Forbidden|Path is required/);
  }

  // remove file & folder
  const rmFile = await bfs.remove("moved_archive/2026/renamed_slash.vfx.json");
  assert.equal(rmFile.ok, true);
  await assert.rejects(() => bfs.readFile("moved_archive/2026/renamed_slash.vfx.json"), /File not found/);
  const rmDir = await bfs.remove("moved_archive");
  assert.equal(rmDir.ok, true);

  // importProjectFile & resetBrowserWorkspace
  const impRes = await bfs.importProjectFile("imported_test", validFile);
  assert.equal(impRes.ok, true);
  assert.equal(impRes.path, "imported_test.vfx.json");

  const resetRes = await bfs.resetBrowserWorkspace();
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.entries.length, 1);
  assert.equal(resetRes.entries[0].path, "samples");
  assert.equal(resetRes.entries[0].children.length, DEFAULT_STARTER_SAMPLES.length);
  await assert.rejects(() => bfs.readFile("imported_test.vfx.json"), /File not found/);
});

test("BrowserProjectFS: catalog, custom shapes, sketch request export, and workspace ZIP backup", async () => {
  const bfs = makeMemoryBrowserFs();
  await bfs.init();

  // Catalog persistence & filtering
  const customPal = {
    id: "custom_nebula",
    name: "星云紫金",
    colors: ["#120820", "#2A1248", "#502480", "#8246B8", "#B47CE0", "#E0B8FF", "#FFFFFF"]
  };
  const badPal = { id: "../bad", name: "Bad", colors: ["#000"] };
  assert.equal(isValidCustomPalette(customPal), true);
  assert.equal(isValidCustomPalette(badPal), false);

  const saveCatRes = await bfs.saveCatalog({
    hidden: ["body:legacy_a", "body:legacy_a", "trait:unused"],
    customPalettes: [customPal, badPal]
  });
  assert.equal(saveCatRes.ok, true);

  const loadedCat = await bfs.fetchCatalog();
  assert.deepEqual(loadedCat.hidden, ["body:legacy_a", "trait:unused"]);
  assert.equal(loadedCat.customPalettes.length, 1);
  assert.equal(loadedCat.customPalettes[0].id, "custom_nebula");
  assert.equal(loadedCat.customPalettes[0].colors[1], "#2a1248");

  // Custom shapes CRUD
  const sampleCurve = {
    index: 1,
    brushId: "crescent_blade",
    peakWidth: 14,
    note: "主弧斩",
    pts: [{ x: 24, y: 80 }, { x: 64, y: 36 }, { x: 104, y: 76 }]
  };
  const saveShapeRes = await bfs.saveShape({
    id: "shape_arc_01",
    name: "月轮斩弧",
    fps: 24,
    frameCount: 20,
    curves: [sampleCurve]
  });
  assert.equal(saveShapeRes.ok, true);
  assert.equal(saveShapeRes.shape.id, "shape_arc_01");

  const shapes1 = await bfs.fetchShapes();
  assert.equal(shapes1.length, 1);
  assert.equal(shapes1[0].name, "月轮斩弧");
  assert.equal(shapes1[0].curves.length, 1);

  // Update existing shape by id
  await bfs.saveShape({
    id: "shape_arc_01",
    name: "月轮斩弧 Pro",
    fps: 30,
    frameCount: 24,
    curves: [sampleCurve]
  });
  const shapes2 = await bfs.fetchShapes();
  assert.equal(shapes2.length, 1);
  assert.equal(shapes2[0].name, "月轮斩弧 Pro");
  assert.equal(shapes2[0].fps, 30);

  // exportSketchRequest produces valid vfx-sketch-request/1 payload
  const sketchRes = await bfs.exportSketchRequest({
    name: "双刃回旋",
    globalPrompt: "雷火交织斩击",
    fps: 24,
    frameCount: 20,
    curves: [sampleCurve]
  });
  assert.equal(sketchRes.ok, true);
  assert.equal(sketchRes.payload.format, "vfx-sketch-request/1");
  assert.equal(sketchRes.payload.name, "双刃回旋");
  assert.equal(sketchRes.payload.globalPrompt, "雷火交织斩击");
  assert.equal(sketchRes.payload.curves.length, 1);
  assert.equal(JSON.parse(sketchRes.json).format, "vfx-sketch-request/1");

  // exportWorkspaceZip produces valid ZIP decodable via decodeZipEntries
  const zipRes = await bfs.exportWorkspaceZip();
  assert.equal(zipRes.ok, true);
  assert.ok(zipRes.bytes instanceof Uint8Array);
  assert.ok(zipRes.totalBytes > 0);
  const decoded = decodeZipEntries(zipRes.bytes);
  const entryMap = new Map(decoded.map(e => [e.name, e]));

  for (const name of DEFAULT_STARTER_SAMPLES) {
    const key = `samples/${name}`;
    assert.ok(entryMap.has(key), `Workspace ZIP missing ${key}`);
    const parsed = JSON.parse(new TextDecoder().decode(entryMap.get(key).data));
    assert.equal(parsed.format, "vfx-file/1");
  }
  assert.ok(entryMap.has("meta/catalog.json"));
  assert.ok(entryMap.has("meta/custom-shapes.json"));

  // Delete shape cleanly
  const remainingShapes = await bfs.deleteShape("shape_arc_01");
  assert.equal(remainingShapes.length, 0);
  await assert.rejects(() => bfs.deleteShape("../bad"), /Invalid shape id/);
});

test("BrowserProjectFS: exportMc3d produces validated browser MC 3D ZIP archive for mc3d_molten_slash", async () => {
  const bfs = makeMemoryBrowserFs();
  await bfs.init();

  const molten = loadLocalTemplate("mc3d_molten_slash.vfx.json");
  assert.ok(molten, "Expected mc3d_molten_slash.vfx.json to exist");

  const res = await bfs.exportMc3d(molten, { namespace: "pixvfx" });
  assert.equal(res.ok, true);
  assert.equal(res.mode, "browser");
  assert.ok(res.bytes instanceof Uint8Array);
  assert.ok(res.fileCount >= 20, `Expected >= 20 pack files, got ${res.fileCount}`);
  assert.equal(res.validation.ok, true, `MC3D validation errors: ${(res.validation.errors || []).join("; ")}`);
  assert.ok(res.validation.checks?.glslFilesChecked >= 6, `Expected >= 6 checked GLSL shaders, got ${res.validation.checks?.glslFilesChecked}`);
  assert.ok(res.filename.endsWith(".zip"));

  const entries = decodeZipEntries(res.bytes);
  assert.equal(entries.length, res.fileCount);
  const names = new Set(entries.map(e => e.name));
  assert.ok(names.has("RP/manifest.json"));
  assert.ok(names.has("BP/manifest.json"));
  assert.ok(names.has("RP/materials/entity.material"));
  assert.ok(names.has("RP/materials/postprocess.material"));
  assert.ok(names.has("manifest_summary.json"));
  assert.ok([...names].some(n => n.endsWith(".geo.json")));
  assert.ok([...names].some(n => n.endsWith(".vertex")));
  assert.ok([...names].some(n => n.endsWith(".fragment")));
  assert.ok([...names].some(n => n.endsWith(".wav")));
  assert.ok([...names].some(n => n.endsWith(".py")));

  // Respect AbortSignal cancellation
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => bfs.exportMc3d(molten, { namespace: "pixvfx", signal: ac.signal }),
    err => err?.cancelled === true
  );
});

test("ProjectFS: explicit browser mode makes zero network calls; auto-probe falls back on HTTP 404 HTML", async () => {
  // 1. Explicit mode: "browser" — zero network calls
  let explicitFetchCalls = 0;
  await withMockedFetch(async () => {
    explicitFetchCalls++;
    throw new Error("Network should not be called in explicit browser mode");
  }, async () => {
    const modeEvents = [];
    const pfs = new ProjectFS({
      mode: "browser",
      onModeChange: m => modeEvents.push(m),
      browserFsOptions: { forceMemory: true, templateLoader: loadLocalTemplate }
    });
    const mode = await pfs.init();
    assert.equal(mode, "browser");
    assert.equal(pfs.isBrowserMode, true);
    assert.deepEqual(modeEvents, ["browser"]);

    const tree = await pfs.fetchTree();
    assert.equal(tree.length, 1);
    const templates = await pfs.fetchTemplates();
    assert.equal(templates.length, 26);
    assert.equal(explicitFetchCalls, 0);
  });

  // 2. Auto-probe fallback when /api/catalog returns HTTP 404 HTML (GitHub Pages static hosting)
  let probeUrls = [];
  await withMockedFetch(async (url) => {
    probeUrls.push(String(url));
    return {
      ok: false,
      status: 404,
      headers: { get: k => (k.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) },
      text: async () => "<!doctype html><html><body>404 Not Found</body></html>",
      json: async () => { throw new SyntaxError("Unexpected token <"); }
    };
  }, async () => {
    const modeEvents = [];
    const pfs = new ProjectFS({
      onModeChange: m => modeEvents.push(m),
      browserFsOptions: { forceMemory: true, templateLoader: loadLocalTemplate }
    });
    const mode = await pfs.init();
    assert.equal(mode, "browser");
    assert.equal(pfs.isBrowserMode, true);
    assert.deepEqual(modeEvents, ["browser"]);
    assert.deepEqual(probeUrls, ["/api/catalog"]);

    const vfx = createVfxFile("curve", { name: "自动探测写入测试" });
    const w = await pfs.writeFile("auto/probe_test.vfx.json", vfx);
    assert.equal(w.ok, true);
    const r = await pfs.readFile("auto/probe_test.vfx.json");
    assert.equal(r.name, "自动探测写入测试");
  });

  // 3. Auto-probe detects server mode when /api/catalog returns HTTP 200 JSON { ok: true }
  await withMockedFetch(async (url) => {
    assert.equal(String(url), "/api/catalog");
    return {
      ok: true,
      status: 200,
      headers: { get: k => (k.toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => ({ ok: true, catalog: { hidden: ["body:demo"], customPalettes: [] } })
    };
  }, async () => {
    const modeEvents = [];
    const pfs = new ProjectFS({ onModeChange: m => modeEvents.push(m) });
    const mode = await pfs.init();
    assert.equal(mode, "server");
    assert.equal(pfs.isBrowserMode, false);
    assert.deepEqual(modeEvents, ["server"]);

    const catalog = await pfs.fetchCatalog();
    assert.deepEqual(catalog.hidden, ["body:demo"]);
  });

  // 4. Document <meta name="vfx-studio-mode" content="browser"> skips /api/catalog probe completely
  let metaFetchCalls = 0;
  const origDoc = globalThis.document;
  globalThis.document = {
    querySelector: sel => (sel === 'meta[name="vfx-studio-mode"]'
      ? { getAttribute: attr => (attr === "content" ? "browser" : null) }
      : null)
  };
  try {
    await withMockedFetch(async () => {
      metaFetchCalls++;
      throw new Error("Network probe must not run when static browser meta tag is present");
    }, async () => {
      const pfs = new ProjectFS({
        browserFsOptions: { forceMemory: true, templateLoader: loadLocalTemplate }
      });
      const mode = await pfs.init();
      assert.equal(mode, "browser");
      assert.equal(metaFetchCalls, 0);
    });
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
});

test("Browser AI Engine: config defaults/persistence, offline test, deterministic palette/vfx/sketch-body synthesis", async () => {
  // Ensure clean default config before assertions
  saveBrowserAiConfig({ provider: "offline", apiKey: "", anthropicApiKey: "" });
  try {
    const defCfg = getBrowserAiConfig();
    assert.equal(defCfg.browserMode, true);
    assert.equal(defCfg.provider, "offline");
    assert.equal(defCfg.hasApiKey, false);

    // Save & mask BYOK config, then switch back to offline
    const updatedCfg = saveBrowserAiConfig({
      provider: "openai",
      baseUrl: "https://openrouter.ai/api/v1/",
      apiKey: "sk-test-secret-99998888",
      model: "openai/gpt-4o-mini"
    });
    assert.equal(updatedCfg.provider, "openai");
    assert.equal(updatedCfg.baseUrl, "https://openrouter.ai/api/v1");
    assert.equal(updatedCfg.hasApiKey, true);
    assert.equal(updatedCfg.apiKey, "••••••••");
    assert.ok(!updatedCfg.apiKeyMasked.includes("secret"));

    // Reject non-http(s) endpoint URLs
    assert.throws(
      () => saveBrowserAiConfig({ baseUrl: "javascript:alert(1)" }),
      /http:\/\/ 或 https:\/\//
    );

    // Redact secret in mocked OpenAI failure response
    await withMockedFetch(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: "Invalid Bearer sk-test-secret-99998888" } })
    }), async () => {
      const failProbe = await testBrowserAiConnection({ provider: "openai" });
      assert.equal(failProbe.ok, false);
      assert.ok(!failProbe.error.includes("sk-test-secret-99998888"));
    });

    // Switch back to offline for deterministic synthesis tests
    saveBrowserAiConfig({ provider: "offline", apiKey: "", anthropicApiKey: "" });

    const offlineProbe = await testBrowserAiConnection({ provider: "offline" });
    assert.equal(offlineProbe.ok, true);
    assert.equal(offlineProbe.provider, "offline");

    const cliProbe = await testBrowserAiConnection({ provider: "cli" });
    assert.equal(cliProbe.ok, false);

    const bfs = makeMemoryBrowserFs();
    await bfs.init();

    // 1. Deterministic Rec.709 monotonic 7-color palette synthesis + callbacks
    const metas = [];
    const progresses = [];
    const palRes1 = await generateBrowserAsset("palette", "暗影雷电冰霜", {
      browserFs: bfs,
      onMeta: m => metas.push(m),
      onProgress: p => progresses.push(p)
    });
    const palRes2 = await generateBrowserAsset("palette", "暗影雷电冰霜", {
      browserFs: bfs
    });

    assert.equal(palRes1.ok, true);
    assert.equal(palRes1.kind, "palette");
    assert.equal(metas.length, 1);
    assert.equal(metas[0].provider, "offline");
    assert.ok(progresses.length >= 2);

    const colors1 = palRes1.data.colors;
    const colors2 = palRes2.data.colors;
    assert.equal(colors1.length, 7);
    assert.deepEqual(colors1, colors2, "Same prompt must produce deterministic palette colors");
    assert.equal(palRes1.data.id, palRes2.data.id);
    for (const c of colors1) {
      assert.match(c, /^#[0-9a-f]{6}$/);
    }
    for (let i = 1; i < colors1.length; i++) {
      assert.ok(
        rec709Luminance(colors1[i]) >= rec709Luminance(colors1[i - 1]) - 1e-6,
        `Rec.709 luminance must be monotonic at index ${i}: ${colors1.join(", ")}`
      );
    }

    // Palette persisted into BrowserProjectFS catalog
    const cat = await bfs.fetchCatalog();
    assert.ok(cat.customPalettes.some(p => p.id === palRes1.data.id));

    // 2. Full vfx-file/1 synthesis passes validateVfxFile
    const vfxRes = await generateBrowserAsset("vfx", "烈焰斩击", { browserFs: bfs });
    assert.equal(vfxRes.ok, true);
    assert.equal(vfxRes.file.format, "vfx-file/1");
    const reg = createRegistry(vfxRes.file.customPalettes || []);
    const vfxCheck = validateVfxFile(vfxRes.file, reg);
    assert.equal(vfxCheck.ok, true, `Generated VFX invalid: ${vfxCheck.errors.join("; ")}`);
    assert.equal(analyzePromptIntent("烈焰斩击").elementId, "fire");

    // 3. Multi-curve sketch-driven body synthesis returns valid custom_shape
    const sketchContext = {
      name: "星月弯弧",
      globalPrompt: "星光弯月斩",
      fps: 24,
      frameCount: 20,
      curves: [
        {
          index: 1,
          note: "主弯弧轨迹",
          pts: [{ x: 20, y: 90 }, { x: 64, y: 30 }, { x: 108, y: 88 }]
        }
      ]
    };
    const bodyRes = await generateBrowserAsset("body", "星月弯弧", {
      sketchContext,
      browserFs: bfs
    });
    assert.equal(bodyRes.ok, true);
    assert.equal(bodyRes.entry.kind, "custom_shape");
    assert.ok(bodyRes.shape && typeof bodyRes.shape.id === "string");
    assert.equal(bodyRes.shape.curves.length, 1);
    assert.ok(typeof bodyRes.shape.curves[0].brushId === "string");
    assert.equal(bodyRes.file.format, "vfx-file/1");
    const savedShapes = await bfs.fetchShapes();
    assert.ok(savedShapes.some(s => s.id === bodyRes.shape.id));

    // 4. Projectile & emitter declarative synthesis + AbortSignal handling
    const projRes = await generateBrowserAsset("projectile_cfg", "极速寒冰穿刺箭", { browserFs: bfs });
    assert.equal(projRes.ok, true);
    assert.equal(projRes.data.shape, "arrow");

    const emitRes = await generateBrowserAsset("emitter_cfg", "神圣护盾结界", { browserFs: bfs });
    assert.equal(emitRes.ok, true);
    assert.equal(emitRes.data.pattern, "shield");

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => generateBrowserAsset("vfx", "烈焰斩击", { browserFs: bfs, signal: ac.signal }),
      err => err?.cancelled === true
    );
  } finally {
    saveBrowserAiConfig({ provider: "offline", apiKey: "", anthropicApiKey: "" });
  }
});

// @section collect_static_imports | 递归扫描给定入口文件的静态 ESM 依赖图
function collectStaticModuleGraph(entryFile) {
  const visited = new Set();
  const queue = [path.resolve(entryFile)];
  const importRe = /(?:^|[\n;])\s*(?:import|export)\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;
  while (queue.length) {
    const file = queue.shift();
    if (visited.has(file) || !fs.existsSync(file)) continue;
    visited.add(file);
    const content = fs.readFileSync(file, "utf8");
    let m;
    importRe.lastIndex = 0;
    while ((m = importRe.exec(content)) !== null) {
      const spec = m[1];
      if (!spec.startsWith(".")) continue;
      let resolved = path.resolve(path.dirname(file), spec);
      if (!fs.existsSync(resolved) && fs.existsSync(`${resolved}.js`)) resolved += ".js";
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile() && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }
  return [...visited].map(f => path.relative(STUDIO_DIR, f).replace(/\\/g, "/"));
}

test("Lazy code-splitting: main.js, project-fs.js, and browser-fs.js avoid eager modal/export/AI/audio imports", async () => {
  const mainGraph = new Set(collectStaticModuleGraph(path.join(STUDIO_DIR, "app", "main.js")));
  const forbiddenInMain = [
    "app/curve-editor-modal.js",
    "app/palette-modal.js",
    "app/remix-modal.js",
    "app/sketch-shape-modal.js",
    "app/gen-popover.js",
    "app/ai-config-modal.js",
    "app/browser-ai.js",
    "sdk/audio/clip-audio.js",
    "sdk/export/index.js",
    "sdk/export/zip.js",
    "sdk/export/gif.js",
    "sdk/export/apng.js",
    "sdk/export/atlas.js",
    "sdk/core/wasm-noise.js",
    "sdk/mc3d/pack-builder.js"
  ];
  for (const mod of forbiddenInMain) {
    assert.equal(mainGraph.has(mod), false, `main.js must not statically import ${mod}`);
  }

  // ai-config-modal.js keeps formatAiButtonBadge export for backwards compatibility
  const offlineBadge = formatAiButtonBadge({ provider: "offline" });
  assert.equal(offlineBadge.ready, true);
  assert.equal(offlineBadge.text, "离线合成");

  // BrowserProjectFS lazy AI & ZIP delegates work seamlessly after splitting
  const bfs = makeMemoryBrowserFs();
  await bfs.init();
  const aiCfg = await bfs.fetchAiConfig();
  assert.equal(aiCfg.browserMode, true);
  assert.equal(aiCfg.provider, "offline");
  const probe = await bfs.testAiConnection({ provider: "offline" });
  assert.equal(probe.ok, true);
});

test("BakePool: lazy multi-worker fan-out, progressive preview, out-of-order merge, LRU cache, cancellation, and fallback", async () => {
  const reg = createRegistry();
  const sampleFile = loadLocalTemplate("attack_crescent.vfx.json") || createVfxFile("curve", { name: "BakePool 测试" });
  const compiled = compileFile(sampleFile, reg);
  const expected = renderClip(compiled, reg);
  const expectedAudio = bakeClipAudio(expected, compiled, reg);

  assert.equal(resolveDefaultWorkerCount(1), 2);
  assert.equal(resolveDefaultWorkerCount(4), 3);
  assert.equal(resolveDefaultWorkerCount(12), 4);
  assert.deepEqual(splitFrameChunks(10, 3), [[0, 1, 2, 3], [4, 5, 6], [7, 8, 9]]);

  // 1. Multi-worker parallel fan-out with out-of-order delivery + progressive frame preview
  const spawned = [];
  const postedMsgs = [];
  const pendingReplies = [];
  const pool = new BakePool({
    maxWorkers: 3,
    maxCacheEntries: 2,
    maxCacheBytes: 32 * 1024 * 1024,
    loadClipAudio: async () => ({ bakeClipAudio }),
    workerFactory(idx) {
      const w = {
        idx,
        terminated: false,
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          postedMsgs.push({ idx, msg });
          pendingReplies.push({ w, msg });
        },
        terminate() {
          this.terminated = true;
        }
      };
      spawned.push(w);
      return w;
    }
  });

  // Workers must NOT be spawned eagerly in constructor
  assert.equal(spawned.length, 0);

  const previews = [];
  let completed = null;
  const tStart = performance.now();
  const handle1 = pool.bake({
    nodeId: "__file_stage__",
    project: compiled,
    renderProject: compiled,
    registry: reg,
    bakeAudio: true,
    previewFrame: 3,
    onPreview: r => previews.push(r),
    onComplete: res => { completed = res; }
  });
  const firstFrameMs = performance.now() - tStart;

  assert.equal(handle1.fromCache, false);
  assert.equal(spawned.length, 3);
  assert.equal(previews.length, 1);
  assert.equal(previews[0].isPartial, true);
  assert.equal(previews[0].previewFrame, 3);
  assert.ok(previews[0].frames[3]?.front instanceof Uint8ClampedArray);
  assert.equal(previews[0].frames[0], null);
  assert.ok(firstFrameMs < 250, `Progressive preview should be fast, took ${firstFrameMs}ms`);
  assert.equal(pendingReplies.length, 3);

  // Deliver frame chunks in REVERSE (out-of-order) to verify exact frame & telemetry merge
  const frameTasks = pendingReplies.splice(0, 3).reverse();
  for (const { w, msg } of frameTasks) {
    assert.equal(msg.kind, "frames");
    const sub = renderClipFrames(msg.renderProject, reg, msg.frameIndices);
    w.onmessage({
      data: {
        ok: true,
        kind: "frames",
        jobId: msg.jobId,
        nodeId: msg.nodeId,
        chunkIndex: msg.chunkIndex,
        render: sub
      }
    });
  }

  // Full frames preview should fire immediately before audio finishes, and worker[0] receives audio job
  assert.equal(previews.length, 2);
  assert.ok(!previews[1].isPartial);
  assert.equal(completed, null);
  assert.equal(pendingReplies.length, 1);
  assert.equal(pendingReplies[0].msg.kind, "audio");
  assert.equal(pendingReplies[0].w.idx, 0);

  const audioTask = pendingReplies.pop();
  const baked = bakeClipAudio(audioTask.msg.renderMeta, audioTask.msg.project, reg);
  audioTask.w.onmessage({
    data: {
      ok: true,
      kind: "audio",
      jobId: audioTask.msg.jobId,
      nodeId: audioTask.msg.nodeId,
      baked
    }
  });

  assert.ok(completed, "Expected bake to complete after audio response");
  assert.equal(completed.fromCache, false);
  assert.equal(completed.render.frameCount, expected.frameCount);
  assert.equal(completed.render.frames.length, expected.frames.length);
  for (let f = 0; f < expected.frameCount; f++) {
    assert.deepEqual(completed.render.frames[f].front, expected.frames[f].front, `Frame ${f} front mismatch`);
    assert.deepEqual(completed.render.frames[f].back, expected.frames[f].back, `Frame ${f} back mismatch`);
  }
  assert.equal(completed.baked.wetL.length, expectedAudio.wetL.length);

  // 2. LRU Cache hit: <1ms, zero new worker messages, same render identity, buffers never detached
  const prevMsgCount = postedMsgs.length;
  let cachedRes = null;
  const hitStart = performance.now();
  const handle2 = pool.bake({
    nodeId: "__file_stage__",
    project: compiled,
    renderProject: compiled,
    registry: reg,
    bakeAudio: true,
    onComplete: res => { cachedRes = res; }
  });
  const hitMs = performance.now() - hitStart;

  assert.equal(handle2.fromCache, true);
  assert.equal(postedMsgs.length, prevMsgCount);
  assert.ok(cachedRes && cachedRes.fromCache === true);
  assert.equal(cachedRes.render, completed.render);
  assert.ok(cachedRes.render.frames[0].front.buffer.byteLength > 0);
  assert.ok(cachedRes.baked.wetL.buffer.byteLength > 0);
  assert.ok(hitMs < 20, `Cache hit should be instantaneous, took ${hitMs}ms`);
  assert.equal(pool.getCacheStats().hits, 1);

  // 3. Stale job cancellation: newer job supersedes older job on same nodeId
  const alt1 = structuredClone(compiled);
  alt1.layers[0].seed = (alt1.layers[0].seed || 101) + 7;
  const alt2 = structuredClone(compiled);
  alt2.layers[0].seed = (alt2.layers[0].seed || 101) + 19;

  let staleDone = false;
  let freshDone = null;
  pool.bake({
    nodeId: "node_cancel_test",
    project: alt1,
    renderProject: alt1,
    registry: reg,
    bakeAudio: false,
    maxShards: 1,
    onComplete: () => { staleDone = true; }
  });
  const staleTask = pendingReplies.pop();

  pool.bake({
    nodeId: "node_cancel_test",
    project: alt2,
    renderProject: alt2,
    registry: reg,
    bakeAudio: false,
    maxShards: 1,
    onComplete: res => { freshDone = res; }
  });
  const freshTask = pendingReplies.pop();

  // Deliver stale reply first — must be ignored!
  staleTask.w.onmessage({
    data: {
      ok: true,
      kind: "frames",
      jobId: staleTask.msg.jobId,
      nodeId: staleTask.msg.nodeId,
      chunkIndex: 0,
      render: renderClipFrames(alt1, reg, staleTask.msg.frameIndices)
    }
  });
  assert.equal(staleDone, false);

  // Deliver fresh reply — completes and respects LRU maxCacheEntries (evicts oldest once 3rd entry added)
  freshTask.w.onmessage({
    data: {
      ok: true,
      kind: "frames",
      jobId: freshTask.msg.jobId,
      nodeId: freshTask.msg.nodeId,
      chunkIndex: 0,
      render: renderClipFrames(alt2, reg, freshTask.msg.frameIndices)
    }
  });
  assert.ok(freshDone && freshDone.render.frameCount === alt2.clip.frameCount);

  // 4. Worker failure falls back cleanly to main-thread rendering + lazy audio
  const alt3 = structuredClone(compiled);
  alt3.layers[0].seed = (alt3.layers[0].seed || 101) + 31;
  const fallbackRes = await new Promise(resolve => {
    pool.bake({
      nodeId: "node_fallback_test",
      project: alt3,
      renderProject: alt3,
      registry: reg,
      bakeAudio: true,
      onComplete: resolve
    });
    const crashingTask = pendingReplies.pop();
    crashingTask.w.onerror(new Error("Simulated worker crash"));
  });
  assert.ok(fallbackRes.render.frameCount === alt3.clip.frameCount);
  assert.ok(fallbackRes.baked?.wetL?.length > 0);
  assert.equal(pool.getCacheStats().entries, 2, "LRU cache must enforce maxCacheEntries=2");

  // Verify deterministic key sensitivity to bakeAudio flag
  const kNoAudio = computeBakeCacheKey({ renderProject: compiled, bakeAudio: false }).key;
  const kWithAudio = computeBakeCacheKey({ renderProject: compiled, bakeAudio: true }).key;
  assert.notEqual(kNoAudio, kWithAudio);

  // Verify mergeChunkRenders handles empty safely
  const merged = mergeChunkRenders([], compiled);
  assert.equal(merged.frameCount, compiled.clip.frameCount);

  pool.destroy();
  assert.ok(spawned.every(w => w.terminated), "destroy() must terminate all workers");
});

test("GraphCanvas: pure layout port coords, 1:1 SVG translate bounds, and layout-change resync", async () => {
  const { GraphCanvas } = await import("./app/graph-canvas.js");
  const mockAttrs = () => {
    const attrs = new Map();
    return {
      style: {},
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: k => attrs.delete(k),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null)
    };
  };

  // Exercise _portWorldPos and _syncWiresSvgBounds directly without requiring full DOM
  const nodeEl = {
    offsetLeft: 100,
    offsetTop: 200,
    clientLeft: 1,
    clientTop: 1,
    scrollLeft: 0,
    scrollTop: 0
  };
  const rowEl = {
    offsetLeft: 11,
    offsetTop: 84,
    clientLeft: 0,
    clientTop: 0,
    scrollLeft: 0,
    scrollTop: 0,
    offsetParent: nodeEl
  };
  const dotEl = {
    offsetLeft: 199,
    offsetTop: 10,
    offsetWidth: 12,
    offsetHeight: 12,
    offsetParent: rowEl
  };
  nodeEl.querySelector = () => dotEl;

  const wiresSvg = mockAttrs();
  const wiresGroup = mockAttrs();
  const wireDraft = mockAttrs();
  const fakeCanvas = Object.create(GraphCanvas.prototype);
  fakeCanvas.nodeEls = new Map([["n1", nodeEl]]);
  fakeCanvas.store = { getNode: id => (id === "n1" ? { id: "n1", x: -320, y: -150 } : null) };
  fakeCanvas.cam = { x: 250, y: 120, scale: 0.5 };
  fakeCanvas.wiresSvg = wiresSvg;
  fakeCanvas.wiresGroup = wiresGroup;
  fakeCanvas.wireDraft = wireDraft;
  fakeCanvas._draftEndpoints = null;

  // Must stay identical across arbitrary cam.scale values (immune to scale/transform mismatch)
  const posAtHalf = fakeCanvas._portWorldPos("n1", "palette", "out");
  fakeCanvas.cam.scale = 1.75;
  const posAt175 = fakeCanvas._portWorldPos("n1", "palette", "out");
  assert.deepEqual(posAtHalf, { x: -320 + 199 + 11 + 1 + 6, y: -150 + 10 + 84 + 1 });
  assert.deepEqual(posAt175, posAtHalf, "World port position must be invariant to camera scale");

  // Dynamic 1:1 SVG bounds cover negative and >6000 coords without viewBox scaling
  fakeCanvas._syncWiresSvgBounds([{ x: -420, y: -260 }, { x: 6800, y: 4300 }]);
  assert.equal(wiresSvg.getAttribute("viewBox"), null, "Must avoid viewBox scaling mismatch");
  assert.equal(wiresSvg.style.left, "-680px");
  assert.equal(wiresSvg.style.top, "-520px");
  assert.equal(wiresSvg.getAttribute("width"), "7740");
  assert.equal(wiresSvg.getAttribute("height"), "5080");
  assert.equal(wiresGroup.getAttribute("transform"), "translate(680, 520)");
  assert.equal(wireDraft.getAttribute("transform"), "translate(680, 520)");

  // Empty wire list collapses SVG cleanly to 1x1 at origin
  fakeCanvas._syncWiresSvgBounds([]);
  assert.equal(wiresSvg.style.left, "0px");
  assert.equal(wiresSvg.style.top, "0px");
  assert.equal(wiresSvg.getAttribute("width"), "1");
  assert.equal(wiresSvg.getAttribute("height"), "1");
  assert.equal(wiresGroup.getAttribute("transform"), null);

  // Backward near-horizontal wire avoids straight-through node crossing
  const backPath = fakeCanvas._bezier({ x: 400, y: 120 }, { x: 100, y: 124 });
  assert.match(backPath, /^M 400 120 C /);
  assert.notEqual(backPath, "M 400 120 C 544 120, -44 124, 100 124");
});
