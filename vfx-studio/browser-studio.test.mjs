import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

test("BrowserProjectFS: metadata-first 2,600+ catalog, curated-26 parity, legacy dataId deep links, pagination, and 64-entry LRU", async () => {
  const loadedFromDisk = [];
  const bfs = makeMemoryBrowserFs({
    templateLoader: fileName => {
      loadedFromDisk.push(fileName);
      return loadLocalTemplate(fileName);
    }
  });
  await bfs.init();
  // First-boot seeding must ONLY load the 6 starter samples, never all 2,600 templates
  assert.equal(loadedFromDisk.length, DEFAULT_STARTER_SAMPLES.length);

  const stats = await bfs.fetchTemplateStats();
  const templates = await bfs.fetchTemplates();
  const reg = createRegistry();

  assert.equal(BUILTIN_TEMPLATE_FILES.length, 26);
  assert.ok(stats.total >= 2600, `Expected >= 2600 templates, got ${stats.total}`);
  assert.ok(stats.pixel >= 2200, `Expected >= 2200 2D templates, got ${stats.pixel}`);
  assert.ok(stats.mc3d >= 400, `Expected >= 400 MC 3D templates, got ${stats.mc3d}`);
  assert.equal(stats.curated, 26);
  assert.equal(templates.length, stats.total);

  // Default fetchTemplates() is metadata-first (no eager heavy .data payload)
  for (let i = 0; i < Math.min(50, templates.length); i++) {
    const tpl = templates[i];
    assert.ok(typeof tpl.id === "string" && tpl.id.length > 0);
    assert.ok(typeof tpl.dataId === "string" && tpl.dataId.length > 0);
    assert.ok(typeof tpl.name === "string" && tpl.name.length > 0);
    assert.ok(tpl.fileName.endsWith(".vfx.json"));
    assert.ok(tpl.pipeline === "pixel" || tpl.pipeline === "mc3d");
    assert.equal(tpl.data, undefined, "Metadata-first list must omit heavy inline .data");
  }

  // Curated 26 ordered first (22 pixel + 4 mc3d) and all pass lazy fetchTemplate + schema validation
  const curatedPage = await bfs.queryTemplates({ curatedOnly: true, limit: 50 });
  assert.equal(curatedPage.filtered, 26);
  assert.equal(curatedPage.templates.length, 26);
  let mc3dCount = 0;
  let pixelCount = 0;
  for (const meta of curatedPage.templates) {
    assert.equal(meta.curated, true);
    const full = await bfs.fetchTemplate(meta.id);
    assert.ok(full?.data && typeof full.data === "object");
    const check = validateVfxFile(full.data, reg);
    assert.equal(check.ok, true, `Curated template ${meta.id} failed validation: ${check.errors.join("; ")}`);
    if (meta.pipeline === "mc3d") mc3dCount++;
    else pixelCount++;
  }
  assert.equal(pixelCount, 22);
  assert.equal(mc3dCount, 4);

  // Legacy dataId deep-link aliases resolve cleanly via fetchTemplate()
  for (const [alias, expectedStem] of [
    ["tpl_attack_crescent", "attack_crescent"],
    ["tpl_attack_flame", "attack_flame_slash"],
    ["tpl_impact_thunder", "impact_thunder_spark"],
    ["tpl_move_dash", "movement_dash"],
    ["tpl_proj_fireball", "projectile_fireball"],
    ["mc3d_molten_slash", "mc3d_molten_slash"]
  ]) {
    const hit = await bfs.fetchTemplate(alias);
    assert.ok(hit?.data, `Expected legacy deep-link alias "${alias}" to resolve`);
    assert.equal(hit.id, expectedStem);
  }

  // Pagination & facet filtering work deterministically
  const mc3dPage = await bfs.queryTemplates({ pipeline: "mc3d", offset: 0, limit: 24 });
  assert.equal(mc3dPage.templates.length, 24);
  assert.ok(mc3dPage.filtered >= 400);
  assert.equal(mc3dPage.hasMore, true);
  assert.ok(mc3dPage.templates.every(t => t.pipeline === "mc3d"));

  // Procedural sample validation + 64-entry LRU cache cap verification
  const proceduralSample = templates.filter(t => !t.curated).slice(0, 72);
  assert.equal(proceduralSample.length, 72);
  for (let i = 0; i < proceduralSample.length; i++) {
    const full = await bfs.fetchTemplate(proceduralSample[i].id);
    assert.ok(full?.data && full.data.format === "vfx-file/1");
    if (i < 16) {
      const check = validateVfxFile(full.data, reg);
      assert.equal(check.ok, true, `Procedural template ${full.id} failed validation: ${check.errors.join("; ")}`);
    }
  }
  assert.ok(bfs._templateDataCache.size <= 64, `Expected LRU cache <= 64, got ${bfs._templateDataCache.size}`);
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
    assert.ok(templates.length >= 2600, `Expected >= 2600 templates in browser mode, got ${templates.length}`);
    const page = await pfs.queryTemplates({ pipeline: "pixel", offset: 0, limit: 24 });
    assert.equal(page.templates.length, 24);
    assert.equal(page.hasMore, true);
    const flame = await pfs.fetchTemplate("tpl_attack_flame");
    assert.equal(flame?.id, "attack_flame_slash");
    assert.equal(flame?.data?.format, "vfx-file/1");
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

    // 2. Full vfx-file/1 synthesis passes validateVfxFile (including thunder/void/venom schema mapping & 3D routing)
    const vfxRes = await generateBrowserAsset("vfx", "烈焰斩击", { browserFs: bfs });
    assert.equal(vfxRes.ok, true);
    assert.equal(vfxRes.file.format, "vfx-file/1");
    const reg = createRegistry(vfxRes.file.customPalettes || []);
    const vfxCheck = validateVfxFile(vfxRes.file, reg);
    assert.equal(vfxCheck.ok, true, `Generated VFX invalid: ${vfxCheck.errors.join("; ")}`);
    assert.equal(analyzePromptIntent("烈焰斩击").elementId, "fire");

    const mappedCases = [
      { prompt: "雷霆光束", expectedTag: "lightning", expectedPipeline: "pixel" },
      { prompt: "虚空黑洞爆发", expectedTag: "dark", expectedPipeline: "pixel" },
      { prompt: "剧毒毒雾持续", expectedTag: "poison", expectedPipeline: "pixel" },
      { prompt: "3D 雷霆激光光束", expectedTag: "lightning", expectedPipeline: "mc3d", expectedArchetype: "beam" },
      { prompt: "3D minecraft holy judgment pillar", expectedTag: "holy", expectedPipeline: "mc3d", expectedArchetype: "beam" }
    ];
    for (const tc of mappedCases) {
      const intent = analyzePromptIntent(tc.prompt);
      if (tc.expectedArchetype) {
        assert.equal(intent.archetype, tc.expectedArchetype, `Expected archetype=${tc.expectedArchetype} for "${tc.prompt}", got ${intent.archetype}`);
        assert.equal(intent.wants3d, true);
      }
      const res = await generateBrowserAsset("vfx", tc.prompt, { browserFs: bfs });
      assert.equal(res.ok, true);
      assert.equal(res.file.pipeline || "pixel", tc.expectedPipeline, `Pipeline mismatch for "${tc.prompt}"`);
      assert.ok(
        Array.isArray(res.file.elements) && res.file.elements.includes(tc.expectedTag),
        `Expected mapped element tag "${tc.expectedTag}" for "${tc.prompt}", got ${JSON.stringify(res.file.elements)}`
      );
      assert.equal(res.file.meta?.prompt, tc.prompt, `Prompt "${tc.prompt}" must not fall back to untouched baseFile`);
      const check = validateVfxFile(res.file, createRegistry(res.file.customPalettes || []));
      assert.equal(check.ok, true, `Generated VFX invalid for "${tc.prompt}": ${check.errors.join("; ")}`);
    }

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
    "app/template-browser-modal.js",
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

test("WebMCP bridge, SidebarController quick-menu cap & ProjectFS server mode: paginated templates (cap 50) and lazy single-template fetch", async () => {
  const { initStudioWebMcp } = await import("./app/webmcp-bridge.js");
  const { SidebarController } = await import("./app/file-tree.js");

  const bfs = makeMemoryBrowserFs();
  await bfs.init();
  const allTemplates = await bfs.fetchTemplates();
  assert.ok(allTemplates.length >= 2600);

  // 1. Studio WebMCP studio_list_files defaults to limit=50 and never dumps all 2,600 templates
  const studioMcp = initStudioWebMcp({
    env: {},
    exposeGlobal: false,
    fsClient: bfs,
    tabs: { activePath: null, activeTab: null },
    sidebar: { entries: await bfs.fetchTree(), templates: allTemplates.slice(0, 26) }
  });
  const studioListDefault = await studioMcp.executeTool("studio_list_files", {});
  assert.notEqual(studioListDefault.isError, true);
  assert.equal(studioListDefault.structuredContent.templateCount, 50);
  assert.ok(studioListDefault.structuredContent.templateTotal >= 2600);
  assert.equal(studioListDefault.structuredContent.templateHasMore, true);

  const studioListMc3d = await studioMcp.executeTool("studio_list_files", {
    pipeline: "mc3d",
    offset: 10,
    limit: 15
  });
  assert.notEqual(studioListMc3d.isError, true);
  assert.equal(studioListMc3d.structuredContent.templateCount, 15);
  assert.equal(studioListMc3d.structuredContent.templateOffset, 10);
  assert.ok(studioListMc3d.structuredContent.templates.every(t => t.pipeline === "mc3d"));

  const studioListFeatured = await studioMcp.executeTool("studio_list_files", { featuredOnly: true });
  assert.notEqual(studioListFeatured.isError, true);
  assert.equal(studioListFeatured.structuredContent.templateCount, 26);
  assert.equal(studioListFeatured.structuredContent.templateHasMore, false);
  studioMcp.dispose();

  // 2. SidebarController quick-featured helper caps context-menu items at <= 8 even with 2,600+ templates
  const fakeSidebar = Object.create(SidebarController.prototype);
  fakeSidebar.templates = allTemplates;
  fakeSidebar.templateTotal = allTemplates.length;
  const quick = fakeSidebar._getQuickFeaturedTemplates(8);
  assert.equal(quick.length, 8);
  assert.equal(quick[0].id, "attack_crescent");

  // 3. Site WebMCP bridge live pagination test (always tests live source, cross-platform Windows-safe)
  const siteBridgeSrc = fs.readFileSync(path.resolve(STUDIO_DIR, "..", "site", "webmcp-bridge.js"), "utf8");
  const webmcpIndexUrl = pathToFileURL(path.join(STUDIO_DIR, "sdk", "webmcp", "index.js")).href;
  const patchedSiteBridge = siteBridgeSrc.replace("./sdk/webmcp/index.js", webmcpIndexUrl);
  const { initSiteWebMcp } = await import(
    `data:text/javascript;base64,${Buffer.from(patchedSiteBridge, "utf8").toString("base64")}`
  );
  const siteMcp = initSiteWebMcp(
    { listTemplates: () => allTemplates },
    { env: {}, exposeGlobal: false }
  );
  const siteListDefault = await siteMcp.executeTool("site_list_templates", {});
  assert.notEqual(siteListDefault.isError, true);
  assert.equal(siteListDefault.structuredContent.count, 50);
  assert.ok(siteListDefault.structuredContent.total >= 2600);
  assert.equal(siteListDefault.structuredContent.hasMore, true);

  const siteListFeatured = await siteMcp.executeTool("site_list_templates", { featuredOnly: true });
  assert.notEqual(siteListFeatured.isError, true);
  assert.equal(siteListFeatured.structuredContent.count, 26);
  assert.equal(siteListFeatured.structuredContent.hasMore, false);

  const siteListCurated = await siteMcp.executeTool("site_list_templates", { curatedOnly: true });
  assert.notEqual(siteListCurated.isError, true);
  assert.equal(siteListCurated.structuredContent.count, 26);
  assert.equal(siteListCurated.structuredContent.hasMore, false);
  siteMcp.dispose();

  // 4. ProjectFS server mode routes queryTemplates + fetchTemplateStats (unpoisoned by curatedOnly boot) + fetchTemplate LRU
  const fetchedUrls = [];
  const sampleCrescent = loadLocalTemplate("attack_crescent.vfx.json");
  const fullCategories = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`cat_${i}`, 130]));
  await withMockedFetch(async url => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s === "/api/templates/stats") {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          ok: true,
          total: 2600,
          pixel: 2200,
          mc3d: 400,
          curated: 26,
          procedural: 2574,
          facets: { pipelines: { pixel: 2200, mc3d: 400 }, categories: fullCategories }
        })
      };
    }
    if (s.startsWith("/api/templates/item")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          ok: true,
          template: {
            id: "attack_crescent",
            dataId: "tpl_attack_crescent",
            fileName: "attack_crescent.vfx.json",
            name: sampleCrescent.name,
            pipeline: "pixel",
            data: sampleCrescent
          }
        })
      };
    }
    if (s.includes("curatedOnly=1")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          ok: true,
          total: 2600,
          filtered: 26,
          offset: 0,
          limit: 26,
          hasMore: false,
          facets: {
            pipelines: { pixel: 22, mc3d: 4 },
            categories: { attack: 5, aoe: 4, projectile: 4, impact: 3, status: 3, cast: 2, movement: 1, attack_melee: 3, buff_shield: 1 }
          },
          templates: [{ id: "attack_crescent", pipeline: "pixel", name: "月牙挥砍", curated: true }]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({
        ok: true,
        total: 2600,
        filtered: 400,
        offset: 0,
        limit: 24,
        hasMore: true,
        facets: { pipelines: { pixel: 2200, mc3d: 400 } },
        templates: [{ id: "mc3d_molten_slash", pipeline: "mc3d", name: "3D 炽焰斩击" }]
      })
    };
  }, async () => {
    const pfs = new ProjectFS({ mode: "server" });
    await pfs.init();
    // Boot query with curatedOnly=1 must NOT poison subsequent fetchTemplateStats()
    const curatedBoot = await pfs.queryTemplates({ curatedOnly: true, limit: 26 });
    assert.equal(curatedBoot.filtered, 26);
    const stats = await pfs.fetchTemplateStats();
    assert.equal(stats.total, 2600);
    assert.equal(stats.pixel, 2200);
    assert.equal(stats.mc3d, 400);
    assert.equal(Object.keys(stats.facets.categories).length, 20);
    assert.ok(fetchedUrls.includes("/api/templates/stats"));

    const page = await pfs.queryTemplates({ pipeline: "mc3d", limit: 24 });
    assert.equal(page.total, 2600);
    assert.equal(page.filtered, 400);
    assert.equal(page.hasMore, true);
    assert.ok(fetchedUrls.some(u => u.includes("/api/templates?pipeline=mc3d&limit=24")));

    const item1 = await pfs.fetchTemplate("tpl_attack_crescent");
    const item2 = await pfs.fetchTemplate("tpl_attack_crescent");
    assert.equal(item1?.id, "attack_crescent");
    assert.equal(item2?.id, "attack_crescent");
    // Second identical fetchTemplate hits client-side LRU (zero extra HTTP call)
    assert.equal(fetchedUrls.filter(u => u.startsWith("/api/templates/item")).length, 1);
  });

  // 5. TemplateBrowserModal resilience & main.js global shortcut guard
  const { TemplateBrowserModal } = await import("./app/template-browser-modal.js");
  const fakeModal = Object.create(TemplateBrowserModal.prototype);
  fakeModal.stats = null;
  fakeModal._facetsPopulated = false;
  fakeModal._populateFacetDropdowns();
  assert.equal(fakeModal._facetsPopulated, false, "Transient null stats must not lock _facetsPopulated");

  let stoppedLoop = 0;
  let hidEl = false;
  fakeModal._searchTimer = null;
  fakeModal._previewSeq = 3;
  fakeModal._activePreview = { id: "demo" };
  fakeModal._stopPreviewLoop = () => { stoppedLoop++; };
  fakeModal.el = { classList: { add: cls => { if (cls === "hidden") hidEl = true; } } };
  fakeModal.close();
  assert.equal(fakeModal._previewSeq, 4, "close() must bump _previewSeq to cancel in-flight previews");
  assert.equal(fakeModal._activePreview, null);
  assert.equal(stoppedLoop, 1);
  assert.equal(hidEl, true);

  // Reopening after close() with selectedMeta still visible must re-select & restart preview when _activePreview is null
  let reselected = null;
  const sampleMeta = { id: "attack_crescent", name: "月牙挥砍" };
  fakeModal.selectedMeta = sampleMeta;
  fakeModal._querySeq = 0;
  fakeModal.filters = { offset: 0, limit: 24 };
  fakeModal.fsClient = { queryTemplates: async () => ({ total: 1, filtered: 1, offset: 0, hasMore: false, templates: [sampleMeta] }) };
  fakeModal._renderGrid = () => {};
  fakeModal._selectCard = meta => { reselected = meta; };
  await fakeModal._runQuery();
  assert.equal(reselected, sampleMeta, "Reopening modal with _activePreview=null must re-trigger _selectCard for stillVisible template");

  const mainSrc = fs.readFileSync(path.join(STUDIO_DIR, "app", "main.js"), "utf8");
  assert.match(mainSrc, /_remixModal\?\.isOpen\s*\|\|\s*_templateModal\?\.isOpen/, "main.js global keydown guard must include _templateModal?.isOpen");
});

