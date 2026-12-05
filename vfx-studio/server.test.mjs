import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStudioServer } from "./server.mjs";
import {
  staticSafetyCheck,
  sanitizeErrorText,
  runSandboxTest,
  generateVfxAsset,
  testAiConnection,
  persistGeneratedAsset,
  deleteGeneratedAsset
} from "./ai/generator.mjs";
import {
  indexModuleSections,
  formatOutline,
  extractFocusedContext,
  extractLineWindow,
  parseAndApplyPatches
} from "./ai/code-indexer.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_AI_LOCK = path.join(os.tmpdir(), "vfx-anormal-agent-test.lock");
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
  let fd = null;
  const started = Date.now();
  while (fd === null) {
    try {
      fd = fs.openSync(SHARED_AI_LOCK, "wx");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(SHARED_AI_LOCK).mtimeMs > 5 * 60 * 1000) {
          fs.rmSync(SHARED_AI_LOCK, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() - started > 30000) throw new Error("Timed out waiting for shared AI config lock");
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  const configPath = path.join(DIR, "projects", ".ai-config.json");
  const original = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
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
  const prevManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : null;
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
  fs.rmSync(danglingLink, { force: true });
  fs.symlinkSync(path.join(os.tmpdir(), `vfx-dangling-${Date.now()}`), danglingLink);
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
  }
});
