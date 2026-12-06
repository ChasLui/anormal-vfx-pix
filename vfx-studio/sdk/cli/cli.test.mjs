import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildFlipbookParticle,
  createPreviewServer,
  loadCatalogPalettes,
  parseArgs,
  resolvePreviewPort,
  validateBuiltInAssets,
  validateSafeSegment
} from "./vfx.mjs";
import { classifyPortCheck, ensurePackageJsonEsm, tryInstallLocalCli } from "./doctor.mjs";
import { skillSyncState, syncSkill } from "./sync-skill.mjs";
import { checkAudioEntrySections, checkNoAdhocAssetHtml, checkRepoFiles, checkZeroDependencies } from "../../../scripts/check-repo.mjs";
import { createRegistry } from "../assets/registry.js";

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
  assert.match(help.stdout, /mc3d_slash/);
  assert.match(help.stdout, /mc3d_ink/);
  assert.match(help.stdout, /mc3d_beam/);

  const listHelp = run(["list", "--help"]);
  assert.equal(listHelp.status, 0);
  assert.match(listHelp.stdout, /mcShaders/);
  assert.match(listHelp.stdout, /mcPostFx/);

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
    assert.ok(built.templates >= 2600, `Expected >= 2600 templates in buildPages, got ${built.templates}`);
    assert.equal(built.curatedTemplates, 26);
    assert.ok(fs.existsSync(path.join(outDir, ".nojekyll")));
    assert.ok(fs.existsSync(path.join(outDir, "index.html")));
    assert.ok(fs.existsSync(path.join(outDir, "site.js")));
    assert.ok(fs.existsSync(path.join(outDir, "sdk", "preview", "viewer.html")));
    assert.ok(fs.existsSync(path.join(outDir, "sdk", "preview", "viewer.js")));
    assert.ok(!fs.existsSync(path.join(outDir, "sdk", "core", "core.test.mjs")));
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "sdk", "templates", "index.json"), "utf8"));
    assert.equal(manifest.templates.length, built.templates);
    assert.equal(manifest.counts.templates, built.templates);
    assert.ok(manifest.counts.pixelTemplates >= 2200);
    assert.ok(manifest.counts.mc3dTemplates >= 400);
    const bundle = JSON.parse(fs.readFileSync(path.join(outDir, "sdk", "templates", "bundle.json"), "utf8"));
    assert.equal(Object.keys(bundle.templates).length, 26, "bundle.json must stay lightweight at curated 26 files");

    // Service Worker & Pages deployment anti-stale guarantees
    const swOut = fs.readFileSync(path.join(outDir, "sw.js"), "utf8");
    assert.match(swOut, /CACHE_VERSION="vfx-pages-[0-9a-f]{12}"/, "Built sw.js must stamp deterministic CACHE_VERSION");
    assert.match(swOut, /cache:"reload"/, "Built sw.js precacheShell must bypass browser HTTP cache");
    assert.match(swOut, /cache:"no-cache"/, "Built sw.js must revalidate HTML and mutable code assets");
    const siteJsSrc = fs.readFileSync(path.join(REPO_ROOT, "site", "site.js"), "utf8");
    const studioMainSrc = fs.readFileSync(path.join(REPO_ROOT, "vfx-studio", "app", "main.js"), "utf8");
    assert.match(siteJsSrc, /updateViaCache:\s*"none"/, "site.js must register sw.js with updateViaCache: none");
    assert.match(siteJsSrc, /controllerchange/, "site.js must handle controllerchange to refresh upgraded deploys");
    assert.match(studioMainSrc, /updateViaCache:\s*"none"/, "studio main.js must register sw.js with updateViaCache: none");
    assert.match(studioMainSrc, /controllerchange/, "studio main.js must handle controllerchange to refresh upgraded deploys");
    const pagesYml = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "pages.yml"), "utf8");
    assert.match(pagesYml, /vfx-studio\/app\/\*\*/, "pages.yml must redeploy when vfx-studio/app/** changes");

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

