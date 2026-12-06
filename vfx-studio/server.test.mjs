import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStudioServer, buildPortCandidates, listenWithFallback } from "./server.mjs";
import { createVfxFile } from "./sdk/core/vfx-file.js";
import { getElementKit } from "./sdk/audio/element_kits.js";
import { readFileIfExists } from "./sdk/node/fs-safe.mjs";
import {
  staticSafetyCheck,
  sanitizeErrorText,
  runSandboxTest,
  generateVfxAsset,
  testAiConnection,
  persistGeneratedAsset,
  deleteGeneratedAsset,
  parseCodexHttpProvider,
  buildCliTurnArgs,
  spawnSingleCliTurn,
  formatCliFailureMessage,
  formatCliTimeoutError,
  readClaudeDirectChannel,
  callOpenAiCompatible,
  callAnthropicCompatible,
  isReasoningModelName
} from "./ai/generator.mjs";
import {
  indexModuleSections,
  formatOutline,
  extractFocusedContext,
  extractLineWindow,
  parseAndApplyPatches
} from "./ai/code-indexer.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_AI_LOCK = path.join(DIR, "projects", ".vfx-test-ai.lock");
const HAS_PERMISSION_MODEL = process.allowedNodeEnvironmentFlags?.has("--permission")
  || process.allowedNodeEnvironmentFlags?.has("--experimental-permission");

function request(port, pathname, { method = "GET", headers, body: requestBody } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on("error", reject);
    if (requestBody) req.write(requestBody);
    req.end();
  });
}

async function withServer(fn) {
  const server = createStudioServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  assert.ok(server.headersTimeout <= server.requestTimeout);
  try {
    return await fn(server.address().port);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
}

async function withSharedAiConfigLock(fn) {
  fs.mkdirSync(path.dirname(SHARED_AI_LOCK), { recursive: true });
  let fd = null;
  const started = Date.now();
  while (fd === null) {
    try {
      fd = fs.openSync(SHARED_AI_LOCK, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let stFd = -1;
      try {
        stFd = fs.openSync(SHARED_AI_LOCK, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        if (Date.now() - fs.fstatSync(stFd).mtimeMs > 5 * 60 * 1000) {
          fs.closeSync(stFd);
          stFd = -1;
          const staleTmp = `${SHARED_AI_LOCK}.reclaim.${process.pid}.${Date.now()}`;
          fs.renameSync(SHARED_AI_LOCK, staleTmp);
          fs.rmSync(staleTmp, { force: true });
          continue;
        }
      } catch {} finally {
        if (stFd >= 0) {
          try { fs.closeSync(stFd); } catch {}
        }
      }
      if (Date.now() - started > 30000) throw new Error("Timed out waiting for shared AI config lock");
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  const configPath = path.join(DIR, "projects", ".ai-config.json");
  const original = readFileIfExists(configPath, "utf8");
  try {
    return await fn(configPath);
  } finally {
    if (original === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, original, "utf8");
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(SHARED_AI_LOCK, { force: true }); } catch {}
  }
}

const VALID_BODY_CODE = `import { clamp } from "/sdk/core/math.js";

export default {
  id: "__ID__",
  type: "body",
  name: "测试光环",
  archetype: "impact",
  durationSec: 0.6,
  description: "server test body",
  audio: { material: "steel" },
  draw(surf, t) {
    const cx = surf.w / 2, cy = surf.h / 2;
    const p = clamp(t / this.durationSec, 0, 1);
    surf.ring(cx, cy, 8 + 30 * p, 6 + 22 * p, 4, 6, 4, 2);
    surf.disk(cx, cy, Math.max(2, 12 * (1 - p * 0.5)), 5, 0, 0);
    surf.glint(cx, cy, 16, 6);
    surf.addDarkRim(2);
    return { impact: p < 0.4 ? 0.6 : 0.2, energy: 1 - p, headX: cx, headY: cy, maxWidth: 30 };
  }
};
`;

test("static serving is limited to app and sdk", async () => {
  fs.mkdirSync(path.join(DIR, "projects"), { recursive: true });
  const probe = path.join(DIR, "projects", ".static-probe.json");
  fs.writeFileSync(probe, "{\"probe\":true}", "utf8");
  try {
    await withServer(async port => {
      assert.equal((await request(port, "/projects/.static-probe.json")).status, 404);
      assert.equal((await request(port, "/projects/.generated/manifest.json")).status, 404);
      assert.equal((await request(port, "/agent/mcp.mjs")).status, 404);
      assert.equal((await request(port, "/favicon.ico")).status, 204);
      assert.equal((await request(port, "/app/")).status, 200);
      assert.equal((await request(port, "/sdk/core/math.js")).status, 200);
    });
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

test("static serving enforces methods, HEAD semantics, and backslash/null-byte rejection", async () => {
  await withServer(async port => {
    const headRes = await request(port, "/sdk/core/math.js", { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, "");
    assert.ok(Number(headRes.headers["content-length"]) > 0);
    assert.equal(headRes.headers["x-content-type-options"], "nosniff");

    const postStatic = await request(port, "/app/", { method: "POST" });
    assert.equal(postStatic.status, 405);
    assert.equal(postStatic.headers.allow, "GET, HEAD");
    assert.equal(postStatic.headers["x-frame-options"], "DENY");

    const backslash = await request(port, "/app/foo%5c..%5c..%5cserver.mjs");
    assert.equal(backslash.status, 404);
    assert.equal(backslash.headers["x-content-type-options"], "nosniff");

    const nullByte = await request(port, "/app/index.html%00.js");
    assert.equal(nullByte.status, 404);
  });
});

test("malformed URL returns 400 without killing the server", async () => {
  await withServer(async port => {
    assert.equal((await request(port, "/%E0%A4%A")).status, 400);
    assert.equal((await request(port, "/app/")).status, 200);
  });
});

test("invalid generated asset keys are rejected", async () => {
  await withServer(async port => {
    const res = await request(port, "/api/generated/entry?kind=..%2F..&id=x", { method: "DELETE" });
    assert.equal(res.status, 400);
    assert.match(res.body, /Invalid asset kind or id/);

    const badRevert = await request(port, "/api/generated/revert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "../evil", id: "x" })
    });
    assert.equal(badRevert.status, 400);

    const missingRevert = await request(port, "/api/generated/revert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "body", id: "nonexistent_asset_xyz" })
    });
    assert.equal(missingRevert.status, 404);
  });
});

test("foreign host, mismatched port, spoofed host, and cross-site origin/fetch headers are rejected", async () => {
  await withServer(async port => {
    assert.equal((await request(port, "/app/", { headers: { host: "evil.example" } })).status, 403);
    assert.equal((await request(port, "/app/", { headers: { host: `127.0.0.1:${port + 1}` } })).status, 403);
    assert.equal((await request(port, "/app/", { headers: { host: "::1:4180" } })).status, 403);
    assert.equal((await request(port, "/app/", { headers: { host: "localhost/evil" } })).status, 403);
    assert.equal((await request(port, "/api/catalog", { headers: { origin: "http://evil.example" } })).status, 403);
    assert.equal((await request(port, "/api/catalog", { headers: { origin: `http://127.0.0.1:${port + 1}` } })).status, 403);
    assert.equal((await request(port, "/api/catalog", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  });
});

test("API JSON parsing, non-object rejection, and 413 payload limit return clean status codes", async () => {
  await withServer(async port => {
    const badJson = await request(port, "/api/fs/mkdir", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json"
    });
    assert.equal(badJson.status, 400);

    const arrayBody = await request(port, "/api/ai/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(["not", "an", "object"])
    });
    assert.equal(arrayBody.status, 400);

    // Oversized body with explicit Content-Length returns clean 413 JSON (not ECONNRESET)
    const oversized = JSON.stringify({ path: "a".repeat(2 * 1024 * 1024 + 512) });
    const tooLargeRes = await new Promise((resolve, reject) => {
      let gotRes = false;
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/api/fs/mkdir",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(oversized) }
      }, res => {
        gotRes = true;
        let body = "";
        res.setEncoding("utf8");
        res.on("data", c => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", err => {
        if (!gotRes) reject(err);
      });
      req.end(oversized);
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal(JSON.parse(tooLargeRes.body).ok, false);

    // Oversized chunked stream (no Content-Length) also returns clean 413 JSON
    const chunkedTooLargeRes = await new Promise((resolve, reject) => {
      let gotRes = false;
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/api/fs/mkdir",
        method: "POST",
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" }
      }, res => {
        gotRes = true;
        let body = "";
        res.setEncoding("utf8");
        res.on("data", c => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", err => {
        if (!gotRes) reject(err);
      });
      const chunk = "x".repeat(256 * 1024);
      req.write('{"path":"');
      for (let i = 0; i < 9; i++) req.write(chunk);
      req.end('"}');
    });
    assert.equal(chunkedTooLargeRes.status, 413);
    assert.equal(JSON.parse(chunkedTooLargeRes.body).ok, false);
  });
});

test("project filesystem endpoints sanitize paths, reject reserved names, and handle file/dir conflicts", async () => {
  const probeDir = `server-test-${Date.now().toString(36)}`;
  const fullProbeDir = path.join(DIR, "projects", probeDir);
  try {
    await withServer(async port => {
      for (const badPath of ["C:foo.vfx.json", "CON.vfx.json", "NUL/a.vfx.json", "sub/bad\u0007.vfx.json", "trailing /a.vfx.json", "trailing./a.vfx.json"]) {
        const res = await request(port, `/api/fs/file?path=${encodeURIComponent(badPath)}`);
        assert.equal(res.status, 403, `Expected 403 for ${badPath}, got ${res.status}`);
      }

      fs.mkdirSync(fullProbeDir, { recursive: true });
      const corruptFile = path.join(fullProbeDir, "corrupt.vfx.json");
      fs.writeFileSync(corruptFile, "{bad json", "utf8");

      const corruptRes = await request(port, `/api/fs/file?path=${encodeURIComponent(`${probeDir}/corrupt.vfx.json`)}`);
      assert.equal(corruptRes.status, 422);

      const mkdirConflict = await request(port, "/api/fs/mkdir", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: `${probeDir}/corrupt.vfx.json` })
      });
      assert.equal(mkdirConflict.status, 409);

      const badShapeDelete = await request(port, "/api/shapes", { method: "DELETE" });
      assert.equal(badShapeDelete.status, 400);

      const sketchRes = await request(port, "/api/shapes/sketch-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "..", curves: [] })
      });
      assert.equal(sketchRes.status, 200);
      const sketchJson = JSON.parse(sketchRes.body);
      const sketchFile = path.basename(sketchJson.relPath);
      assert.ok(!sketchFile.startsWith("."), `sketch filename must not be dotfile: ${sketchFile}`);
      fs.rmSync(path.join(DIR, "projects", ".sketch-requests", sketchFile), { force: true });
    });
  } finally {
    fs.rmSync(fullProbeDir, { recursive: true, force: true });
  }
});

test("AI config and test endpoints block CLI/model command injection, invalid URLs, and key leaks", async () => {
  await withServer(async port => {
    const badTool = await request(port, "/api/ai/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "cli", cliTool: "/bin/sh" })
    });
    assert.equal(badTool.status, 400);

    const badModelFlag = await request(port, "/api/ai/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "cli", cliTool: "claude", cliModel: "--dangerously-skip-permissions" })
    });
    assert.equal(badModelFlag.status, 400);

    const badModelShell = await request(port, "/api/ai/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "cli", cliTool: "claude", cliModel: "sonnet & whoami" })
    });
    assert.equal(badModelShell.status, 400);

    const badUrl = await request(port, "/api/ai/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai", baseUrl: "file:///etc/passwd" })
    });
    assert.equal(badUrl.status, 400);

    const badGenKind = await request(port, "/api/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetKind: "evil_kind", prompt: "test" })
    });
    assert.equal(badGenKind.status, 400);

    const tooManyFrames = await request(port, "/api/export/mp4", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ frames: Array.from({ length: 601 }, () => "AA==") })
    });
    assert.equal(tooManyFrames.status, 400);

    // Upstream echoes secret API key in HTTP 401 error body -> must be redacted
    const secretKey = ["sk", "probe", "leak", "test", "987654321"].join("-");
    const leakyUpstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Invalid key Bearer ${secretKey} (${secretKey})` } }));
    });
    await new Promise(resolve => leakyUpstream.listen(0, "127.0.0.1", resolve));
    try {
      const testRes = await request(port, "/api/ai/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          baseUrl: `http://127.0.0.1:${leakyUpstream.address().port}/v1`,
          apiKey: secretKey,
          model: "gpt-4o-mini"
        })
      });
      assert.equal(testRes.status, 200);
      const parsed = JSON.parse(testRes.body);
      assert.equal(parsed.ok, false);
      assert.ok(!parsed.error.includes(secretKey), `API key leaked in error: ${parsed.error}`);
      assert.match(parsed.error, /\[REDACTED\]/);
    } finally {
      await new Promise(resolve => {
        leakyUpstream.close(resolve);
        leakyUpstream.closeAllConnections?.();
      });
    }
  });
});

