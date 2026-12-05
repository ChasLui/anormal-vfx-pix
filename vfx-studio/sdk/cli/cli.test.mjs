import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CLI_DIR, "../../..");
const CLI = path.join(CLI_DIR, "vfx.mjs");

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000
  });
}

test("CLI rejects unknown options and missing values", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-cli-"));
  const out = path.join(dir, "impact.vfx.json");
  try {
    const unknown = run(["create", "impact", out, "--naem=broken"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown option: --naem/);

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

test("CLI help exits before command validation", () => {
  const help = run(["create", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /VFX Studio SDK CLI/);
});
