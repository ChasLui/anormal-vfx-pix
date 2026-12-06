import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import * as api from "./api.mjs";
import { handleRequest, makeProgressNotifier, startMcpServer } from "./mcp.mjs";
import { deleteGeneratedAsset } from "../ai/generator.mjs";
import { withFileLock } from "../sdk/node/catalog-lock.mjs";
import { readFileIfExists } from "../sdk/node/fs-safe.mjs";

const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(AGENT_DIR, "../..");
const MCP_PATH = path.join(AGENT_DIR, "mcp.mjs");
const CLI_PATH = path.join(REPO_ROOT, "vfx-studio/sdk/cli/vfx.mjs");

const TEST_LOCK = path.join(REPO_ROOT, "vfx-studio", "projects", ".vfx-test-ai.lock");
let testLockFd = null;

async function acquireTestLock() {
  fs.mkdirSync(path.dirname(TEST_LOCK), { recursive: true });
  const started = Date.now();
  while (testLockFd === null) {
    try {
      testLockFd = fs.openSync(TEST_LOCK, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let stFd = -1;
      try {
        stFd = fs.openSync(TEST_LOCK, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        if (Date.now() - fs.fstatSync(stFd).mtimeMs > 5 * 60 * 1000) {
          fs.closeSync(stFd);
          stFd = -1;
          const staleTmp = `${TEST_LOCK}.reclaim.${process.pid}.${Date.now()}`;
          fs.renameSync(TEST_LOCK, staleTmp);
          fs.rmSync(staleTmp, { force: true });
          continue;
        }
      } catch {} finally {
        if (stFd >= 0) {
          try { fs.closeSync(stFd); } catch {}
        }
      }
      if (Date.now() - started > 30000) throw new Error("Timed out waiting for agent test lock");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  fs.writeFileSync(testLockFd, String(process.pid), "utf8");
}

before(acquireTestLock);
after(() => {
  if (testLockFd === null) return;
  try { fs.closeSync(testLockFd); } catch {}
  try { fs.rmSync(TEST_LOCK, { force: true }); } catch {}
});

const BODY_CODE = `import { clamp } from "/sdk/core/math.js";

export default {
  id: "__ID__",
  type: "body",
  name: "Agent 自检爆发",
  archetype: "impact",
  durationSec: 0.6,
  description: "unit test body asset",
  audio: { material: "steel" },
  draw(surf, t) {
    const W = surf.w, H = surf.h, cx = W / 2, cy = H / 2;
    const p = clamp(t / this.durationSec, 0, 1);
    const r = 8 + 34 * p;
    surf.ring(cx, cy, r, r * 0.72, 4, 6, 4, 2);
    surf.disk(cx, cy, Math.max(2, 14 * (1 - p * 0.6)), 5, 0, 0);
    surf.glint(cx, cy, 18, 6);
    surf.addLight(cx, cy, 10, 0.5);
    surf.addDarkRim(2);
    return { impact: p < 0.4 ? 0.6 : 0.2, energy: 1 - p, headX: cx, headY: cy, maxWidth: 32 };
  }
};
`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vfx-agent-"));
}

function snapshotManifest() {
  const manifestPath = path.join(api.getPaths().generated, "manifest.json");
  return {
    path: manifestPath,
    content: readFileIfExists(manifestPath, "utf8")
  };
}

function restoreManifest(snapshot) {
  if (snapshot.content === null) {
    fs.rmSync(snapshot.path, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(snapshot.path), { recursive: true });
  fs.writeFileSync(snapshot.path, snapshot.content, "utf8");
}

function mcpCall(messages, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_PATH], { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] });
    const responses = new Map();
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP timeout; got ids: ${[...responses.keys()].join(",")}`));
    }, timeoutMs);
    child.stdout.on("data", chunk => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          responses.set(message.id, message);
        } catch {
          reject(new Error(`Invalid MCP JSON: ${line}`));
        }
      }
      if (messages.every(m => responses.has(m.id))) {
        clearTimeout(timer);
        child.kill();
        resolve(messages.map(m => responses.get(m.id)));
      }
    });
    child.on("error", err => {
      clearTimeout(timer);
      reject(err);
    });
    for (const message of messages) child.stdin.write(JSON.stringify(message) + "\n");
  });
}

async function startFakeOpenAi(code) {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({
      choices: [{ message: { content: "```js\n" + code + "\n```" }, finish_reason: "stop" }]
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    })
  };
}

test("catalog exposes built-in assets, templates, and backward-compatible MC3D arrays", async () => {
  const catalog = api.getCatalog("all");
  assert.ok(catalog.bodies.some(b => b.id === "hit_burst"));
  assert.ok(catalog.palettes.length >= 13);
  assert.ok(catalog.templates.length >= 14);
  assert.ok(catalog.nodeTypes.length >= 10);
  assert.equal(catalog.format, "vfx-file/1");
  assert.ok(Array.isArray(catalog.mcShaders));
  assert.ok(Array.isArray(catalog.mcPostfx));

  for (const legacyType of ["all", "node", "texture", "body", "trait", "element", "palette", "template", "generated"]) {
    assert.ok(api.CATALOG_TYPES.includes(legacyType));
  }
  const shaderOnly = api.getCatalog("mc_shader");
  assert.ok(Array.isArray(shaderOnly.mcShaders));
  assert.equal(shaderOnly.bodies, undefined);

  const postfxOnly = api.getCatalog("mc_postfx");
  assert.ok(Array.isArray(postfxOnly.mcPostfx));
  assert.equal(postfxOnly.bodies, undefined);

  const mcpShaders = await handleRequest({
    jsonrpc: "2.0",
    id: "cat-mc-shader",
    method: "tools/call",
    params: { name: "vfx_catalog", arguments: { type: "mc_shader" } }
  });
  assert.ok(Array.isArray(mcpShaders.result.structuredContent.mcShaders));

  const mcpPostfx = await handleRequest({
    jsonrpc: "2.0",
    id: "cat-mc-postfx",
    method: "tools/call",
    params: { name: "vfx_catalog", arguments: { type: "mc_postfx" } }
  });
  assert.ok(Array.isArray(mcpPostfx.result.structuredContent.mcPostfx));
});

test("custom palettes install and drive validation + preview", () => {
  const catalogPath = api.getPaths().catalog;
  const original = readFileIfExists(catalogPath, "utf8");
  try {
    const palette = {
      id: "agent_test_palette",
      name: "Agent 赤金",
      colors: ["#0b0204", "#1c0808", "#3a1410", "#6b2418", "#a83a20", "#e07030", "#fff0c0"]
    };
    assert.equal(api.installPalette(palette).ok, true);
    assert.ok(api.getCustomPalettes().some(p => p.id === palette.id));
    const paletteFile = path.join(tempDir(), "palette.json");
    fs.writeFileSync(paletteFile, JSON.stringify(palette), "utf8");
    const cliInstall = spawnSync(process.execPath, [CLI_PATH, "palette", "install", paletteFile], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(cliInstall.status, 0, cliInstall.stderr);
    assert.equal(JSON.parse(cliInstall.stdout).ok, true);
    const file = api.createFile({ preset: "impact", name: "Agent 调色" }).file;
    file.graph.nodes.find(n => n.type === "palette").data.assetId = palette.id;
    assert.equal(api.validateFile(file).ok, true);
    const preview = api.renderPreviewFile(file, { frameLimit: 2, scale: 1 });
    assert.ok(Buffer.from(preview.png, "base64").length > 100);
  } finally {
    if (original === null) fs.rmSync(catalogPath, { force: true });
    else fs.writeFileSync(catalogPath, original, "utf8");
  }
});

test("create -> validate -> compile keeps graph contract", () => {
  const created = api.createFile({ preset: "projectile", name: "Agent 弹道" });
  assert.equal(created.ok, true);
  assert.equal(created.file.format, "vfx-file/1");

  const invalid = { ...created.file, name: "" };
  assert.equal(api.validateFile(invalid).ok, false);
  const missingId = { ...created.file, id: "" };
  assert.equal(api.validateFile(missingId).ok, false);
  const malformedNode = structuredClone(created.file);
  malformedNode.graph.nodes[0].x = "bad";
  assert.equal(api.validateFile(malformedNode).ok, false);

  const compiled = api.compileFile(created.file);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.project.layers.length, 1);
  assert.equal(compiled.summary.layers[0].kind, "projectile");
});

test("compileFile rejects invalid ribbon geometry before fallback", () => {
  const created = api.createFile({ preset: "curve", name: "Agent 曲线" });
  assert.equal(created.ok, true);
  const malformed = structuredClone(created.file);
  const ribbon = malformed.graph.nodes.find(node => node.type === "ribbon");
  delete ribbon.data.geometry;

  const result = api.compileFile(malformed);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /geometry\.center/);
});

test("render writes sheets, wav, and meta", () => {
  const dir = tempDir();
  const file = api.createFile({ preset: "impact", name: "Agent 渲染", playback: { frames: 12, fps: 24 } }).file;
  const out = api.renderFile(file, { outDir: dir, prefix: "agent" });
  assert.equal(out.ok, true);
  assert.equal(out.frameCount, 12);
  for (const filePath of Object.values(out.files)) assert.ok(fs.existsSync(filePath), filePath);
  const png = fs.readFileSync(out.files.front);
  assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  assert.ok(fs.statSync(out.files.sfx).size > 44);
  const meta = JSON.parse(fs.readFileSync(out.files.meta, "utf8"));
  assert.equal(meta.frameCount, 12);
});

test("preview returns a decodable contact sheet", () => {
  const file = api.createFile({ preset: "beam", name: "Agent 预览" }).file;
  const preview = api.renderPreviewFile(file, { frameLimit: 6, scale: 1 });
  const png = Buffer.from(preview.png, "base64");
  assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  assert.equal(preview.frames.length, 6);
  assert.ok(preview.width >= preview.frameWidth * 6);
  const back = api.renderPreviewFile(file, { frameLimit: 2, layer: "back" });
  assert.equal(back.layer, "back");
  assert.deepEqual([...Buffer.from(back.png, "base64").subarray(1, 4)], [0x50, 0x4e, 0x47]);
});

test("asset gate rejects unsafe code and accepts a real body", async () => {
  const bad = await api.checkAsset({ kind: "body", code: "export default { id: 'x', name: 'x', draw() { return Math.random(); } }" });
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, "static");
  const badCtor = await api.checkAsset({
    kind: "body",
    code: "const p = ({}).constructor.constructor('return process')(); export default { id: 'x', name: 'x', draw() { return p; } };"
  });
  assert.equal(badCtor.ok, false);
  assert.equal(badCtor.stage, "static");

  const id = `agent_test_${Date.now().toString(36)}`;
  const code = BODY_CODE.replace(/__ID__/g, id);
  const good = await api.checkAsset({ kind: "body", code });
  assert.equal(good.ok, true, good.error || JSON.stringify(good.issues));
  assert.equal(good.meta.id, id);

  const manifestSnapshot = snapshotManifest();
  try {
    const installed = await api.installAsset({ kind: "body", id, code });
    assert.equal(installed.ok, true, installed.error);
    assert.ok(fs.existsSync(path.join(api.getPaths().generated, "body", `${id}.js`)));
    const manifest = api.getCatalog("generated").generated;
    assert.ok(manifest.some(entry => entry.kind === "body" && entry.id === id));
  } finally {
    deleteGeneratedAsset("body", id);
    restoreManifest(manifestSnapshot);
  }
});

test("runCode binds the API inside an isolated worker", async () => {
  const result = await api.runCode("return { palettes: vfx.getCatalog('palette').palettes.length };");
  assert.equal(result.ok, true, result.error);
  assert.ok(result.result.palettes >= 13);
});

test("CLI create and list are machine-readable", () => {
  const dir = tempDir();
  const outFile = path.join(dir, "cli.vfx.json");
  const created = spawnSync(process.execPath, [CLI_PATH, "create", "impact", outFile, "--name=Agent CLI"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const payload = JSON.parse(created.stdout);
  assert.equal(payload.ok, true);
  assert.equal(api.validateFile(outFile).ok, true);

  const listed = spawnSync(process.execPath, [CLI_PATH, "list"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const catalog = JSON.parse(listed.stdout);
  assert.ok(catalog.bodies.some(b => b.id === "hit_burst"));
  assert.ok(catalog.templates.length >= 14);
  assert.ok(Array.isArray(catalog.mcShaders));
  assert.ok(Array.isArray(catalog.mcPostFx));
});

test("MCP handshake, resources, tools, and image content", async () => {
  const dir = tempDir();
  const outFile = path.join(dir, "mcp.vfx.json");
  const badPath = path.join(dir, "bad.txt");
  const catalogPath = api.getPaths().catalog;
  const originalCatalog = readFileIfExists(catalogPath, "utf8");
  try {
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "vfx://schema/vfx-file" } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "vfx_create", arguments: { preset: "impact", name: "MCP 爆发", writePath: outFile } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "vfx_run", arguments: { code: "return { bodies: vfx.getCatalog('body').bodies.length };" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "vfx_preview", arguments: { path: outFile, frames: 4, scale: 1 } } },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "vfx_install_palette",
          arguments: {
            id: "mcp_test_palette",
            name: "MCP 测试色板",
            colors: ["#100818", "#2a1640", "#4f2c78", "#834db8", "#b980e8", "#e3c4ff", "#ffffff"]
          }
        }
      },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "vfx_preview", arguments: { path: outFile, frames: 2, scale: 1, layer: "back" } } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "vfx_create", arguments: { preset: "impact", writePath: badPath } } }
    ];
    const [init, tools, skill, create, run, preview, palette, backPreview, badWrite] = await mcpCall(messages);

    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(tools.result.tools.length, 16);
    assert.ok(tools.result.tools.some(t => t.name === "vfx_export_mc3d"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_job"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_install_palette"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_preview"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_inspect"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_remix"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_batch"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_derive_palette"));
    assert.ok(JSON.parse(skill.result.contents[0].text).properties.format);
    assert.equal(create.result.structuredContent.ok, true);
    assert.ok(fs.existsSync(outFile));
    assert.equal(run.result.structuredContent.ok, true);
    assert.ok(run.result.structuredContent.result.bodies >= 4);
    assert.equal(preview.result.content[0].type, "image");
    assert.ok(Buffer.from(preview.result.content[0].data, "base64").length > 100);
    assert.equal(palette.result.structuredContent.ok, true);
    assert.ok(api.getCustomPalettes().some(p => p.id === "mcp_test_palette"));
    assert.equal(backPreview.result.content[0].type, "image");
    assert.equal(JSON.parse(backPreview.result.content[1].text).layer, "back");
    assert.equal(badWrite.result.isError, true);
    assert.match(badWrite.result.content[0].text, /\.vfx\.json/);
    assert.equal(fs.existsSync(badPath), false);
  } finally {
    if (originalCatalog === null) fs.rmSync(catalogPath, { force: true });
    else fs.writeFileSync(catalogPath, originalCatalog, "utf8");
  }
});

test("worker flags do not leak into sandbox or code mode", () => {
  const dir = tempDir();
  const codePath = path.join(dir, "body.js");
  fs.writeFileSync(codePath, BODY_CODE.replace(/__ID__/g, "flag_test_body"), "utf8");
  const script = `
    import fs from "node:fs";
    import * as api from ${JSON.stringify(new URL("./api.mjs", import.meta.url).href)};
    const run = await api.runCode("console.log('worker noise'); return 7");
    const check = await api.checkAsset({ kind: "body", code: fs.readFileSync(${JSON.stringify(codePath)}, "utf8") });
    console.log(JSON.stringify({ run, ok: check.ok, id: check.meta?.id }));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.run.result, 7);
  assert.equal(payload.ok, true, payload.error);
  assert.equal(payload.id, "flag_test_body");
});