test("AI config file is written with 0600 permissions on POSIX and client disconnect aborts /api/generate upstream", async () => {
  await withSharedAiConfigLock(async configPath => {
    let upstreamAborted = false;
    let upstreamHit;
    const hitPromise = new Promise(resolve => { upstreamHit = resolve; });
    const stallingUpstream = http.createServer((req, res) => {
      req.resume();
      req.on("close", () => { upstreamAborted = true; });
      res.on("close", () => { upstreamAborted = true; });
      upstreamHit();
      // Keep connection open until aborted
    });
    await new Promise(resolve => stallingUpstream.listen(0, "127.0.0.1", resolve));
    try {
      await withServer(async port => {
        const saveRes = await request(port, "/api/ai/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "openai",
            baseUrl: `http://127.0.0.1:${stallingUpstream.address().port}/v1`,
            apiKey: ["sk", "probe", "config", "mode", "123456"].join("-"),
            model: "fake-model"
          })
        });
        assert.equal(saveRes.status, 200);
        if (process.platform !== "win32") {
          const mode = fs.statSync(configPath).mode & 0o777;
          assert.equal(mode, 0o600, `Expected 0600 permissions on .ai-config.json, got ${mode.toString(8)}`);
        }

        const genReq = http.request({
          host: "127.0.0.1",
          port,
          path: "/api/generate",
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/x-ndjson"
          }
        });
        genReq.on("error", () => {});
        genReq.end(JSON.stringify({ targetKind: "body", prompt: "abort stream test" }));

        await hitPromise;
        genReq.destroy();

        const deadline = Date.now() + 3000;
        while (!upstreamAborted && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.equal(upstreamAborted, true, "Expected upstream AI fetch to abort when HTTP client disconnects");
      });
    } finally {
      await new Promise(resolve => {
        stallingUpstream.close(resolve);
        stallingUpstream.closeAllConnections?.();
      });
    }
  });
});

test("generated module endpoint includes security headers", async () => {
  const id = `srv_hdr_${Date.now().toString(36)}`;
  const code = VALID_BODY_CODE.replace(/__ID__/g, id);
  const manifestPath = path.join(DIR, "projects", ".generated", "manifest.json");
  const prevManifest = readFileIfExists(manifestPath, "utf8");
  try {
    persistGeneratedAsset({ kind: "body", id, code, name: "测试" });
    await withServer(async port => {
      const res = await request(port, `/api/generated/module?kind=body&id=${id}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["x-frame-options"], "DENY");
    });
  } finally {
    deleteGeneratedAsset("body", id);
    if (prevManifest === null) fs.rmSync(manifestPath, { force: true });
    else fs.writeFileSync(manifestPath, prevManifest, "utf8");
  }
});

test("staticSafetyCheck blocks import traversal, side-effect imports, re-exports, unicode escapes, and comment-split bypasses", () => {
  const cases = [
    'import { clamp } from "/sdk/core/../../../tmp/math.js"; export default { id: "a", name: "a", draw(){} };',
    'import "node:fs"; export default { id: "a", name: "a", draw(){} };',
    'export * from "node:fs"; export default { id: "a", name: "a", draw(){} };',
    'const x = \\u0065val("1+1"); export default { id: "a", name: "a", draw(){ return x; } };',
    'const y = im\\u0070ort("node:fs"); export default { id: "a", name: "a", draw(){ return y; } };',
    'const z = import/*split*/("node:fs"); export default { id: "a", name: "a", draw(){ return z; } };',
    'const z = import//split\n("node:fs"); export default { id: "a", name: "a", draw(){ return z; } };',
    'const e = eval; export default { id: "a", name: "a", draw(){ return e("1"); } };',
    'const F = Function; export default { id: "a", name: "a", draw(){ return F("return 1"); } };',
    'const f = fetch; export default { id: "a", name: "a", draw(){ return f("http://127.0.0.1"); } };',
    'const b = Buffer.from("abc"); export default { id: "a", name: "a", draw(){ return b; } };',
    'Object.setPrototypeOf({}, null); export default { id: "a", name: "a", draw(){} };'
  ];
  for (const src of cases) {
    const res = staticSafetyCheck(src);
    assert.equal(res.ok, false, `Expected staticSafetyCheck to reject: ${src}`);
  }
  assert.equal(staticSafetyCheck(VALID_BODY_CODE.replace(/__ID__/g, "safe_id")).ok, true);
});

test("sanitizeErrorText redacts secrets, bearer tokens, and URL credentials", () => {
  const secret = "my-custom-secret-token-999";
  const fakeAntKey = ["sk", "ant", "1234567890abcdef"].join("-");
  const cleaned = sanitizeErrorText(
    `Failed calling https://user:pass@proxy.local/v1 with Bearer abcdef123456 and ${fakeAntKey} and ${secret}`,
    [secret]
  );
  assert.ok(!cleaned.includes(secret));
  assert.ok(!cleaned.includes("user:pass"));
  assert.ok(!cleaned.includes("abcdef123456"));
  assert.ok(!cleaned.includes(fakeAntKey));
  const withStack = sanitizeErrorText("Boom\n    at secretFn (/internal/path.mjs:42:9)\n    at main (/app.mjs:1:1)");
  assert.equal(withStack, "Boom");
  assert.equal(getElementKit("toString"), null);
  assert.equal(getElementKit("constructor"), null);
  assert.equal(getElementKit("__proto__"), null);
  assert.ok(getElementKit("fire"));
});

test("OpenAI and Anthropic SSE readers handle chunk boundaries and trailing events without final newline", async () => {
  const bodyJson = JSON.stringify({
    name: "星焰",
    description: "测试",
    colors: ["#100818", "#2a1640", "#4f2c78", "#834db8", "#b980e8", "#e3c4ff", "#ffffff"]
  });
  const half = Math.floor(bodyJson.length / 2);

  // OpenAI SSE: split right across multi-byte UTF-8 and omit trailing newline on final data line
  const oaiServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    const ev1 = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: bodyJson.slice(0, half) } }] })}\n\n`, "utf8");
    const ev2 = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: bodyJson.slice(half) }, finish_reason: "stop" }] })}`, "utf8");
    res.write(ev1.subarray(0, 12));
    setTimeout(() => {
      res.write(ev1.subarray(12));
      res.write(ev2); // no trailing \n
      res.end();
    }, 10);
  });

  // Anthropic SSE: split chunks + final text_delta without trailing newline
  const antServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    const part1 = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: bodyJson.slice(0, half) } })}\n\n`;
    const part2 = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: bodyJson.slice(half) } })}`;
    res.write(part1.slice(0, 18));
    setTimeout(() => {
      res.write(part1.slice(18));
      res.write(part2); // no trailing \n
      res.end();
    }, 10);
  });

  await new Promise(resolve => oaiServer.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => antServer.listen(0, "127.0.0.1", resolve));
  try {
    const oaiRes = await generateVfxAsset({
      targetKind: "palette",
      prompt: "星焰色板",
      configOverride: {
        provider: "openai",
        baseUrl: `http://127.0.0.1:${oaiServer.address().port}/v1`,
        apiKey: "test-key",
        model: "fake-model"
      }
    });
    assert.equal(oaiRes.ok, true, oaiRes.error);
    assert.equal(oaiRes.data.name, "星焰");
    assert.equal(oaiRes.data.colors.length, 7);

    const antRes = await generateVfxAsset({
      targetKind: "palette",
      prompt: "星焰色板",
      configOverride: {
        provider: "anthropic",
        anthropicBaseUrl: `http://127.0.0.1:${antServer.address().port}`,
        anthropicApiKey: "test-key",
        anthropicModel: "claude-sonnet-4-20250514"
      }
    });
    assert.equal(antRes.ok, true, antRes.error);
    assert.equal(antRes.data.name, "星焰");
    assert.equal(antRes.data.colors.length, 7);
  } finally {
    await new Promise(resolve => { oaiServer.close(resolve); oaiServer.closeAllConnections?.(); });
    await new Promise(resolve => { antServer.close(resolve); antServer.closeAllConnections?.(); });
  }
});

