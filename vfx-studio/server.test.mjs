import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStudioServer } from "./server.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));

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
    await new Promise(resolve => server.close(resolve));
  }
}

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
  });
});

test("foreign host and origin are rejected", async () => {
  await withServer(async port => {
    assert.equal((await request(port, "/app/", { headers: { host: "evil.example" } })).status, 403);
    assert.equal((await request(port, "/api/catalog", { headers: { origin: "http://evil.example" } })).status, 403);
    assert.equal((await request(port, "/api/catalog", { headers: { origin: `http://127.0.0.1:${port + 1}` } })).status, 403);
  });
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
    });
  } finally {
    fs.rmSync(staticLink, { force: true });
    fs.rmSync(projectLink, { force: true });
    fs.rmSync(danglingLink, { force: true });
  }
});