test("MCP rejects invalid jsonrpc and accepts cancellation notifications", async () => {
  const invalid = await handleRequest({ jsonrpc: "1.0", id: 9, method: "ping" });
  assert.equal(invalid.error.code, -32600);
  const cancelled = await handleRequest({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });
  assert.equal(cancelled, null);
});

test("progress notifier throttles and forces milestones", () => {
  const events = [];
  const emit = makeProgressNotifier(event => events.push(event), "token-1");
  emit({ stage: "llm_wait" });
  emit({ stage: "thinking", text: "still thinking" });
  emit({ stage: "retry", attempt: 2, reason: "boom" });
  assert.equal(events.length, 2);
  assert.equal(events[0].method, "notifications/progress");
  assert.equal(events[0].params.progressToken, "token-1");
  assert.equal(events[0].params.progress, 1);
  assert.equal(events[1].params.progress, 2);
  assert.equal(events[1].params.message, "retry #2");
});

test("vfx_generate runs through an OpenAI-compatible channel with progress", async () => {
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  const originalConfig = readFileIfExists(configPath, "utf8");
  const manifestSnapshot = snapshotManifest();
  const id = `fake_body_${Date.now().toString(36)}`;
  const code = BODY_CODE.replace(/__ID__/g, id);
  const fake = await startFakeOpenAi(code);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "openai",
      baseUrl: fake.baseUrl,
      apiKey: "test",
      model: "fake-model"
    }, null, 2));
    const progress = [];
    const response = await handleRequest({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "body", prompt: "fake generation", mode: "fast" },
        _meta: { progressToken: "gen-token" }
      }
    }, { notify: event => progress.push(event) });
    assert.equal(response.result.structuredContent.ok, true, JSON.stringify(response.result));
    assert.equal(response.result.structuredContent.entry.id, id);
    assert.ok(progress.length >= 1);
    assert.equal(progress[0].method, "notifications/progress");
    assert.ok(fs.existsSync(path.join(api.getPaths().generated, "body", `${id}.js`)));
  } finally {
    await fake.close();
    deleteGeneratedAsset("body", id);
    restoreManifest(manifestSnapshot);
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

test("vfx_generate background job polls to completion", async () => {
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  const originalConfig = readFileIfExists(configPath, "utf8");
  const manifestSnapshot = snapshotManifest();
  const id = `bg_body_${Date.now().toString(36)}`;
  const code = BODY_CODE.replace(/__ID__/g, id);
  const fake = await startFakeOpenAi(code);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "openai",
      baseUrl: fake.baseUrl,
      apiKey: "test",
      model: "fake-model"
    }, null, 2));
    const started = await handleRequest({
      jsonrpc: "2.0",
      id: 80,
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "body", prompt: "background generation", mode: "fast", background: true }
      }
    });
    const jobId = started.result.structuredContent.jobId;
    assert.ok(jobId);
    assert.equal(started.result.structuredContent.status, "running");
    let job = null;
    for (let i = 0; i < 200; i++) {
      const polled = await handleRequest({
        jsonrpc: "2.0",
        id: 81 + i,
        method: "tools/call",
        params: { name: "vfx_job", arguments: { jobId } }
      });
      job = polled.result.structuredContent;
      if (job.status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(job.status, "done", JSON.stringify(job));
    assert.ok(job.progress.step > 0);
    assert.equal(job.result.entry.id, id);
    assert.ok(fs.existsSync(path.join(api.getPaths().generated, "body", `${id}.js`)));
  } finally {
    await fake.close();
    deleteGeneratedAsset("body", id);
    restoreManifest(manifestSnapshot);
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

test("catalog lock releases and reclaims stale locks", () => {
  const lockPath = path.join(tempDir(), "test.lock");
  assert.equal(withFileLock(lockPath, () => 42), 42);
  assert.equal(fs.existsSync(lockPath), false);
  fs.writeFileSync(lockPath, "stale", "utf8");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  assert.equal(withFileLock(lockPath, () => 7), 7);
  assert.equal(fs.existsSync(lockPath), false);
});

test("vfx_job cancels a running background generation", async () => {
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  const originalConfig = readFileIfExists(configPath, "utf8");
  const server = http.createServer((req, res) => {
    req.resume();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "openai",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test",
      model: "fake-model"
    }, null, 2));
    const started = await handleRequest({
      jsonrpc: "2.0",
      id: 90,
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "body", prompt: "cancel me", mode: "fast", background: true }
      }
    });
    const jobId = started.result.structuredContent.jobId;
    await new Promise(resolve => setTimeout(resolve, 50));
    const cancelled = await handleRequest({
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: { name: "vfx_job", arguments: { jobId, cancel: true } }
    });
    let job = cancelled.result.structuredContent;
    for (let i = 0; i < 100 && job.status === "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      const polled = await handleRequest({
        jsonrpc: "2.0",
        id: 92 + i,
        method: "tools/call",
        params: { name: "vfx_job", arguments: { jobId } }
      });
      job = polled.result.structuredContent;
    }
    assert.equal(job.status, "cancelled", JSON.stringify(job));
    assert.equal(job.result?.cancelled, true);
    assert.ok(job.result?.error);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