test("CLI mc and mc3d subcommands support help, strict flag validation, and path-traversal rejection", () => {
  const mcHelp = run(["mc", "--help"]);
  assert.equal(mcHelp.status, 0);
  assert.match(mcHelp.stdout, /VFX Studio SDK CLI — mc/);
  assert.match(mcHelp.stdout, /--pack=/);
  assert.match(mcHelp.stdout, /--split/);

  const mc3dHelp = run(["help", "mc3d"]);
  assert.equal(mc3dHelp.status, 0);
  assert.match(mc3dHelp.stdout, /VFX Studio SDK CLI — mc3d/);
  assert.match(mc3dHelp.stdout, /--no-manifest/);

  const splitParsed = parseArgs(["mc", "--split", "in.vfx.json", "out"]);
  assert.equal(splitParsed.flags.split, true);
  assert.deepEqual(splitParsed.rest, ["mc", "in.vfx.json", "out"]);

  const noManifestParsed = parseArgs(["mc3d", "--no-manifest", "in.vfx.json", "out"]);
  assert.equal(noManifestParsed.flags["no-manifest"], true);
  assert.deepEqual(noManifestParsed.rest, ["mc3d", "in.vfx.json", "out"]);

  const unknownMcFlag = run(["mc", "in.vfx.json", "out", "--bogus"]);
  assert.equal(unknownMcFlag.status, 1);
  assert.match(unknownMcFlag.stderr, /Unknown option: --bogus/);

  const unknownMc3dFlag = run(["mc3d", "in.vfx.json", "out", "--split"]);
  assert.equal(unknownMc3dFlag.status, 1);
  assert.match(unknownMc3dFlag.stderr, /Unknown option: --split/);

  const missingFrameVal = run(["mc", "in.vfx.json", "out", "--frame"]);
  assert.equal(missingFrameVal.status, 1);
  assert.match(missingFrameVal.stderr, /requires a value/);

  const boolWithVal = run(["mc3d", "in.vfx.json", "out", "--no-manifest=true"]);
  assert.equal(boolWithVal.status, 1);
  assert.match(boolWithVal.stderr, /does not take a value/);

  // Path-traversal & null-byte segment checks
  assert.ok(validateSafeSegment("../evil", "ns"));
  assert.ok(validateSafeSegment("a/b", "ns"));
  assert.ok(validateSafeSegment("a\\b", "ns"));
  assert.ok(validateSafeSegment("bad\0id", "ns"));
  assert.ok(validateSafeSegment("..", "name"));
  assert.equal(validateSafeSegment("pixvfx_01", "ns"), "");

  const badMcNs = run(["mc", "in.vfx.json", "out", "--ns=../escape"]);
  assert.equal(badMcNs.status, 1);
  assert.equal(JSON.parse(badMcNs.stderr).ok, false);

  const badMcName = run(["mc", "in.vfx.json", "out", "--name=sub/evil"]);
  assert.equal(badMcName.status, 1);
  assert.equal(JSON.parse(badMcName.stderr).ok, false);

  const badMc3dNs = run(["mc3d", "in.vfx.json", "out", "--ns=../escape"]);
  assert.equal(badMc3dNs.status, 1);
  assert.equal(JSON.parse(badMc3dNs.stderr).ok, false);

  const badFrameRange = run(["mc", "in.vfx.json", "out", "--frame=512"]);
  assert.equal(badFrameRange.status, 1);
  assert.equal(JSON.parse(badFrameRange.stderr).ok, false);

  const badAnchor = run(["mc", "in.vfx.json", "out", "--anchor=invalid"]);
  assert.equal(badAnchor.status, 1);
  assert.equal(JSON.parse(badAnchor.stderr).ok, false);

  const badGenOut = run(["generate", "body", "fire", "--out="]);
  assert.equal(badGenOut.status, 1);
  assert.equal(JSON.parse(badGenOut.stderr).ok, false);
});

