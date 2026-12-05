import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createPreviewServer,
  loadCatalogPalettes,
  parseArgs,
  resolvePreviewPort
} from "./vfx.mjs";
import { ensurePackageJsonEsm, tryInstallLocalCli } from "./doctor.mjs";
import { skillSyncState, syncSkill } from "./sync-skill.mjs";

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CLI_DIR, "../../..");
const CLI = path.join(CLI_DIR, "vfx.mjs");
const SYNC_SCRIPT = path.join(CLI_DIR, "sync-skill.mjs");

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000
  });
}

function httpRequest({ port, method = "GET", reqPath = "/", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("CLI rejects unknown options and missing values", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-cli-"));
  const out = path.join(dir, "impact.vfx.json");
  try {
    const unknown = run(["create", "impact", out, "--naem=broken"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown option: --naem/);

    const unknownShort = run(["create", "impact", out, "-x"]);
    assert.equal(unknownShort.status, 1);
    assert.match(unknownShort.stderr, /Unknown option: -x/);

    const missing = run(["create", "impact", out, "--name"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /requires a value/);

    const valid = run(["create", "impact", out, "--name=Review"]);
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).name, "Review");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI help exits before command validation and prints subcommand details", () => {
  const help = run(["create", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /VFX Studio SDK CLI — create/);
  assert.match(help.stdout, /--name/);

  const shortHelp = run(["render", "-h"]);
  assert.equal(shortHelp.status, 0);
  assert.match(shortHelp.stdout, /VFX Studio SDK CLI — render/);
  assert.match(shortHelp.stdout, /--prefix/);

  const helpCmd = run(["help", "preview"]);
  assert.equal(helpCmd.status, 0);
  assert.match(helpCmd.stdout, /VFX Studio SDK CLI — preview/);
});

test("CLI boolean flags do not swallow following positional arguments", () => {
  const parsed = parseArgs(["check", "--audio", "body", "asset.js"]);
  assert.equal(parsed.flags.audio, true);
  assert.deepEqual(parsed.rest, ["check", "body", "asset.js"]);

  const helpParsed = parseArgs(["--help", "create"]);
  assert.equal(helpParsed.flags.help, true);
  assert.deepEqual(helpParsed.rest, ["create"]);

  const explicitVal = run(["check", "body", "asset.js", "--audio=yes"]);
  assert.equal(explicitVal.status, 1);
  assert.match(explicitVal.stderr, /does not take a value/);
});

test("CLI validates targets and emits structured JSON errors without raw stack traces", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-cli-err-"));
  const validOut = path.join(dir, "valid.vfx.json");
  try {
    const missingValidate = run(["validate", path.join(dir, "missing.vfx.json")]);
    assert.equal(missingValidate.status, 1);
    assert.equal(JSON.parse(missingValidate.stdout).ok, false);

    const nonVfxValidate = run(["validate", path.join(dir, "random.txt")]);
    assert.equal(nonVfxValidate.status, 1);
    assert.equal(JSON.parse(nonVfxValidate.stdout).ok, false);

    const badPreset = run(["create", "not_a_preset", validOut]);
    assert.equal(badPreset.status, 1);
    assert.equal(JSON.parse(badPreset.stderr).ok, false);

    assert.equal(run(["create", "impact", validOut]).status, 0);

    const badPrefix = run(["render", validOut, dir, "--prefix=../escape"]);
    assert.equal(badPrefix.status, 1);
    assert.equal(JSON.parse(badPrefix.stderr).ok, false);

    const missingRender = run(["render", path.join(dir, "nope.vfx.json"), dir]);
    assert.equal(missingRender.status, 1);
    assert.equal(JSON.parse(missingRender.stderr).ok, false);

    const missingCheck = run(["check", "body", path.join(dir, "missing.js")]);
    assert.equal(missingCheck.status, 1);
    assert.equal(JSON.parse(missingCheck.stderr).ok, false);

    const badMode = run(["generate", "body", "fire", "--mode=ultra"]);
    assert.equal(badMode.status, 1);
    assert.equal(JSON.parse(badMode.stderr).ok, false);

    const missingPalette = run(["palette", "install", path.join(dir, "missing.json")]);
    assert.equal(missingPalette.status, 1);
    assert.equal(JSON.parse(missingPalette.stderr).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCatalogPalettes strictly filters invalid hex colors and names", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-pal-"));
  const fakeSdk = path.join(tmp, "sdk");
  const projectsDir = path.join(tmp, "projects");
  try {
    fs.mkdirSync(fakeSdk, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(path.join(projectsDir, ".catalog.json"), JSON.stringify({
      customPalettes: [
        { id: "good_pal", name: "Good", colors: ["#000000", "#111111", "#222222", "#333333", "#444444", "#555555", "#666666"] },
        { id: "bad_hex", name: "BadHex", colors: ["red", "#111111", "#222222", "#333333", "#444444", "#555555", "#666666"] },
        { id: "blank_name", name: "   ", colors: ["#000000", "#111111", "#222222", "#333333", "#444444", "#555555", "#666666"] },
        { id: "../evil", name: "BadId", colors: ["#000000", "#111111", "#222222", "#333333", "#444444", "#555555", "#666666"] }
      ]
    }), "utf8");
    const loaded = loadCatalogPalettes(fakeSdk);
    assert.deepEqual(loaded.map(p => p.id), ["good_pal"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("preview server enforces loopback Host, methods, path/symlink bounds, and clean shutdown", async () => {
  assert.equal(resolvePreviewPort(undefined), 4190);
  assert.equal(resolvePreviewPort("0"), 0);
  assert.throws(() => resolvePreviewPort("99999"), /Invalid preview port/);
  assert.throws(() => resolvePreviewPort("abc"), /Invalid preview port/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-prev-"));
  const rootDir = path.join(tmp, "sdk");
  const secretFile = path.join(tmp, "secret.txt");
  fs.mkdirSync(path.join(rootDir, "preview"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "preview", "viewer.html"), "<html>ok</html>", "utf8");
  fs.writeFileSync(secretFile, "top-secret", "utf8");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(secretFile, path.join(rootDir, "escape.txt"));
    symlinkCreated = true;
  } catch {}

  const server = createPreviewServer(rootDir);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const ok = await httpRequest({ port, reqPath: "/" });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.match(ok.body, /ok/);

    const head = await httpRequest({ port, method: "HEAD", reqPath: "/" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");

    const post = await httpRequest({ port, method: "POST", reqPath: "/" });
    assert.equal(post.status, 405);

    const foreignHost = await httpRequest({ port, reqPath: "/", headers: { host: "evil.example:4190" } });
    assert.equal(foreignHost.status, 403);

    const traversal = await httpRequest({ port, reqPath: "/%2e%2e/secret.txt" });
    assert.equal(traversal.status, 404);

    const malformed = await httpRequest({ port, reqPath: "/%E0%A4%A" });
    assert.equal(malformed.status, 400);

    if (symlinkCreated) {
      const sym = await httpRequest({ port, reqPath: "/escape.txt" });
      assert.equal(sym.status, 404);
    }
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Verify CLI preview exits cleanly on SIGTERM
  const child = spawn(process.execPath, [CLI, "preview", "0"], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  const started = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("preview start timeout")); }, 5000);
    child.stdout.on("data", chunk => {
      out += chunk.toString();
      if (out.includes("http://127.0.0.1:")) {
        clearTimeout(timer);
        resolve(out);
      }
    });
    child.on("error", err => { clearTimeout(timer); reject(err); });
  });
  assert.match(started, /http:\/\/127\.0\.0\.1:\d+\/preview\/viewer\.html/);
  const exitInfo = await new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.kill("SIGTERM");
  });
  if (process.platform === "win32") {
    assert.ok(exitInfo.code === 0 || exitInfo.signal === "SIGTERM", `Unexpected Windows exit: ${JSON.stringify(exitInfo)}`);
  } else {
    assert.equal(exitInfo.code, 0);
  }
});

test("sync-skill rejects unknown flags, filters junk files, and detects drift accurately", () => {
  const badFlag = spawnSync(process.execPath, [SYNC_SCRIPT, "--chekc"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /Unknown option: --chekc/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-sync-test-"));
  const sdkRoot = path.join(tmp, "sdk");
  const skillSrc = path.join(tmp, "agents-skill");
  const claudeSkill = path.join(tmp, "claude-skill");
  try {
    fs.mkdirSync(path.join(sdkRoot, "core"), { recursive: true });
    fs.mkdirSync(skillSrc, { recursive: true });
    fs.writeFileSync(path.join(sdkRoot, "core", "math.js"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(sdkRoot, "core", "math.test.mjs"), "test();\n", "utf8");
    fs.writeFileSync(path.join(sdkRoot, ".DS_Store"), "junk", "utf8");
    fs.writeFileSync(path.join(sdkRoot, "scratch.tmp.1"), "tmp", "utf8");
    fs.writeFileSync(path.join(skillSrc, "SKILL.md"), "# Skill\n", "utf8");

    const synced = syncSkill({ includeClaude: true, sdkRoot, skillSrc, claudeSkill });
    assert.equal(synced.ok, true);
    assert.equal(synced.files, 1);
    assert.equal(synced.claude, true);
    assert.equal(fs.existsSync(path.join(skillSrc, "sdk", ".DS_Store")), false);
    assert.equal(fs.existsSync(path.join(skillSrc, "sdk", "scratch.tmp.1")), false);
    assert.equal(fs.existsSync(path.join(skillSrc, "sdk", "core", "math.test.mjs")), false);

    // Check clean state
    const clean = skillSyncState({ includeClaude: true, sdkRoot, skillSrc, claudeSkill });
    assert.equal(clean.ok, true);

    // Introduce stale + extra + missing drift
    fs.writeFileSync(path.join(skillSrc, "sdk", "core", "math.js"), "export const x = 2;\n", "utf8");
    fs.writeFileSync(path.join(skillSrc, "sdk", "extra.js"), "extra", "utf8");
    fs.rmSync(path.join(claudeSkill, "SKILL.md"));
    const drifted = skillSyncState({ includeClaude: true, sdkRoot, skillSrc, claudeSkill });
    assert.equal(drifted.ok, false);
    assert.deepEqual(drifted.stale, ["core/math.js"]);
    assert.deepEqual(drifted.extra, ["extra.js"]);
    assert.equal(drifted.claude.ok, false);
    assert.ok(drifted.claude.missing.includes("SKILL.md"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doctor --fix protects malformed, commonjs, and standalone package.json and validates inputs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-doc-test-"));
  try {
    // 1. Malformed JSON must never be overwritten
    const badPkg = path.join(tmp, "bad.json");
    fs.writeFileSync(badPkg, "{ invalid json", "utf8");
    const badRes = ensurePackageJsonEsm({ pkgPath: badPkg, hasStudioServer: true, fix: true });
    assert.equal(badRes.status, "FAIL");
    assert.equal(fs.readFileSync(badPkg, "utf8"), "{ invalid json");

    // 2. Explicit commonjs declaration must never be flipped
    const cjsPkg = path.join(tmp, "cjs.json");
    const cjsRaw = JSON.stringify({ name: "user-app", type: "commonjs" }, null, 2);
    fs.writeFileSync(cjsPkg, cjsRaw, "utf8");
    const cjsRes = ensurePackageJsonEsm({ pkgPath: cjsPkg, hasStudioServer: true, fix: true });
    assert.equal(cjsRes.status, "WARN");
    assert.equal(fs.readFileSync(cjsPkg, "utf8"), cjsRaw);

    // 3. Standalone SDK mode must never mutate unrelated user package.json
    const standalonePkg = path.join(tmp, "standalone.json");
    const standaloneRaw = JSON.stringify({ name: "unrelated" }, null, 2);
    fs.writeFileSync(standalonePkg, standaloneRaw, "utf8");
    const standaloneRes = ensurePackageJsonEsm({ pkgPath: standalonePkg, hasStudioServer: false, fix: true });
    assert.equal(standaloneRes.status, "WARN");
    assert.equal(fs.readFileSync(standalonePkg, "utf8"), standaloneRaw);

    // 4. Repo mode safely adds type: module while preserving keys
    const repoPkg = path.join(tmp, "repo.json");
    fs.writeFileSync(repoPkg, JSON.stringify({ name: "anormal-vfx-pix", scripts: { test: "echo ok" } }, null, 2), "utf8");
    const fixedRes = ensurePackageJsonEsm({ pkgPath: repoPkg, hasStudioServer: true, fix: true });
    assert.equal(fixedRes.status, "FIXED");
    const parsed = JSON.parse(fs.readFileSync(repoPkg, "utf8"));
    assert.equal(parsed.type, "module");
    assert.equal(parsed.scripts.test, "echo ok");

    // 5. CLI allowlist rejects Object.prototype keys
    const protoRes = tryInstallLocalCli("toString", { quiet: true });
    assert.equal(protoRes.ok, false);
    assert.match(protoRes.error, /不支持/);

    // 6. Invalid --port reports clean FAIL JSON instead of crashing
    const badPort = run(["doctor", "--json", "--port=99999"]);
    assert.equal(badPort.status, 1);
    const report = JSON.parse(badPort.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.checks.some(c => c.id === "port" && c.status === "FAIL"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build-pages produces a CSP-clean subpath-safe bundle and check-repo catches Math.random()", async () => {
  const { buildPages } = await import("../../../scripts/build-pages.mjs");
  const { checkRepoFiles } = await import("../../../scripts/check-repo.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-pages-test-"));
  const outDir = path.join(tmp, "pages");
  const fakeRepo = path.join(tmp, "repo");
  try {
    const built = buildPages({ repoRoot: REPO_ROOT, outDir, check: true });
    assert.equal(built.ok, true, JSON.stringify(built.issues));
    assert.ok(built.templates >= 14);
    assert.ok(fs.existsSync(path.join(outDir, ".nojekyll")));
    assert.ok(fs.existsSync(path.join(outDir, "index.html")));
    assert.ok(fs.existsSync(path.join(outDir, "site.js")));
    assert.ok(fs.existsSync(path.join(outDir, "sdk", "preview", "viewer.html")));
    assert.ok(fs.existsSync(path.join(outDir, "sdk", "preview", "viewer.js")));
    assert.ok(!fs.existsSync(path.join(outDir, "sdk", "core", "core.test.mjs")));
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "sdk", "templates", "index.json"), "utf8"));
    assert.equal(manifest.templates.length, built.templates);

    const repoCheck = checkRepoFiles(REPO_ROOT);
    assert.equal(repoCheck.ok, true, JSON.stringify(repoCheck.issues));

    fs.mkdirSync(path.join(fakeRepo, "site"), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, "site", "bad.js"), "export const x = Math.random();\n", "utf8");
    const badCheck = checkRepoFiles(fakeRepo);
    assert.equal(badCheck.ok, false);
    assert.match(badCheck.issues[0], /Math\.random/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