test("vfx_job reports failed background generation", async () => {
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  const originalConfig = readFileIfExists(configPath, "utf8");
  const fake = await startFakeOpenAi("export default {}");
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "openai",
      baseUrl: fake.baseUrl,
      apiKey: "test",
      model: "fake-model"
    }, null, 2));
    const started = await handleRequest({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "body", prompt: "invalid generation", mode: "fast", background: true }
      }
    });
    const jobId = started.result.structuredContent.jobId;
    let job = null;
    for (let i = 0; i < 200; i++) {
      const polled = await handleRequest({
        jsonrpc: "2.0",
        id: 101 + i,
        method: "tools/call",
        params: { name: "vfx_job", arguments: { jobId } }
      });
      job = polled.result.structuredContent;
      if (job.status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(job.status, "failed", JSON.stringify(job));
    assert.ok(job.error);
    assert.equal(job.result?.ok, false);
    const unknown = await handleRequest({
      jsonrpc: "2.0",
      id: 400,
      method: "tools/call",
      params: { name: "vfx_job", arguments: { jobId: "missing" } }
    });
    assert.equal(unknown.result.structuredContent.ok, false);
  } finally {
    await fake.close();
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

test("rejects non-scalar JSON-RPC ids", async () => {
  const res = await handleRequest({ jsonrpc: "2.0", id: { x: 1 }, method: "ping" });
  assert.equal(res.id, null);
  assert.equal(res.error.code, -32600);
});

test("vfx_generate rejects more than four running background jobs", async () => {
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  const originalConfig = readFileIfExists(configPath, "utf8");
  const server = http.createServer((req, res) => {
    req.resume();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "openai",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test",
      model: "fake-model"
    }, null, 2));
    const jobIds = [];
    for (let i = 0; i < 4; i++) {
      const started = await handleRequest({
        jsonrpc: "2.0",
        id: 200 + i,
        method: "tools/call",
        params: {
          name: "vfx_generate",
          arguments: { targetKind: "body", prompt: `cap ${i}`, mode: "fast", background: true }
        }
      });
      assert.equal(started.result.structuredContent.ok, true);
      jobIds.push(started.result.structuredContent.jobId);
    }
    const rejected = await handleRequest({
      jsonrpc: "2.0",
      id: 204,
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "body", prompt: "cap 4", mode: "fast", background: true }
      }
    });
    assert.equal(rejected.result.structuredContent.ok, false);
    assert.match(rejected.result.structuredContent.error, /Too many running jobs/);
    for (let i = 0; i < jobIds.length; i++) {
      await handleRequest({
        jsonrpc: "2.0",
        id: 300 + i,
        method: "tools/call",
        params: { name: "vfx_job", arguments: { jobId: jobIds[i], cancel: true } }
      });
    }
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

test("notifications/cancelled aborts an in-flight generation", async () => {
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  const originalConfig = readFileIfExists(configPath, "utf8");
  const server = http.createServer((req, res) => {
    req.resume();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "openai",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test",
      model: "fake-model"
    }, null, 2));
    const pending = handleRequest({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "body", prompt: "cancel request", mode: "fast" }
      }
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    const cancelled = await handleRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 77 }
    });
    assert.equal(cancelled, null);
    const response = await pending;
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.cancelled, true);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

const hasPermissionModel = process.allowedNodeEnvironmentFlags?.has("--permission")
  || process.allowedNodeEnvironmentFlags?.has("--experimental-permission");

test("sandbox child denies host filesystem access", { skip: !hasPermissionModel }, async () => {
  const code = [
    'const F = ({})["con" + "structor"]["con" + "structor"];',
    'const fs = await F("return im" + "port(\'node:" + "fs\')")();',
    'const data = fs.readFileSync("/etc/hosts", "utf8");',
    'export default { id: "fs_probe", type: "body", name: "fs probe", durationSec: 0.6,',
    '  draw() { if (data.length) throw new Error("FS_ACCESS_CONFIRMED"); }',
    '};'
  ].join("\n");
  const result = await api.checkAsset({ kind: "body", code });
  assert.equal(result.ok, false);
  assert.doesNotMatch(String(result.error), /FS_ACCESS_CONFIRMED/);
  assert.match(String(result.error), /restricted|ERR_ACCESS_DENIED|permissions/i);
});

test("sandbox child denies worker creation", { skip: !hasPermissionModel }, async () => {
  const code = [
    'const F = ({})["con" + "structor"]["con" + "structor"];',
    'const { Worker } = await F("return im" + "port(\'node:worker" + "_threads\')")();',
    'new Worker("setInterval(() => {}, 1000)", { eval: true });',
    'export default { id: "worker_probe", type: "body", name: "worker probe", durationSec: 0.6,',
    '  draw() { throw new Error("WORKER_ACCESS_CONFIRMED"); }',
    '};'
  ].join("\n");
  const result = await api.checkAsset({ kind: "body", code });
  assert.equal(result.ok, false);
  assert.doesNotMatch(String(result.error), /WORKER_ACCESS_CONFIRMED/);
  assert.match(String(result.error), /worker|restricted|ERR_ACCESS_DENIED|permissions/i);
});

function parseContentLengthFrames(buf) {
  const frames = [];
  let rest = buf;
  const sep = Buffer.from("\r\n\r\n");
  while (rest.length > 0) {
    const idx = rest.indexOf(sep);
    if (idx < 0) break;
    const header = rest.subarray(0, idx).toString("utf8");
    const match = header.match(/content-length:\s*(\d+)/i);
    if (!match) break;
    const len = Number.parseInt(match[1], 10);
    const bodyStart = idx + 4;
    if (rest.length < bodyStart + len) break;
    frames.push(JSON.parse(rest.subarray(bodyStart, bodyStart + len).toString("utf8")));
    rest = rest.subarray(bodyStart + len);
  }
  return { frames, rest };
}

