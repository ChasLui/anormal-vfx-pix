# Agent API (Code Mode)

Programmatic surface for agents that can execute code. Import it directly;
no build step, no dependencies.

```js
import * as vfx from "./vfx-studio/agent/api.mjs";
// Or via package.json exports: import * as vfx from "anormal-vfx-pix/agent";

const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
const check = vfx.validateFile(file);          // { ok, errors, warnings }
const preview = vfx.renderPreviewFile(file);   // { png: base64, frames, ... }
const out = vfx.renderFile(file, { outDir: "out/thunder" });

// 自定义色板会从 projects/.catalog.json 自动加载
```

## Functions

| Function | Purpose |
| :--- | :--- |
| `getPaths()` | Return canonical repo, SDK, Skill, JSON Schema, templates, `.generated`, and `.catalog.json` paths. |
| `getCatalog(type?, opts?)` | Assets (23 palettes, 11 elements, 13 traits, 9 textures, 14 bodies), node types, `mc_shader`, `mc_postfx`, **2,600 built-in templates** (2,200 2D + 400 MC 3D, with `q`/`pipeline`/`category`/`element`/`palette`/`trait`/`offset`/`limit` filter & pagination), generated assets, paths. |
| `searchTemplates(opts?)` | Filter and paginate all 2,600 built-in templates (`{ q, pipeline, category, element, palette, trait, shapeKind, playbackMode, curatedOnly, offset, limit }`). |
| `getTemplate(idOrFile)` | Materialize any of the 2,600 built-in templates by `id`, `dataId`, or filename into a valid `vfx-file/1` object. |
| `getSchema()` | Parsed `vfx-file/1` JSON Schema (includes expanded `elements` enum; open `node.data` carries optional pipeline multipliers `transform`, `blend`, `opacity`, `timeOffset`, `timeScale`, `seamlessLoop`, `paletteTransform`, `palette.data.derive`). |
| `createFile(options)` | Build a valid graph from a preset (`curve`, `blank`, `projectile`, `beam`, `emitter`, `status`, `body`, `impact`, `aoe`, `mc3d_slash`, `mc3d_ink`, `mc3d_beam`) or any of the 2,600 built-in templates (`template: "<id>"`). |
| `validateFile(fileOrPath)` | Schema + asset-registry validation (accepts object, `.vfx.json` path, or `template:<id>`). |
| `compileFile(fileOrPath)` | Compile a vfx-file graph into pipeline layers. |
| `renderFile(fileOrPath, { outDir, prefix, gif, apng, atlas, trim, fps, scale, allowedRoot })` | Write `<name>_front.png`, `<name>_back.png`, `<name>_sfx.wav`, `<name>_meta.json`, plus optional GIF89a, APNG, trimmed sprite sheet & engine manifests (`aseprite`, `godot`, `phaser`, `unity`, `css`). |
| `renderPreviewFile(fileOrPath, { frameLimit, scale, layer })` | Base64 contact-sheet PNG for visual checks; `layer` = `front` or `back`, `scale` = `1..4`. |
| `inspectFile(fileOrPath, { includeAudio, perFrame, extraAssets })` | Deterministic pixel + audio telemetry report (grade `S..D`, score `0..100`, coverage, tight bbox, `lv 0..6` histogram, loop seam continuity, audio headroom/sync, warning codes). |
| `remixFile(fileOrPath, { count, seed, palettes, elements, traits, varySeed, varyPalette, varyElement, varyTrait, varySymmetry, varyTiming, hueShift, outDir, prefix, allowedRoot, extraAssets })` | Deterministic `mulberry32` procedural variant matrix generation (validated `vfx-file/1` graphs, optionally persisted with `prefix` under `outDir`). |
| `batchRender({ inputs, palettes, elements, seeds, outDir, prefix, contactSheet, scale, gif, apng, atlas, trim, fps, inspect, maxItems, allowedRoot, extraAssets, signal })` | Matrix / multi-file batch render (up to 64 cells, leverages multi-core Node worker pool, supports `AbortSignal`, emits `batch_contact_sheet.png` + `batch-manifest.json`). |
| `derivePalette({ baseId, colors, id, name, description, preset, hueShift, saturation, temperature, contrast, lightShift, invert, monotonic, install })` | Programmatically derive a 7-step palette (`shift_warm`, `shift_cool`, `high_contrast`, `negative`, `cyber_shift`, `golden_hour`, or custom knobs with `lightShift` and optional `monotonic` luminance enforcement) and optionally install it. |
| `exportMc3dFile(fileOrPath, { outDir, namespace, includeManifests })` | Validate and export a `.vfx.json` to a NetEase Minecraft 3D Mesh + ES100/ES300 GLSL + 5-pass PostFX + Python 2.7 ModSDK RP+BP package. |
| `getCustomPalettes()` | Read valid custom palettes from `projects/.catalog.json`. |
| `installPalette({ id, name, colors })` | Persist a 7-step palette so graphs can reference it. |
| `checkAsset({ kind, code, customAudio, timeoutMs, signal })` | Static safety scan + isolated permissioned child sandbox (Worker fallback). |
| `installAsset({ kind, id, code, ..., timeoutMs, signal })` | Check then persist to `projects/.generated` (Studio hot-load). |
| `getGeneratedModuleSource(kind, id)` | Read a generated module's source for inspection or editing. |
| `loadGeneratedAssets()` | Dynamically load persisted AI-generated assets from `projects/.generated` for passing via `extraAssets`. |
| `generateAsset(options)` | Text-to-VFX through the configured AI channel (supports `sketchPath` / `sketchContext`, `resumeThinking` / `resumeCode`, and `handoffSignal`). |
| `runCode(code, { timeoutMs, signal })` | Isolated worker with this API bound as `vfx` (nested `runCode` disabled; used by MCP `vfx_run`). |