test("sandbox enforces id validation, infinite-loop hard kill, stdout isolation, and least-privilege fs read", async () => {
  // 1. Path traversal asset.id rejected inside sandbox
  const badId = await runSandboxTest(VALID_BODY_CODE.replace(/__ID__/g, "../../evil"), "body", 2000);
  assert.equal(badId.ok, false);
  assert.match(String(badId.error), /Invalid or missing string `id`/);

  // 2. Infinite loop forcefully killed within timeout
  const t0 = Date.now();
  const loopCode = 'export default { id: "loop_test", type: "body", name: "loop", durationSec: 0.6, draw() { while (true) {} } };';
  const loopRes = await runSandboxTest(loopCode, "body", 350);
  assert.equal(loopRes.ok, false);
  assert.match(String(loopRes.error), /timed out/i);
  assert.ok(Date.now() - t0 < 3000, "Sandbox timeout kill took too long");

  // 3. Stray stdout noise from untrusted code does not corrupt JSON protocol
  const noisyCode = VALID_BODY_CODE
    .replace(/__ID__/g, "noisy_ok")
    .replace("surf.addDarkRim(2);", 'console.log("{\\"fake\\":true}"); surf.addDarkRim(2);');
  const noisyRes = await runSandboxTest(noisyCode, "body", 2500);
  assert.equal(noisyRes.ok, true, noisyRes.error);
  assert.equal(noisyRes.meta.id, "noisy_ok");

  // 4. Least-privilege permission check: sandbox child cannot read generator.mjs
  if (HAS_PERMISSION_MODEL) {
    const genPath = path.join(DIR, "ai", "generator.mjs");
    const probeCode = [
      'const F = ({})["con" + "structor"]["con" + "structor"];',
      'const fs = await F("return im" + "port(\'node:" + "fs\')")();',
      `const data = fs.readFileSync(${JSON.stringify(genPath)}, "utf8");`,
      'export default { id: "gen_probe", type: "body", name: "probe", durationSec: 0.6, draw() { if (data.length) throw new Error("LEAKED"); } };'
    ].join("\n");
    const probeRes = await runSandboxTest(probeCode, "body", 2500);
    assert.equal(probeRes.ok, false);
    assert.doesNotMatch(String(probeRes.error), /LEAKED/);
    assert.match(String(probeRes.error), /restricted|ERR_ACCESS_DENIED|permissions/i);
  }
});

test("code-indexer handles URL strings, block comments, immediate @section, malformed files, and empty/CRLF patches", () => {
  const sample = [
    'import { clamp } from "/sdk/core/math.js";',
    'const URL_HINT = "https://example.com/{not-a-brace}";',
    '/* multi-line comment with } and { */',
    '// @section helper:ring | 辅助环',
    'function helperRing() {',
    '  const s = "// { not a comment }";',
    '  return s.length;',
    '}',
    'export default {',
    '  id: "idx_test",',
    '  name: "索引测试",',
    '  draw(surf, t) {',
    '    // @section draw:core',
    '    const x = helperRing();',
    '    /* } fake close */',
    '    surf.put(1, 1, x);',
    '  }',
    '};'
  ].join("\n");

  const sections = indexModuleSections(sample);
  assert.ok(sections.some(s => s.id === "helper:ring"));
  const coreSec = sections.find(s => s.id === "draw:core");
  assert.ok(coreSec, `Expected draw:core in ${JSON.stringify(sections)}`);
  // Method signature line `draw(surf, t) {` (line 12) must not be dropped
  assert.equal(coreSec.startLine, 12);
  assert.equal(coreSec.endLine, 17);
  assert.ok(formatOutline(sections).includes("[draw:core]"));

  // Malformed / unconventional file still yields fallback section
  const fallback = indexModuleSections("const a = 1;\nconst b = 2;\n");
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].id, "module");
  assert.equal(indexModuleSections(null).length, 0);
  assert.equal(formatOutline(null), "");
  assert.equal(extractFocusedContext("const x = 1;", null, null), "const x = 1;");
  assert.match(extractLineWindow("a\nb\nc", NaN, -1), /^1: a$/);

  // Empty replacement deletes matched lines
  const delPatch = "<<<SEARCH\n  const x = helperRing();\n===\n>>>";
  const delRes = parseAndApplyPatches(sample, delPatch);
  assert.equal(delRes.ok, true, delRes.error);
  assert.ok(!delRes.code.includes("const x = helperRing();"));

  // CRLF source patched cleanly with LF patch preserves CRLF
  const crlfSrc = "line1\r\nline2\r\nline3\r\n";
  const crlfRes = parseAndApplyPatches(crlfSrc, "<<<SEARCH\nline2\n===\nline2_fixed\n>>>");
  assert.equal(crlfRes.ok, true, crlfRes.error);
  assert.equal(crlfRes.code, "line1\r\nline2_fixed\r\nline3\r\n");
});

test("symbolic links cannot escape static or project roots", { skip: process.platform === "win32" }, async () => {
  fs.mkdirSync(path.join(DIR, "projects"), { recursive: true });
  const staticLink = path.join(DIR, "app", "symlink-probe.js");
  const projectLink = path.join(DIR, "projects", "symlink-probe.vfx.json");
  fs.rmSync(staticLink, { force: true });
  fs.rmSync(projectLink, { force: true });
  fs.symlinkSync("/etc/hosts", staticLink);
  fs.symlinkSync("/etc/hosts", projectLink);
  const danglingLink = path.join(DIR, "projects", "dangling-probe");
  const danglingBase = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-dangling-"));
  fs.rmSync(danglingLink, { force: true });
  fs.symlinkSync(path.join(danglingBase, "nonexistent"), danglingLink);
  try {
    await withServer(async port => {
      assert.equal((await request(port, "/app/symlink-probe.js")).status, 404);
      assert.equal((await request(port, "/api/fs/file?path=symlink-probe.vfx.json")).status, 403);
      const mkdir = await request(port, "/api/fs/mkdir", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "dangling-probe/sub" })
      });
      assert.equal(mkdir.status, 403);
      const app = await request(port, "/app/");
      assert.equal(app.status, 200);
      assert.match(app.headers["content-security-policy"], /script-src 'self'/);
      assert.equal(app.headers["x-content-type-options"], "nosniff");
      assert.equal(app.headers["x-frame-options"], "DENY");

      const viewerHtml = await request(port, "/sdk/preview/viewer.html");
      assert.equal(viewerHtml.status, 200);
      assert.match(viewerHtml.headers["content-security-policy"], /script-src 'self'/);
      assert.match(viewerHtml.body, /<script type="module" src="\.\/viewer\.js"><\/script>/);
      assert.doesNotMatch(viewerHtml.body, /<script(?![^>]*\bsrc=)[^>]*>/i);

      const viewerJs = await request(port, "/sdk/preview/viewer.js");
      assert.equal(viewerJs.status, 200);
      assert.match(viewerJs.headers["content-type"], /javascript/i);
    });
  } finally {
    fs.rmSync(staticLink, { force: true });
    fs.rmSync(projectLink, { force: true });
    fs.rmSync(danglingLink, { force: true });
    fs.rmSync(danglingBase, { recursive: true, force: true });
  }
});