test("MCP Content-Length framing handles multi-byte UTF-8 split across partial chunks", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const srv = startMcpServer({ input, output });
  let outBuf = Buffer.alloc(0);
  const frames = [];
  output.on("data", chunk => {
    outBuf = Buffer.concat([outBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    const parsed = parseContentLengthFrames(outBuf);
    outBuf = parsed.rest;
    frames.push(...parsed.frames);
  });
  try {
    const name = "雷霆斩击⚡🔥";
    const req1 = JSON.stringify({
      jsonrpc: "2.0",
      id: "utf8-1",
      method: "tools/call",
      params: { name: "vfx_create", arguments: { preset: "impact", name } }
    });
    const req2 = JSON.stringify({ jsonrpc: "2.0", id: "utf8-2", method: "ping", params: {} });
    const frame1 = Buffer.from(`Content-Length: ${Buffer.byteLength(req1, "utf8")}\r\n\r\n${req1}`, "utf8");
    const frame2 = Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(req2, "utf8")}\r\n\r\n${req2}`, "utf8");
    const combined = Buffer.concat([frame1, frame2]);

    // Split inside header and right inside a multi-byte UTF-8 sequence
    const split1 = 10;
    const chinesePos = frame1.indexOf(Buffer.from("雷", "utf8")) + 1;
    input.write(combined.subarray(0, split1));
    input.write(combined.subarray(split1, chinesePos));
    input.write(combined.subarray(chinesePos, frame1.length + 5));
    input.write(combined.subarray(frame1.length + 5));

    for (let i = 0; i < 100 && frames.length < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(frames.length, 2);
    const res1 = frames.find(f => f.id === "utf8-1");
    const res2 = frames.find(f => f.id === "utf8-2");
    assert.equal(res1.result.structuredContent.ok, true);
    assert.equal(res1.result.structuredContent.file.name, name);
    assert.deepEqual(res2.result, {});
  } finally {
    srv.close();
    input.end();
  }
});

test("MCP framing recovers from malformed headers and oversized messages", async () => {
  // 1. Content-Length malformed header + oversized body recovery
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const srv = startMcpServer({ input, output, maxMessageBytes: 512 });
    let rawOut = Buffer.alloc(0);
    output.on("data", chunk => {
      rawOut = Buffer.concat([rawOut, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    });
    try {
      input.write("Content-Length: nope\r\n\r\n");
      input.write("Content-Type: application/json\r\n\r\n");
      const oversizedBody = "x".repeat(700);
      input.write(`Content-Length: ${oversizedBody.length}\r\n\r\n`);
      input.write(oversizedBody.slice(0, 300));
      input.write(oversizedBody.slice(300));
      const ping = JSON.stringify({ jsonrpc: "2.0", id: "after-big", method: "ping" });
      input.write(`Content-Length: ${Buffer.byteLength(ping, "utf8")}\r\n\r\n${ping}`);

      await new Promise(resolve => setTimeout(resolve, 80));
      const text = rawOut.toString("utf8");
      assert.match(text, /Invalid Content-Length value/);
      assert.match(text, /Missing Content-Length header/);
      assert.match(text, /exceeds maximum of 512 bytes/);
      assert.match(text, /"id":"after-big"/);
    } finally {
      srv.close();
      input.end();
    }
  }

  // 2. NDJSON oversized line recovery
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const srv = startMcpServer({ input, output, maxMessageBytes: 512 });
    const lines = [];
    let buf = "";
    output.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) lines.push(JSON.parse(line));
      }
    });
    try {
      input.write("a".repeat(300));
      input.write("b".repeat(300) + "\n");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: "ndjson-ok", method: "ping" }) + "\n");
      for (let i = 0; i < 50 && lines.length < 2; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(lines.length, 2);
      assert.equal(lines[0].error.code, -32700);
      assert.equal(lines[1].id, "ndjson-ok");
    } finally {
      srv.close();
      input.end();
    }
  }
});

test("MCP validates params, tool schemas, unknown args, and resource URIs", async () => {
  const badParams = await handleRequest({ jsonrpc: "2.0", id: 1, method: "ping", params: [1, 2] });
  assert.equal(badParams.error.code, -32602);

  const missingUri = await handleRequest({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "" } });
  assert.equal(missingUri.error.code, -32602);

  const unknownArg = await handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "vfx_create", arguments: { preset: "impact", bogus: true } }
  });
  assert.equal(unknownArg.result.isError, true);
  assert.match(unknownArg.result.content[0].text, /Unknown argument "bogus"/);

  const missingPromptBg = await handleRequest({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "vfx_generate", arguments: { background: true } }
  });
  assert.equal(missingPromptBg.result.isError, true);
  assert.match(missingPromptBg.result.content[0].text, /Missing required argument "prompt"/);

  const hugeScale = await handleRequest({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "vfx_preview", arguments: { file: api.createFile({ preset: "impact" }).file, scale: 99 } }
  });
  assert.equal(hugeScale.result.isError, true);
  assert.match(hugeScale.result.content[0].text, /<= 4/);

  const badCatalog = await handleRequest({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "vfx_catalog", arguments: { type: "nope" } }
  });
  assert.equal(badCatalog.result.isError, true);
});

test("notifications/cancelled aborts vfx_run and progress notifier halts on close", async () => {
  const started = Date.now();
  const pending = handleRequest({
    jsonrpc: "2.0",
    id: "run-cancel-1",
    method: "tools/call",
    params: {
      name: "vfx_run",
      arguments: { code: "await new Promise(r => setTimeout(r, 5000)); return 1;", timeoutMs: 10000 }
    }
  });
  await new Promise(resolve => setTimeout(resolve, 60));
  await handleRequest({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "run-cancel-1" }
  });
  const res = await pending;
  const elapsed = Date.now() - started;
  assert.equal(res.result.structuredContent.ok, false);
  assert.equal(res.result.structuredContent.cancelled, true);
  assert.ok(elapsed < 2500, `Expected fast cancellation, took ${elapsed}ms`);

  const events = [];
  const emit = makeProgressNotifier(e => events.push(e), "tok-close");
  emit({ stage: "sandbox", text: "running" });
  emit.close();
  emit({ stage: "retry", attempt: 2 });
  assert.equal(events.length, 1);
});

test("codemode-worker handles non-JSON results, null-proto errors, nested runCode, timeout, and AbortSignal", async () => {
  const fnRes = await api.runCode("return () => 1;");
  assert.equal(fnRes.ok, false);
  assert.match(fnRes.error, /not JSON-serializable/i);

  const circRes = await api.runCode("const a = {}; a.self = a; return a;");
  assert.equal(circRes.ok, false);
  assert.match(circRes.error, /circular/i);

  const nullProtoRes = await api.runCode("throw Object.create(null);");
  assert.equal(nullProtoRes.ok, false);
  assert.ok(nullProtoRes.error);

  const nestedRes = await api.runCode("return vfx.runCode('return 1');");
  assert.equal(nestedRes.ok, false);
  assert.match(nestedRes.error, /Nested runCode/);

  const timeoutRes = await api.runCode("while (true) {}", { timeoutMs: 1000 });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /timed out/i);

  const ac = new AbortController();
  const p = api.runCode("await new Promise(r => setTimeout(r, 5000)); return 1;", { timeoutMs: 10000, signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  const abortedRes = await p;
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.cancelled, true);
});

test("api.mjs validates inputs on createFile, renderFile, renderPreviewFile, installPalette, checkAsset, and generateAsset", async () => {
  const badPreset = api.createFile({ preset: "nonexistent" });
  assert.equal(badPreset.ok, false);
  assert.equal(badPreset.file, null);

  const valid = api.createFile({ preset: "impact", name: "Input Check" }).file;
  assert.throws(() => api.renderPreviewFile(valid, { scale: 16 }), /scale/i);
  assert.throws(() => api.renderPreviewFile(valid, { layer: "side" }), /layer/i);
  assert.throws(() => api.renderFile(valid, { outDir: "   " }), /outDir/i);
  assert.throws(() => api.renderFile(valid, { outDir: tempDir(), prefix: "../escape" }), /prefix/i);
  assert.throws(() => api.getCatalog("bogus"), /Invalid catalog type/);

  const badPal = api.installPalette({ id: 123, name: "x", colors: [] });
  assert.equal(badPal.ok, false);

  const emptyCheck = await api.checkAsset({ kind: "body", code: "   " });
  assert.equal(emptyCheck.ok, false);
  assert.equal(emptyCheck.stage, "input");

  await assert.rejects(
    () => api.generateAsset({ prompt: "x", sketchPath: path.join(tempDir(), "missing-sketch.json") }),
    /sketchPath/
  );
});

test("installed generated assets load safely across API, MCP, and CLI, and tampered files are rejected", async () => {
  const id = `gen_e2e_${Date.now().toString(36)}`;
  const manifestSnap = snapshotManifest();
  const dir = tempDir();
  const vfxPath = path.join(dir, "gen_effect.vfx.json");
  const outDir = path.join(dir, "out");
  try {
    const installed = await api.installAsset({
      kind: "body",
      id,
      code: BODY_CODE.replace(/__ID__/g, id),
      name: "端到端生成主体"
    });
    assert.equal(installed.ok, true, JSON.stringify(installed));

    const loaded = await api.loadGeneratedAssets();
    assert.ok(loaded.some(a => a.type === "body" && a.id === id && a.aiGenerated === true));

    const file = api.createFile({ preset: "impact", name: "生成主体测试" }).file;
    file.graph.nodes.find(n => n.type === "body").data.assetId = id;
    fs.writeFileSync(vfxPath, JSON.stringify(file, null, 2), "utf8");

    // API with extraAssets
    assert.equal(api.validateFile(file, { extraAssets: loaded }).ok, true);
    const apiPreview = api.renderPreviewFile(file, { frameLimit: 2, scale: 1, extraAssets: loaded });
    assert.ok(Buffer.from(apiPreview.png, "base64").length > 100);

    // MCP automatically loads generated assets for catalog / validate / preview / render
    const mcpCatalog = await handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vfx_catalog", arguments: { type: "body" } } });
    assert.ok(mcpCatalog.result.structuredContent.bodies.some(b => b.id === id && b.aiGenerated === true));

    const mcpVal = await handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "vfx_validate", arguments: { file } } });
    assert.equal(mcpVal.result.structuredContent.ok, true);

    const mcpPrev = await handleRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vfx_preview", arguments: { file, frames: 2, scale: 1 } } });
    assert.equal(mcpPrev.result.content[0].type, "image");

    const mcpRender = await handleRequest({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "vfx_render", arguments: { file, outDir, prefix: "mcp_gen" } } });
    assert.equal(mcpRender.result.structuredContent.ok, true);
    assert.ok(fs.existsSync(mcpRender.result.structuredContent.files.front));

    // CLI list / validate / render automatically resolve installed generated assets
    const cliList = spawnSync(process.execPath, [CLI_PATH, "list"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(cliList.status, 0, cliList.stderr);
    assert.ok(JSON.parse(cliList.stdout).bodies.some(b => b.id === id && b.aiGenerated === true));

    const cliVal = spawnSync(process.execPath, [CLI_PATH, "validate", vfxPath], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(cliVal.status, 0, cliVal.stdout + cliVal.stderr);
    assert.equal(JSON.parse(cliVal.stdout).ok, true);

    const cliRender = spawnSync(process.execPath, [CLI_PATH, "render", vfxPath, outDir, "--prefix=cli_gen"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(cliRender.status, 0, cliRender.stderr);
    const cliOut = JSON.parse(cliRender.stdout);
    assert.equal(cliOut.ok, true);
    assert.ok(fs.statSync(cliOut.files.front).size > 100);
    assert.ok(fs.statSync(cliOut.files.sfx).size > 44);

    // Tampered file on disk must be blocked by staticSafetyCheck and never imported
    const genFile = path.join(api.getPaths().generated, "body", `${id}.js`);
    fs.writeFileSync(genFile, `eval("throw new Error('SHOULD_NOT_RUN')");\nexport default { id: "${id}", name: "bad", draw() {} };`, "utf8");
    const afterTamper = await api.loadGeneratedAssets();
    assert.ok(!afterTamper.some(a => a.id === id));
    const mcpValTampered = await handleRequest({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "vfx_validate", arguments: { file } } });
    assert.equal(mcpValTampered.result.structuredContent.ok, false);
  } finally {
    deleteGeneratedAsset("body", id);
    restoreManifest(manifestSnap);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Studio app graph-state.compileFile stays bit-identical to SDK compileVfxFile across all templates", async () => {
  const { compileFile } = await import("../app/graph-state.js");
  const { compileVfxFile } = await import("../sdk/core/vfx-file.js");
  const { createRegistry } = await import("../sdk/assets/registry.js");
  const registry = createRegistry([]);
  const templatesDir = api.getPaths().templates;
  const files = fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort();
  assert.ok(files.length >= 18);
  for (const name of files) {
    const obj = JSON.parse(fs.readFileSync(path.join(templatesDir, name), "utf8"));
    assert.deepEqual(compileFile(obj, registry), compileVfxFile(obj, registry), `Compiler drift on ${name}`);
  }
});

test("Agent API and MCP expose mc3d presets and vfx_export_mc3d end-to-end", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mc3d-mcp-"));
  try {
    const created = api.createFile({ preset: "mc3d_slash", name: "MCP 3D 熔火斩" });
    assert.equal(created.ok, true);
    assert.equal(created.file.pipeline, "mc3d");

    const catalog = api.getCatalog("template");
    const mcTpl = catalog.templates.find(t => t.pipeline === "mc3d");
    assert.ok(mcTpl, "Expected at least one mc3d template in catalog");

    const outDir = path.join(dir, "mcp_mc3d_pack");
    const mcpRes = await handleRequest({
      jsonrpc: "2.0",
      id: "mc3d-exp-1",
      method: "tools/call",
      params: {
        name: "vfx_export_mc3d",
        arguments: { file: created.file, outDir, namespace: "pixvfx" }
      }
    });
    const payload = mcpRes.result.structuredContent;
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.equal(payload.validation.ok, true, JSON.stringify(payload.validation));
    assert.ok(fs.existsSync(path.join(outDir, "BP", "scripts", "pixvfx_vfx", "vfx_client_system.py")));
    assert.ok(fs.existsSync(path.join(outDir, "RP", "shaders", "glsl", "pixvfx_vfx_common.h")));

    // Invalid vfx-file must fail validation and NOT create outDir
    const badOutDir = path.join(dir, "invalid_mc3d_out");
    const badRes = await handleRequest({
      jsonrpc: "2.0",
      id: "mc3d-exp-bad",
      method: "tools/call",
      params: {
        name: "vfx_export_mc3d",
        arguments: { file: { format: "vfx-file/1", id: "bad_mc3d", name: "" }, outDir: badOutDir }
      }
    });
    assert.equal(badRes.result.structuredContent.ok, false);
    assert.ok(Array.isArray(badRes.result.structuredContent.errors) && badRes.result.structuredContent.errors.length > 0);
    assert.equal(fs.existsSync(badOutDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("makeProgressNotifier emits handoff stage immediately without throttling and initialize instructions document new capabilities", async () => {
  const events = [];
  const emit = makeProgressNotifier(event => events.push(event), "token-handoff");
  emit({ stage: "llm_wait", text: "waiting" });
  emit({ stage: "thinking", text: "throttled thinking" });
  emit({ stage: "handoff", text: "switching to code" });
  assert.equal(events.length, 2);
  assert.equal(events[1].params.progress, 2);
  assert.equal(events[1].params.message, "switching to code");

  const init = await handleRequest({
    jsonrpc: "2.0",
    id: "init-doc-check",
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  });
  const instructions = init.result.instructions;
  assert.match(instructions, /vfx_export_mc3d/);
  assert.match(instructions, /vfx:\/\/types/);
  assert.match(instructions, /resumeThinking/);
  assert.match(instructions, /resumeCode/);
  assert.match(instructions, /handoff/);
});

test("vfx_generate validates and forwards resumeThinking/resumeCode, and vfx_job supports handoff:true cleanly", async () => {
  // 1. Oversized resumeThinking (>64KB) and resumeCode (>128KB) rejected by MCP & API
  const bigThinking = await handleRequest({
    jsonrpc: "2.0",
    id: "res-think-big",
    method: "tools/call",
    params: {
      name: "vfx_generate",
      arguments: { prompt: "test", resumeThinking: "x".repeat(64 * 1024 + 1) }
    }
  });
  assert.equal(bigThinking.result.isError, true);
  assert.match(bigThinking.result.content[0].text, /resumeThinking/);

  const bigCode = await handleRequest({
    jsonrpc: "2.0",
    id: "res-code-big",
    method: "tools/call",
    params: {
      name: "vfx_generate",
      arguments: { prompt: "test", resumeCode: "x".repeat(128 * 1024 + 1) }
    }
  });
  assert.equal(bigCode.result.isError, true);
  assert.match(bigCode.result.content[0].text, /resumeCode/);

  await assert.rejects(
    () => api.generateAsset({ prompt: "test", resumeThinking: "x".repeat(64 * 1024 + 1) }),
    /resumeThinking/
  );
  await assert.rejects(
    () => api.generateAsset({ prompt: "test", resumeCode: "x".repeat(128 * 1024 + 1) }),
    /resumeCode/
  );

  // 2. Simultaneous cancel:true & handoff:true on vfx_job rejected explicitly
  const conflictJob = await handleRequest({
    jsonrpc: "2.0",
    id: "job-conflict",
    method: "tools/call",
    params: {
      name: "vfx_job",
      arguments: { jobId: "gen_any_1234", cancel: true, handoff: true }
    }
  });
  assert.equal(conflictJob.result.isError, true);
  assert.match(conflictJob.result.content[0].text, /cancel.*handoff/i);

  // 3. End-to-end resumeThinking/resumeCode passthrough + background job manual handoff
  const configPath = path.join(REPO_ROOT, "vfx-studio/projects/.ai-config.json");
  let originalConfig = null;
  try {
    originalConfig = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const paletteJson = JSON.stringify({
    name: "绯焰",
    description: "测试色板",
    colors: ["#100818", "#2a1640", "#4f2c78", "#834db8", "#b980e8", "#e3c4ff", "#ffffff"]
  });
  const capturedBodies = [];
  let modePhase = "resume";
  const mockUpstream = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const parsed = JSON.parse(raw);
      capturedBodies.push(parsed);
      if (modePhase === "handoff_first") {
        modePhase = "handoff_second";
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Step 1: design warm crimson glow ramp." } })}\n\n`);
        const t = setTimeout(() => { if (!res.writableEnded) res.end(); }, 5000);
        res.on("close", () => clearTimeout(t));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: `\`\`\`json\n${paletteJson}\n\`\`\`` }],
        stop_reason: "end_turn",
        model: parsed.model
      }));
    });
  });
  await new Promise(resolve => mockUpstream.listen(0, "127.0.0.1", resolve));

  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      provider: "anthropic",
      anthropicBaseUrl: `http://127.0.0.1:${mockUpstream.address().port}`,
      anthropicApiKey: "test-ant-key",
      anthropicModel: "claude-sonnet-4-20250514"
    }, null, 2));

    // 3a. Synchronous vfx_generate with resumeThinking + resumeCode skips thinking and forwards notes
    const resumeProgress = [];
    const resumeRes = await handleRequest({
      jsonrpc: "2.0",
      id: "gen-resume-1",
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: {
          targetKind: "palette",
          prompt: "绯焰色板",
          mode: "deep",
          resumeThinking: "Use crimson core with cool violet outer rim.",
          resumeCode: "{\"name\":\"partial\"}"
        },
        _meta: { progressToken: "resume-tok" }
      }
    }, { notify: ev => resumeProgress.push(ev) });
    assert.equal(resumeRes.result.structuredContent.ok, true, JSON.stringify(resumeRes.result));
    assert.equal(resumeRes.result.structuredContent.data.name, "绯焰");
    assert.deepEqual(capturedBodies[0].thinking, { type: "disabled" });
    assert.match(capturedBodies[0].messages.at(-1).content, /crimson core with cool violet outer rim/);
    assert.ok(resumeProgress.some(ev => /已有思考方案|handoff/i.test(ev.params?.message || "")));

    // 3b. Background vfx_generate + vfx_job { handoff: true } while running + after completion
    modePhase = "handoff_first";
    const started = await handleRequest({
      jsonrpc: "2.0",
      id: "gen-bg-handoff",
      method: "tools/call",
      params: {
        name: "vfx_generate",
        arguments: { targetKind: "palette", prompt: "绯焰后台接管", mode: "deep", background: true }
      }
    });
    assert.equal(started.result.structuredContent.ok, true);
    const jobId = started.result.structuredContent.jobId;

    // Wait until background job enters thinking stage
    let polledJob = null;
    for (let i = 0; i < 120; i++) {
      const p = await handleRequest({
        jsonrpc: "2.0",
        id: `poll-think-${i}`,
        method: "tools/call",
        params: { name: "vfx_job", arguments: { jobId } }
      });
      polledJob = p.result.structuredContent;
      if (polledJob.progress?.stage === "thinking" || polledJob.status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(polledJob.status, "running", JSON.stringify(polledJob));
    assert.equal(polledJob.progress.stage, "thinking");

    // Trigger manual handoff while running
    const handoffRes = await handleRequest({
      jsonrpc: "2.0",
      id: "job-handoff-run",
      method: "tools/call",
      params: { name: "vfx_job", arguments: { jobId, handoff: true } }
    });
    assert.equal(handoffRes.result.structuredContent.ok, true);
    assert.equal(handoffRes.result.structuredContent.handoffRequested, true);

    // Poll to completion
    let finalJob = handoffRes.result.structuredContent;
    for (let i = 0; i < 160 && finalJob.status === "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      const p = await handleRequest({
        jsonrpc: "2.0",
        id: `poll-done-${i}`,
        method: "tools/call",
        params: { name: "vfx_job", arguments: { jobId } }
      });
      finalJob = p.result.structuredContent;
    }
    assert.equal(finalJob.status, "done", JSON.stringify(finalJob));
    assert.equal(finalJob.handoffRequested, true);
    assert.equal(finalJob.result?.ok, true);
    assert.equal(finalJob.result?.data?.name, "绯焰");
    assert.deepEqual(capturedBodies.at(-1).thinking, { type: "disabled" });
    assert.match(capturedBodies.at(-1).messages.at(-1).content, /warm crimson glow ramp/);

    // Calling handoff:true after completion reports handoffRequested:false & handoffIgnored:true
    const lateHandoff = await handleRequest({
      jsonrpc: "2.0",
      id: "job-handoff-late",
      method: "tools/call",
      params: { name: "vfx_job", arguments: { jobId, handoff: true } }
    });
    assert.equal(lateHandoff.result.structuredContent.ok, true);
    assert.equal(lateHandoff.result.structuredContent.status, "done");
    assert.equal(lateHandoff.result.structuredContent.handoffRequested, false);
    assert.equal(lateHandoff.result.structuredContent.handoffIgnored, true);
  } finally {
    await new Promise(resolve => { mockUpstream.close(resolve); mockUpstream.closeAllConnections?.(); });
    if (originalConfig === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, originalConfig, "utf8");
  }
});