### Exported Constants

| Constant | Values |
| :--- | :--- |
| `PRESETS` | `["curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe", "mc3d_slash", "mc3d_ink", "mc3d_beam"]` |
| `CATALOG_TYPES` | `["all", "node", "texture", "body", "trait", "element", "palette", "template", "generated", "mc_shader", "mc_postfx"]` |
| `GENERATED_ASSET_KINDS` | `["texture", "body", "trait", "element"]` |

## Performance & Parallel Batch Execution

The SDK embeds three self-contained, browser+Node portable **WebAssembly SIMD128** kernels (compiled from `scripts/wasm-src/{pixel,noise_png,audio}.c` via `npm run wasm:build`, zero `node:*` imports in browser-copied SDK folders, automatic pure-JS fallback):

- `vfx-studio/sdk/core/wasm-pixel.js` (~80 KB embedded WASM, `isWasmPixelReady()`)
- `vfx-studio/sdk/core/wasm-noise.js` (~46.5 KB embedded WASM, `getWasmNoisePng()`)
- `vfx-studio/sdk/audio/wasm-audio.js` (~107 KB embedded WASM, `HAS_WASM_AUDIO`)

For multi-core Node.js batch rendering, import `vfx-studio/sdk/node/parallel.mjs`, which uses a persistent `.unref()`'d `worker_threads` pool over `SharedArrayBuffer` + `Atomics` cache-line-spaced doorbells (default `min(7, cpus - 1)` workers + main thread):

| Export (`vfx-studio/sdk/node/parallel.mjs`) | Purpose |
| :--- | :--- |
| `registerNodeParallelBackend()` | Hook synchronous multi-core clip/frame rendering into `sdk/core/pipeline.js`. |
| `unregisterNodeParallelBackend()` | Clear the registered pipeline parallel hooks. |
| `renderClipsParallel(projects, registry?, opts?)` | Render multiple compiled projects across worker shards. |
| `renderPipelineBatchParallel(rawVfxFiles, opts?)` | End-to-end parallel render + audio bake + PNG/WAV encode for a batch of `.vfx.json` objects or paths. |
| `bakeClipsAudioParallel(items, registry?, opts?)` | Parallel stereo DSP audio baking across multiple clips. |
| `renderPreviewsParallel(rawVfxFiles, opts?)` | Parallel contact-sheet preview rendering for multiple `.vfx.json` files. |
| `warmupWorkerPool()` | Pre-spawn workers ahead of latency-sensitive runs. |
| `shutdownWorkerPool()` | Gracefully terminate the persistent worker pool. |
| `getWorkerPoolInfo()` | Inspect current pool sizing and state. |

```js
import {
  registerNodeParallelBackend,
  renderPipelineBatchParallel,
  shutdownWorkerPool
} from "/absolute/path/to/vfx-studio/sdk/node/parallel.mjs";

registerNodeParallelBackend();
const batch = renderPipelineBatchParallel([
  "vfx-studio/sdk/templates/projectile_fireball.vfx.json",
  "vfx-studio/sdk/templates/aoe_gravity.vfx.json"
]);
shutdownWorkerPool();
```