test("CLI create supports mc3d presets and generated files pass vfx validate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-cli-mc3d-preset-"));
  try {
    for (const preset of ["mc3d_slash", "mc3d_ink", "mc3d_beam"]) {
      const out = path.join(dir, `${preset}.vfx.json`);
      const created = run(["create", preset, out, `--name=Test ${preset}`]);
      assert.equal(created.status, 0, created.stderr);
      const createPayload = JSON.parse(created.stdout);
      assert.equal(createPayload.ok, true);
      assert.equal(createPayload.preset, preset);
      const doc = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(doc.pipeline, "mc3d");

      const validated = run(["validate", out]);
      assert.equal(validated.status, 0, validated.stdout || validated.stderr);
      const valPayload = JSON.parse(validated.stdout);
      assert.equal(valPayload.ok, true);
      assert.deepEqual(valPayload.issues, []);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI mc exports 2D flipbook RP package and mc3d lazily loads exporter", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mc-cli-"));
  const vfxFile = path.join(dir, "burst.vfx.json");
  const rpDir = path.join(dir, "rp");
  const mc3dOut = path.join(dir, "mc3d_out");
  try {
    assert.equal(run(["create", "impact", vfxFile, "--name=MC Test"]).status, 0);

    // Seed existing sound_definitions.json to verify incremental merge
    fs.mkdirSync(path.join(rpDir, "sounds"), { recursive: true });
    fs.writeFileSync(
      path.join(rpDir, "sounds", "sound_definitions.json"),
      JSON.stringify({ format_version: "1.14.0", sound_definitions: { "keep.existing": { category: "player", sounds: [] } } }),
      "utf8"
    );

    const exported = run([
      "mc", vfxFile, rpDir,
      "--ns=pixtest", "--name=hit_demo", "--frame=32", "--size=1.5", "--fps=20", "--split"
    ]);
    assert.equal(exported.status, 0, exported.stderr);
    const payload = JSON.parse(exported.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.namespace, "pixtest");
    assert.equal(payload.converted, 1);
    assert.equal(payload.items[0].id, "pixtest:hit_demo");

    const texPath = path.join(rpDir, "textures", "particle", "pixtest", "hit_demo.png");
    const png = fs.readFileSync(texPath);
    assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);

    const split0 = path.join(rpDir, "textures", "particle", "pixtest", "hit_demo_frames", "frame_00.png");
    assert.ok(fs.existsSync(split0));

    const particleJson = JSON.parse(fs.readFileSync(path.join(rpDir, "particles", "pixtest_hit_demo.particle.json"), "utf8"));
    assert.equal(particleJson.format_version, "1.10.0");
    assert.equal(particleJson.particle_effect.description.identifier, "pixtest:hit_demo");
    assert.equal(particleJson.particle_effect.components["minecraft:particle_appearance_billboard"].uv.texture_width, 32);

    const wav = fs.readFileSync(path.join(rpDir, "sounds", "pixtest", "hit_demo.wav"));
    assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
    assert.ok(wav.length > 44);

    const soundDefs = JSON.parse(fs.readFileSync(path.join(rpDir, "sounds", "sound_definitions.json"), "utf8"));
    assert.ok(soundDefs.sound_definitions["keep.existing"]);
    assert.ok(soundDefs.sound_definitions["pixtest.hit_demo"]);

    assert.ok(fs.existsSync(path.join(rpDir, "mc-manifest.json")));

    // Verify flipbook index mode helper
    const idxParticle = buildFlipbookParticle({
      ns: "pixtest", name: "idx", frameSize: 16, frameCount: 10, fps: 20,
      size: 1, material: "particles_alpha", texturePath: "textures/particle/pixtest/idx", maxFrameMode: "index"
    });
    assert.equal(idxParticle.particle_effect.components["minecraft:particle_appearance_billboard"].uv.flipbook.max_frame, 9);

    // Verify mc3d lazy import behavior (graceful JSON error when exporter absent, clean execution when present)
    const exporterPath = path.join(CLI_DIR, "..", "mc3d", "exporter.js");
    const mc3dRes = run(["mc3d", vfxFile, mc3dOut, "--ns=pixvfx"]);
    if (fs.existsSync(exporterPath)) {
      assert.equal(mc3dRes.status, 0, mc3dRes.stderr);
      assert.equal(JSON.parse(mc3dRes.stdout).ok, true);
    } else {
      assert.equal(mc3dRes.status, 1);
      const errObj = JSON.parse(mc3dRes.stderr);
      assert.equal(errObj.ok, false);
      assert.match(errObj.error, /exporter\.js/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor classifies free, EADDRINUSE, Windows/POSIX EACCES, and probes occupied ports cleanly", async () => {
  const freeDiag = classifyPortCheck(4180, { free: true, code: "" }, "win32");
  assert.equal(freeDiag.status, "OK");

  const inUseDiag = classifyPortCheck(4180, { free: false, code: "EADDRINUSE" }, "win32");
  assert.equal(inUseDiag.status, "OK");
  assert.match(inUseDiag.detail, /npm start/);

  const winEacces = classifyPortCheck(4180, { free: false, code: "EACCES" }, "win32");
  assert.equal(winEacces.status, "WARN");
  assert.match(winEacces.detail, /EACCES/);
  assert.match(winEacces.detail, /Hyper-V|WSL2|Docker/);
  assert.match(winEacces.hint, /\$env:PORT=14180/);

  const macPrivEacces = classifyPortCheck(80, { free: false, code: "EACCES" }, "darwin");
  assert.equal(macPrivEacces.status, "WARN");
  assert.match(macPrivEacces.detail, /1024/);
  assert.match(macPrivEacces.hint, /PORT=14180 npm start/);

  const linuxOther = classifyPortCheck(4180, { free: false, code: "EADDRNOTAVAIL" }, "linux");
  assert.equal(linuxOther.status, "WARN");
  assert.match(linuxOther.detail, /EADDRNOTAVAIL/);
  assert.match(linuxOther.detail, /14180/);

  // Live EADDRINUSE probe via doctor --json --port=<boundPort>
  const occupied = net.createServer();
  await new Promise(resolve => occupied.listen(0, "127.0.0.1", resolve));
  const occupiedPort = occupied.address().port;
  try {
    const res = run(["doctor", "--json", `--port=${occupiedPort}`]);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const portItem = report.checks.find(c => c.id === "port");
    assert.ok(portItem);
    assert.equal(portItem.status, "OK");
    assert.match(portItem.detail, /已有服务监听/);
    assert.match(portItem.detail, /自动切换可用端口/);
  } finally {
    await new Promise(resolve => occupied.close(resolve));
  }
});

