# Agent API (Code Mode)

Programmatic surface for agents that can execute code. Import it directly;
no build step, no dependencies.

```js
import * as vfx from "/absolute/path/to/vfx-studio/agent/api.mjs";

const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
const check = vfx.validateFile(file);          // { ok, errors, warnings }
const preview = vfx.renderPreviewFile(file);   // { png: base64, frames, ... }
const out = vfx.renderFile(file, { outDir: "out/thunder" });

// 自定义色板会从 projects/.catalog.json 自动加载
```

## Functions

| Function | Purpose |
| :--- | :--- |
| `getCatalog(type?)` | Assets, node types, palettes, templates, generated assets, paths. |
| `getSchema()` | Parsed `vfx-file/1` JSON Schema. |
| `createFile(options)` | Build a valid graph from a preset (`curve`, `blank`, `projectile`, `beam`, `emitter`, `status`, `body`, `impact`, `aoe`). |
| `validateFile(fileOrPath)` | Schema + asset-registry validation. |
| `compileFile(fileOrPath)` | Compile a vfx-file graph into pipeline layers. |
| `renderFile(fileOrPath, { outDir, prefix })` | Write `<name>_front.png`, `<name>_back.png`, `<name>_sfx.wav`, `<name>_meta.json`. |
| `renderPreviewFile(fileOrPath, { frameLimit, scale, layer })` | Base64 contact-sheet PNG for visual checks; `layer` = `front` or `back`, `scale` = `1..4`. |
| `getCustomPalettes()` | Read valid custom palettes from `projects/.catalog.json`. |
| `installPalette({ id, name, colors })` | Persist a 7-step palette so graphs can reference it. |
| `checkAsset({ kind, code, customAudio, timeoutMs, signal })` | Static safety scan + isolated permissioned child sandbox (Worker fallback). |
| `installAsset({ kind, id, code, ..., timeoutMs, signal })` | Check then persist to `projects/.generated` (Studio hot-load). |
| `getGeneratedModuleSource(kind, id)` | Read a generated module's source for inspection or editing. |
| `generateAsset(options)` | Text-to-VFX through the configured AI channel (supports `sketchPath` / `sketchContext`). |
| `runCode(code, { timeoutMs, signal })` | Isolated worker with this API bound as `vfx` (nested `runCode` disabled; used by MCP `vfx_run`). |

## Notes

- Relative paths resolve from `process.cwd()`; pass absolute paths when unsure.
- `renderFile` is synchronous and CPU-bound; call `renderPreviewFile` first.
- `renderFile` / `renderPreviewFile` auto-load valid palettes from `projects/.catalog.json`.
- `installAsset` requires the exported `id` to equal the install `id`.
- MCP transport (`vfx-studio/agent/mcp.mjs`) supports both NDJSON and `Content-Length` JSON-RPC 2.0 framing, enforces tool argument schemas, and shuts down cleanly on stdin EOF / `SIGINT` / `SIGTERM`.
- `vfx_generate`, `vfx_check_asset`, `vfx_install_asset`, and `vfx_run` honor MCP `notifications/cancelled`; closing stdin aborts in-flight work and background jobs.
- `vfx_generate` sends MCP `notifications/progress` when the client supplies a `progressToken`.
- `vfx_generate { background: true }` returns a jobId; poll or cancel with `vfx_job`. Up to 4 jobs run concurrently. Jobs are in-memory and automatically pruned 10 minutes after finishing.
- Asset plugins must be white-box (`lv` 1..6), deterministic, and pass the
  sandbox quality gates. Read the matching subskill before writing one.
- Generated asset checks run in a permission-restricted child process with an empty environment. This is a strong quality gate, not a formal security boundary.
