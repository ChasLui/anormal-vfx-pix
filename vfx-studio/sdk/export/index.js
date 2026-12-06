/**
 * Unified browser-safe export SDK barrel:
 * - GIF89a animated encoder + render frame compositor
 * - APNG animated & PNG single-frame RGBA encoder
 * - Sprite sheet packer + 5-engine atlas manifest exporters
 * - Zero-dependency ZIP (STORE) archiver & reader
 */
// @section export_gif | 统一导出 GIF89a 动图编码与前后景帧合成函数
export { encodeGifRgbaFrames, composeRenderFramesRgba } from "./gif.js";
// @section export_apng | 统一导出 APNG 动图与单帧 RGBA PNG 编码函数
export { encodeApngRgbaFrames, encodePngRgba } from "./apng.js";
// @section export_atlas | 统一导出雪碧图打包、锚点规范化与五大引擎清单生成函数
export {
  normalizeAnchor,
  packSpriteSheet,
  formatAsepriteJson,
  formatGodotTres,
  formatPhaserAtlas,
  formatUnityAtlas,
  formatCssKeyframes,
  buildEngineExports
} from "./atlas.js";
// @section export_zip | 统一导出零依赖浏览器安全 ZIP 打包与解析函数
export { encodeZip, decodeZipEntries } from "./zip.js";