test("listenWithFallback handles EADDRINUSE on 127.0.0.1, preserves ephemeral port=0, and blocks non-loopback", async () => {
  assert.deepEqual(buildPortCandidates(0), [0]);
  assert.deepEqual(buildPortCandidates("0"), [0]);
  const cands = buildPortCandidates(4180);
  assert.equal(cands[0], 4180);
  assert.equal(cands[cands.length - 1], 0);
  assert.ok(cands.length <= 10);

  // Rejects non-loopback binding attempts
  const nonLocalSrv = createStudioServer();
  await assert.rejects(
    () => listenWithFallback(nonLocalSrv, 0, "0.0.0.0"),
    err => err?.code === "ERR_NON_LOOPBACK"
  );

  // Ephemeral port=0 binds once with preferredPort=0 and no fallback
  const ephSrv = createStudioServer();
  try {
    const bound = await listenWithFallback(ephSrv, 0, "127.0.0.1");
    assert.equal(bound.preferredPort, 0);
    assert.equal(bound.fallbackFrom, null);
    assert.ok(bound.port > 0);
  } finally {
    await new Promise(resolve => { ephSrv.close(resolve); ephSrv.closeAllConnections?.(); });
  }

  // Occupied port triggers automatic fallback to next available loopback port
  const blocker = http.createServer((_req, res) => res.end("occupied"));
  await new Promise(resolve => blocker.listen(0, "127.0.0.1", resolve));
  const occupiedPort = blocker.address().port;
  const fallbackSrv = createStudioServer();
  try {
    const bound = await listenWithFallback(fallbackSrv, occupiedPort, "127.0.0.1");
    assert.notEqual(bound.port, occupiedPort);
    assert.equal(bound.preferredPort, occupiedPort);
    assert.equal(bound.fallbackFrom?.code, "EADDRINUSE");
    assert.equal(bound.fallbackFrom?.port, occupiedPort);
    const res = await request(bound.port, "/app/");
    assert.equal(res.status, 200);
  } finally {
    await new Promise(resolve => { fallbackSrv.close(resolve); fallbackSrv.closeAllConnections?.(); });
    await new Promise(resolve => { blocker.close(resolve); blocker.closeAllConnections?.(); });
  }
});

test("formatCliFailureMessage folds Claude cert warnings and redacts secrets", () => {
  const secret = ["sk", "ant", "cli", "secret", "999999"].join("-");
  const certSpam = [
    "Claude Code ignored the certificate with SHA-256 fingerprint AA:BB:CC because NODE_EXTRA_CA_CERTS can break connections that work without it.",
    "Claude Code ignored the certificate with SHA-256 fingerprint DD:EE:FF because CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP=1 is unset",
    `Fatal auth error for Bearer ${secret}`
  ].join("\n");
  const formatted = formatCliFailureMessage("claude", 1, certSpam, "", [secret]);
  assert.match(formatted, /claude 退出码 1/);
  assert.match(formatted, /Fatal auth error/);
  assert.match(formatted, /NODE_EXTRA_CA_CERTS/);
  assert.match(formatted, /2 张/);
  assert.ok(!formatted.includes(secret), `Secret leaked in CLI failure message: ${formatted}`);
  assert.match(formatted, /\[REDACTED\]/);
});

test("Anthropic thinking budget, HTTP 400 adaptation, thinking-to-code handoff, and no 3x timeout retries", async () => {
  assert.equal(isReasoningModelName("minimax-m2"), true);
  assert.equal(isReasoningModelName("kimi-k2"), true);

  // 1. Deep-mode thinking budget -> 400 budget adaptation -> auto thinking handoff -> disabled-thinking code turn
  const seenPayloads = [];
  const antHandoffServer = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      seenPayloads.push(body);
      if (seenPayloads.length === 1) {
        // First request: verify enabled thinking budget and no temperature, then return 400 requiring smaller budget
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "budget_tokens must be at most 1500" } }));
        return;
      }
      if (seenPayloads.length === 2) {
        // Second request (adapted budget): stream long thinking until auto handoff triggers
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        const longThinking = "Design arc geometry and timing carefully. ".repeat(15);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: longThinking } })}\n\n`);
        // Keep open briefly so handoff aborts it
        const t = setTimeout(() => { if (!res.writableEnded) res.end(); }, 2000);
        res.on("close", () => clearTimeout(t));
        return;
      }
      // Third request (handoff turn): thinking must be disabled and finalized_design_notes included
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: "```json\n{\"ok\":true}\n```" }],
        stop_reason: "end_turn",
        model: body.model
      }));
    });
  });
  await new Promise(resolve => antHandoffServer.listen(0, "127.0.0.1", resolve));

  // 2. Stalling servers to verify NO 3x retry on turn timeout for both Anthropic and OpenAI
  let antTimeoutHits = 0;
  const antStallServer = http.createServer((req, res) => {
    antTimeoutHits += 1;
    req.resume();
    const t = setTimeout(() => { if (!res.writableEnded) res.end(); }, 5000);
    res.on("close", () => clearTimeout(t));
  });
  let oaiTimeoutHits = 0;
  const oaiStallServer = http.createServer((req, res) => {
    oaiTimeoutHits += 1;
    req.resume();
    const t = setTimeout(() => { if (!res.writableEnded) res.end(); }, 5000);
    res.on("close", () => clearTimeout(t));
  });
  await new Promise(resolve => antStallServer.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => oaiStallServer.listen(0, "127.0.0.1", resolve));

  try {
    const stages = [];
    const out = await callAnthropicCompatible(
      {
        anthropicBaseUrl: `http://127.0.0.1:${antHandoffServer.address().port}`,
        anthropicApiKey: "test-key",
        anthropicModel: "claude-sonnet-4-20250514"
      },
      "system prompt",
      [{ role: "user", content: "draw a flame slash" }],
      {
        mode: "deep",
        maxThinkingChars: 300,
        onProgress: ev => stages.push(ev)
      }
    );
    assert.match(out, /"ok":true/);
    assert.equal(seenPayloads.length, 3);
    assert.deepEqual(seenPayloads[0].thinking, { type: "enabled", budget_tokens: 2048 });
    assert.equal(seenPayloads[0].temperature, undefined);
    assert.ok(seenPayloads[0].max_tokens >= 2048 + 12288);
    assert.deepEqual(seenPayloads[1].thinking, { type: "enabled", budget_tokens: 1500 });
    assert.deepEqual(seenPayloads[2].thinking, { type: "disabled" });
    assert.match(seenPayloads[2].messages.at(-1).content, /<finalized_design_notes>/);
    assert.ok(stages.some(ev => ev.stage === "handoff" && ev.handoffReason === "auto_budget"));

    await assert.rejects(
      () => callAnthropicCompatible(
        {
          anthropicBaseUrl: `http://127.0.0.1:${antStallServer.address().port}`,
          anthropicApiKey: "test-key",
          anthropicModel: "claude-sonnet-4-20250514"
        },
        "sys",
        [{ role: "user", content: "ping" }],
        { mode: "fast", timeoutMs: 400 }
      ),
      /超时/
    );
    assert.equal(antTimeoutHits, 1, `Expected 1 Anthropic attempt on timeout, got ${antTimeoutHits}`);

    await assert.rejects(
      () => callOpenAiCompatible(
        {
          baseUrl: `http://127.0.0.1:${oaiStallServer.address().port}/v1`,
          apiKey: "test-key",
          model: "gpt-4o-mini"
        },
        "sys",
        [{ role: "user", content: "ping" }],
        { mode: "fast", timeoutMs: 400 }
      ),
      /超时/
    );
    assert.equal(oaiTimeoutHits, 1, `Expected 1 OpenAI attempt on timeout, got ${oaiTimeoutHits}`);
  } finally {
    await new Promise(resolve => { antHandoffServer.close(resolve); antHandoffServer.closeAllConnections?.(); });
    await new Promise(resolve => { antStallServer.close(resolve); antStallServer.closeAllConnections?.(); });
    await new Promise(resolve => { oaiStallServer.close(resolve); oaiStallServer.closeAllConnections?.(); });
  }
});

test("Codex custom provider validates 400 cleanly, does not block non-Codex saves, and fails fast on stream timeout", async () => {
  assert.equal(parseCodexHttpProvider("custom_provider-1"), "custom_provider-1");
  assert.equal(parseCodexHttpProvider("   "), "");
  assert.throws(
    () => parseCodexHttpProvider("bad;rm -rf /"),
    err => err?.status === 400 && err?.nonRetryable === true
  );

  const secret = ["sk", "codex", "secret", "123456789"].join("-");
  const failFastErr = formatCliTimeoutError("codex", 150000, `ERROR stream disconnected for Bearer ${secret}`, "", [secret]);
  assert.equal(failFastErr.nonRetryable, true);
  assert.match(failFastErr.message, /HTTP\/SSE/);
  assert.ok(!failFastErr.message.includes(secret));

  const configuredErr = formatCliTimeoutError("codex", 150000, "sampling_error=request timed out", "custom", []);
  assert.equal(configuredErr.nonRetryable, undefined);
  assert.match(configuredErr.message, /HTTP\/SSE/);

  await withSharedAiConfigLock(async () => {
    await withServer(async port => {
      const badCodex = await request(port, "/api/ai/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "cli", cliTool: "codex", codexHttpProvider: "bad id!" })
      });
      assert.equal(badCodex.status, 400);

      const goodCodex = await request(port, "/api/ai/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "cli", cliTool: "codex", codexHttpProvider: "custom_sse" })
      });
      assert.equal(goodCodex.status, 200);
      assert.equal(JSON.parse(goodCodex.body).config.codexHttpProvider, "custom_sse");

      // Saving a non-Codex provider must not be blocked by a stale invalid hidden Codex input
      const nonCodexSave = await request(port, "/api/ai/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "openai", codexHttpProvider: "stale bad!" })
      });
      assert.equal(nonCodexSave.status, 200);
      assert.equal(JSON.parse(nonCodexSave.body).config.codexHttpProvider, "custom_sse");
    });
  });
});