test("renderFile supports GIF, APNG, trimmed 5-engine atlas exports, and allowedRoot confinement", () => {
  const rootDir = tempDir();
  const outDir = path.join(rootDir, "out");
  const outsideDir = tempDir();
  try {
    const file = api.createFile({ preset: "impact", name: "Export Test", playback: { frames: 12, fps: 24 } }).file;
    const out = api.renderFile(file, {
      outDir,
      prefix: "exp",
      gif: true,
      apng: true,
      atlas: "all",
      trim: true,
      fps: 20,
      scale: 2,
      allowedRoot: rootDir
    });
    assert.equal(out.ok, true);
    assert.equal(out.fps, 20);
    assert.ok(out.atlas);
    assert.equal(out.atlas.trimmed, true);
    assert.equal(out.atlas.scale, 2);
    assert.deepEqual(out.atlas.formats, ["aseprite", "godot", "phaser", "unity", "css"]);

    // Invariant: out.files must stay a flat Record<string, string> of existing paths
    for (const [k, fp] of Object.entries(out.files)) {
      assert.equal(typeof fp, "string", `files.${k} must be a string path`);
      assert.ok(fs.readFileSync(fp).length > 0, `files.${k} must be non-empty on disk: ${fp}`);
    }
    const gifBuf = fs.readFileSync(out.files.gif);
    assert.equal(gifBuf.subarray(0, 6).toString("ascii"), "GIF89a");
    const apngBuf = fs.readFileSync(out.files.apng);
    assert.deepEqual([...apngBuf.subarray(1, 4)], [0x50, 0x4e, 0x47]);
    assert.ok(apngBuf.includes(Buffer.from("acTL", "ascii")));
    const atlasBuf = fs.readFileSync(out.files.atlas);
    assert.deepEqual([...atlasBuf.subarray(1, 4)], [0x50, 0x4e, 0x47]);
    const aseprite = JSON.parse(fs.readFileSync(out.files.aseprite, "utf8"));
    assert.equal(Object.keys(aseprite.frames).length, 12);
    const godot = fs.readFileSync(out.files.godot, "utf8");
    assert.match(godot, /\[gd_resource type="SpriteFrames"/);
    const phaser = JSON.parse(fs.readFileSync(out.files.phaser, "utf8"));
    assert.equal(phaser.textures[0].frames.length, 12);
    const unity = JSON.parse(fs.readFileSync(out.files.unity, "utf8"));
    assert.equal(unity.sprites.length, 12);
    const css = fs.readFileSync(out.files.css, "utf8");
    assert.match(css, /@keyframes/);

    assert.throws(
      () => api.renderFile(file, { outDir: outsideDir, allowedRoot: rootDir }),
      /escapes allowedRoot/
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("agent API inspectFile, remixFile, batchRender, and derivePalette work end-to-end", () => {
  const dir = tempDir();
  const remixDir = path.join(dir, "remixes");
  const batchDir = path.join(dir, "batch");
  const catalogPath = api.getPaths().catalog;
  let originalCatalog = null;
  try {
    originalCatalog = fs.readFileSync(catalogPath, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  try {
    const file = api.createFile({ preset: "impact", name: "API Suite", playback: { frames: 12, fps: 24 } }).file;

    // 1. inspectFile
    const report = api.inspectFile(file, { includeAudio: true, perFrame: true });
    assert.equal(report.ok, true);
    assert.equal(report.frameCount, 12);
    assert.ok(report.score >= 0 && report.score <= 100);
    assert.match(report.grade, /^[SABCD]$/);
    assert.equal(report.frames.length, 12);
    assert.ok(report.audio);

    const noAudio = api.inspectFile(file, { includeAudio: false });
    assert.equal(noAudio.audio, undefined);

    // 2. remixFile (deterministic + disk write)
    const rx = api.remixFile(file, {
      count: 3,
      seed: 99,
      palettes: ["azure", "crimson", "aurum"],
      elements: ["fire", "ice"],
      hueShift: 20,
      varySymmetry: true,
      outDir: remixDir,
      prefix: "rx",
      allowedRoot: dir
    });
    assert.equal(rx.ok, true);
    assert.equal(rx.count, 3);
    assert.equal(rx.files.length, 3);
    for (const fp of rx.files) {
      assert.ok(fs.statSync(fp).isFile());
    }

    // 3. batchRender
    const batch = api.batchRender({
      inputs: [file],
      palettes: ["azure", "crimson"],
      seeds: [101, 202],
      outDir: batchDir,
      prefix: "mat",
      gif: true,
      atlas: "godot",
      inspect: true,
      allowedRoot: dir
    });
    assert.equal(batch.ok, true);
    assert.equal(batch.count, 4);
    assert.ok(batch.contactSheetPath && fs.statSync(batch.contactSheetPath).isFile());
    assert.ok(fs.statSync(batch.manifestPath).isFile());
    assert.ok(batch.inspectSummary && typeof batch.inspectSummary.averageScore === "number");
    assert.ok(fs.statSync(batch.items[0].files.gif).isFile());
    assert.ok(fs.statSync(batch.items[0].files.godot).isFile());

    assert.throws(
      () => api.batchRender({ inputs: [file], palettes: ["azure", "crimson"], seeds: [1, 2, 3], outDir: batchDir, maxItems: 4 }),
      /exceeding maxItems/
    );

    // 4. derivePalette (preview + install)
    const drv = api.derivePalette({
      baseId: "azure",
      id: "agent_drv_warm",
      name: "派生暖青",
      preset: "shift_warm",
      hueShift: -12,
      install: true
    });
    assert.equal(drv.ok, true);
    assert.equal(drv.installed, true);
    assert.equal(drv.palette.id, "agent_drv_warm");
    assert.equal(drv.palette.colors.length, 7);
    assert.ok(api.getCustomPalettes().some(p => p.id === "agent_drv_warm"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (originalCatalog === null) fs.rmSync(catalogPath, { force: true });
    else fs.writeFileSync(catalogPath, originalCatalog, "utf8");
  }
});

test("MCP new tools vfx_inspect, vfx_remix, vfx_batch (inline image), vfx_derive_palette, and vfx_render atlas", async () => {
  const dir = tempDir();
  const renderOut = path.join(dir, "render");
  const batchOut = path.join(dir, "batch");
  try {
    const file = api.createFile({ preset: "impact", name: "MCP New", playback: { frames: 12, fps: 24 } }).file;

    // 1. vfx_inspect
    const inspected = await handleRequest({
      jsonrpc: "2.0",
      id: "m-inspect",
      method: "tools/call",
      params: { name: "vfx_inspect", arguments: { file, perFrame: true } }
    });
    assert.equal(inspected.result.isError, undefined);
    assert.equal(inspected.result.structuredContent.ok, true);
    assert.equal(inspected.result.structuredContent.frames.length, 12);

    // 2. vfx_remix
    const remixed = await handleRequest({
      jsonrpc: "2.0",
      id: "m-remix",
      method: "tools/call",
      params: {
        name: "vfx_remix",
        arguments: { file, count: 2, seed: 77, palettes: ["azure", "jade"], varySymmetry: true }
      }
    });
    assert.equal(remixed.result.isError, undefined);
    assert.equal(remixed.result.structuredContent.count, 2);

    // 3. vfx_render with gif + atlas + trim
    const rendered = await handleRequest({
      jsonrpc: "2.0",
      id: "m-render",
      method: "tools/call",
      params: {
        name: "vfx_render",
        arguments: { file, outDir: renderOut, prefix: "m", gif: true, apng: true, atlas: "aseprite,css", trim: true, scale: 2 }
      }
    });
    assert.equal(rendered.result.isError, undefined);
    assert.ok(fs.statSync(rendered.result.structuredContent.files.gif).isFile());
    assert.ok(fs.statSync(rendered.result.structuredContent.files.apng).isFile());
    assert.ok(fs.statSync(rendered.result.structuredContent.files.aseprite).isFile());
    assert.ok(fs.statSync(rendered.result.structuredContent.files.css).isFile());

    // 4. vfx_batch with integer seeds validation + inline image content
    const badSeeds = await handleRequest({
      jsonrpc: "2.0",
      id: "m-batch-bad",
      method: "tools/call",
      params: {
        name: "vfx_batch",
        arguments: { file, outDir: batchOut, seeds: [1.5] }
      }
    });
    assert.equal(badSeeds.result.isError, true);
    assert.match(badSeeds.result.content[0].text, /integers/);

    const batched = await handleRequest({
      jsonrpc: "2.0",
      id: "m-batch",
      method: "tools/call",
      params: {
        name: "vfx_batch",
        arguments: { file, outDir: batchOut, palettes: ["azure", "crimson"], seeds: [11, 22], inspect: true }
      }
    });
    assert.equal(batched.result.isError, undefined, JSON.stringify(batched.result));
    assert.equal(batched.result.content[0].type, "image");
    assert.equal(batched.result.content[0].mimeType, "image/png");
    assert.equal(batched.result.structuredContent.count, 4);

    // 5. vfx_derive_palette
    const derived = await handleRequest({
      jsonrpc: "2.0",
      id: "m-derive",
      method: "tools/call",
      params: {
        name: "vfx_derive_palette",
        arguments: { baseId: "azure", preset: "golden_hour", hueShift: -10, install: false }
      }
    });
    assert.equal(derived.result.isError, undefined);
    assert.equal(derived.result.structuredContent.ok, true);
    assert.equal(derived.result.structuredContent.palette.colors.length, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("remixFile sanitizes traversal file.id values and keeps outputs confined to outDir", () => {
  const dir = tempDir();
  const outDir = path.join(dir, "safe_out");
  try {
    const { file } = api.createFile({ preset: "impact", name: "Traversal Probe" });
    file.id = "../../../escaped_evil";
    const remixed = api.remixFile(file, { count: 2, seed: 42, outDir, allowedRoot: dir });
    assert.equal(remixed.ok, true);
    assert.equal(remixed.files.length, 2);
    for (const fp of remixed.files) {
      const rel = path.relative(outDir, fp);
      assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `path escaped outDir: ${fp}`);
      assert.ok(!path.basename(fp).includes(".."), `basename must not contain '..': ${fp}`);
      assert.ok(fs.readFileSync(fp, "utf8").length > 0);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP vfx_check_asset, vfx_install_asset, and all 11 registered resources/read work end-to-end", async () => {
  const manifestSnapshot = snapshotManifest();
  const id = `mcp_check_body_${Date.now().toString(36)}`;
  const validCode = BODY_CODE.replace(/__ID__/g, id);
  try {
    // 1. vfx_check_asset rejects unsafe code and accepts valid body code
    const badCheck = await handleRequest({
      jsonrpc: "2.0",
      id: "mcp-chk-bad",
      method: "tools/call",
      params: {
        name: "vfx_check_asset",
        arguments: { kind: "body", code: "export default { id: 'bad_x', name: 'bad', draw() { return Math.random(); } };" }
      }
    });
    assert.equal(badCheck.result.structuredContent.ok, false);
    assert.equal(badCheck.result.structuredContent.stage, "static");

    const goodCheck = await handleRequest({
      jsonrpc: "2.0",
      id: "mcp-chk-ok",
      method: "tools/call",
      params: {
        name: "vfx_check_asset",
        arguments: { kind: "body", code: validCode }
      }
    });
    assert.equal(goodCheck.result.isError, undefined);
    assert.equal(goodCheck.result.structuredContent.ok, true);
    assert.equal(goodCheck.result.structuredContent.meta.id, id);

    // 2. vfx_install_asset installs verified asset and cleans up via finally
    const installed = await handleRequest({
      jsonrpc: "2.0",
      id: "mcp-inst-ok",
      method: "tools/call",
      params: {
        name: "vfx_install_asset",
        arguments: { kind: "body", id, code: validCode }
      }
    });
    assert.equal(installed.result.isError, undefined, JSON.stringify(installed.result));
    assert.equal(installed.result.structuredContent.ok, true);
    assert.ok(fs.readFileSync(path.join(api.getPaths().generated, "body", `${id}.js`), "utf8").includes(id));

    // 3. resources/list exposes all existing resources (always schema, types, agents) and resources/read returns valid content for each
    const { skill: skillDir, sdk: sdkDir, repoRoot, schema: schemaPath } = api.getPaths();
    const allPossibleResources = [
      ["vfx://skill", path.join(skillDir, "SKILL.md")],
      ["vfx://skill/body-design", path.join(skillDir, "subskills", "body-design", "SKILL.md")],
      ["vfx://skill/texture-design", path.join(skillDir, "subskills", "texture-design", "SKILL.md")],
      ["vfx://skill/trait-design", path.join(skillDir, "subskills", "trait-design", "SKILL.md")],
      ["vfx://skill/element-design", path.join(skillDir, "subskills", "element-design", "SKILL.md")],
      ["vfx://skill/audio-design", path.join(skillDir, "subskills", "audio-design", "SKILL.md")],
      ["vfx://schema/vfx-file", schemaPath],
      ["vfx://types", path.join(sdkDir, "types.d.ts")],
      ["vfx://docs/postfx", path.join(repoRoot, "vfx-studio", "docs", "fullscreen_postfx_principles.md")],
      ["vfx://docs/minecraft-bridge", path.join(repoRoot, "vfx-studio", "docs", "minecraft-bridge.md")],
      ["vfx://agent-api", path.join(repoRoot, "vfx-studio", "agent", "README.md")],
      ["vfx://agents", path.join(repoRoot, "AGENTS.md")]
    ];
    const expectedUris = allPossibleResources.filter(([, fp]) => fs.existsSync(fp)).map(([uri]) => uri);
    assert.ok(expectedUris.includes("vfx://schema/vfx-file"));
    assert.ok(expectedUris.includes("vfx://types"));
    assert.ok(expectedUris.includes("vfx://agents"));
    const listed = await handleRequest({ jsonrpc: "2.0", id: "res-list", method: "resources/list", params: {} });
    assert.equal(listed.result.resources.length, expectedUris.length);
    const listedUris = listed.result.resources.map(r => r.uri);
    assert.deepEqual(listedUris, expectedUris);

    for (let i = 0; i < expectedUris.length; i++) {
      const uri = expectedUris[i];
      const readRes = await handleRequest({
        jsonrpc: "2.0",
        id: `res-read-${i}`,
        method: "resources/read",
        params: { uri }
      });
      assert.equal(readRes.error, undefined, `resources/read failed for ${uri}`);
      const content = readRes.result.contents[0];
      assert.equal(content.uri, uri);
      assert.ok(typeof content.text === "string" && content.text.trim().length > 50, `empty content for ${uri}`);
      if (uri === "vfx://schema/vfx-file") {
        const schemaJson = JSON.parse(content.text);
        assert.ok(schemaJson.properties && schemaJson.properties.format);
      }
    }
  } finally {
    deleteGeneratedAsset("body", id);
    restoreManifest(manifestSnapshot);
  }
});

test("Wave 2A agent contracts: vfx_create metadata, vfx_preview structuredContent, installPalette description, exportMc3dFile allowedRoot, vfx_batch anchor/loop/impacts, sandbox audio/palette checks", async () => {
  const dir = tempDir();
  const outsideDir = tempDir();
  const mc3dOut = path.join(dir, "mc3d_out");
  const batchOut = path.join(dir, "batch_out");
  const catalogPath = api.getPaths().catalog;
  let originalCatalog = null;
  try {
    originalCatalog = fs.readFileSync(catalogPath, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  try {
    // 1. vfx_create accepts id, category, subtype
    const created = await handleRequest({
      jsonrpc: "2.0",
      id: "w2a-create",
      method: "tools/call",
      params: {
        name: "vfx_create",
        arguments: {
          preset: "curve",
          id: "custom_slash_id",
          name: "定制斩击",
          category: "attack",
          subtype: "slash",
          playback: { frames: 12, fps: 24, mode: "loop" },
          anchor: { type: "ground", offset: [16, -32], scale: 1 }
        }
      }
    });
    assert.equal(created.result.isError, undefined, JSON.stringify(created.result));
    const createdFile = created.result.structuredContent.file;
    assert.equal(createdFile.id, "custom_slash_id");
    assert.equal(createdFile.category, "attack");
    assert.equal(createdFile.subtype, "slash");

    // 2. vfx_preview returns structuredContent alongside image & text
    const preview = await handleRequest({
      jsonrpc: "2.0",
      id: "w2a-preview",
      method: "tools/call",
      params: { name: "vfx_preview", arguments: { file: createdFile, frames: 4, scale: 1 } }
    });
    assert.equal(preview.result.isError, undefined);
    assert.equal(preview.result.content[0].type, "image");
    assert.ok(preview.result.structuredContent, "vfx_preview must return structuredContent");
    assert.equal(preview.result.structuredContent.layer, "front");
    assert.equal(preview.result.structuredContent.frames.length, 4);

    // 3. installPalette preserves description via API and MCP
    const palColors = ["#0a0610", "#1e1230", "#3a245c", "#624098", "#946cd4", "#c8aef8", "#f6f0ff"];
    const badDesc = api.installPalette({ id: "bad_desc_pal", name: "Bad Desc", description: 123, colors: palColors });
    assert.equal(badDesc.ok, false);

    const mcpPal = await handleRequest({
      jsonrpc: "2.0",
      id: "w2a-pal",
      method: "tools/call",
      params: {
        name: "vfx_install_palette",
        arguments: {
          id: "mcp_desc_pal",
          name: "描述色板",
          description: "暗紫星辉七阶色板",
          colors: palColors
        }
      }
    });
    assert.equal(mcpPal.result.isError, undefined);
    assert.equal(mcpPal.result.structuredContent.palette.description, "暗紫星辉七阶色板");
    const savedPal = api.getCustomPalettes().find(p => p.id === "mcp_desc_pal");
    assert.equal(savedPal?.description, "暗紫星辉七阶色板");

    // 4. exportMc3dFile enforces allowedRoot
    const mc3dFile = api.createFile({ preset: "mc3d_slash", name: "AllowedRoot Probe" }).file;
    assert.throws(
      () => api.exportMc3dFile(mc3dFile, { outDir: outsideDir, allowedRoot: dir, namespace: "pixtest" }),
      /escapes allowedRoot/i
    );
    const mc3dOk = api.exportMc3dFile(mc3dFile, { outDir: mc3dOut, allowedRoot: dir, namespace: "pixtest" });
    assert.equal(mc3dOk.ok, true);

    // 5. vfx_batch preserves anchor, loop, and impacts
    const batched = await handleRequest({
      jsonrpc: "2.0",
      id: "w2a-batch",
      method: "tools/call",
      params: {
        name: "vfx_batch",
        arguments: {
          file: createdFile,
          outDir: batchOut,
          palettes: ["azure"],
          seeds: [42],
          gif: true,
          apng: true,
          atlas: "aseprite,godot",
          inspect: true
        }
      }
    });
    assert.equal(batched.result.isError, undefined, JSON.stringify(batched.result));
    const bItem = batched.result.structuredContent.items[0];
    const aseprite = JSON.parse(fs.readFileSync(bItem.files.aseprite, "utf8"));
    assert.deepEqual(aseprite.meta.anchor, { x: 0.625, y: 0.6 });
    assert.ok(Array.isArray(aseprite.meta.vfxEvents) && aseprite.meta.vfxEvents.length > 0);
    const godot = fs.readFileSync(bItem.files.godot, "utf8");
    assert.match(godot, /"loop": true/);
    assert.match(godot, /metadata\/vfx_anchor = Vector2\(0\.625, 0\.6\)/);

    // 6. checkAsset (sandbox) rejects invalid audio.material, invalid element.audioKit, and non-monotonic element.palette
    const badBodyMat = await api.checkAsset({
      kind: "body",
      code: BODY_CODE.replace(/__ID__/g, "bad_mat_body").replace('"steel"', '"unobtanium"')
    });
    assert.equal(badBodyMat.ok, false);
    assert.match(String(badBodyMat.error), /Invalid body audio\.material/);

    const badTexMat = await api.checkAsset({
      kind: "texture",
      code: `export default {
        id: "bad_mat_tex",
        type: "texture",
        name: "坏材质笔触",
        audio: { material: "bogus_mat" },
        timeline() { return { uMin: 0, uMax: 1, alpha: 1, wMul: 1 }; },
        sample() { return 4; }
      };`
    });
    assert.equal(badTexMat.ok, false);
    assert.match(String(badTexMat.error), /Invalid texture audio\.material/);

    const badElemKit = await api.checkAsset({
      kind: "element",
      code: `export default {
        id: "bad_kit_el",
        type: "element",
        name: "坏声纹元素",
        audioKit: "nonexistent_kit",
        palette: ["#080810", "#181828", "#303050", "#545484", "#8282bc", "#b8b8ec", "#f4f4ff"],
        decorate(surf, pts) { for (const p of pts) surf.put(p.x, p.y, 4); }
      };`
    });
    assert.equal(badElemKit.ok, false);
    assert.match(String(badElemKit.error), /Invalid element audioKit/);

    const nonMonoElem = await api.checkAsset({
      kind: "element",
      code: `export default {
        id: "non_mono_el",
        type: "element",
        name: "非单调元素",
        audioKit: "fire",
        palette: ["#ffffff", "#d0d0d0", "#a0a0a0", "#707070", "#404040", "#202020", "#080808"],
        decorate(surf, pts) { for (const p of pts) surf.put(p.x, p.y, 4); }
      };`
    });
    assert.equal(nonMonoElem.ok, false);
    assert.match(String(nonMonoElem.error), /luminance-monotonic/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    if (originalCatalog === null) fs.rmSync(catalogPath, { force: true });
    else fs.writeFileSync(catalogPath, originalCatalog, "utf8");
  }
});

test("GraphStore.spawnNode auto-promotes pixel project to mc3d when spawning mc_shader", async () => {
  const { GraphStore } = await import("../app/graph-state.js");
  const { createVfxFile, validateVfxFile } = await import("../sdk/core/vfx-file.js");
  const { createRegistry } = await import("../sdk/assets/registry.js");
  const reg = createRegistry();
  const store = new GraphStore(createVfxFile("blank"));
  assert.equal(store.file.pipeline, "pixel");
  store.spawnNode("mc_shader", "mc_energy_mesh", 120, 120, reg);
  assert.equal(store.file.pipeline, "mc3d");
  const res = validateVfxFile(store.file, reg);
  assert.equal(res.ok, true, `expected auto-promoted mc3d project to validate, got: ${res.errors.join("; ")}`);
  store.undo();
  assert.equal(store.file.pipeline, "pixel");
});

test("Agent API & MCP expose 2,600+ paginated/filterable templates, getTemplate, template:<id> inputs, and vfx_create({ template })", async () => {
  const catAll = api.getCatalog("all");
  assert.ok(catAll.templateCount >= 2600, `Expected templateCount >= 2600, got ${catAll.templateCount}`);
  assert.ok(catAll.templates.length <= 50 && catAll.templates.length >= 26, "Default catalog should cap template page size to protect LLM context");
  assert.equal(catAll.templatePagination.hasMore, true);

  const mcPage = api.searchTemplates({ pipeline: "mc3d", limit: 20, offset: 0 });
  assert.ok(mcPage.filtered >= 400);
  assert.equal(mcPage.templates.length, 20);
  assert.ok(mcPage.templates.every(t => t.pipeline === "mc3d"));

  const zeroPage = api.searchTemplates({ limit: 0 });
  assert.equal(zeroPage.limit, 0);
  assert.equal(zeroPage.templates.length, 0);
  assert.ok(zeroPage.total >= 2600);

  const blankTplCreate = api.createFile({ template: "   " });
  assert.equal(blankTplCreate.ok, false);
  assert.equal(blankTplCreate.file, null);
  assert.ok(blankTplCreate.errors.length > 0);

  const procMeta = api.searchTemplates({ pipeline: "pixel", offset: 30, limit: 1 }).templates[0];
  assert.ok(procMeta && !procMeta.curated);
  const fetched = api.getTemplate(procMeta.id);
  assert.equal(fetched.ok, true);
  assert.equal(fetched.file.format, "vfx-file/1");

  const valRef = api.validateFile(`template:${procMeta.id}`);
  assert.equal(valRef.ok, true, JSON.stringify(valRef.errors));

  const created = api.createFile({ template: procMeta.id, name: "代理克隆模板" });
  assert.equal(created.ok, true, JSON.stringify(created.errors));
  assert.equal(created.file.name, "代理克隆模板");

  // MCP vfx_catalog filter/pagination & vfx_create({ template })
  const mcpCat = await handleRequest({
    jsonrpc: "2.0",
    id: "tpl-cat-1",
    method: "tools/call",
    params: { name: "vfx_catalog", arguments: { type: "template", pipeline: "mc3d", limit: 15, offset: 0 } }
  });
  const scCat = mcpCat.result.structuredContent;
  assert.ok(scCat.templateCount >= 2600);
  assert.equal(scCat.templates.length, 15);
  assert.ok(scCat.templates.every(t => t.pipeline === "mc3d"));

  const mcpCreate = await handleRequest({
    jsonrpc: "2.0",
    id: "tpl-create-1",
    method: "tools/call",
    params: { name: "vfx_create", arguments: { template: procMeta.id, name: "MCP 模板克隆" } }
  });
  const scCreate = mcpCreate.result.structuredContent;
  assert.equal(scCreate.ok, true);
  assert.equal(scCreate.file.name, "MCP 模板克隆");
});

test("Agent API & MCP expose 8,200+ built-in nodes with context-protected default catalog and filtered/paginated queries", async () => {
  const catAll = api.getCatalog("all");
  assert.ok(catAll.assetCount >= 8200, `Expected assetCount >= 8200, got ${catAll.assetCount}`);
  assert.equal(catAll.assetStats.builtin, 8200);
  assert.equal(catAll.assetStats.curated, 82);
  assert.equal(catAll.assetStats.procedural, 8118);
  assert.equal(catAll.assetStats.byType.texture.builtin, 900);
  assert.equal(catAll.assetStats.byType.body.builtin, 1400);
  assert.equal(catAll.assetStats.byType.trait.builtin, 1300);
  assert.equal(catAll.assetStats.byType.element.builtin, 1100);
  assert.equal(catAll.assetStats.byType.palette.builtin, 2300);
  assert.equal(catAll.assetStats.byType.mc_shader.builtin, 600);
  assert.equal(catAll.assetStats.byType.mc_postfx.builtin, 600);

  const customCount = catAll.customPalettes.length;
  assert.equal(catAll.textures.length, 9);
  assert.equal(catAll.bodies.length, 14);
  assert.equal(catAll.traits.length, 13);
  assert.equal(catAll.elementAssets.length, 11);
  assert.equal(catAll.palettes.length, 23 + customCount);
  assert.equal(catAll.mcShaders.length, 6);
  assert.equal(catAll.mcPostfx.length, 6);

  const bodyPage = api.getCatalog("body", { family: "hit_burst", q: "razor", offset: 0, limit: 10 });
  assert.equal(bodyPage.total, 1400);
  assert.ok(bodyPage.filtered >= 5 && bodyPage.filtered <= 100);
  assert.ok(bodyPage.bodies.length > 0 && bodyPage.bodies.length <= 10);
  assert.ok(bodyPage.bodies.every(b => b.family === "hit_burst" && b.id.includes("razor")));
  assert.equal(bodyPage.assetPagination.total, 1400);
  assert.equal(bodyPage.assetPagination.filtered, bodyPage.filtered);
  assert.ok(bodyPage.facets && bodyPage.facets.families.hit_burst === bodyPage.filtered);

  const zeroPal = api.getCatalog("palette", { limit: 0 });
  assert.equal(zeroPal.limit, 0);
  assert.equal(zeroPal.palettes.length, 0);
  assert.ok(zeroPal.total >= 2300);
  assert.equal(zeroPal.hasMore, true, "limit: 0 over non-empty asset catalog must report hasMore: true");
  assert.equal(zeroPal.assetPagination.hasMore, true);

  const hugeOffsetPal = api.getCatalog("palette", { offset: "9".repeat(310), limit: 10 });
  assert.equal(hugeOffsetPal.offset, hugeOffsetPal.filtered);
  assert.equal(hugeOffsetPal.palettes.length, 0);
  assert.equal(hugeOffsetPal.hasMore, false);

  const hugeOffsetTpl = api.searchTemplates({ offset: "9".repeat(310), limit: 10 });
  assert.ok(hugeOffsetTpl.offset >= hugeOffsetTpl.filtered);
  assert.equal(hugeOffsetTpl.templates.length, 0);
  assert.equal(hugeOffsetTpl.hasMore, false);

  const curatedShaders = api.getCatalog("mc_shader", { curatedOnly: true });
  assert.equal(curatedShaders.filtered, 6);
  assert.equal(curatedShaders.mcShaders.length, 6);
  assert.ok(curatedShaders.mcShaders.every(s => s.curated === true));

  const mcpPostfx = await handleRequest({
    jsonrpc: "2.0",
    id: "cat-8200-postfx",
    method: "tools/call",
    params: { name: "vfx_catalog", arguments: { type: "mc_postfx", family: "mc_bloom", tag: "razor", limit: 8, offset: 0 } }
  });
  assert.equal(mcpPostfx.result.isError, undefined, JSON.stringify(mcpPostfx.result));
  const scPostfx = mcpPostfx.result.structuredContent;
  assert.ok(scPostfx.assetCount >= 8200);
  assert.equal(scPostfx.total, 600);
  assert.ok(scPostfx.mcPostfx.length > 0 && scPostfx.mcPostfx.length <= 8);
  assert.ok(scPostfx.mcPostfx.every(p => p.family === "mc_bloom" && p.stage === "bloom"));

  const mcpAll = await handleRequest({
    jsonrpc: "2.0",
    id: "cat-8200-all",
    method: "tools/call",
    params: { name: "vfx_catalog", arguments: { type: "all" } }
  });
  const scAll = mcpAll.result.structuredContent;
  assert.ok(scAll.assetCount >= 8200);
  assert.equal(scAll.bodies.length, 14);
  assert.equal(scAll.mcShaders.length, 6);
  assert.equal(scAll.mcPostfx.length, 6);
});

test("Agent API createFile preserves and validates customPalettes and trimmed palette assetIds", () => {
  const customPalettes = [
    {
      id: "inline_jade_pal",
      name: "内联翠玉",
      colors: ["#061410", "#0e2c22", "#1a4c3a", "#2b785c", "#48ac84", "#84dcba", "#e8fff6"]
    }
  ];
  const base = api.createFile({ preset: "curve", name: "基础图" }).file;
  const customGraph = structuredClone(base.graph);
  const palNode = customGraph.nodes.find(n => n.type === "palette");
  assert.ok(palNode, "Expected palette node in curve preset");
  palNode.data.assetId = "inline_jade_pal";

  const created = api.createFile({
    preset: "curve",
    name: "内联色板工程",
    graph: customGraph,
    customPalettes
  });
  assert.equal(created.ok, true, JSON.stringify(created.errors));
  assert.deepEqual(created.file.customPalettes, customPalettes);
  assert.notEqual(created.file.customPalettes, customPalettes, "customPalettes must be cloned");
  assert.equal(api.validateFile(created.file).ok, true);

  // Template creation also preserves and validates inline customPalettes + trimmed assetId matching
  const paddedGraph = structuredClone(customGraph);
  paddedGraph.nodes.find(n => n.type === "palette").data.assetId = "  inline_jade_pal  ";
  const fromTpl = api.createFile({
    template: "attack_crescent",
    name: "模板内联色板",
    graph: paddedGraph,
    customPalettes
  });
  assert.equal(fromTpl.ok, true, JSON.stringify(fromTpl.errors));
  assert.deepEqual(fromTpl.file.customPalettes, customPalettes);
  assert.equal(api.validateFile(fromTpl.file).ok, true);
});