Environment toggles:
- `VFX_NO_WASM=1`: disable embedded WASM SIMD128 kernels and force pure-JS fallback.
- `VFX_WORKERS=0|N`: disable worker pool (`0`) or set explicit worker thread count (`N`).

## Browser W3C WebMCP (`vfx-studio/sdk/webmcp/`)

Zero-dependency, strictly browser-safe W3C WebMCP runtime & accelerator ([vfx-studio/sdk/webmcp/index.js](../sdk/webmcp/index.js), also exported as `"anormal-vfx-pix/webmcp"`):

- **Dual-host spec compliance**: prefers `document.modelContext` (Chrome 150+ W3C spec) with per-tool `AbortSignal` registration, falling back cleanly to `navigator.modelContext` (Chrome 146–149 / polyfill) and exposing a non-invasive `globalThis.__VFX_WEBMCP__` handle when no native host is present.
- **10 core tools**: `vfx_catalog`, `vfx_validate`, `vfx_create`, `vfx_derive_palette`, `vfx_preview`, `vfx_inspect`, `vfx_remix`, `vfx_export`, `vfx_batch_execute`, and `vfx_webmcp_stats` — backed by an LRU clip/artifact/meta cache, single-flight in-flight coalescing, and lazy-imported heavy modules.
- **Live app bridges (lazy-loaded with zero first-paint regression)**:
  - **VFX Studio** ([vfx-studio/app/webmcp-bridge.js](../app/webmcp-bridge.js)): shares `BakePool`, `ProjectFS`, `GraphStore`, and adds `studio_*` live editor tools.
  - **GitHub Pages Playground** ([site/webmcp-bridge.js](../../site/webmcp-bridge.js)): shares `templateBundle`, `clipCache`, overrides, telemetry, and benchmark runner, adding `site_get_state`, `site_list_templates`, `site_select_template`, `site_set_overrides`, and `site_run_benchmark`.

```js
import { createVfxWebMcp } from "anormal-vfx-pix/webmcp";

const webmcp = createVfxWebMcp({ namespace: "vfx-app" });
const res = await webmcp.executeTool("vfx_catalog", { type: "palette", compact: true });
webmcp.dispose();
```

## Notes

- Relative paths resolve from `process.cwd()`; pass absolute paths when unsure.
- `renderFile` is synchronous and CPU-bound; call `renderPreviewFile` or `inspectFile` first.
- `renderFile` / `renderPreviewFile` / `inspectFile` auto-load valid palettes from `projects/.catalog.json`.
- `installAsset` requires the exported `id` to equal the install `id`.
- MCP server (`vfx-studio/agent/mcp.mjs`) exposes **16 tools**: `vfx_catalog`, `vfx_validate`, `vfx_create`, `vfx_render`, `vfx_export_mc3d`, `vfx_preview`, `vfx_inspect`, `vfx_remix`, `vfx_batch`, `vfx_derive_palette`, `vfx_check_asset`, `vfx_install_asset`, `vfx_install_palette`, `vfx_generate`, `vfx_job`, and `vfx_run`.
- Browser-safe export encoders live in `vfx-studio/sdk/export/` (GIF89a, APNG/PNG, sprite-sheet packing, and Aseprite / Godot 4 `.tres` / Phaser 3 / Unity / CSS `@keyframes` formatters — zero `node:*` imports).
- MCP transport (`vfx-studio/agent/mcp.mjs`) supports both NDJSON and `Content-Length` JSON-RPC 2.0 framing, enforces tool argument schemas, and shuts down cleanly on stdin EOF / `SIGINT` / `SIGTERM`.
- `vfx_generate`, `vfx_check_asset`, `vfx_install_asset`, `vfx_run`, and `vfx_batch` honor MCP `notifications/cancelled`; closing stdin aborts in-flight work and background jobs.
- `vfx_generate` sends MCP `notifications/progress` when the client supplies a `progressToken`.
- `vfx_generate { background: true }` returns a jobId; poll, hand off thinking to code (`handoff: true`), or cancel with `vfx_job` (also supports `resumeThinking` / `resumeCode` on `vfx_generate`). Up to 4 jobs run concurrently. Jobs are in-memory and automatically pruned 10 minutes after finishing.
- Asset plugins must be white-box (`lv` 1..6), deterministic, and pass the
  sandbox quality gates. Read the matching subskill before writing one.
- Generated asset checks run in a permission-restricted child process with an empty environment. This is a strong quality gate, not a formal security boundary.