// @section make_fake_dom | 为 Node 侧边栏组件行为测试提供轻量级伪 DOM 环境
function makeFakeDom() {
  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    add(...cls) { for (const c of cls) if (c) this._set.add(c); this._sync(); }
    remove(...cls) { for (const c of cls) this._set.delete(c); this._sync(); }
    contains(c) { return this._set.has(c); }
    toggle(c, force) {
      const next = force === undefined ? !this._set.has(c) : Boolean(force);
      if (next) this._set.add(c);
      else this._set.delete(c);
      this._sync();
      return next;
    }
    _fromStr(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    _sync() { this._el._className = [...this._set].join(" "); }
  }

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || "div").toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this._className = "";
      this.classList = new FakeClassList(this);
      this._innerHTML = "";
      this._textContent = "";
      this.value = "";
      this.draggable = false;
      this.title = "";
      this.type = "";
    }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ""); this.classList._fromStr(this._className); }
    get textContent() {
      if (this.children.length > 0) return this.children.map(c => c.textContent).join("");
      return this._textContent;
    }
    set textContent(v) {
      this.children = [];
      this._innerHTML = "";
      this._textContent = String(v ?? "");
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(html) {
      this._innerHTML = String(html || "");
      this.children = [];
      this._textContent = "";
      if (!this._innerHTML.trim()) return;
      const tagRe = /<(button|span|div|i)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
      const parseAttrs = (el, attrStr) => {
        const attrRe = /([a-z0-9_-]+)(?:="([^"]*)")?/gi;
        let am;
        while ((am = attrRe.exec(attrStr)) !== null) {
          const k = am[1];
          const v = am[2] ?? "";
          el.attributes.set(k, v);
          if (k === "class") el.className = v;
          else if (k.startsWith("data-")) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            el.dataset[camel] = v;
          }
        }
      };
      const parseInto = (parent, markup) => {
        let m;
        const re = new RegExp(tagRe.source, "gi");
        while ((m = re.exec(markup)) !== null) {
          const child = new FakeElement(m[1]);
          parseAttrs(child, m[2]);
          const body = m[3];
          if (/<(?:button|span|div|i)\b/i.test(body)) {
            parseInto(child, body);
          } else {
            let text = "";
            let inTag = false;
            for (let i = 0; i < body.length; i++) {
              const ch = body[i];
              if (ch === "<") inTag = true;
              else if (ch === ">") inTag = false;
              else if (!inTag) text += ch;
            }
            child._textContent = text;
          }
          parent.appendChild(child);
        }
      };
      parseInto(this, this._innerHTML);
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    dispatch(ev, extra = {}) {
      const event = {
        target: this,
        currentTarget: this,
        stopPropagation() {},
        preventDefault() {},
        dataTransfer: { _data: {}, setData(k, v) { this._data[k] = v; }, getData(k) { return this._data[k] || ""; } },
        ...extra
      };
      for (const fn of this.listeners.get(ev) || []) fn(event);
      return event;
    }
    click() { return this.dispatch("click"); }
    contains(node) {
      if (node === this) return true;
      return this.children.some(c => c.contains(node));
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 24, width: 100, height: 24 }; }
    _matches(sel) {
      const s = sel.trim();
      if (s.startsWith(".")) return this.classList.contains(s.slice(1));
      const attrVal = s.match(/^\[([a-z0-9_-]+)="([^"]*)"\]$/i);
      if (attrVal) return this.attributes.get(attrVal[1]) === attrVal[2] || this._datasetMatch(attrVal[1], attrVal[2]);
      const attrOnly = s.match(/^\[([a-z0-9_-]+)\]$/i);
      if (attrOnly) return this.attributes.has(attrOnly[1]) || this._datasetHas(attrOnly[1]);
      return this.tagName.toLowerCase() === s.toLowerCase();
    }
    _datasetKey(attr) {
      return attr.startsWith("data-") ? attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : null;
    }
    _datasetHas(attr) {
      const k = this._datasetKey(attr);
      return Boolean(k && Object.prototype.hasOwnProperty.call(this.dataset, k));
    }
    _datasetMatch(attr, val) {
      const k = this._datasetKey(attr);
      return Boolean(k && String(this.dataset[k]) === val);
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (c._matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  return {
    createElement: tag => new FakeElement(tag)
  };
}

test("SidebarController: 8,200-node O(1) paginated catalog, search debounce, family filter, load more, curated toggle & mock fallback", async () => {
  const { SidebarController } = await import("./app/file-tree.js");
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const fakeDoc = makeFakeDom();
  globalThis.document = fakeDoc;
  globalThis.window = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };

  try {
    const reg = createRegistry();
    const spawned = [];
    const treeEl = fakeDoc.createElement("div");
    const searchEl = fakeDoc.createElement("input");
    const libSearchEl = fakeDoc.createElement("input");
    const libListEl = fakeDoc.createElement("div");
    const ctxMenuEl = fakeDoc.createElement("div");
    ctxMenuEl.classList.add("hidden");

    const sidebar = new SidebarController({
      treeEl,
      searchEl,
      libSearchEl,
      libListEl,
      ctxMenuEl,
      registry: reg,
      callbacks: {
        onSpawnAsset: (kind, assetId) => spawned.push({ kind, assetId }),
        onOpenFile() {},
        onMoveEntry() {}
      }
    });
    sidebar.renderLibrary();

    const allScopeBtn = libListEl.querySelector('[data-lib-scope="all"]');
    const curatedScopeBtn = libListEl.querySelector('[data-lib-scope="curated"]');
    const summaryBadge = libListEl.querySelector("[data-lib-summary]");
    assert.ok(allScopeBtn && allScopeBtn.textContent.includes("8,200"), `Expected 8,200 on All button, got ${allScopeBtn?.textContent}`);
    assert.ok(curatedScopeBtn && curatedScopeBtn.textContent.includes("82"), `Expected 82 on Curated button, got ${curatedScopeBtn?.textContent}`);
    assert.equal(summaryBadge?.textContent, "8,200 节点");
    assert.equal(libListEl.querySelectorAll(".nd-row").length, 0, "Collapsed groups should render 0 rows");

    const countByGroup = () => Object.fromEntries(
      libListEl.querySelectorAll(".nd-group").map(g => [g.dataset.groupId, g.querySelector(".nd-count")?.textContent])
    );
    assert.deepEqual(countByGroup(), {
      shapes: "1,411",
      textures: "900",
      traits: "1,300",
      elements: "1,100",
      palettes: "2,300",
      mc_shaders: "600",
      mc_postfx: "600"
    });

    const palGroup = libListEl.querySelector('[data-group-id="palettes"]');
    palGroup.querySelector(".nd-head").click();
    const palRows1 = libListEl.querySelectorAll(".nd-row");
    assert.equal(palRows1.length, 30, `Expected 30 paginated palette rows, got ${palRows1.length}`);
    assert.ok(palRows1.length <= 35);
    assert.ok(palRows1[0].innerHTML.includes("nd-swatch"), "Palette rows must render 7-step color swatches");
    const loadMoreBtn1 = libListEl.querySelector('[data-load-more="palettes"]');
    assert.ok(loadMoreBtn1 && loadMoreBtn1.textContent.includes("30 / 2,300"), `Unexpected load-more label: ${loadMoreBtn1?.textContent}`);

    loadMoreBtn1.click();
    const palRows2 = libListEl.querySelectorAll(".nd-row");
    assert.equal(palRows2.length, 60);
    assert.ok(libListEl.querySelector('[data-load-more="palettes"]')?.textContent.includes("60 / 2,300"));

    const fireChip = libListEl.querySelector('[data-family="elem_fire"]');
    assert.ok(fireChip, "Expected elem_fire family chip in palettes strip");
    fireChip.click();
    assert.equal(countByGroup().palettes, "100");
    const fireRows = libListEl.querySelectorAll(".nd-row");
    assert.equal(fireRows.length, 30);
    assert.ok(
      fireRows.every(r => r.dataset.assetId === "elem_fire" || r.dataset.assetId.startsWith("elem_fire_")),
      "All visible rows must belong to elem_fire family"
    );
    assert.ok(libListEl.querySelectorAll(".nd-fam-chip").length > 2, "Sibling family chips must remain visible after selection");

    const variantRow = fireRows.find(r => r.dataset.assetId !== "elem_fire");
    assert.ok(variantRow);
    variantRow.querySelector(".nd-add").click();
    assert.deepEqual(spawned[0], { kind: "palette", assetId: variantRow.dataset.assetId });

    libListEl.querySelector('[data-lib-scope="curated"]').click();
    assert.equal(countByGroup().palettes, "23");
    assert.equal(countByGroup().shapes, "25");
    assert.equal(libListEl.querySelectorAll(".nd-row").length, 23);
    assert.equal(libListEl.querySelector(".nd-family-strip"), null, "Family strip should be hidden in curated-only mode");

    libListEl.querySelector('[data-lib-scope="all"]').click();
    libSearchEl.value = "dimensional_slash";
    libSearchEl.dispatch("input");
    assert.equal(sidebar.libQuery, "");
    await new Promise(r => setTimeout(r, 160));
    assert.equal(sidebar.libQuery, "dimensional_slash");
    assert.equal(countByGroup().shapes, "100");
    assert.equal(libListEl.querySelectorAll(".nd-row").length, 30);
    assert.equal(libListEl.querySelector("[data-lib-summary]")?.textContent, "匹配 100");

    const mockReg = {
      list: type => (type === "palette"
        ? [{ id: "mock_pal", name: "测试色板", colors: ["#111111", "#222222", "#333333", "#555555", "#888888", "#cccccc", "#ffffff"] }]
        : [])
    };
    const mockListEl = fakeDoc.createElement("div");
    const mockSidebar = new SidebarController({
      treeEl: fakeDoc.createElement("div"),
      searchEl: fakeDoc.createElement("input"),
      libSearchEl: fakeDoc.createElement("input"),
      libListEl: mockListEl,
      ctxMenuEl,
      registry: mockReg,
      callbacks: { onSpawnAsset() {}, onOpenFile() {}, onMoveEntry() {} }
    });
    mockSidebar.expandedGroups.add("palettes");
    mockSidebar.renderLibrary();
    assert.equal(mockListEl.querySelectorAll(".nd-row").length, 1);
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

test("SidebarController regressions: search clears stale family, curated override count, 自定义/火粒子 search, hidden family chips", async () => {
  const { SidebarController } = await import("./app/file-tree.js");
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const fakeDoc = makeFakeDom();
  globalThis.document = fakeDoc;
  globalThis.window = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };

  try {
    const customPalettes = [
      {
        id: "azure",
        name: "苍蓝覆写",
        colors: ["#081020", "#122444", "#204074", "#3868aa", "#6298dc", "#a4ccf8", "#f0f9ff"]
      },
      {
        id: "solo_custom_pal",
        name: "独享霓虹",
        colors: ["#100818", "#28143c", "#4c2470", "#7c3eb0", "#b268e4", "#dca8ff", "#ffffff"]
      }
    ];
    const reg = createRegistry(customPalettes);
    const libSearchEl = fakeDoc.createElement("input");
    const libListEl = fakeDoc.createElement("div");
    const ctxMenuEl = fakeDoc.createElement("div");
    ctxMenuEl.classList.add("hidden");

    const sidebar = new SidebarController({
      treeEl: fakeDoc.createElement("div"),
      searchEl: fakeDoc.createElement("input"),
      libSearchEl,
      libListEl,
      ctxMenuEl,
      registry: reg,
      callbacks: { onSpawnAsset() {}, onOpenFile() {}, onMoveEntry() {} }
    });

    // 1. Stale groupFamilies must not trap global search for static shapes (orb / 激光 / shield)
    sidebar.expandedGroups.add("shapes");
    sidebar.groupFamilies.shapes = "hit_burst";
    sidebar.renderLibrary();
    for (const term of ["orb", "激光", "shield"]) {
      sidebar.groupFamilies.shapes = "hit_burst";
      libSearchEl.value = term;
      libSearchEl.dispatch("input");
      await new Promise(r => setTimeout(r, 150));
      assert.equal(sidebar.groupFamilies.shapes, undefined, `Search "${term}" must reset groupFamilies`);
      const ids = libListEl.querySelectorAll(".nd-row").map(r => r.dataset.assetId);
      assert.ok(ids.length > 0, `Search "${term}" must find matching static shape`);
    }
    // Even if libQuery is set directly with stale groupFamilies still populated, _queryGroup ignores family during search
    sidebar.groupFamilies.shapes = "hit_burst";
    sidebar.libQuery = "orb";
    sidebar.renderLibrary();
    assert.ok(libListEl.querySelectorAll(".nd-row").some(r => r.dataset.assetId === "orb"));
    sidebar.libQuery = "";
    sidebar.groupFamilies = Object.create(null);

    // 2. Curated mode excludes non-curated custom/parametric overlays while keeping curated overrides once
    sidebar.expandedGroups.clear();
    sidebar.expandedGroups.add("palettes");
    sidebar.libCuratedOnly = true;
    sidebar.renderLibrary();
    const palGroupCurated = libListEl.querySelector('[data-group-id="palettes"]');
    const palRowsCurated = libListEl.querySelectorAll(".nd-row");
    // 23 curated (azure overridden in-place); non-curated solo_custom_pal must NOT leak into 精选 mode
    assert.equal(palGroupCurated?.querySelector(".nd-count")?.textContent, "23");
    assert.equal(palRowsCurated.length, 23);
    assert.ok(palRowsCurated.some(r => r.dataset.assetId === "azure"));
    assert.ok(!palRowsCurated.some(r => r.dataset.assetId === "solo_custom_pal"));
    assert.equal(libListEl.querySelector('[data-load-more="palettes"]'), null, "Curated palettes must not show stuck 加载更多");

    // 3. Searching "自定义" and "火粒子" returns accurate counts and matching rows
    sidebar.libCuratedOnly = false;
    sidebar.libQuery = "自定义";
    sidebar.renderLibrary();
    const customPalGroup = libListEl.querySelector('[data-group-id="palettes"]');
    const customPalRows = customPalGroup?.querySelectorAll(".nd-row") || [];
    assert.equal(customPalRows.length, 2, "Searching 自定义 should show both custom palettes");
    assert.equal(customPalGroup?.querySelector(".nd-count")?.textContent, "2");
    assert.ok(customPalRows.some(r => r.dataset.assetId === "solo_custom_pal"));

    sidebar.libQuery = "火粒子";
    sidebar.renderLibrary();
    const fireElGroup = libListEl.querySelector('[data-group-id="elements"]');
    assert.ok(fireElGroup, "Searching 火粒子 must display elements group");
    const fireElRows = fireElGroup.querySelectorAll(".nd-row");
    assert.ok(fireElRows.some(r => r.dataset.assetId === "fire"), "Searching 火粒子 must find curated fire element");
    const expectedFireTotal = reg.query("element", { q: "火" }).total;
    assert.ok(expectedFireTotal >= 100);
    assert.equal(fireElGroup.querySelector(".nd-count")?.textContent, String(expectedFireTotal));

    // 4. Hidden nodes subtract from family chip counts and remove 0-count chips
    sidebar.libQuery = "";
    sidebar.expandedGroups.clear();
    sidebar.expandedGroups.add("palettes");
    sidebar.hiddenNodes = new Set(["palette:elem_fire", "palette:elem_fire_razor_fine", "palette:solo_custom_pal"]);
    sidebar.renderLibrary();
    const fireChip = libListEl.querySelector('[data-family="elem_fire"]');
    assert.ok(fireChip && fireChip.textContent.includes("(98)"), `Expected elem_fire (98) after hiding 2 nodes, got ${fireChip?.textContent}`);
    assert.equal(libListEl.querySelector('[data-family="custom"]'), null, "0-count custom family chip must be removed");
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

test("SidebarController round-2 regressions: search family chips, hidden active family fallback, overlay search parity, and curated-only isolation", async () => {
  const { SidebarController } = await import("./app/file-tree.js");
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const fakeDoc = makeFakeDom();
  globalThis.document = fakeDoc;
  globalThis.window = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };

  try {
    const customPalettes = [
      {
        id: "azure",
        name: "苍蓝覆写",
        colors: ["#081020", "#122444", "#204074", "#3868aa", "#6298dc", "#a4ccf8", "#f0f9ff"]
      },
      {
        id: "azure_razor_fine",
        name: "苍蓝变体覆写",
        colors: ["#091122", "#142648", "#244478", "#3c6cb0", "#669ce0", "#a8d0fa", "#f2faff"]
      },
      {
        id: "solo_custom_pal",
        name: "独享霓虹",
        colors: ["#100818", "#28143c", "#4c2470", "#7c3eb0", "#b268e4", "#dca8ff", "#ffffff"]
      }
    ];
    const extraAssets = [
      {
        id: "fire",
        type: "element",
        name: "炎火覆写",
        audioKit: "fire",
        motion: { rise: 1, jitter: 0.4, breakup: 0.3, hollowCore: false },
        palette: ["#100808", "#301008", "#682010", "#a83818", "#e06820", "#f8b448", "#fff6d8"],
        decorate() {}
      },
      {
        id: "ai_spark_el",
        type: "element",
        name: "星火",
        tags: ["火"],
        audioKit: "fire",
        motion: { rise: 0.8, jitter: 0.5, breakup: 0.4, hollowCore: false },
        palette: ["#100808", "#301008", "#682010", "#a83818", "#e06820", "#f8b448", "#fff6d8"],
        decorate() {}
      }
    ];
    const reg = createRegistry(customPalettes, extraAssets);
    const libSearchEl = fakeDoc.createElement("input");
    const libListEl = fakeDoc.createElement("div");
    const ctxMenuEl = fakeDoc.createElement("div");
    ctxMenuEl.classList.add("hidden");

    const sidebar = new SidebarController({
      treeEl: fakeDoc.createElement("div"),
      searchEl: fakeDoc.createElement("input"),
      libSearchEl,
      libListEl,
      ctxMenuEl,
      registry: reg,
      callbacks: { onSpawnAsset() {}, onOpenFile() {}, onMoveEntry() {} }
    });

    // 1. Clicking a visible family chip during search actively filters search results
    libSearchEl.value = "razor";
    libSearchEl.dispatch("input");
    await new Promise(r => setTimeout(r, 150));
    const palSearchGrp = libListEl.querySelector('[data-group-id="palettes"]');
    assert.ok(palSearchGrp, "Expected palettes group in razor search");
    const beforeCount = Number(palSearchGrp.querySelector(".nd-count")?.textContent.replace(/,/g, ""));
    const fireSearchChip = palSearchGrp.querySelector('[data-family="elem_fire"]');
    assert.ok(fireSearchChip, "Expected elem_fire family chip during razor search");
    fireSearchChip.click();
    const palFilteredGrp = libListEl.querySelector('[data-group-id="palettes"]');
    const afterCount = Number(palFilteredGrp.querySelector(".nd-count")?.textContent.replace(/,/g, ""));
    const filteredRows = palFilteredGrp.querySelectorAll(".nd-row");
    assert.ok(afterCount > 0 && afterCount < beforeCount, `Expected family chip click to narrow search (${afterCount} < ${beforeCount})`);
    assert.equal(filteredRows.length, afterCount);
    assert.ok(filteredRows.every(r => r.dataset.assetId.startsWith("elem_fire_")), "All rows must belong to clicked elem_fire family");
    // Typing a fresh search clears the search-time family chip
    libSearchEl.value = "orb";
    libSearchEl.dispatch("input");
    await new Promise(r => setTimeout(r, 150));
    assert.equal(sidebar.groupFamilies.palettes, undefined);
    assert.ok(libListEl.querySelectorAll(".nd-row").some(r => r.dataset.assetId === "orb"));

    // 2. Hiding all nodes of active family falls back to unfiltered group (both expanded & collapsed)
    const getGroup = id => libListEl.querySelector(`[data-group-id="${id}"]`);
    sidebar.libQuery = "";
    sidebar.expandedGroups.clear();
    sidebar.expandedGroups.add("palettes");
    sidebar.groupFamilies.palettes = "custom";
    sidebar.renderLibrary();
    assert.equal(getGroup("palettes")?.querySelector(".nd-count")?.textContent, "1");
    sidebar.hiddenNodes = new Set(["palette:solo_custom_pal"]);
    sidebar.renderLibrary();
    assert.equal(sidebar.groupFamilies.palettes, undefined, "Empty active family must auto-clear");
    assert.equal(getGroup("palettes")?.querySelector(".nd-count")?.textContent, "2,300");
    assert.equal(getGroup("palettes")?.querySelectorAll(".nd-row").length, 30);
    // Also when collapsed (needItems: false)
    sidebar.expandedGroups.clear();
    sidebar.groupFamilies.palettes = "custom";
    sidebar.renderLibrary();
    assert.equal(sidebar.groupFamilies.palettes, undefined, "Empty active family must auto-clear even when collapsed");
    assert.equal(getGroup("palettes")?.querySelector(".nd-count")?.textContent, "2,300");

    // 3. Unified overlay search: "自定义", "火粒子", and "curated" match overlays & family chip counts
    sidebar.hiddenNodes = new Set();
    sidebar.libCuratedOnly = false;

    sidebar.libQuery = "自定义";
    sidebar.renderLibrary();
    const customGrp = getGroup("palettes");
    const customRows = customGrp?.querySelectorAll(".nd-row") || [];
    assert.equal(customGrp?.querySelector(".nd-count")?.textContent, "3");
    assert.equal(customRows.length, 3);
    const customChipCounts = customGrp.querySelectorAll(".nd-fam-chip")
      .filter(c => c.dataset.family)
      .map(c => Number((c.textContent.match(/\((\d+)\)/) || [])[1] || 0));
    assert.equal(customChipCounts.reduce((a, b) => a + b, 0), 3, "Family chip counts must equal visible custom items");

    sidebar.libQuery = "火粒子";
    sidebar.renderLibrary();
    const fireElGrp = getGroup("elements");
    const fireElRows = fireElGrp?.querySelectorAll(".nd-row") || [];
    assert.ok(fireElRows.some(r => r.dataset.assetId === "fire"), "Overridden curated fire element must appear in 火粒子 search");
    assert.ok(fireElRows.some(r => r.dataset.assetId === "ai_spark_el"), "AI element must appear in 火粒子 search");
    const fireElTotal = Number(fireElGrp?.querySelector(".nd-count")?.textContent.replace(/,/g, ""));
    const fireElChipSum = fireElGrp.querySelectorAll(".nd-fam-chip")
      .filter(c => c.dataset.family)
      .map(c => Number((c.textContent.match(/\((\d+)\)/) || [])[1] || 0))
      .reduce((a, b) => a + b, 0);
    assert.equal(fireElChipSum, fireElTotal, "Elements family chip counts must sum to total for 火粒子");

    sidebar.libQuery = "curated";
    sidebar.renderLibrary();
    const curatedSearchGrp = getGroup("palettes");
    const curatedSearchRows = curatedSearchGrp?.querySelectorAll(".nd-row") || [];
    assert.equal(curatedSearchGrp?.querySelector(".nd-count")?.textContent, "23");
    assert.equal(curatedSearchRows.length, 23);
    assert.ok(curatedSearchRows.some(r => r.dataset.assetId === "azure"), "Curated override azure must not be dropped from curated search");
    assert.ok(!curatedSearchRows.some(r => r.dataset.assetId === "solo_custom_pal"));
    assert.ok(!curatedSearchRows.some(r => r.dataset.assetId === "azure_razor_fine"));

    // 4. libCuratedOnly excludes non-curated custom, parametric override, and AI assets (expanded & collapsed)
    sidebar.libQuery = "";
    sidebar.libCuratedOnly = true;
    sidebar.expandedGroups.clear();
    sidebar.renderLibrary();
    assert.equal(getGroup("palettes")?.querySelector(".nd-count")?.textContent, "23");
    assert.equal(getGroup("elements")?.querySelector(".nd-count")?.textContent, "11");
    sidebar.expandedGroups.add("palettes");
    sidebar.expandedGroups.add("elements");
    sidebar.renderLibrary();
    const curPalRows = getGroup("palettes")?.querySelectorAll(".nd-row") || [];
    const curElRows = getGroup("elements")?.querySelectorAll(".nd-row") || [];
    assert.equal(curPalRows.length, 23);
    assert.ok(curPalRows.some(r => r.dataset.assetId === "azure"));
    assert.ok(!curPalRows.some(r => r.dataset.assetId === "azure_razor_fine"));
    assert.ok(!curPalRows.some(r => r.dataset.assetId === "solo_custom_pal"));
    assert.equal(curElRows.length, 11);
    assert.ok(curElRows.some(r => r.dataset.assetId === "fire"));
    assert.ok(!curElRows.some(r => r.dataset.assetId === "ai_spark_el"));
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

test("Browser AI Engine: BYOK prompt stays compact (curated-only candidates, never dumps 8,200 nodes)", async () => {
  const bfs = makeMemoryBrowserFs();
  await bfs.init();
  saveBrowserAiConfig({
    provider: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-test-compact-prompt-123456",
    model: "openai/gpt-4o-mini"
  });
  let capturedBody = null;
  try {
    await withMockedFetch(async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: "openai/gpt-4o-mini",
          choices: [{
            message: {
              content: JSON.stringify({
                name: "炽炎月牙斩",
                summary: "火焰斩击方案",
                templateId: "attack_flame_slash",
                elementId: "fire",
                traitIds: ["afterimage"],
                paletteId: "elem_fire"
              })
            }
          }]
        })
      };
    }, async () => {
      const res = await generateBrowserAsset("vfx", "烈焰斩击", { browserFs: bfs });
      assert.equal(res.ok, true);
      assert.equal(res.file.format, "vfx-file/1");
    });

    assert.ok(capturedBody && Array.isArray(capturedBody.messages));
    const systemMsg = capturedBody.messages.find(m => m.role === "system")?.content || "";
    assert.ok(systemMsg.length > 100 && systemMsg.length < 2500, `Expected compact BYOK system prompt (<2500 chars), got ${systemMsg.length}`);
    assert.ok(systemMsg.includes("elem_fire"), "BYOK prompt must include curated palette IDs");
    assert.ok(systemMsg.includes("afterimage"), "BYOK prompt must include curated trait IDs");
    assert.ok(!systemMsg.includes("elem_fire_razor_fine"), "BYOK prompt must not dump parametric variant IDs");
    assert.ok(!systemMsg.includes("fire_razor_fine"), "BYOK prompt must not dump 1,100 parametric elements");
    assert.ok(!systemMsg.includes("afterimage_razor_fine"), "BYOK prompt must not dump 1,300 parametric traits");
  } finally {
    saveBrowserAiConfig({ provider: "offline", apiKey: "", anthropicApiKey: "" });
  }
});

test("Canvas 100x engine: SpatialGrid, Bezier hit-test, O(1) GraphStore index, virtualization, differential DOM, LOD & alphaBlend", async () => {
  const { SpatialGrid, computeWireGeometry, hitTestCubicBezier, estimatePortOffset } = await import("./app/canvas-spatial.js");
  const { GraphStore, buildGraphLookup, compileStandaloneCurveNode } = await import("./app/graph-state.js");
  const { GraphCanvas, alphaBlend } = await import("./app/graph-canvas.js");

  // 1. SpatialGrid insert, update, remove, queryRect, queryPoint & exactness
  const grid = new SpatialGrid(256);
  for (let i = 0; i < 400; i++) {
    const x = (i % 20) * 300;
    const y = Math.floor(i / 20) * 300;
    grid.insert(`n${i}`, x, y, x + 220, y + 160);
  }
  assert.equal(grid.size, 400);
  const q1 = grid.queryRect(0, 0, 500, 500);
  assert.deepEqual(q1.sort(), ["n0", "n1", "n20", "n21"]);
  // Move n0 far away and confirm old cell no longer returns it
  grid.insert("n0", 9000, 9000, 9220, 9160);
  assert.equal(grid.queryRect(0, 0, 250, 250).length, 0);
  assert.deepEqual(grid.queryPoint(9100, 9080, 2), ["n0"]);
  grid.remove("n0");
  assert.equal(grid.size, 399);
  assert.equal(grid.queryPoint(9100, 9080, 2).length, 0);

  // 2. Wire Bezier geometry & point hit-test (forward & backward near-horizontal loop)
  const gFwd = computeWireGeometry(100, 100, 400, 100);
  assert.ok(hitTestCubicBezier(250, 100, gFwd, 8) < 1, "Midpoint on horizontal wire must hit");
  assert.equal(hitTestCubicBezier(250, 200, gFwd, 8), Infinity, "Distant point must miss via AABB");
  const gBack = computeWireGeometry(400, 120, 100, 124);
  assert.ok(gBack.minY < 120, "Backward near-horizontal wire must arc away from center line");
  assert.equal(estimatePortOffset({ type: "palette" }, "nonexistent", "in"), null);
  assert.ok(estimatePortOffset({ type: "palette" }, "palette", "out")?.dx > 200);

  // 3. GraphStore O(1) index stays exact across spawn, connect, removeWire, removeNodes, undo/redo, external mutations
  const file = createVfxFile("curve", { name: "索引一致性测试" });
  const store = new GraphStore(file);
  const reg = createRegistry();
  const initialCount = store.nodes.length;
  const pal = store.spawnNode("palette", "azure", 40, 60, reg);
  const rib = store.spawnNode("ribbon", "crescent_blade", 420, 60, reg);
  assert.equal(store.getNode(pal.id), pal);
  assert.equal(store.getNode(rib.id), rib);
  assert.equal(store.connect(pal.id, "palette", rib.id), true);
  assert.equal(store.getIncomingWires(rib.id).length, 1);
  assert.equal(store.getOutgoingWires(pal.id).length, 1);
  assert.equal(store.hasOutgoingWire(pal.id), true);
  const wId = store.getIncomingWires(rib.id)[0].id;
  store.removeWire(wId);
  assert.equal(store.getIncomingWires(rib.id).length, 0);
  assert.equal(store.hasOutgoingWire(pal.id), false);
  store.undo();
  assert.equal(store.getIncomingWires(rib.id).length, 1, "Undo must resync wire adjacency index");
  store.removeNodes([pal.id]);
  assert.equal(store.getNode(pal.id), null);
  assert.equal(store.getIncomingWires(rib.id).length, 0);
  store.undo();
  assert.ok(store.getNode(pal.id), "Undo removeNodes must restore node index");
  assert.equal(store.nodes.length, initialCount + 2);

  // Shared lookup compile matches standalone compile bit-for-bit
  const lookup = buildGraphLookup(store.graph);
  assert.deepEqual(
    compileStandaloneCurveNode(store.graph, rib, lookup),
    compileStandaloneCurveNode(store.graph, rib)
  );

  // 4. alphaBlend 32-bit fast path matches reference Porter-Duff Over exactly
  const refBlend = (dst, src, mul) => {
    for (let i = 0; i < dst.length; i += 4) {
      const sa = (src[i + 3] / 255) * mul;
      if (sa <= 0) continue;
      const da = dst[i + 3] / 255;
      const oa = sa + da * (1 - sa);
      if (oa <= 0) continue;
      dst[i] = (src[i] * sa + dst[i] * da * (1 - sa)) / oa;
      dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * da * (1 - sa)) / oa;
      dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * da * (1 - sa)) / oa;
      dst[i + 3] = oa * 255;
    }
  };
  for (const mul of [1, 0.24, 0.5]) {
    const src = new Uint8ClampedArray(64 * 4);
    const dRef = new Uint8ClampedArray(64 * 4);
    const dOpt = new Uint8ClampedArray(64 * 4);
    for (let i = 0; i < 64; i++) {
      const o = i * 4;
      src[o] = (i * 37) & 255; src[o + 1] = (i * 73) & 255; src[o + 2] = (i * 19) & 255;
      src[o + 3] = i % 4 === 0 ? 0 : (i % 4 === 1 ? 255 : (i * 13) & 255);
      dRef[o] = (i * 11) & 255; dRef[o + 1] = (i * 29) & 255; dRef[o + 2] = (i * 53) & 255;
      dRef[o + 3] = i % 3 === 0 ? 0 : (i % 3 === 1 ? 255 : 140);
    }
    dOpt.set(dRef);
    refBlend(dRef, src, mul);
    alphaBlend(dOpt, src, mul);
    for (let i = 0; i < dRef.length; i++) {
      assert.ok(Math.abs(dRef[i] - dOpt[i]) <= 1, `alphaBlend mismatch at mul=${mul} byte=${i}: ${dRef[i]} vs ${dOpt[i]}`);
    }
  }

  // 5. GraphCanvas virtualization, differential DOM reuse, <details> preservation & overview LOD on 500 nodes
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  const fakeDoc = makeFakeDom();
  let ctxDraws = 0;
  const byId = new Map();
  const makeEl = (id, tag = "div") => {
    const el = fakeDoc.createElement(tag);
    el.id = id;
    el.clientWidth = 1200;
    el.clientHeight = 800;
    el.offsetWidth = 230;
    el.offsetHeight = 150;
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 });
    el.setAttribute = (k, v) => el.attributes.set(k, String(v));
    el.removeAttribute = k => el.attributes.delete(k);
    el.getAttribute = k => (el.attributes.has(k) ? el.attributes.get(k) : null);
    el.insertAdjacentHTML = () => {};
    el.remove = () => {
      if (!el.parentElement) return;
      const i = el.parentElement.children.indexOf(el);
      if (i >= 0) el.parentElement.children.splice(i, 1);
      el.parentElement = null;
    };
    if (tag === "canvas") {
      el.width = 1200;
      el.height = 800;
      el.getContext = kind => (kind === "2d" ? {
        setTransform() {}, clearRect() {}, save() {}, restore() {}, translate() {},
        fillRect() { ctxDraws++; }, beginPath() {}, moveTo() {}, lineTo() {},
        quadraticCurveTo() {}, closePath() {}, bezierCurveTo() {},
        stroke() { ctxDraws++; }, fill() { ctxDraws++; }, fillText() {},
        setLineDash() {}, createPattern() { return {}; }
      } : null);
    }
    byId.set(id, el);
    return el;
  };
  const baseCreate = fakeDoc.createElement;
  fakeDoc.createElement = tag => {
    const el = baseCreate(tag);
    el.offsetWidth = 230;
    el.offsetHeight = 150;
    el.setAttribute = (k, v) => el.attributes.set(k, String(v));
    el.removeAttribute = k => el.attributes.delete(k);
    el.getAttribute = k => (el.attributes.has(k) ? el.attributes.get(k) : null);
    el.insertAdjacentHTML = () => {};
    el.remove = () => {
      if (!el.parentElement) return;
      const i = el.parentElement.children.indexOf(el);
      if (i >= 0) el.parentElement.children.splice(i, 1);
      el.parentElement = null;
    };
    if (tag === "canvas") {
      el.getContext = () => ({ putImageData() {}, clearRect() {}, fillRect() {} });
    }
    return el;
  };
  fakeDoc.getElementById = id => byId.get(id) || null;
  fakeDoc.querySelector = () => null;
  fakeDoc.createElementNS = (_ns, tag) => fakeDoc.createElement(tag);
  fakeDoc.createDocumentFragment = () => ({
    _isFrag: true,
    children: [],
    appendChild(c) { this.children.push(c); return c; }
  });

  const vp = makeEl("graph-viewport", "main");
  const bg = makeEl("graph-canvas-layer", "canvas");
  const world = makeEl("graph-world", "div");
  const svg = makeEl("wires-svg", "svg");
  const wg = makeEl("wires-group", "g");
  const wd = makeEl("wire-draft", "path");
  const nl = makeEl("nodes-layer", "div");
  const origAppend = nl.appendChild.bind(nl);
  nl.appendChild = child => {
    if (child && child._isFrag) {
      for (const c of child.children) origAppend(c);
      child.children = [];
      return child;
    }
    return origAppend(child);
  };
  makeEl("cam-zoom-val", "span");
  makeEl("graph-drop-hint", "div");
  makeEl("graph-drop-text", "span");
  vp.appendChild(bg);
  vp.appendChild(world);
  world.appendChild(svg);
  svg.appendChild(wg);
  svg.appendChild(wd);
  world.appendChild(nl);

  globalThis.document = fakeDoc;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const bigNodes = [];
    const bigWires = [];
    for (let i = 0; i < 500; i++) {
      const col = i % 25;
      const row = Math.floor(i / 25);
      const isPal = col % 2 === 0;
      bigNodes.push({
        id: `bn_${i}`,
        type: isPal ? "palette" : "element",
        x: col * 320,
        y: row * 280,
        bypass: false,
        data: { assetId: isPal ? "elem_fire" : "fire" }
      });
      if (!isPal) {
        bigWires.push({ id: `bw_${i}`, from: `bn_${i - 1}`, to: `bn_${i}`, port: "palette" });
      }
    }
    const bigStore = new GraphStore({
      format: "vfx-file/1",
      id: "big_500",
      name: "500 节点测试",
      pipeline: "pixel",
      graph: { nodes: bigNodes, wires: bigWires }
    });

    const canvas = new GraphCanvas({
      getRegistry: () => reg,
      getRuntime: () => null,
      onToast: () => {}
    });
    canvas.cam = { x: 0, y: 0, scale: 1.0 };
    canvas.store = bigStore;
    canvas.rebuildNodes();

    const st1 = canvas.getPerfStats();
    assert.equal(st1.useCanvas2d, true);
    assert.equal(st1.totalNodes, 500);
    assert.ok(st1.mountedNodes > 0 && st1.mountedNodes < 40, `Expected viewport virtualization (<40 mounted out of 500), got ${st1.mountedNodes}`);
    assert.equal(nl.children.length, st1.mountedNodes);
    assert.ok(ctxDraws > 0, "Canvas2D layer must render dot grid and culled wires");

    // Differential rebuild: mutating 1 node preserves exact DOM references of untouched visible nodes
    const mountedIds = [...canvas.nodeEls.keys()];
    const untouchedId = mountedIds[0];
    const targetId = mountedIds[1];
    const untouchedElBefore = canvas.nodeEls.get(untouchedId);
    const targetElBefore = canvas.nodeEls.get(targetId);
    bigStore.getNode(targetId).bypass = true;
    canvas.rebuildNodes();
    assert.equal(canvas.nodeEls.get(untouchedId), untouchedElBefore, "Untouched visible node DOM must be reused without recreation");
    assert.notEqual(canvas.nodeEls.get(targetId), targetElBefore, "Mutated visible node DOM must refresh");

    // Overview LOD mode at low zoom renders 500 nodes with <=16 DOM nodes and >=480 Canvas2D LOD cards
    canvas.cam = { x: 0, y: 0, scale: 0.14 };
    canvas.applyCamera();
    const stLod = canvas.getPerfStats();
    assert.ok(stLod.mountedNodes <= 16, `Overview LOD must keep mounted DOM <=16, got ${stLod.mountedNodes}`);
    assert.ok(stLod.lodNodes >= 480, `Overview LOD must draw remaining visible nodes on Canvas2D, got ${stLod.lodNodes}`);

    // Wire hit-test in world space finds exact wire on bn_0 -> bn_1
    const g0 = canvas._wireGeom.get("bw_1");
    assert.ok(g0, "Wire geometry cache must contain bw_1");
    const midX = (g0.x0 + g0.x1) * 0.5;
    const midY = (g0.y0 + g0.y1) * 0.5;
    assert.equal(canvas._hitTestWire(midX, midY), "bw_1");

    // 6. Edge-case hardening regressions
    // 6a. SpatialGrid guards non-finite coords, inverted rects, oversized spans & extreme coords
    const edgeGrid = new SpatialGrid(256);
    edgeGrid.insert("nan_box", NaN, 0, 100, 100);
    edgeGrid.insert("inf_box", 0, 0, Infinity, 100);
    assert.equal(edgeGrid.size, 0, "Non-finite boxes must be rejected without hanging");
    edgeGrid.insert("inv_box", 200, 300, 100, 150);
    assert.deepEqual(edgeGrid.queryRect(250, 350, 90, 140), ["inv_box"], "Inverted insert/query rects must normalize");
    edgeGrid.insert("huge_wire", 0, 0, 200_000, 200_000);
    assert.equal(edgeGrid._oversized.size, 1, "Huge spanning wire must route to _oversized bucket");
    assert.ok(edgeGrid._cells.size <= 4, "Huge spanning wire must not explode grid cells");
    assert.ok(edgeGrid.queryRect(50_000, 50_000, 50_100, 50_100).includes("huge_wire"));
    edgeGrid.insert("far_box", 1e10, 1e10, 1e10 + 100, 1e10 + 100);
    assert.ok(edgeGrid.queryRect(1e10 - 10, 1e10 - 10, 1e10 + 120, 1e10 + 120).includes("far_box"));
    assert.deepEqual(edgeGrid.queryPoint(NaN, 0, 5), []);

    // 6b. alphaBlend guards short src buffers, plain arrays, NaN mul, and mul > 1 clamping
    const bigDst = new Uint8ClampedArray(32);
    const shortSrc = new Uint8ClampedArray([200, 100, 50, 200, 10, 20, 30, 128]);
    alphaBlend(bigDst, shortSrc, 1);
    assert.equal(bigDst[0], 200);
    assert.equal(bigDst[3], 200);
    const plainDst = [10, 20, 30, 128];
    const plainSrc = [200, 100, 50, 200];
    alphaBlend(plainDst, plainSrc, 2.5);
    assert.ok(plainDst[0] >= 0 && plainDst[0] <= 255 && plainDst[3] <= 255, "mul > 1 must clamp sa to [0,1]");
    const beforeNan = [...plainDst];
    alphaBlend(plainDst, plainSrc, NaN);
    assert.deepEqual(plainDst, beforeNan, "NaN mul must be a safe no-op");

    // 6c. GraphStore graphVersion bumps on param (not move), frozen adjacency arrays, safe duplicateNodes
    const vBefore = store.graphVersion;
    store.emit("move");
    assert.equal(store.graphVersion, vBefore, "emit('move') must not invalidate graphVersion");
    store.emit("param");
    assert.equal(store.graphVersion, vBefore + 1, "emit('param') must bump graphVersion");
    assert.ok(Object.isFrozen(store.getIncomingWires(rib.id)), "Adjacency wire list must be frozen");

    // 6d. Ghost wire pruning when an invalid wire coexists with delete+add replacement
    const wStore = new GraphStore({
      format: "vfx-file/1",
      id: "wire_edge",
      name: "连线边界测试",
      pipeline: "pixel",
      graph: {
        nodes: [
          { id: "p1", type: "palette", x: "120", y: "80", bypass: false, data: { assetId: "elem_fire" } },
          { id: "p2", type: "palette", x: 120, y: 260, bypass: false, data: { assetId: "elem_ice" } },
          { id: "e1", type: "element", x: 460, y: 120, bypass: false, data: { assetId: "fire" } },
          { id: "t1", type: "texture", x: 460, y: 320, bypass: false, data: { assetId: "crescent_blade" } }
        ],
        wires: [
          { id: "w_valid", from: "p1", to: "e1", port: "palette" },
          { id: "w_broken", from: "missing_node", to: "e1", port: "palette" }
        ]
      }
    });
    canvas.setStore(wStore);
    // String numeric coords must resolve accurately in _portWorldPos (not fall back to 0)
    const p1Out = canvas._portWorldPos("p1", "palette", "out");
    assert.ok(p1Out && p1Out.x > 250 && p1Out.y >= 80, `String coords must position port near x>250, got ${JSON.stringify(p1Out)}`);
    assert.equal(canvas._wireGeom.has("w_valid"), true);
    assert.equal(canvas._wireGeom.has("w_broken"), false);
    // Replace w_valid with a new wire (same wires.length = 2) -> old w_valid must be pruned, zero ghosts!
    wStore.file.graph.wires = [
      { id: "w_broken", from: "missing_node", to: "e1", port: "palette" },
      { id: "w_new", from: "p2", to: "e1", port: "palette" }
    ];
    wStore.emit("wires");
    canvas.renderWires();
    assert.equal(canvas._wireGeom.has("w_valid"), false, "Replaced wire must be pruned even when broken wire exists");
    assert.equal(canvas._wireGeom.has("w_new"), true, "renderWires() must detect 1-for-1 replacement via graphVersion");
    assert.equal(canvas._wireGrid.size, 1);

    // 6e. LOD hit-test respects top-most paint order & LOD wire drop enforces port compatibility
    canvas.store = wStore;
    const nBot = wStore.getNode("p1");
    const nTop = wStore.getNode("t1");
    nBot.x = 100; nBot.y = 100;
    nTop.x = 100; nTop.y = 100;
    canvas._nodeGrid.insert("p1", 100, 100, 320, 260);
    canvas._nodeGrid.insert("t1", 100, 100, 320, 260);
    canvas.nodeEls.clear();
    canvas._lodVisibleNodes = [nBot, nTop];
    assert.equal(canvas._hitTestLodNode(150, 150)?.id, "t1", "Overlapping LOD hit-test must return top-drawn node");
    assert.equal(estimatePortOffset(nTop, "palette", "in"), null, "texture node must reject palette input port");
    assert.ok(estimatePortOffset(wStore.getNode("e1"), "palette", "in") !== null, "element node accepts palette input port");

    canvas.destroy();
  } finally {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = origRaf;
    if (origCancelRaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = origCancelRaf;
  }
});
