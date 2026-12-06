# Agent Contract — Anormal VFX Pix

Zero-dependency ESM (Node >= 20).

- Types & asset contracts: `vfx-studio/sdk/types.d.ts`
- CLI commands & options: `node vfx-studio/sdk/cli/vfx.mjs --help`
- Full verification gate (run before finishing): `npm run check`
- Rebuild WASM after editing `scripts/wasm-src/*.c`: `npm run wasm:build`
- Runtime switches: `VFX_NO_WASM=1`, `VFX_WORKERS=0|N`
- Keep existing asset `id`s stable.