test("live trace streaming, manual handoff, editable thinking resume, redaction, and Claude direct channel parsing", async () => {
  // 1. readClaudeDirectChannel validation (rejects non-HTTP, ignores official Anthropic, strips [1M] suffix)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-claude-cfg-"));
  try {
    const badFile = path.join(tmpDir, "bad.json");
    fs.writeFileSync(badFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "file:///etc/passwd", ANTHROPIC_AUTH_TOKEN: "tok123456" } }));
    assert.equal(readClaudeDirectChannel({}, "fast", badFile), null);

    const officialFile = path.join(tmpDir, "official.json");
    fs.writeFileSync(officialFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_AUTH_TOKEN: "tok123456" } }));
    assert.equal(readClaudeDirectChannel({}, "fast", officialFile), null);

    const thirdPartyFile = path.join(tmpDir, "thirdparty.json");
    fs.writeFileSync(thirdPartyFile, JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://api.example.test/anthropic/",
        ANTHROPIC_AUTH_TOKEN: "tok-third-party-123456",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "MiniMax-M2[1M]"
      }
    }));
    const direct = readClaudeDirectChannel({ cliModel: "sonnet" }, "deep", thirdPartyFile);
    assert.equal(direct?.kind, "anthropic");
    assert.equal(direct?.anthropicModel, "MiniMax-M2");
    assert.equal(direct?.anthropicBaseUrl, "https://api.example.test/anthropic");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Endpoint validation + live NDJSON trace + manual handoff + secret redaction + resumeThinking
  const secretKey = ["sk", "trace", "redact", "test", "777777"].join("-");
  const paletteJson = JSON.stringify({
    name: "炽星",
    description: "测试色板",
    colors: ["#100818", "#2a1640", "#4f2c78", "#834db8", "#b980e8", "#e3c4ff", "#ffffff"]
  });
  let reqCount = 0;
  const capturedBodies = [];
  const traceUpstream = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      reqCount += 1;
      const parsed = JSON.parse(raw);
      capturedBodies.push(parsed);
      if (reqCount === 1) {
        // Hold SSE stream open in thinking phase until client calls /api/generate/handoff
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        const leakThinking = `Planning palette with secret ${secretKey} and dark rim contrast.`;
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: leakThinking } })}\n\n`);
        const t = setTimeout(() => { if (!res.writableEnded) res.end(); }, 5000);
        res.on("close", () => clearTimeout(t));
        return;
      }
      // Subsequent turns (handoff turn & resumeThinking turn) return final JSON immediately
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: `\`\`\`json\n${paletteJson}\n\`\`\`` }],
        stop_reason: "end_turn",
        model: parsed.model
      }));
    });
  });
  await new Promise(resolve => traceUpstream.listen(0, "127.0.0.1", resolve));

  try {
    await withSharedAiConfigLock(async () => {
      await withServer(async port => {
        // Validation on /api/generate/handoff and /api/generate resume fields
        const badHandoff = await request(port, "/api/generate/handoff", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId: "../bad" })
        });
        assert.equal(badHandoff.status, 400);

        const missingHandoff = await request(port, "/api/generate/handoff", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId: "gen_nonexistent_1234" })
        });
        assert.equal(missingHandoff.status, 404);

        const badResumeType = await request(port, "/api/generate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetKind: "palette", prompt: "test", resumeThinking: { nope: true } })
        });
        assert.equal(badResumeType.status, 400);

        const oversizedResume = await request(port, "/api/generate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetKind: "palette", prompt: "test", resumeThinking: "x".repeat(65 * 1024) })
        });
        assert.equal(oversizedResume.status, 400);

        // Configure Anthropic mock upstream
        const saveRes = await request(port, "/api/ai/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "anthropic",
            anthropicBaseUrl: `http://127.0.0.1:${traceUpstream.address().port}`,
            anthropicApiKey: secretKey,
            anthropicModel: "claude-sonnet-4-20250514"
          })
        });
        assert.equal(saveRes.status, 200);

        // Stream NDJSON generation, wait for thinkingDelta, trigger manual handoff, verify redaction + completion
        const ndjsonEvents = await new Promise((resolve, reject) => {
          const events = [];
          let buf = "";
          let jobId = "";
          let handoffSent = false;
          const req = http.request({
            host: "127.0.0.1",
            port,
            path: "/api/generate",
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/x-ndjson"
            }
          }, res => {
            res.setEncoding("utf8");
            res.on("data", chunk => {
              buf += chunk;
              const lines = buf.split("\n");
              buf = lines.pop() ?? "";
              for (const ln of lines) {
                if (!ln.trim()) continue;
                const ev = JSON.parse(ln);
                events.push(ev);
                if (ev.type === "meta" && ev.jobId) jobId = ev.jobId;
                if (ev.type === "progress" && ev.stage === "thinking" && jobId && !handoffSent) {
                  handoffSent = true;
                  request(port, "/api/generate/handoff", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ jobId })
                  }).catch(reject);
                }
              }
            });
            res.on("end", () => resolve(events));
          });
          req.on("error", reject);
          req.end(JSON.stringify({ targetKind: "palette", prompt: "炽星色板", mode: "deep" }));
        });

        const metaEv = ndjsonEvents.find(e => e.type === "meta");
        assert.ok(metaEv?.jobId?.startsWith("gen_"));
        const thinkingEv = ndjsonEvents.find(e => e.type === "progress" && e.stage === "thinking");
        assert.ok(thinkingEv?.thinkingDelta, "Expected live thinkingDelta trace event");
        assert.ok(!thinkingEv.thinkingDelta.includes(secretKey), "Secret key leaked in live thinkingDelta");
        assert.match(thinkingEv.thinkingDelta, /\[REDACTED\]/);
        assert.ok(ndjsonEvents.some(e => e.type === "progress" && e.stage === "handoff" && e.handoffReason === "manual"));
        const finalEv = ndjsonEvents.find(e => e.type === "result");
        assert.equal(finalEv?.data?.ok, true);
        assert.equal(finalEv?.data?.data?.name, "炽星");
        assert.deepEqual(capturedBodies[1].thinking, { type: "disabled" });

        // Editable thinking resume skips thinking directly on turn 1
        const resumeRes = await request(port, "/api/generate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/x-ndjson"
          },
          body: JSON.stringify({
            targetKind: "palette",
            prompt: "炽星色板",
            mode: "deep",
            resumeThinking: "Use warm violet to white-hot core progression."
          })
        });
        assert.equal(resumeRes.status, 200);
        const resumeEvents = resumeRes.body.trim().split("\n").map(l => JSON.parse(l));
        assert.ok(resumeEvents.some(e => e.type === "progress" && e.stage === "handoff" && e.handoffReason === "resume"));
        const resumeFinal = resumeEvents.find(e => e.type === "result");
        assert.equal(resumeFinal?.data?.ok, true);
        assert.deepEqual(capturedBodies[2].thinking, { type: "disabled" });
        assert.match(capturedBodies[2].messages.at(-1).content, /warm violet to white-hot core/);
      });
    });
  } finally {
    await new Promise(resolve => { traceUpstream.close(resolve); traceUpstream.closeAllConnections?.(); });
  }
});

test("MC3D export endpoint enforces strict path/namespace security and degrades cleanly when mc3d module is absent", async () => {
  await withServer(async port => {
    const missingFile = await request(port, "/api/export/mc3d", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ namespace: "pixvfx" })
    });
    assert.equal(missingFile.status, 400);

    const dummyFile = { format: "vfx-file/1", id: "mc_probe", name: "MC Probe" };
    for (const badSubdir of ["../escape", "sub/nested", "sub\\nested", "bad\u0000name", "CON", "NUL", ".hidden", "C:evil"]) {
      const res = await request(port, "/api/export/mc3d", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: dummyFile, outSubdir: badSubdir })
      });
      assert.equal(res.status, 403, `Expected 403 for outSubdir=${JSON.stringify(badSubdir)}, got ${res.status}`);
    }

    for (const badNs of ["../evil", "ns/slash", "ns\u0000null", "CON"]) {
      const res = await request(port, "/api/export/mc3d", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: dummyFile, namespace: badNs })
      });
      assert.equal(res.status, 400, `Expected 400 for namespace=${JSON.stringify(badNs)}, got ${res.status}`);
    }

    // Symlink containment check on POSIX
    if (process.platform !== "win32") {
      const exportsRoot = path.join(DIR, "projects", "_mc3d_exports");
      fs.mkdirSync(exportsRoot, { recursive: true });
      const symSub = path.join(exportsRoot, "sym_escape");
      fs.rmSync(symSub, { force: true });
      fs.symlinkSync(os.tmpdir(), symSub);
      try {
        const symRes = await request(port, "/api/export/mc3d", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ file: dummyFile, outSubdir: "sym_escape" })
        });
        assert.equal(symRes.status, 403);
      } finally {
        fs.rmSync(symSub, { force: true });
        try { fs.rmdirSync(exportsRoot); } catch {}
      }
    }

    // When sdk/mc3d/exporter.js is absent in isolated worktree, returns clean 501
    const hasExporter = fs.existsSync(path.join(DIR, "sdk", "mc3d", "exporter.js"));
    if (!hasExporter) {
      const res = await request(port, "/api/export/mc3d", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: dummyFile, namespace: "pixvfx", outSubdir: "safe_probe" })
      });
      assert.equal(res.status, 501);
      assert.equal(JSON.parse(res.body).ok, false);
    }
  });
});

test("SSE explicit API error after partial content is NOT silently salvaged as timeout truncation", async () => {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const partial = "x".repeat(220);
    if (req.url.includes("/messages")) {
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: partial } })}\n\n`);
      res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { message: "upstream overloaded error" } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: partial } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ error: { message: "upstream stream failure" } })}\n\n`);
    }
    res.end();
  });
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  const port = mock.address().port;
  try {
    await assert.rejects(
      () => callOpenAiCompatible(
        { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test-nosalvage-123456", model: "gpt-4o-mini" },
        "sys",
        [{ role: "user", content: "hi" }],
        { mode: "fast", allowContinue: false }
      ),
      /upstream stream failure/
    );
    await assert.rejects(
      () => callAnthropicCompatible(
        { anthropicBaseUrl: `http://127.0.0.1:${port}`, anthropicApiKey: "sk-ant-test-nosalvage-123456", anthropicModel: "claude-sonnet-4-20250514" },
        "sys",
        [{ role: "user", content: "hi" }],
        { mode: "fast", allowContinue: false }
      ),
      /upstream overloaded error/
    );
  } finally {
    await new Promise(resolve => mock.close(resolve));
  }
});

