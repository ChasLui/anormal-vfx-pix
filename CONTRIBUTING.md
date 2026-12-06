# 参与贡献 (Contributing)

感谢你关注 **Anormal VFX Pix**！本项目是零外部依赖的纯 ES Module（Node.js >= 20）像素特效引擎、DSP 音效合成器与 VFX Studio。

## 开发环境

1. 安装 **Node.js >= 20**（推荐 Node 22 LTS，见 `.node-version`）。无需运行 `npm install`。
2. 启用内置轻量提交前检查钩子（可选但推荐）：

```bash
npm run hooks:install
```

3. 运行本地环境自检：

```bash
npm run doctor
```

## 核心工程约束

- **零外部依赖**：仅使用 Node 标准库与原生 Web API，不引入 `node_modules`。
- **浏览器安全边界（零 `node:*` 导入）**：`vfx-studio/sdk/{assets,audio,character,core,export,preview,schema,stage,templates}`、浏览器安全 `vfx-studio/sdk/mc3d/{compiler,glsl-templates,mesh-builder,pack-builder,python-templates}.js`、`vfx-studio/app/` 与 `site/` 直接服务于浏览器与 GitHub Pages，禁止导入任何 `node:*` 内置模块或使用未经 `typeof Buffer !== "undefined"` 保护的 `Buffer` 引用；Node 专用多核并行与 I/O 能力统一放在 `vfx-studio/sdk/node/`（如 `parallel.mjs` / `worker-pool.mjs`）及 `sdk/mc3d/{exporter,validator}.js`。
- **便携 WASM SIMD128 源码同步**：三个自包含加速模块（`sdk/core/wasm-pixel.js`、`sdk/core/wasm-noise.js`、`sdk/audio/wasm-audio.js`）由 `scripts/wasm-src/{pixel,noise_png,audio}.c` 经 `zig cc -target wasm32-freestanding -O3 -msimd128 -nostdlib` 构建生成；改动 C 源码后须运行 `npm run wasm:build` 重新生成，并保证支持自动纯 JS 回退及 `VFX_NO_WASM=1` / `VFX_WORKERS=0|N` 开关。
- **四层正交与白模契约**：颜色仅来自 `palette`；`shape / body / trait / element` 只输出 `0..6` 阶亮度与速度场，不硬编码 RGB/Hex 颜色。
- **确定性渲染**：禁止在运行时代码中使用 `Math.random()`，统一使用 `mulberry32` / `hash2` / `ctx.rng`。
- **代码分区锚点**：顶层函数及 `draw / sample / apply / decorate / audioFx` 内部逻辑段上方添加一行 `// @section <id> | <8-20 字中文描述>`。
- **跨平台路径**：路径操作一律使用 `node:path`，不拼接 shell 字符串。
- **不要提交运行时数据**：`vfx-studio/projects/`、`dist-pages/` 与 Skill 生成副本均已忽略，请勿强制加入提交。

## 提交流程与门禁

修改 `vfx-studio/sdk/` 或资产后，提交前请运行完整本地门禁：

```bash
npm run check
```

该命令依次执行：

1. `npm run skill:sync` 与 `npm run skill:check`（确保 Skill 内置 SDK 副本零漂移）
2. `npm run lint:syntax`（全仓语法检查、确定性随机扫描、浏览器安全边界、Schema 枚举一致性、Markdown 相对链接与 `// @section` 锚点校验）
3. `npm run validate:all`（音画一致性 + 全模板与工程校验）
4. `npm test`（Core / Export / Browser Studio / CLI / Server / Agent & MCP 全量 141 项测试）
5. `npm run pages:build -- --check`（GitHub Pages 静态站点构建、完整性与浏览器目录零 `node:*` 导入自检）

如修改了 `scripts/wasm-src/*.c`，请先运行 `npm run wasm:build` 再执行 `npm run check`；调试纯 JS 或单线程对比时可使用 `VFX_NO_WASM=1` 与 `VFX_WORKERS=0`（CI 会在每次 PR 自动运行 `VFX_NO_WASM=1 VFX_WORKERS=0 npm test`）。

## 分支与 PR 约定

- 从 `main` 切出特性或修复分支（如 `feat/...`、`fix/...`、`perf/...`、`chore/...`），不直接向 `main` 推送。
- PR 标题建议使用 Conventional Commits 前缀（如 `feat:`、`fix:`、`perf:`、`docs:`、`chore:`），并在 PR 说明中列出实际执行的验证命令与结果。