test("CLI render --gif --apng --atlas --trim, inspect, remix, batch, and palette derive|list work end-to-end", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-cli-w2b-"));
  const srcFile = path.join(dir, "sample.vfx.json");
  const renderDir = path.join(dir, "render");
  const remixDir = path.join(dir, "remix");
  const batchDir = path.join(dir, "batch");
  const derivedOut = path.join(dir, "derived_pal.json");
  try {
    // Prepare compact 12-frame vfx-file for fast CLI tests
    assert.equal(run(["create", "impact", srcFile, "--name=CLI W2B"]).status, 0);
    const doc = JSON.parse(fs.readFileSync(srcFile, "utf8"));
    doc.playback = { ...(doc.playback || {}), frames: 12, fps: 24 };
    fs.writeFileSync(srcFile, JSON.stringify(doc, null, 2), "utf8");

    // 1. render with --gif --apng --atlas=all --trim --fps=20 --scale=2
    const rendered = run([
      "render", srcFile, renderDir,
      "--prefix=demo", "--gif", "--apng", "--atlas=all", "--trim", "--fps=20", "--scale=2"
    ]);
    assert.equal(rendered.status, 0, rendered.stderr);
    const renderJson = JSON.parse(rendered.stdout);
    assert.equal(renderJson.ok, true);
    assert.equal(renderJson.fps, 20);
    assert.equal(renderJson.atlas.trimmed, true);
    assert.equal(renderJson.atlas.scale, 2);
    for (const key of ["front", "back", "sfx", "meta", "gif", "apng", "atlas", "aseprite", "godot", "phaser", "unity", "css"]) {
      assert.ok(fs.statSync(renderJson.files[key]).isFile(), `Missing output file: ${key}`);
    }

    // 2. inspect with --per-frame and --no-audio
    const inspected = run(["inspect", srcFile, "--per-frame"]);
    assert.equal(inspected.status, 0, inspected.stderr);
    const inspectJson = JSON.parse(inspected.stdout);
    assert.equal(inspectJson.ok, true);
    assert.equal(inspectJson.frames.length, 12);
    assert.ok(inspectJson.audio);

    const inspectedNoAudio = run(["inspect", srcFile, "--no-audio"]);
    assert.equal(inspectedNoAudio.status, 0, inspectedNoAudio.stderr);
    assert.equal(JSON.parse(inspectedNoAudio.stdout).audio, undefined);

    // 3. remix to directory and --stdout (including negative --hue-shift)
    const remixed = run([
      "remix", srcFile, remixDir,
      "--count=3", "--seed=42", "--palettes=azure,crimson", "--elements=fire,ice",
      "--hue-shift=-30", "--vary-symmetry", "--vary-timing", "--prefix=var"
    ]);
    assert.equal(remixed.status, 0, remixed.stderr);
    const remixJson = JSON.parse(remixed.stdout);
    assert.equal(remixJson.ok, true);
    assert.equal(remixJson.count, 3);
    assert.equal(remixJson.files.length, 3);
    for (const fp of remixJson.files) {
      assert.ok(fs.statSync(fp).isFile());
    }

    const remixedStdout = run(["remix", srcFile, "--stdout", "--count=2", "--hue-shift", "-45"]);
    assert.equal(remixedStdout.status, 0, remixedStdout.stderr);
    const stdoutJson = JSON.parse(remixedStdout.stdout);
    assert.equal(stdoutJson.count, 2);
    assert.equal(stdoutJson.variants[0].file.format, "vfx-file/1");

    // 4. batch matrix render with --inspect and --atlas
    const batched = run([
      "batch", srcFile, batchDir,
      "--palettes=azure,crimson", "--seeds=11,22", "--inspect", "--atlas=godot", "--scale=1"
    ]);
    assert.equal(batched.status, 0, batched.stderr);
    const batchJson = JSON.parse(batched.stdout);
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.count, 4);
    assert.ok(fs.statSync(batchJson.contactSheetPath).isFile());
    assert.ok(fs.statSync(batchJson.manifestPath).isFile());
    assert.ok(batchJson.inspectSummary);

    // 5. palette list (compact default + paginated query + --all) & palette derive
    const palList = run(["palette", "list"]);
    assert.equal(palList.status, 0, palList.stderr);
    const palListJson = JSON.parse(palList.stdout);
    assert.equal(palListJson.ok, true);
    assert.ok(palListJson.count >= 23 && palListJson.count < 50, `Default palette list must stay compact, got ${palListJson.count}`);
    assert.ok(palListJson.total >= 2300, `Expected total >= 2300, got ${palListJson.total}`);
    assert.equal(palListJson.curated, 23);
    assert.equal(palListJson.hasMore, true);

    const palListLimited = run(["palette", "list", "--limit=10", "--q=razor"]);
    assert.equal(palListLimited.status, 0, palListLimited.stderr);
    const palLimJson = JSON.parse(palListLimited.stdout);
    assert.equal(palLimJson.ok, true);
    assert.equal(palLimJson.count, 10);
    assert.equal(palLimJson.limit, 10);
    assert.equal(palLimJson.hasMore, true);
    assert.ok(palLimJson.palettes.every(p => p.id.includes("razor")));

    const palListZero = run(["palette", "list", "--limit=0"]);
    assert.equal(palListZero.status, 0, palListZero.stderr);
    const palZeroJson = JSON.parse(palListZero.stdout);
    assert.equal(palZeroJson.count, 0);
    assert.equal(palZeroJson.hasMore, true);

    const palListAll = run(["palette", "list", "--all"]);
    assert.equal(palListAll.status, 0, palListAll.stderr);
    const palAllJson = JSON.parse(palListAll.stdout);
    assert.ok(palAllJson.count >= 2300);
    assert.equal(palAllJson.hasMore, false);

    const palDerive = run([
      "palette", "derive", "azure",
      "--id=cli_derived_warm", "--name=CLI 派生暖色",
      "--preset=shift_warm", "--hue=-15", "--sat=1.1", "--temp=-0.2", "--contrast=1.1",
      `--out=${derivedOut}`
    ]);
    assert.equal(palDerive.status, 0, palDerive.stderr);
    const deriveJson = JSON.parse(palDerive.stdout);
    assert.equal(deriveJson.ok, true);
    assert.equal(deriveJson.palette.id, "cli_derived_warm");
    assert.equal(deriveJson.palette.colors.length, 7);
    assert.equal(JSON.parse(fs.readFileSync(derivedOut, "utf8")).id, "cli_derived_warm");

    // 6. Unknown flags & boolean flag value rejection on new subcommands
    assert.equal(run(["inspect", srcFile, "--bogus"]).status, 1);
    assert.equal(run(["inspect", srcFile, "--no-audio=1"]).status, 1);
    assert.equal(run(["remix", srcFile, "--stdout", "--count=99"]).status, 1);
    assert.equal(run(["batch", srcFile, batchDir, "--max=100"]).status, 1);
    assert.equal(run(["palette", "derive", "nonexistent_pal"]).status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI Wave 2A flags, doctor V9 checks, valid texture check, and batch anchor/loop/impacts + error paths", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-cli-w2a-"));
  const srcFile = path.join(dir, "loop_ground.vfx.json");
  const batchDir = path.join(dir, "batch_out");
  const texPlugin = path.join(dir, "valid_tex.js");
  try {
    // Prepare compact 12-frame loop file with custom ground anchor
    assert.equal(run(["create", "curve", srcFile, "--name=CLI Loop Ground"]).status, 0);
    const doc = JSON.parse(fs.readFileSync(srcFile, "utf8"));
    doc.playback = { frames: 12, fps: 24, mode: "loop" };
    doc.anchor = { type: "ground", offset: [16, -32], scale: 1 };
    fs.writeFileSync(srcFile, JSON.stringify(doc, null, 2), "utf8");

    // 1. inspect --audio no-op
    const insAudio = run(["inspect", srcFile, "--audio"]);
    assert.equal(insAudio.status, 0, insAudio.stderr);
    const insAudioJson = JSON.parse(insAudio.stdout);
    assert.equal(insAudioJson.ok, true);
    assert.ok(insAudioJson.audio && insAudioJson.audio.sampleRate === 44100);

    // 2. remix --no-vary-seed --no-vary-palette --vary-element --vary-trait
    const baseSeed = doc.graph.nodes.find(n => n.type === "ribbon").data.seed;
    const basePalId = doc.graph.nodes.find(n => n.type === "palette").data.assetId;
    const rxRes = run([
      "remix", srcFile, "--stdout",
      "--count=3", "--seed=77",
      "--no-vary-seed", "--no-vary-palette", "--vary-element", "--vary-trait"
    ]);
    assert.equal(rxRes.status, 0, rxRes.stderr);
    const rxJson = JSON.parse(rxRes.stdout);
    assert.equal(rxJson.ok, true);
    assert.equal(rxJson.count, 3);
    for (const v of rxJson.variants) {
      assert.equal(v.file.graph.nodes.find(n => n.type === "ribbon").data.seed, baseSeed);
      assert.equal(v.file.graph.nodes.find(n => n.type === "palette").data.assetId, basePalId);
      assert.ok(v.file.graph.nodes.some(n => n.type === "element"));
      assert.ok(v.file.graph.nodes.some(n => n.type === "trait"));
    }

    // 3. palette derive --light-shift=0.1 --no-monotonic --description="test"
    const baseDerive = run(["palette", "derive", "azure"]);
    assert.equal(baseDerive.status, 0, baseDerive.stderr);
    const shiftDerive = run([
      "palette", "derive", "azure",
      "--light-shift=0.1", "--no-monotonic", "--description=test"
    ]);
    assert.equal(shiftDerive.status, 0, shiftDerive.stderr);
    const shiftJson = JSON.parse(shiftDerive.stdout);
    assert.equal(shiftJson.ok, true);
    assert.equal(shiftJson.palette.description, "test");
    assert.notEqual(shiftJson.palette.id, JSON.parse(baseDerive.stdout).palette.id);

    // 4. palette list --hue=10 exits 1
    const badListFlag = run(["palette", "list", "--hue=10"]);
    assert.equal(badListFlag.status, 1);
    assert.equal(JSON.parse(badListFlag.stderr).ok, false);

    // 5. doctor --json reports wasm_simd, worker_pool, sdk_export, templates (OK with >= 2600 templates)
    const docJsonRes = run(["doctor", "--json"]);
    assert.equal(docJsonRes.status, 0, docJsonRes.stderr);
    const docReport = JSON.parse(docJsonRes.stdout);
    const checkIds = new Set(docReport.checks.map(c => c.id));
    for (const reqId of ["wasm_simd", "worker_pool", "sdk_export", "templates"]) {
      assert.ok(checkIds.has(reqId), `doctor --json missing check id: ${reqId}`);
    }
    const tplCheck = docReport.checks.find(c => c.id === "templates");
    assert.equal(tplCheck.status, "OK", JSON.stringify(tplCheck));
    assert.match(tplCheck.detail, /2600/);

    // 5b. vfx create --template=<id> & vfx validate template:<id> work for procedural templates
    const listRes = run(["list"]);
    assert.equal(listRes.status, 0, listRes.stderr);
    const listed = JSON.parse(listRes.stdout);
    assert.ok(listed.templateCount >= 2600 && listed.templates.length >= 2600);
    const procTplFile = listed.templates.find(f => f.startsWith("tpl_")) || listed.templates[30];
    const procTplId = procTplFile.replace(/\.vfx\.json$/, "");
    const tplOut = path.join(dir, "from_tpl.vfx.json");
    const createTplRes = run(["create", `--template=${procTplId}`, tplOut, "--name=CLI 模板派生"]);
    assert.equal(createTplRes.status, 0, createTplRes.stderr);
    assert.equal(JSON.parse(createTplRes.stdout).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(tplOut, "utf8")).name, "CLI 模板派生");
    const valTplRef = run(["validate", `template:${procTplId}`]);
    assert.equal(valTplRef.status, 0, valTplRef.stderr);
    assert.equal(JSON.parse(valTplRef.stdout).ok, true);

    const tplBatchDir = path.join(dir, "batch_tpl_ref");
    const batchTplRef = run(["batch", `template:${procTplId}`, tplBatchDir, "--seeds=1", "--no-contact"]);
    assert.equal(batchTplRef.status, 0, batchTplRef.stderr);
    assert.equal(JSON.parse(batchTplRef.stdout).ok, true);

    // 6. doctor --install-cli=bogus exits 1
    const badInstallCli = run(["doctor", "--json", "--install-cli=bogus"]);
    assert.equal(badInstallCli.status, 1);
    const badInstallReport = JSON.parse(badInstallCli.stdout);
    assert.equal(badInstallReport.ok, false);
    assert.ok(badInstallReport.checks.some(c => c.id === "ai_cli_install" && c.status === "FAIL"));

    // 7. vfx check happy-path on a valid temp texture plugin
    fs.writeFileSync(texPlugin, `import { clamp } from "/sdk/core/math.js";
export default {
  id: "cli_test_tex",
  type: "texture",
  name: "CLI 测试笔触",
  audio: { material: "steel" },
  timeline(life, revealFrac) {
    const r = clamp(life / Math.max(0.05, revealFrac), 0, 1);
    return { uMin: 0, uMax: r, alpha: 1 - Math.max(0, (life - 0.6) / 0.4), wMul: 1 };
  },
  sample(ctx) {
    const edge = 1 - Math.abs(ctx.v);
    if (edge < 0.08) return 0;
    if (edge > 0.78) return 6;
    if (edge > 0.52) return 4;
    return 2;
  }
};
`, "utf8");
    const checked = run(["check", "texture", texPlugin]);
    assert.equal(checked.status, 0, checked.stderr || checked.stdout);
    const checkJson = JSON.parse(checked.stdout);
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.meta.id, "cli_test_tex");

    // 8. vfx batch error paths (invalid --seeds, --max overflow)
    const badSeeds = run(["batch", srcFile, batchDir, "--seeds=1.5"]);
    assert.equal(badSeeds.status, 1);
    assert.equal(JSON.parse(badSeeds.stderr).ok, false);

    const badSeedsNaN = run(["batch", srcFile, batchDir, "--seeds=abc"]);
    assert.equal(badSeedsNaN.status, 1);
    assert.equal(JSON.parse(badSeedsNaN.stderr).ok, false);

    const maxOverflow = run(["batch", srcFile, batchDir, "--palettes=azure,crimson", "--seeds=1,2", "--max=2"]);
    assert.equal(maxOverflow.status, 1);
    assert.equal(JSON.parse(maxOverflow.stderr).ok, false);

    // 9. vfx batch preserves anchor, loop, and impacts across exported engine manifests
    const batchOk = run([
      "batch", srcFile, batchDir,
      "--palettes=azure", "--seeds=11",
      "--gif", "--apng", "--atlas=aseprite,godot", "--inspect"
    ]);
    assert.equal(batchOk.status, 0, batchOk.stderr);
    const batchJson = JSON.parse(batchOk.stdout);
    assert.equal(batchJson.ok, true);
    const item = batchJson.items[0];
    const aseprite = JSON.parse(fs.readFileSync(item.files.aseprite, "utf8"));
    assert.deepEqual(aseprite.meta.anchor, { x: 0.625, y: 0.6 });
    assert.ok(Array.isArray(aseprite.meta.vfxEvents) && aseprite.meta.vfxEvents.length > 0, "batch aseprite should preserve impacts");
    const godot = fs.readFileSync(item.files.godot, "utf8");
    assert.match(godot, /"loop": true/);
    assert.match(godot, /metadata\/vfx_anchor = Vector2\(0\.625, 0\.6\)/);
    assert.match(godot, /metadata\/vfx_events = /);
    // GIF infinite loop includes NETSCAPE2.0 when playback.mode === "loop"
    const gifBytes = fs.readFileSync(item.files.gif);
    assert.ok(gifBytes.includes(Buffer.from("NETSCAPE2.0", "ascii")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("executable contract gates enforce zero-deps, no-exec, asset @section, ad-hoc HTML ban, and built-in asset behavioral contracts", () => {
  const realIssues = validateBuiltInAssets(createRegistry(), path.join(REPO_ROOT, "vfx-studio", "sdk"));
  assert.deepEqual(realIssues, [], `Built-in assets must satisfy all executable contracts: ${realIssues.join("; ")}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-contract-gate-"));
  try {
    // 1. Zero-dependency check rejects package.json deps and lockfiles
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "x", dependencies: { lodash: "^4.0.0" } }), "utf8");
    fs.writeFileSync(path.join(tmp, "package-lock.json"), "{}", "utf8");
    const depIssues = checkZeroDependencies(tmp);
    assert.ok(depIssues.some(m => m.includes("dependencies")));
    assert.ok(depIssues.some(m => m.includes("package-lock.json")));

    // 2. Repo linter rejects child_process execSync, missing asset @section, audio entry missing @section, and ad-hoc asset HTML
    fs.mkdirSync(path.join(tmp, "vfx-studio", "sdk", "assets", "textures"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "vfx-studio", "sdk", "audio"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "scripts", "bad.mjs"), 'import { execSync } from "node:child_process";\nexecSync("ls");\n', "utf8");
    fs.writeFileSync(path.join(tmp, "vfx-studio", "sdk", "assets", "textures", "no_sec.js"), "export default { id: 'x', sample() { return 1; } };\n", "utf8");
    fs.writeFileSync(path.join(tmp, "vfx-studio", "sdk", "audio", "trait_fx.js"), "export const TRAIT_AUDIO_FX = {\n  unanchored_fx: {\n    kind: 'send',\n    apply() { return { L: new Float32Array(1), R: new Float32Array(1), gain: 1 }; }\n  }\n};\n", "utf8");
    fs.writeFileSync(path.join(tmp, "vfx-studio", "sdk", "assets", "preview.html"), "<html></html>", "utf8");
    const htmlIssues = checkNoAdhocAssetHtml(tmp);
    assert.ok(htmlIssues.some(m => m.includes("preview.html")));
    const audioSecIssues = checkAudioEntrySections(tmp);
    assert.ok(audioSecIssues.some(m => m.includes("unanchored_fx")));
    const repoRes = checkRepoFiles(tmp);
    assert.equal(repoRes.ok, false);
    assert.ok(repoRes.issues.some(m => m.includes("exec/execSync")));
    assert.ok(repoRes.issues.some(m => m.includes("@section")));

    // 3. Built-in asset validator catches non-snake_case id, rgb() literal, stateful trait leak, and lv > 6
    const fakeSdk = path.join(tmp, "fake-sdk");
    for (const sub of ["bodies", "textures", "traits"]) fs.mkdirSync(path.join(fakeSdk, "assets", sub), { recursive: true });
    fs.mkdirSync(path.join(fakeSdk, "audio"), { recursive: true });
    fs.writeFileSync(path.join(fakeSdk, "assets", "bodies", "bad.js"), 'export default { color: "rgb(255,0,0)" };\n', "utf8");
    fs.writeFileSync(path.join(fakeSdk, "audio", "trait_fx.js"), 'const x = "BadBody";\n', "utf8");
    let leakedCount = 0;
    const fakeReg = {
      list(type) {
        if (type === "body") return [{
          id: "BadBody", type: "body", archetype: "wrong", durationSec: 0.5, audio: { material: "steel" },
          draw(surf, t) { surf.level[0] = t > 0.5 ? 1 : 7; return { impact: NaN, energy: 0.5, headX: 64, headY: 64 }; }
        }];
        if (type === "trait") return [{
          id: "leaky_trait", type: "trait", stage: "trail",
          apply(surf) { leakedCount++; surf.put(10 + leakedCount, 10, 4); }
        }];
        return [];
      }
    };
    const assetIssues = validateBuiltInAssets(fakeReg, fakeSdk);
    assert.ok(assetIssues.some(m => m.includes("snake_case")), assetIssues.join("\n"));
    assert.ok(assetIssues.some(m => m.includes("hardcoded color literal")), assetIssues.join("\n"));
    assert.ok(assetIssues.some(m => m.includes("trait_fx.js references body/texture")), assetIssues.join("\n"));
    assert.ok(assetIssues.some(m => m.includes("invalid archetype")), assetIssues.join("\n"));
    assert.ok(assetIssues.some(m => m.includes("out-of-range white-box level 7")), assetIssues.join("\n"));
    assert.ok(assetIssues.some(m => m.includes("lingering pixels")), assetIssues.join("\n"));
    assert.ok(assetIssues.some(m => m.includes("leaked mutable state")), assetIssues.join("\n"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI list supports 8,200+ assetStats, context-capped default output, and --type/--q/--family/--curated/--offset/--limit filtering", () => {
  const defRes = run(["list"]);
  assert.equal(defRes.status, 0, defRes.stderr);
  const defJson = JSON.parse(defRes.stdout);
  assert.ok(defJson.assetCount >= 8200);
  assert.equal(defJson.assetStats.builtin, 8200);
  assert.equal(defJson.assetStats.byType.texture.builtin, 900);
  assert.equal(defJson.assetStats.byType.body.builtin, 1400);
  assert.equal(defJson.assetStats.byType.trait.builtin, 1300);
  assert.equal(defJson.assetStats.byType.element.builtin, 1100);
  assert.equal(defJson.assetStats.byType.palette.builtin, 2300);
  assert.equal(defJson.assetStats.byType.mc_shader.builtin, 600);
  assert.equal(defJson.assetStats.byType.mc_postfx.builtin, 600);
  assert.equal(defJson.textures.length, 9);
  assert.equal(defJson.bodies.length, 14);
  assert.equal(defJson.mcShaders.length, 6);
  assert.equal(defJson.mcPostFx.length, 6);

  const bodyFiltered = run(["list", "--type=body", "--family=hit_burst", "--q=razor", "--offset=0", "--limit=5"]);
  assert.equal(bodyFiltered.status, 0, bodyFiltered.stderr);
  const bodyJson = JSON.parse(bodyFiltered.stdout);
  assert.equal(bodyJson.type, "body");
  assert.equal(bodyJson.total, 1400);
  assert.ok(bodyJson.filtered >= 5);
  assert.equal(bodyJson.items.length, 5);
  assert.ok(bodyJson.items.every(item => item.family === "hit_burst" && item.id.includes("razor")));

  const curatedShaders = run(["list", "--type=mc_shader", "--curated"]);
  assert.equal(curatedShaders.status, 0, curatedShaders.stderr);
  const shaderJson = JSON.parse(curatedShaders.stdout);
  assert.equal(shaderJson.filtered, 6);
  assert.equal(shaderJson.items.length, 6);
  assert.ok(shaderJson.items.every(item => item.curated === true));

  const badType = run(["list", "--type=nonexistent_kind"]);
  assert.equal(badType.status, 1);
  assert.equal(JSON.parse(badType.stderr).ok, false);

  // --all without explicit --limit returns all matching entries for both list --type and palette list --q
  const allBodiesRes = run(["list", "--type=body", "--all"]);
  assert.equal(allBodiesRes.status, 0, allBodiesRes.stderr);
  const allBodies = JSON.parse(allBodiesRes.stdout);
  assert.equal(allBodies.total, 1400);
  assert.equal(allBodies.filtered, 1400);
  assert.equal(allBodies.items.length, 1400);
  assert.equal(allBodies.hasMore, false);

  const cappedBodiesRes = run(["list", "--type=body", "--all", "--limit=7"]);
  assert.equal(cappedBodiesRes.status, 0, cappedBodiesRes.stderr);
  const cappedBodies = JSON.parse(cappedBodiesRes.stdout);
  assert.equal(cappedBodies.items.length, 7);
  assert.equal(cappedBodies.hasMore, true);

  const allFirePalRes = run(["palette", "list", "--all", "--q=fire"]);
  assert.equal(allFirePalRes.status, 0, allFirePalRes.stderr);
  const allFirePal = JSON.parse(allFirePalRes.stdout);
  assert.equal(allFirePal.filtered, 100);
  assert.equal(allFirePal.palettes.length, 100);
  assert.equal(allFirePal.hasMore, false);

  // palette install rejects unsupported flags without misattributing them to palette derive
  const badInstallFlag = run(["palette", "install", "--limit=5"]);
  assert.equal(badInstallFlag.status, 1);
  const badInstallErr = JSON.parse(badInstallFlag.stderr);
  assert.equal(badInstallErr.ok, false);
  assert.match(badInstallErr.error, /palette install.*--limit/);
  assert.doesNotMatch(badInstallErr.error, /palette derive/i);
});

test("CLI validate --all verifies all 8,200 built-in nodes and 2,600+ templates with zero issues", () => {
  const res = spawnSync(process.execPath, [CLI, "validate", "--all"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.checkedTextures, 900);
  assert.equal(report.checkedBodies, 1400);
  assert.equal(report.checkedTraits, 1300);
  assert.equal(report.checkedElements, 1100);
  assert.ok(report.checkedPalettes >= 2300);
  assert.equal(report.checkedMcShaders, 600);
  assert.equal(report.checkedMcPostFx, 600);
  assert.ok(report.checkedTemplates >= 2600);
  assert.deepEqual(report.issues, []);
});