test("POST /api/export/mc3d validates vfx-file before creating directories, exports valid mc3d packs, and skips corrupt custom palettes", async () => {
  const hasExporter = fs.existsSync(path.join(DIR, "sdk", "mc3d", "exporter.js"));
  if (!hasExporter) return;

  const exportsRoot = path.join(DIR, "projects", "_mc3d_exports");
  const invalidSlug = `invalid_mc3d_${Date.now().toString(36)}`;
  const validSlug = `valid_mc3d_${Date.now().toString(36)}`;
  const invalidDir = path.join(exportsRoot, invalidSlug);
  const validDir = path.join(exportsRoot, validSlug);
  const catalogPath = path.join(DIR, "projects", ".catalog.json");
  let prevCatalog = null;
  try {
    prevCatalog = fs.readFileSync(catalogPath, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  try {
    // Inject a corrupt palette alongside a valid one to verify readCustomPalettesFromDisk skips corrupt entries safely
    fs.mkdirSync(path.join(DIR, "projects"), { recursive: true });
    fs.writeFileSync(catalogPath, JSON.stringify({
      hidden: [],
      customPalettes: [
        { id: "bad_pal", name: "Broken", colors: "not-an-array" },
        { id: "bad_len", name: "Short", colors: ["#111111"] },
        { id: "good_pal_srv", name: "好色板", colors: ["#0b0204", "#1c0808", "#3a1410", "#6b2418", "#a83a20", "#e07030", "#fff0c0"] }
      ]
    }, null, 2), "utf8");

    await withServer(async port => {
      // 1. Invalid fileObj must return 400 and must NOT create output directory on disk
      const badFile = { format: "vfx-file/1", id: "broken_mc3d", name: "" };
      const badRes = await request(port, "/api/export/mc3d", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: badFile, namespace: "pixvfx", outSubdir: invalidSlug })
      });
      assert.equal(badRes.status, 400);
      const badJson = JSON.parse(badRes.body);
      assert.equal(badJson.ok, false);
      assert.equal(badJson.error, "Validation failed");
      assert.ok(Array.isArray(badJson.errors) && badJson.errors.length > 0);
      assert.equal(fs.existsSync(invalidDir), false, "Invalid MC3D export must not create directory");

      // 2. Valid mc3d_slash file rejects non-letter-leading namespaces with HTTP 400 (never 500 or silent strip)
      const validFile = createVfxFile("mc3d_slash", { name: "服务端3D斩击" });
      for (const badNs of ["123abc", "_leading", "---"]) {
        const badNsRes = await request(port, "/api/export/mc3d", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ file: validFile, namespace: badNs, outSubdir: invalidSlug })
        });
        assert.equal(badNsRes.status, 400, `namespace=${badNs} should return 400, got ${badNsRes.status}: ${badNsRes.body}`);
      }
      assert.equal(fs.existsSync(invalidDir), false, "Invalid namespace must not create directory");

      // 3. Valid mc3d_slash file exports cleanly end-to-end
      const okRes = await request(port, "/api/export/mc3d", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: validFile, namespace: "pixvfx", outSubdir: validSlug })
      });
      assert.equal(okRes.status, 200, okRes.body);
      const okJson = JSON.parse(okRes.body);
      assert.equal(okJson.ok, true, JSON.stringify(okJson));
      assert.equal(okJson.validation?.ok, true, JSON.stringify(okJson.validation));
      assert.equal(okJson.relOutDir, `projects/_mc3d_exports/${validSlug}`);
      assert.ok(fs.existsSync(path.join(validDir, "mc3d-manifest.json")));
      assert.ok(fs.existsSync(path.join(validDir, "BP", "scripts", "pixvfx_vfx", "vfx_client_system.py")));
    });
  } finally {
    fs.rmSync(invalidDir, { recursive: true, force: true });
    fs.rmSync(validDir, { recursive: true, force: true });
    if (prevCatalog === null) fs.rmSync(catalogPath, { force: true });
    else fs.writeFileSync(catalogPath, prevCatalog, "utf8");
  }
});

test("spawnSingleCliTurn pre-aborted handoffSignal avoids TDZ/spawn, buildCliTurnArgs formats Codex flags, and testAiConnection rejects invalid codexHttpProvider", async () => {
  // 1. Pre-aborted handoffSignal resolves immediately without ReferenceError or child process spawn
  const hc = new AbortController();
  hc.abort();
  const handoffTurn = await spawnSingleCliTurn(
    {},
    "system prompt",
    [{ role: "user", content: "draw slash" }],
    {
      cli: "claude",
      allowThinkingHandoff: true,
      handoffSignal: hc.signal,
      timeoutMs: 500
    }
  );
  assert.deepEqual(handoffTurn, {
    content: "",
    thinkingText: "",
    reasoningLen: 0,
    finishReason: "thinking_handoff",
    handoffReason: "manual"
  });

  // 2. buildCliTurnArgs Codex HTTP/SSE flag construction & validation
  assert.deepEqual(
    buildCliTurnArgs({ cli: "codex", codexHttpProvider: "custom_sse_1" }),
    ["exec", "-c", "model_providers.custom_sse_1.supports_websockets=false", "-"]
  );
  assert.deepEqual(
    buildCliTurnArgs({ cli: "codex", codexHttpProvider: "" }),
    ["exec", "-"]
  );
  assert.throws(
    () => buildCliTurnArgs({ cli: "codex", codexHttpProvider: "bad;id" }),
    err => err?.status === 400 && err?.nonRetryable === true
  );
  const claudeArgs = buildCliTurnArgs({
    cli: "claude",
    validatedModel: "sonnet",
    mode: "deep",
    useStreamJson: true
  });
  assert.ok(claudeArgs.includes("--output-format") && claudeArgs.includes("stream-json"));
  assert.ok(claudeArgs.includes("--effort") && claudeArgs.includes("high"));
  assert.ok(claudeArgs.includes("--model") && claudeArgs.includes("sonnet"));

  // 3. testAiConnection rejects invalid codexHttpProvider cleanly
  const badProbe = await testAiConnection({
    provider: "cli",
    cliTool: "codex",
    codexHttpProvider: "invalid provider!"
  });
  assert.equal(badProbe.ok, false);
  assert.match(badProbe.error, /Codex provider ID/);
});

test("OpenAI forceDisableThinking preserves reasoning_effort for o3/gpt-5/gemini and keeps thinking disabled only for supported families", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      seen.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }]
      }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    for (const model of ["o3", "gpt-5", "gemini-2.5-pro"]) {
      await callOpenAiCompatible(
        { baseUrl, apiKey: "test-key", model },
        "sys",
        [{ role: "user", content: "hi" }],
        { mode: "deep", forceDisableThinking: true, allowContinue: false }
      );
    }
    for (const model of ["glm-4.5", "minimax-m2"]) {
      await callOpenAiCompatible(
        { baseUrl, apiKey: "test-key", model },
        "sys",
        [{ role: "user", content: "hi" }],
        { mode: "deep", forceDisableThinking: true, allowContinue: false }
      );
    }

    assert.equal(seen.length, 5);
    // o3, gpt-5, gemini-2.5-pro: reasoning_effort = "low", NO thinking object, NO temperature
    for (let i = 0; i < 3; i++) {
      assert.equal(seen[i].reasoning_effort, "low", `Expected reasoning_effort=low for ${seen[i].model}`);
      assert.equal(seen[i].thinking, undefined, `Unexpected thinking object for ${seen[i].model}`);
      assert.equal(seen[i].temperature, undefined, `Unexpected temperature for ${seen[i].model}`);
    }
    // glm-4.5, minimax-m2: thinking = { type: "disabled" }, temperature allowed
    for (let i = 3; i < 5; i++) {
      assert.deepEqual(seen[i].thinking, { type: "disabled" }, `Expected disabled thinking for ${seen[i].model}`);
      assert.equal(seen[i].reasoning_effort, undefined);
      assert.equal(seen[i].temperature, 0.4);
    }
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
  }
});

test("streaming manualHandoff race guard preserves visible code already received in the same SSE chunk", async () => {
  const oaiServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "brief plan" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "export default { id: 'kept_oai' };" }, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const antServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "brief plan" } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "export default { id: 'kept_ant' };" } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
    res.end();
  });
  await new Promise(resolve => oaiServer.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => antServer.listen(0, "127.0.0.1", resolve));
  try {
    const oaiHandoff = new AbortController();
    const oaiOut = await callOpenAiCompatible(
      { baseUrl: `http://127.0.0.1:${oaiServer.address().port}/v1`, apiKey: "test-key", model: "deepseek-reasoner" },
      "sys",
      [{ role: "user", content: "hi" }],
      {
        mode: "deep",
        allowContinue: false,
        handoffSignal: oaiHandoff.signal,
        onProgress: ev => {
          if (ev.stage === "thinking") oaiHandoff.abort();
        }
      }
    );
    assert.match(oaiOut, /kept_oai/);

    const antHandoff = new AbortController();
    const antOut = await callAnthropicCompatible(
      { anthropicBaseUrl: `http://127.0.0.1:${antServer.address().port}`, anthropicApiKey: "test-key", anthropicModel: "claude-sonnet-4-20250514" },
      "sys",
      [{ role: "user", content: "hi" }],
      {
        mode: "deep",
        allowContinue: false,
        handoffSignal: antHandoff.signal,
        onProgress: ev => {
          if (ev.stage === "thinking") antHandoff.abort();
        }
      }
    );
    assert.match(antOut, /kept_ant/);
  } finally {
    await new Promise(resolve => { oaiServer.close(resolve); oaiServer.closeAllConnections?.(); });
    await new Promise(resolve => { antServer.close(resolve); antServer.closeAllConnections?.(); });
  }
});

