import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import * as api from "./api.mjs";
import { handleRequest, makeProgressNotifier } from "./mcp.mjs";
import { deleteGeneratedAsset } from "../ai/generator.mjs";
import { withFileLock } from "../sdk/node/catalog-lock.mjs";

const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(AGENT_DIR, "../..");
const MCP_PATH = path.join(AGENT_DIR, "mcp.mjs");
const CLI_PATH = path.join(REPO_ROOT, "vfx-studio/sdk/cli/vfx.mjs");

const TEST_LOCK = path.join(os.tmpdir(), "vfx-anormal-agent-test.lock");
let testLockFd = null;

async function acquireTestLock() {
  const started = Date.now();
  while (testLockFd === null) {
    try {
      testLockFd = fs.openSync(TEST_LOCK, "wx");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(TEST_LOCK).mtimeMs > 5 * 60 * 1000) {
          fs.rmSync(TEST_LOCK, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() - started > 30000) throw new Error("Timed out waiting for agent test lock");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  fs.writeFileSync(TEST_LOCK, String(process.pid), "utf8");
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
    content: fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : null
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

test("catalog exposes built-in assets and templates", () => {
  const catalog = api.getCatalog("all");
  assert.ok(catalog.bodies.some(b => b.id === "hit_burst"));
  assert.ok(catalog.palettes.length >= 13);
  assert.ok(catalog.templates.length >= 14);
  assert.ok(catalog.nodeTypes.length >= 10);
  assert.equal(catalog.format, "vfx-file/1");
});

test("custom palettes install and drive validation + preview", () => {
  const catalogPath = api.getPaths().catalog;
  const original = fs.existsSync(catalogPath) ? fs.readFileSync(catalogPath, "utf8") : null;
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
});

test("MCP handshake, resources, tools, and image content", async () => {
  const dir = tempDir();
  const outFile = path.join(dir, "mcp.vfx.json");
  const badPath = path.join(dir, "bad.txt");
  const catalogPath = api.getPaths().catalog;
  const originalCatalog = fs.existsSync(catalogPath) ? fs.readFileSync(catalogPath, "utf8") : null;
  try {
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "vfx://skill" } },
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
    assert.equal(tools.result.tools.length, 11);
    assert.ok(tools.result.tools.some(t => t.name === "vfx_job"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_install_palette"));
    assert.ok(tools.result.tools.some(t => t.name === "vfx_preview"));
    assert.ok(skill.result.contents[0].text.includes("Agent 集成入口"));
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
  const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
  const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
  const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
  const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
  const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
  const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