test("STATIC_CSP enables wasm-unsafe-eval and POST /api/inspect & /api/remix enforce validation, path safety, and count bounds", async () => {
  const probeDir = `server-w2b-${Date.now().toString(36)}`;
  const fullProbeDir = path.join(DIR, "projects", probeDir);
  const relFile = `${probeDir}/probe.vfx.json`;
  const fullFile = path.join(DIR, "projects", relFile);
  const sampleFile = createVfxFile("impact", { name: "Server W2B", playback: { frames: 12, fps: 24 } });
  try {
    fs.mkdirSync(fullProbeDir, { recursive: true });
    fs.writeFileSync(fullFile, JSON.stringify(sampleFile, null, 2), "utf8");

    await withServer(async port => {
      // 1. STATIC_CSP preserves script-src 'self' and enables 'wasm-unsafe-eval'
      const appRes = await request(port, "/app/");
      assert.equal(appRes.status, 200);
      assert.match(appRes.headers["content-security-policy"], /script-src 'self' 'wasm-unsafe-eval'/);

      // 2. POST /api/inspect with in-memory { file } and disk { path }
      const insFileRes = await request(port, "/api/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: sampleFile, perFrame: true })
      });
      assert.equal(insFileRes.status, 200, insFileRes.body);
      const insFileJson = JSON.parse(insFileRes.body);
      assert.equal(insFileJson.ok, true);
      assert.equal(insFileJson.report.frameCount, 12);
      assert.equal(insFileJson.report.frames.length, 12);

      const insPathRes = await request(port, "/api/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: relFile, includeAudio: false })
      });
      assert.equal(insPathRes.status, 200, insPathRes.body);
      const insPathJson = JSON.parse(insPathRes.body);
      assert.equal(insPathJson.ok, true);
      assert.equal(insPathJson.report.audio, undefined);

      // 3. POST /api/inspect rejects missing/empty path (400) and traversal/non-vfx path (403)
      const insMissing = await request(port, "/api/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({})
      });
      assert.equal(insMissing.status, 400);

      const insEmptyPath = await request(port, "/api/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "   " })
      });
      assert.equal(insEmptyPath.status, 400);

      const insEscape = await request(port, "/api/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "../server.mjs" })
      });
      assert.equal(insEscape.status, 403);

      // 4. POST /api/remix works in-memory without writing files, and enforces count 1..24 + path checks
      const beforeEntries = fs.readdirSync(fullProbeDir);
      const rxRes = await request(port, "/api/remix", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: relFile, count: 3, seed: 55, palettes: ["azure", "crimson"], varySymmetry: true })
      });
      assert.equal(rxRes.status, 200, rxRes.body);
      const rxJson = JSON.parse(rxRes.body);
      assert.equal(rxJson.ok, true);
      assert.equal(rxJson.count, 3);
      assert.equal(rxJson.variants.length, 3);
      assert.deepEqual(fs.readdirSync(fullProbeDir), beforeEntries);

      const rxTooMany = await request(port, "/api/remix", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: sampleFile, count: 25 })
      });
      assert.equal(rxTooMany.status, 400);

      const rxZero = await request(port, "/api/remix", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: sampleFile, count: 0 })
      });
      assert.equal(rxZero.status, 400);

      const rxBadPathEmpty = await request(port, "/api/remix", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "" })
      });
      assert.equal(rxBadPathEmpty.status, 400);

      const rxBadPathEscape = await request(port, "/api/remix", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "../../etc/passwd" })
      });
      assert.equal(rxBadPathEscape.status, 403);
    });
  } finally {
    fs.rmSync(fullProbeDir, { recursive: true, force: true });
  }
});

test("HTTP routes cover fs tree/move/delete/put validation, templates, generated manifest, catalog, shapes, and mc3d export via path", async () => {
  const probeDir = `server-routes-${Date.now().toString(36)}`;
  const fullProbeDir = path.join(DIR, "projects", probeDir);
  const exportsRoot = path.join(DIR, "projects", "_mc3d_exports");
  const mc3dSubdir = `route_mc3d_${Date.now().toString(36)}`;
  const fullMc3dOut = path.join(exportsRoot, mc3dSubdir);
  const catalogPath = path.join(DIR, "projects", ".catalog.json");
  const shapesPath = path.join(DIR, "projects", ".custom-shapes.json");

  const readIfExists = p => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  };

  await withSharedAiConfigLock(async () => {
    const prevCatalog = readIfExists(catalogPath);
    const prevShapes = readIfExists(shapesPath);
    try {
      await withServer(async port => {
        // 1. PUT /api/fs/file rejects invalid assetId via server registry check
        const badAssetFile = createVfxFile("impact", { name: "Invalid Asset Probe" });
        badAssetFile.graph.nodes.find(n => n.type === "palette").data.assetId = "nonexistent_pal_srv";
        const putBad = await request(port, `/api/fs/file?path=${encodeURIComponent(`${probeDir}/bad.vfx.json`)}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: badAssetFile })
        });
        assert.equal(putBad.status, 400);
        const putBadJson = JSON.parse(putBad.body);
        assert.equal(putBadJson.ok, false);
        assert.equal(putBadJson.error, "Validation failed");
        assert.match(putBadJson.errors.join(" "), /nonexistent_pal_srv/);

        // 2. Valid PUT -> GET /api/fs/tree -> POST /api/fs/move -> DELETE /api/fs/entry
        const goodFile = createVfxFile("mc3d_slash", { name: "Route Slash", playback: { frames: 12, fps: 24 } });
        const srcRel = `${probeDir}/orig.vfx.json`;
        const movedRel = `${probeDir}/moved.vfx.json`;
        const putOk = await request(port, `/api/fs/file?path=${encodeURIComponent(srcRel)}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: goodFile })
        });
        assert.equal(putOk.status, 200, putOk.body);

        const treeRes = await request(port, "/api/fs/tree");
        assert.equal(treeRes.status, 200);
        const treeJson = JSON.parse(treeRes.body);
        assert.equal(treeJson.ok, true);
        const dirNode = treeJson.entries.find(e => e.type === "folder" && e.name === probeDir);
        assert.ok(dirNode, "GET /api/fs/tree should include probeDir");
        assert.ok(dirNode.children.some(c => c.path === srcRel));

        // Invalid move target extension -> 400
        const badMove = await request(port, "/api/fs/move", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ from: srcRel, to: `${probeDir}/bad.txt` })
        });
        assert.equal(badMove.status, 400);

        const moveOk = await request(port, "/api/fs/move", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ from: srcRel, to: movedRel })
        });
        assert.equal(moveOk.status, 200, moveOk.body);
        assert.equal(JSON.parse(moveOk.body).to, movedRel);
        assert.equal((await request(port, `/api/fs/file?path=${encodeURIComponent(srcRel)}`)).status, 404);
        assert.equal((await request(port, `/api/fs/file?path=${encodeURIComponent(movedRel)}`)).status, 200);

        // 3. POST /api/export/mc3d with body.path
        const mc3dRes = await request(port, "/api/export/mc3d", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: movedRel, namespace: "srvpath", outSubdir: mc3dSubdir })
        });
        assert.equal(mc3dRes.status, 200, mc3dRes.body);
        const mc3dJson = JSON.parse(mc3dRes.body);
        assert.equal(mc3dJson.ok, true);
        assert.equal(mc3dJson.namespace, "srvpath");
        assert.equal(mc3dJson.effects.length, 1);

        // DELETE /api/fs/entry removes moved file and returns 404 afterwards
        const delOk = await request(port, `/api/fs/entry?path=${encodeURIComponent(movedRel)}`, { method: "DELETE" });
        assert.equal(delOk.status, 200, delOk.body);
        assert.equal(JSON.parse(delOk.body).deleted, movedRel);
        assert.equal((await request(port, `/api/fs/file?path=${encodeURIComponent(movedRel)}`)).status, 404);

        // 4. GET /api/templates (paginated/metadata-first), /api/templates/item, /api/templates/stats, /sdk/templates/<procedural>.vfx.json
        const tplRes = await request(port, "/api/templates");
        assert.equal(tplRes.status, 200);
        const tplJson = JSON.parse(tplRes.body);
        assert.equal(tplJson.ok, true);
        assert.ok(Array.isArray(tplJson.templates) && tplJson.templates.length >= 2600);
        assert.equal(tplJson.total, tplJson.templates.length);
        assert.equal(tplJson.templates[0].data, undefined, "Default /api/templates must omit heavy .data payload");

        const filteredTplRes = await request(port, "/api/templates?pipeline=mc3d&limit=10&offset=0");
        assert.equal(filteredTplRes.status, 200);
        const filteredTplJson = JSON.parse(filteredTplRes.body);
        assert.equal(filteredTplJson.ok, true);
        assert.equal(filteredTplJson.templates.length, 10);
        assert.ok(filteredTplJson.filtered >= 400);
        assert.ok(filteredTplJson.templates.every(t => t.pipeline === "mc3d"));

        const zeroLimitRes = await request(port, "/api/templates?limit=0");
        assert.equal(zeroLimitRes.status, 200);
        const zeroLimitJson = JSON.parse(zeroLimitRes.body);
        assert.equal(zeroLimitJson.ok, true);
        assert.equal(zeroLimitJson.limit, 0);
        assert.equal(zeroLimitJson.templates.length, 0);
        assert.ok(zeroLimitJson.total >= 2600);

        const negLimitJson = JSON.parse((await request(port, "/api/templates?limit=-1")).body);
        assert.equal(negLimitJson.ok, true);
        assert.equal(negLimitJson.limit, 0);
        assert.equal(negLimitJson.templates.length, 0);

        const nanLimitJson = JSON.parse((await request(port, "/api/templates?limit=NaN")).body);
        assert.equal(nanLimitJson.ok, true);
        assert.ok(nanLimitJson.templates.length <= 50, "Invalid non-numeric limit must stay bounded");

        const badPipeJson = JSON.parse((await request(port, "/api/templates?pipeline=__proto__")).body);
        assert.equal(badPipeJson.ok, true);
        assert.equal(badPipeJson.filtered, 0);
        assert.deepEqual(badPipeJson.facets.pipelines, {});
        assert.deepEqual(badPipeJson.facets.categories, {});

        // Root / and /app 302 redirects preserve ?template=... query string
        const rootRedir = await request(port, "/?template=tpl_attack_flame");
        assert.equal(rootRedir.status, 302);
        assert.equal(rootRedir.headers.location, "/app/?template=tpl_attack_flame");
        const appRedir = await request(port, "/app?template=tpl_attack_flame");
        assert.equal(appRedir.status, 302);
        assert.equal(appRedir.headers.location, "/app/?template=tpl_attack_flame");

        const statsRes = await request(port, "/api/templates/stats");
        assert.equal(statsRes.status, 200);
        const statsJson = JSON.parse(statsRes.body);
        assert.equal(statsJson.ok, true);
        assert.ok(statsJson.total >= 2600 && statsJson.pixel >= 2200 && statsJson.mc3d >= 400);

        const procMeta = tplJson.templates.find(t => !t.curated);
        assert.ok(procMeta, "Expected procedural templates in /api/templates");
        const itemRes = await request(port, `/api/templates/item?id=${encodeURIComponent(procMeta.id)}`);
        assert.equal(itemRes.status, 200);
        const itemJson = JSON.parse(itemRes.body);
        assert.equal(itemJson.ok, true);
        assert.equal(itemJson.template.id, procMeta.id);
        assert.equal(itemJson.template.data?.format, "vfx-file/1");

        const missingItem = await request(port, "/api/templates/item?id=nonexistent_tpl_xyz");
        assert.equal(missingItem.status, 404);

        // Dynamic /sdk/templates/<procedural>.vfx.json fallback works identically to disk files
        const dynStaticRes = await request(port, `/sdk/templates/${encodeURIComponent(procMeta.fileName)}`);
        assert.equal(dynStaticRes.status, 200);
        assert.equal(JSON.parse(dynStaticRes.body).format, "vfx-file/1");

        const manRes = await request(port, "/api/generated/manifest");
        assert.equal(manRes.status, 200);
        const manJson = JSON.parse(manRes.body);
        assert.equal(manJson.ok, true);
        assert.ok(Array.isArray(manJson.assets));

        // 5. GET / PUT /api/catalog happy path + invalid customPalette filtering
        const putCat = await request(port, "/api/catalog", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hidden: ["body:hit_burst", "body:hit_burst", 42],
            customPalettes: [
              { id: "srv_cat_good", name: "  服务端色板  ", colors: ["#080810", "#181C30", "#2C385A", "#4A6294", "#7698CE", "#B4D0F4", "#F2F8FF"] },
              { id: "srv_cat_bad", name: "Broken", colors: ["#111111"] }
            ]
          })
        });
        assert.equal(putCat.status, 200, putCat.body);
        const putCatJson = JSON.parse(putCat.body);
        assert.deepEqual(putCatJson.catalog.hidden, ["body:hit_burst"]);
        assert.equal(putCatJson.catalog.customPalettes.length, 1);
        assert.equal(putCatJson.catalog.customPalettes[0].id, "srv_cat_good");
        assert.equal(putCatJson.catalog.customPalettes[0].name, "服务端色板");
        assert.equal(putCatJson.catalog.customPalettes[0].colors[1], "#181c30");

        const getCat = await request(port, "/api/catalog");
        assert.equal(getCat.status, 200);
        const getCatJson = JSON.parse(getCat.body);
        assert.deepEqual(getCatJson.catalog, putCatJson.catalog);

        // 6. GET / POST /api/shapes happy path + validation
        const badShape = await request(port, "/api/shapes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "", curves: "not-array" })
        });
        assert.equal(badShape.status, 400);

        const shapeId = `srv_shape_${Date.now().toString(36)}`;
        const postShape = await request(port, "/api/shapes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            shape: {
              id: shapeId,
              name: "服务端测试轨迹",
              fps: 24,
              frameCount: 16,
              curves: [{ mode: "freehand", points: [[20, 64], [100, 64]], widthPeak: 12, frameStart: 0, frameEnd: 12 }]
            }
          })
        });
        assert.equal(postShape.status, 200, postShape.body);
        const postShapeJson = JSON.parse(postShape.body);
        assert.equal(postShapeJson.ok, true);
        assert.equal(postShapeJson.shape.id, shapeId);

        const getShapes = await request(port, "/api/shapes");
        assert.equal(getShapes.status, 200);
        const getShapesJson = JSON.parse(getShapes.body);
        assert.equal(getShapesJson.ok, true);
        assert.ok(getShapesJson.shapes.some(s => s.id === shapeId));

        const assetStatsRes = await request(port, "/api/assets/stats");
        assert.equal(assetStatsRes.status, 200);
        const assetStatsJson = JSON.parse(assetStatsRes.body);
        assert.equal(assetStatsJson.ok, true);
        assert.equal(assetStatsJson.builtin, 8200);
        assert.equal(assetStatsJson.curated, 82);
        assert.equal(assetStatsJson.procedural, 8118);
        assert.ok(assetStatsJson.custom >= 1, "Custom palette saved in /api/catalog should appear in /api/assets/stats");
        assert.equal(assetStatsJson.byType.texture.builtin, 900);
        assert.equal(assetStatsJson.byType.body.builtin, 1400);
        assert.equal(assetStatsJson.byType.trait.builtin, 1300);
        assert.equal(assetStatsJson.byType.element.builtin, 1100);
        assert.equal(assetStatsJson.byType.palette.builtin, 2300);
        assert.equal(assetStatsJson.byType.mc_shader.builtin, 600);
        assert.equal(assetStatsJson.byType.mc_postfx.builtin, 600);

        const palCustomRes = await request(port, "/api/assets?type=palette&q=srv_cat_good&limit=10");
        assert.equal(palCustomRes.status, 200, palCustomRes.body);
        const palCustomJson = JSON.parse(palCustomRes.body);
        assert.equal(palCustomJson.ok, true);
        assert.ok(palCustomJson.items.some(p => p.id === "srv_cat_good" && p.custom === true));

        const bodySearchRes = await request(port, "/api/assets?type=body&family=hit_burst&q=razor&offset=0&limit=5");
        assert.equal(bodySearchRes.status, 200, bodySearchRes.body);
        const bodySearchJson = JSON.parse(bodySearchRes.body);
        assert.equal(bodySearchJson.ok, true);
        assert.equal(bodySearchJson.total, 1400);
        assert.equal(bodySearchJson.items.length, 5);
        assert.ok(bodySearchJson.items.every(b => b.family === "hit_burst" && b.id.includes("razor")));

        const postfxCuratedRes = await request(port, "/api/assets?type=mc_postfx&curated=true");
        assert.equal(postfxCuratedRes.status, 200, postfxCuratedRes.body);
        const postfxCuratedJson = JSON.parse(postfxCuratedRes.body);
        assert.equal(postfxCuratedJson.ok, true);
        assert.equal(postfxCuratedJson.filtered, 6);
        assert.equal(postfxCuratedJson.items.length, 6);
        assert.ok(postfxCuratedJson.items.every(p => p.curated === true && typeof p.stage === "string"));

        const zeroAssetRes = await request(port, "/api/assets?type=mc_shader&limit=0");
        assert.equal(zeroAssetRes.status, 200);
        const zeroAssetJson = JSON.parse(zeroAssetRes.body);
        assert.equal(zeroAssetJson.items.length, 0);
        assert.equal(zeroAssetJson.total, 600);
        assert.equal(zeroAssetJson.hasMore, true, "limit=0 over non-empty assets must report hasMore=true");

        assert.equal((await request(port, "/api/assets")).status, 400);
        assert.equal((await request(port, "/api/assets?type=invalid_kind")).status, 400);
        assert.equal((await request(port, "/api/assets?type=body&offset=-1")).status, 400);
        assert.equal((await request(port, `/api/assets?type=palette&offset=${"9".repeat(310)}`)).status, 400);
        assert.equal((await request(port, `/api/assets?type=palette&limit=${"9".repeat(310)}`)).status, 400);
        assert.equal((await request(port, "/api/assets?type=body&limit=abc")).status, 400);
        assert.equal((await request(port, "/api/assets?type=body&curated=maybe")).status, 400);
      });
    } finally {
      fs.rmSync(fullProbeDir, { recursive: true, force: true });
      fs.rmSync(fullMc3dOut, { recursive: true, force: true });
      if (prevCatalog === null) fs.rmSync(catalogPath, { force: true });
      else fs.writeFileSync(catalogPath, prevCatalog, "utf8");
      if (prevShapes === null) fs.rmSync(shapesPath, { force: true });
      else fs.writeFileSync(shapesPath, prevShapes, "utf8");
    }
  });
});
