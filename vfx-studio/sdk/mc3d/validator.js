/**
 * Static, ES100 GLSL, Material State, Reference Closure, and Python 2.7 Validator
 * for exported NetEase Minecraft 3D VFX Resource + Behavior Packs.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const IDAT_TAG = 0x49444154;
const IEND_TAG = 0x49454e44;
const RE_PATH_SPLIT = /[\\/]+/;
const RE_BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const RE_LINE_COMMENT = /\/\/[^\n]*/g;
const RE_VER300 = /#if\s+__VERSION__\s*>=\s*300[\s\S]*?#else/g;
const RE_UINT = /\buint\b/;
const RE_TEXEL_FETCH = /\btexelFetch\b/;
const RE_VERTEX_ID = /\bgl_VertexID\b/;
const RE_TEXTURE_CALL = /\btexture\s*\(/;
const RE_SAFE_POW = /float\s+vfxSafePow\s*\([^)]*\)\s*\{[^}]*\}/g;
const RE_POW_CALL = /\bpow\s*\(/;
const RE_WORLDVIEW = /\bWORLDVIEW\b/;
const RE_PY_FSTRING = /(^|[^A-Za-z0-9_])f["']/;
const RE_PY_ASYNC = /\basync\s+def\b/;
const RE_PY_BARE_EXCEPT = /^\s*except\s*:/m;
const RE_PY_EXTRA_VEC4 = /SetParameter\s*\([^)]*["']EXTRA_VECTOR4["']/;
const RE_VFX_FRAME_COUNT = /const\s+float\s+VFX_FRAME_COUNT\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*;/;
const RE_PY_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RE_PY_MOD_BINDING = /@Mod\.Binding\s*\(\s*name\s*=\s*["']([^"']+)["']/;
const RE_PY_REGISTER_SYS = /["']([A-Za-z0-9_]+)\.vfx_client_system\.VfxClientSystem["']/;
const RE_PY_SUBMODULE_IMPORT = /^\s*from\s+([A-Za-z0-9_]+)\.(camera_view|post_lease|effect_profiles)\s+import\b/gm;

// @section has_unsafe_path_tokens | 检测路径中的空字节与父目录穿越片段
function hasUnsafePathTokens(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return true;
  if (rawPath.includes("\0")) return true;
  return rawPath.split(RE_PATH_SPLIT).includes("..");
}

// @section is_inside_root | 判断目标路径是否严格位于根目录内
function isInsideRoot(root, candidate) {
  if (!root) return true;
  const rel = path.relative(root, candidate);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

// @section validate_export_path | 校验导出文件路径安全性与目录边界约束
function validateExportPath(filePath, baseRoot, realBaseRoot, label) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: false, error: `Invalid or missing path (${label})` };
  }
  if (filePath.includes("\0")) {
    return { ok: false, error: `Null byte rejected in path (${label})` };
  }
  if (filePath.split(RE_PATH_SPLIT).includes("..")) {
    return { ok: false, error: `Path traversal segment '..' rejected (${label}): ${filePath}` };
  }
  const resolved = path.resolve(filePath);
  let realPath;
  let stat;
  try {
    realPath = fs.realpathSync(resolved);
    stat = fs.statSync(realPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      let isDanglingSymlink = false;
      try {
        isDanglingSymlink = fs.lstatSync(resolved).isSymbolicLink();
      } catch {
        isDanglingSymlink = false;
      }
      if (isDanglingSymlink) {
        return { ok: false, error: `Symlink escapes export root (${label}): ${filePath}` };
      }
      if (baseRoot || realBaseRoot) {
        const lexOk = (baseRoot && isInsideRoot(baseRoot, resolved))
          || (realBaseRoot && isInsideRoot(realBaseRoot, resolved));
        if (!lexOk) {
          return { ok: false, error: `Path escapes export root (${label}): ${filePath}` };
        }
      }
      return { ok: false, missing: true, resolved, error: `Missing ${label} file: ${filePath}` };
    }
    return { ok: false, error: `Unreadable ${label} file: ${err.message}` };
  }
  if (realBaseRoot && !isInsideRoot(realBaseRoot, realPath)) {
    const lexInBase = (baseRoot && isInsideRoot(baseRoot, resolved))
      || isInsideRoot(realBaseRoot, resolved);
    return {
      ok: false,
      error: lexInBase
        ? `Symlink escapes export root (${label}): ${filePath}`
        : `Path escapes export root (${label}): ${filePath}`
    };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `Expected regular file (${label}): ${filePath}` };
  }
  return { ok: true, resolved: realPath };
}

// @section strip_comments_and_version300 | 剥离注释与 GLSL ES300 分支以校验 ES100 兼容
function stripCommentsAndVersion300(src) {
  // Remove // and /* */ comments and `#if __VERSION__ >= 300 ... #else` branches
  let s = src.replace(RE_BLOCK_COMMENT, "");
  s = s.replace(RE_LINE_COMMENT, "");
  s = s.replace(RE_VER300, "");
  return s;
}

// @section check_png_file_and_alpha | 校验导出 PNG 格式及无缝贴图全不透明 Alpha 约束
function checkPngFileAndAlpha(filePath, expectedOpaqueAlpha, baseRoot, realBaseRoot, label, outMeta = null) {
  const pathCheck = validateExportPath(filePath, baseRoot, realBaseRoot, label);
  if (!pathCheck.ok) return [pathCheck.error];

  const issues = [];
  const buf = fs.readFileSync(pathCheck.resolved);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return [`Invalid PNG signature: ${filePath}`];
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  if (width <= 0 || height <= 0 || bitDepth !== 8 || colorType !== 6) {
    return [`Unexpected PNG format (${width}x${height}, depth=${bitDepth}, colorType=${colorType}) in ${filePath}`];
  }
  if (outMeta) {
    outMeta.width = width;
    outMeta.height = height;
  }

  // Collect IDAT chunks using integer tag comparison (zero string alloc)
  let firstIdat = null;
  let idats = null;
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (off + 12 + len > buf.length) {
      return [`Corrupt PNG chunk length (${len}) in ${filePath}`];
    }
    const tag = buf.readUInt32BE(off + 4);
    if (tag === IDAT_TAG) {
      const slice = buf.subarray(off + 8, off + 8 + len);
      if (!firstIdat) firstIdat = slice;
      else if (!idats) idats = [firstIdat, slice];
      else idats.push(slice);
    }
    off += 12 + len;
    if (tag === IEND_TAG) break;
  }
  let raw;
  try {
    const payload = idats ? Buffer.concat(idats) : (firstIdat || Buffer.alloc(0));
    raw = zlib.inflateSync(payload);
  } catch (err) {
    return [`Corrupt PNG IDAT stream in ${filePath}: ${err.message}`];
  }
  const stride = width * 4;
  const rowBytes = stride + 1;
  if (raw.length !== rowBytes * height) {
    return [`Invalid PNG IDAT payload length (${raw.length} !== ${rowBytes * height}) in ${filePath}`];
  }

  if (!expectedOpaqueAlpha) {
    for (let y = 0; y < height; y++) {
      const filter = raw[y * rowBytes];
      if (filter > 4) {
        return [`Invalid PNG filter type (${filter}) at row ${y} in ${filePath}`];
      }
    }
    return issues;
  }

  let badAlpha = 0;
  const w4 = width & ~3;
  let reconA = null;
  let reconB = null;
  let prevWasFilter0 = false;
  let prevRowRawOff = 0;
  let prevReconBuf = null;

  for (let y = 0; y < height; y++) {
    const base = y * rowBytes;
    const filter = raw[base];
    if (filter === 0) {
      let p = base + 4; // first pixel's alpha byte
      let x = 0;
      for (; x < w4; x += 4, p += 16) {
        if ((raw[p] & raw[p + 4] & raw[p + 8] & raw[p + 12]) !== 255) {
          badAlpha++;
          break;
        }
      }
      if (!badAlpha) {
        for (; x < width; x++, p += 4) {
          if (raw[p] !== 255) {
            badAlpha++;
            break;
          }
        }
      }
      if (badAlpha) break;
      prevWasFilter0 = true;
      prevRowRawOff = base + 1;
      continue;
    }
    if (filter > 4) {
      return [`Invalid PNG filter type (${filter}) at row ${y} in ${filePath}`];
    }

    if (!reconA) {
      reconA = new Uint8Array(stride);
      reconB = new Uint8Array(stride);
    }
    const prev = y === 0
      ? null
      : (prevWasFilter0 ? raw.subarray(prevRowRawOff, prevRowRawOff + stride) : prevReconBuf);
    const curr = (!prevWasFilter0 && prevReconBuf === reconA) ? reconB : reconA;
    const srcOff = base + 1;

    if (filter === 1) {
      // Sub (bpp = 4)
      for (let i = 0; i < 4 && i < stride; i++) curr[i] = raw[srcOff + i];
      for (let i = 4; i < stride; i++) curr[i] = (raw[srcOff + i] + curr[i - 4]) & 0xff;
    } else if (filter === 2) {
      // Up
      if (prev) {
        for (let i = 0; i < stride; i++) curr[i] = (raw[srcOff + i] + prev[i]) & 0xff;
      } else {
        for (let i = 0; i < stride; i++) curr[i] = raw[srcOff + i];
      }
    } else if (filter === 3) {
      // Average (bpp = 4)
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? curr[i - 4] : 0;
        const up = prev ? prev[i] : 0;
        curr[i] = (raw[srcOff + i] + ((left + up) >>> 1)) & 0xff;
      }
    } else {
      // Paeth (filter === 4, bpp = 4)
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? curr[i - 4] : 0;
        const b = prev ? prev[i] : 0;
        const c = (i >= 4 && prev) ? prev[i - 4] : 0;
        const p = a + b - c;
        const pa = p >= a ? p - a : a - p;
        const pb = p >= b ? p - b : b - p;
        const pc = p >= c ? p - c : c - p;
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        curr[i] = (raw[srcOff + i] + pr) & 0xff;
      }
    }

    for (let i = 3; i < stride; i += 4) {
      if (curr[i] !== 255) {
        badAlpha++;
        break;
      }
    }
    if (badAlpha) break;
    prevWasFilter0 = false;
    prevReconBuf = curr;
  }
  if (badAlpha > 0) {
    issues.push(`Seamless noise PNG must have constant A=255 everywhere: ${filePath}`);
  }
  return issues;
}

// @section check_wav_file | 校验导出 WAV 音频头与数据块长度
function checkWavFile(filePath, baseRoot, realBaseRoot, label) {
  const pathCheck = validateExportPath(filePath, baseRoot, realBaseRoot, label);
  if (!pathCheck.ok) return [pathCheck.error];
  const buf = fs.readFileSync(pathCheck.resolved);
  if (buf.length < 44) {
    return [`Invalid WAV file (too short: ${buf.length} bytes): ${filePath}`];
  }
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return [`Invalid WAV RIFF/WAVE header: ${filePath}`];
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 36 || riffSize + 8 > buf.length) {
    return [`Invalid WAV RIFF chunk size (${riffSize}) in ${filePath}`];
  }
  return [];
}

// @section check_glsl_file | 静态校验导出 GLSL 着色器的 ES100 兼容与协议约束
function checkGlslFile(filePath, role, baseRoot, realBaseRoot, outMeta = null) {
  const pathCheck = validateExportPath(filePath, baseRoot, realBaseRoot, `GLSL (${role})`);
  if (!pathCheck.ok) return [pathCheck.error];

  const errs = [];
  const src = fs.readFileSync(pathCheck.resolved, "utf8");
  if (outMeta) {
    outMeta.readOk = true;
    if (role === "entity_fragment") {
      const m = src.match(RE_VFX_FRAME_COUNT);
      if (m) outMeta.frameCount = Number(m[1]);
    }
  }
  const nl = src.indexOf("\n");
  const firstLine = nl >= 0 ? src.slice(0, nl) : src;
  if (!firstLine.includes("// __multiversion__")) {
    errs.push(`GLSL (${role}) missing '// __multiversion__' header: ${filePath}`);
  }
  if (role === "common_h" && !src.includes("GL_FRAGMENT_PRECISION_HIGH")) {
    errs.push(`GLSL common header missing GL_FRAGMENT_PRECISION_HIGH precision guard: ${filePath}`);
  }
  if (role === "common_h" && !src.includes("vfxSafeNorm3")) {
    errs.push(`GLSL common header missing NaN-safe vfxSafeNorm3 guard: ${filePath}`);
  }

  const es100Body = stripCommentsAndVersion300(src);
  if (RE_UINT.test(es100Body)) errs.push(`ES100 forbidden token 'uint' in ${filePath}`);
  if (RE_TEXEL_FETCH.test(es100Body)) errs.push(`ES100 forbidden token 'texelFetch' in ${filePath}`);
  if (RE_VERTEX_ID.test(es100Body)) errs.push(`ES100 forbidden token 'gl_VertexID' in ${filePath}`);
  if (RE_TEXTURE_CALL.test(es100Body)) errs.push(`ES100 forbidden bare 'texture(' in ${filePath}`);

  // Forbid raw pow( outside vfxSafePow definition
  const withoutSafePow = es100Body.replace(RE_SAFE_POW, "");
  if (RE_POW_CALL.test(withoutSafePow)) {
    errs.push(`Unguarded pow() found outside vfxSafePow in ${filePath} (K-17)`);
  }

  if (role === "entity_vertex") {
    if (!src.includes("EXTRA_ACTOR_UNIFORM4.z") || !src.includes("VFX_TAG")) {
      errs.push(`Entity vertex shader missing VFX_TAG / EXTRA_ACTOR_UNIFORM4.z visibility gate (R16): ${filePath}`);
    }
    if (!src.includes("WORLDVIEWPROJ")) {
      errs.push(`Entity vertex shader missing WORLDVIEWPROJ projection (K-12): ${filePath}`);
    }
    if (RE_WORLDVIEW.test(es100Body)) {
      errs.push(`Entity vertex shader must not use unavailable WORLDVIEW matrix (K-12): ${filePath}`);
    }
  }

  if (role === "pp_main") {
    if (!src.includes("0.22")) {
      errs.push(`Post-process Pass 0 missing first-person exemption (viewZ < 0.22, K-99): ${filePath}`);
    }
    if (!src.includes("TEXTURE_2")) {
      errs.push(`Post-process Pass 0 missing TEXTURE_2 depth sampler: ${filePath}`);
    }
  }

  if (role === "pp_compose") {
    if (!src.includes("TEXTURE_3") || !src.includes("TEXTURE_0")) {
      errs.push(`Post-process Pass 4 must sample both TEXTURE_3 (Pass 0) and TEXTURE_0 (Pass 3): ${filePath}`);
    }
  }

  return errs;
}

// @section check_python_files | 校验 Python 2.7 运行时语法与 ModSDK 契约
function checkPythonFiles(pyFiles, baseRoot, realBaseRoot, expectedPkg = null) {
  const errs = [];
  if (!Array.isArray(pyFiles) || pyFiles.length === 0) {
    return ["Missing exported Python runtime scripts"];
  }
  let combined = "";
  for (const fp of pyFiles) {
    const pathCheck = validateExportPath(fp, baseRoot, realBaseRoot, "Python script");
    if (!pathCheck.ok) {
      errs.push(pathCheck.error);
      continue;
    }
    const src = fs.readFileSync(pathCheck.resolved, "utf8");
    combined += "\n" + src;
    const baseName = path.basename(pathCheck.resolved);
    const diskPkg = path.basename(path.dirname(pathCheck.resolved));
    if (!RE_PY_IDENT.test(diskPkg)) {
      errs.push(`Python package directory "${diskPkg}" is not a valid Python identifier (${fp})`);
    }
    if (typeof expectedPkg === "string" && expectedPkg && diskPkg !== expectedPkg) {
      errs.push(`Python script directory "${diskPkg}" does not match expected package "${expectedPkg}" (${fp})`);
    }
    if (baseName === "modMain.py") {
      const bindMatch = src.match(RE_PY_MOD_BINDING);
      if (!bindMatch || bindMatch[1] !== diskPkg) {
        errs.push(`modMain.py @Mod.Binding name "${bindMatch ? bindMatch[1] : "<missing>"}" does not match disk package "${diskPkg}"`);
      }
      const regMatch = src.match(RE_PY_REGISTER_SYS);
      if (!regMatch || regMatch[1] !== diskPkg) {
        errs.push(`modMain.py RegisterSystem package "${regMatch ? regMatch[1] : "<missing>"}" does not match disk package "${diskPkg}"`);
      }
    } else if (baseName === "vfx_client_system.py") {
      const foundMods = new Set();
      RE_PY_SUBMODULE_IMPORT.lastIndex = 0;
      let m;
      while ((m = RE_PY_SUBMODULE_IMPORT.exec(src)) !== null) {
        foundMods.add(m[2]);
        if (m[1] !== diskPkg) {
          errs.push(`vfx_client_system.py imports "${m[1]}.${m[2]}" which does not match disk package "${diskPkg}"`);
        }
      }
      for (const reqMod of ["camera_view", "post_lease", "effect_profiles"]) {
        if (!foundMods.has(reqMod)) {
          errs.push(`vfx_client_system.py missing valid package import for "${diskPkg}.${reqMod}"`);
        }
      }
    }
    // Reject Python 3 f-strings, async def, bare except:
    if (RE_PY_FSTRING.test(src)) {
      errs.push(`Python 3 f-string detected in ${fp}`);
    }
    if (RE_PY_ASYNC.test(src)) {
      errs.push(`Python 3 async def detected in ${fp}`);
    }
    if (RE_PY_BARE_EXCEPT.test(src)) {
      errs.push(`Bare 'except:' detected in ${fp}`);
    }
    if (RE_PY_EXTRA_VEC4.test(src)) {
      errs.push(`Python must NEVER write engine-owned EXTRA_VECTOR4 in ${fp}`);
    }
  }
  const requiredTokens = [
    "SetEntityExtraUniforms(1",
    "SetEntityExtraUniforms(2",
    "SetEntityExtraUniforms(3",
    "SetEntityExtraUniforms(4",
    "VFX_TAG = 7.0",
    "PostPassResultToOtherPass",
    "DimensionChangeFinishClientEvent",
    "UnLoadClientAddonScriptsBefore",
    "def Destroy("
  ];
  for (const tok of requiredTokens) {
    if (!combined.includes(tok)) {
      errs.push(`Python runtime missing required lifecycle/uniform contract token: ${tok}`);
    }
  }
  return errs;
}

// @section validate_mc3d_export | 全面校验导出的 MC 3D 资源包与行为包完整性
export function validateMc3dExport(exportResult) {
  const errors = [];
  const warnings = [];
  const checks = {
    effectsChecked: 0,
    glslFilesChecked: 0,
    pyFilesChecked: 0,
    noisePngsChecked: 0
  };

  if (!exportResult || typeof exportResult !== "object" || Array.isArray(exportResult)) {
    return { ok: false, errors: ["Invalid exportResult: expected object"], warnings, checks };
  }
  if (!Array.isArray(exportResult.effects) || exportResult.effects.length === 0) {
    return { ok: false, errors: ["No exported effects to validate"], warnings, checks };
  }

  let baseRoot = null;
  let realBaseRoot = null;
  if (exportResult.outDir !== undefined) {
    if (hasUnsafePathTokens(exportResult.outDir)) {
      return { ok: false, errors: [`Unsafe outDir rejected: ${String(exportResult.outDir)}`], warnings, checks };
    }
    baseRoot = path.resolve(exportResult.outDir);
    if (fs.existsSync(baseRoot)) {
      try {
        realBaseRoot = fs.realpathSync(baseRoot);
      } catch (err) {
        return { ok: false, errors: [`Unable to resolve outDir: ${err.message}`], warnings, checks };
      }
    } else {
      realBaseRoot = baseRoot;
    }
  }

  const shared = (exportResult.sharedFiles && typeof exportResult.sharedFiles === "object") ? exportResult.sharedFiles : {};

  // Check shared GLSL files
  errors.push(...checkGlslFile(shared.commonH, "common_h", baseRoot, realBaseRoot));
  errors.push(...checkGlslFile(shared.ppQuadVertex, "pp_quad_vertex", baseRoot, realBaseRoot));
  checks.glslFilesChecked += 2;

  // Load material and sound definition JSONs
  let entityMat = null;
  let postMat = null;
  let soundDefs = null;

  const entMatCheck = validateExportPath(shared.entityMaterial, baseRoot, realBaseRoot, "entity.material");
  if (!entMatCheck.ok) {
    errors.push(entMatCheck.error);
  } else {
    try {
      entityMat = JSON.parse(fs.readFileSync(entMatCheck.resolved, "utf8"));
    } catch (e) {
      errors.push(`Invalid JSON in entity.material: ${e.message}`);
    }
  }

  const postMatCheck = validateExportPath(shared.postMaterial, baseRoot, realBaseRoot, "postprocess.material");
  if (!postMatCheck.ok) {
    errors.push(postMatCheck.error);
  } else {
    try {
      postMat = JSON.parse(fs.readFileSync(postMatCheck.resolved, "utf8"));
    } catch (e) {
      errors.push(`Invalid JSON in postprocess.material: ${e.message}`);
    }
  }

  const soundDefsCheck = validateExportPath(shared.soundDefs, baseRoot, realBaseRoot, "sound_definitions.json");
  if (!soundDefsCheck.ok) {
    errors.push(soundDefsCheck.error);
  } else {
    try {
      soundDefs = JSON.parse(fs.readFileSync(soundDefsCheck.resolved, "utf8"));
    } catch (e) {
      errors.push(`Invalid JSON in sound_definitions.json: ${e.message}`);
    }
  }

  const entMatsObj = (entityMat?.materials && typeof entityMat.materials === "object" && !Array.isArray(entityMat.materials)) ? entityMat.materials : {};
  const postMatsObj = (postMat?.materials && typeof postMat.materials === "object" && !Array.isArray(postMat.materials)) ? postMat.materials : {};
  const soundsObj = (soundDefs?.sound_definitions && typeof soundDefs.sound_definitions === "object" && !Array.isArray(soundDefs.sound_definitions)) ? soundDefs.sound_definitions : {};
  const entMatKeys = Object.keys(entMatsObj);

  for (const eff of exportResult.effects) {
    if (!eff || typeof eff !== "object") {
      errors.push("Invalid effect entry in exportResult.effects");
      continue;
    }
    checks.effectsChecked++;
    const slug = typeof eff.slug === "string" && eff.slug ? eff.slug : "unknown";
    const f = (eff.files && typeof eff.files === "object") ? eff.files : {};

    // Check JSON files exist and parse cleanly
    let parsedGeo = null;
    let parsedEntity = null;
    let parsedRc = null;
    for (const key of ["geo", "entity", "renderController"]) {
      const check = validateExportPath(f[key], baseRoot, realBaseRoot, `[${slug}] ${key}`);
      if (!check.ok) {
        errors.push(check.error);
      } else {
        try {
          const parsed = JSON.parse(fs.readFileSync(check.resolved, "utf8"));
          if (key === "geo") {
            parsedGeo = parsed;
            const gId = parsed?.["minecraft:geometry"]?.[0]?.description?.identifier;
            if (gId !== eff.geometryId) {
              errors.push(`[${slug}] Geometry identifier mismatch: expected ${eff.geometryId}, got ${gId}`);
            }
          } else if (key === "entity") {
            parsedEntity = parsed;
            const eId = parsed?.["minecraft:client_entity"]?.description?.identifier;
            if (eId !== eff.entityId) {
              errors.push(`[${slug}] Entity identifier mismatch: expected ${eff.entityId}, got ${eId}`);
            }
          } else if (key === "renderController") {
            parsedRc = parsed;
          }
        } catch (err) {
          errors.push(`[${slug}] Invalid JSON in ${key}: ${err.message}`);
        }
      }
    }

    // Reference closure: entity.json -> entity.material / render_controllers / geo.json
    const entityDesc = parsedEntity?.["minecraft:client_entity"]?.description;
    if (entityDesc && typeof entityDesc === "object" && !Array.isArray(entityDesc)) {
      const entityMats = entityDesc.materials;
      if (!entityMats || typeof entityMats !== "object" || Array.isArray(entityMats) || Object.keys(entityMats).length === 0) {
        errors.push(`[${slug}] entity.json missing materials map`);
      } else {
        for (const [slot, matName] of Object.entries(entityMats)) {
          const hasMat = typeof matName === "string" && matName.length > 0
            && (Object.prototype.hasOwnProperty.call(entMatsObj, matName) || entMatKeys.some(k => k.startsWith(`${matName}:`)));
          if (!hasMat) {
            errors.push(`[${slug}] entity.json material "${slot}" ("${matName}") not found in entity.material`);
          }
        }
      }

      const entityRcs = entityDesc.render_controllers;
      const rcDefs = (parsedRc?.render_controllers && typeof parsedRc.render_controllers === "object" && !Array.isArray(parsedRc.render_controllers))
        ? parsedRc.render_controllers
        : null;
      if (!Array.isArray(entityRcs) || entityRcs.length === 0) {
        errors.push(`[${slug}] entity.json missing render_controllers list`);
      } else if (rcDefs) {
        for (const rcRef of entityRcs) {
          const rcId = typeof rcRef === "string"
            ? rcRef
            : (rcRef && typeof rcRef === "object" && !Array.isArray(rcRef) ? Object.keys(rcRef)[0] : null);
          if (!rcId || !Object.prototype.hasOwnProperty.call(rcDefs, rcId)) {
            errors.push(`[${slug}] entity.json render_controller "${rcId || String(rcRef)}" not defined in render_controllers JSON`);
            continue;
          }
          const rcDef = rcDefs[rcId];
          const rcMatList = Array.isArray(rcDef?.materials) ? rcDef.materials : [];
          for (const entry of rcMatList) {
            if (!entry || typeof entry !== "object") continue;
            for (const val of Object.values(entry)) {
              if (typeof val === "string" && val.startsWith("Material.")) {
                const mSlot = val.slice("Material.".length);
                if (!entityMats || typeof entityMats !== "object" || !Object.prototype.hasOwnProperty.call(entityMats, mSlot)) {
                  errors.push(`[${slug}] render_controller "${rcId}" references missing entity material slot "${val}"`);
                }
              }
            }
          }
          if (typeof rcDef?.geometry === "string" && rcDef.geometry.startsWith("Geometry.")) {
            const gSlot = rcDef.geometry.slice("Geometry.".length);
            const entityGeos = entityDesc.geometry;
            if (!entityGeos || typeof entityGeos !== "object" || !Object.prototype.hasOwnProperty.call(entityGeos, gSlot)) {
              errors.push(`[${slug}] render_controller "${rcId}" references missing entity geometry slot "${rcDef.geometry}"`);
            }
          }
        }
      }

      if (parsedGeo && entityDesc.geometry && typeof entityDesc.geometry === "object" && !Array.isArray(entityDesc.geometry)) {
        const geoId = parsedGeo?.["minecraft:geometry"]?.[0]?.description?.identifier;
        const entityGeoDefault = entityDesc.geometry.default;
        if (geoId && entityGeoDefault && entityGeoDefault !== geoId) {
          errors.push(`[${slug}] entity.json geometry.default ("${entityGeoDefault}") does not match geo.json identifier ("${geoId}")`);
        }
      }
    }

    // Check noise PNG & curl flowmap PNG (both must have constant A === 255) + pixel flipbook PNG
    errors.push(...checkPngFileAndAlpha(f.noisePng, true, baseRoot, realBaseRoot, `[${slug}] noisePng`));
    checks.noisePngsChecked++;
    errors.push(...checkPngFileAndAlpha(f.flowPng, true, baseRoot, realBaseRoot, `[${slug}] flowPng`));
    checks.noisePngsChecked++;

    const framesMeta = {};
    if (f.framesPng) {
      errors.push(...checkPngFileAndAlpha(f.framesPng, false, baseRoot, realBaseRoot, `[${slug}] framesPng`, framesMeta));
    } else {
      errors.push(`[${slug}] Missing pixel-art flipbook frames PNG`);
    }

    // Check WAV audio RIFF/WAVE header and sound_definitions registration
    errors.push(...checkWavFile(f.wav, baseRoot, realBaseRoot, `[${slug}] wav`));
    if (!soundsObj[eff.soundName]) {
      errors.push(`[${slug}] sound_definitions.json missing key: ${eff.soundName}`);
    }

    // Check GLSL files
    const fragMeta = {};
    errors.push(...checkGlslFile(f.vertex, "entity_vertex", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.fragment, "entity_fragment", baseRoot, realBaseRoot, fragMeta));
    errors.push(...checkGlslFile(f.ppMain, "pp_main", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppExtract, "pp_extract", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppBlurH, "pp_blur_h", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppBlurV, "pp_blur_v", baseRoot, realBaseRoot));
    errors.push(...checkGlslFile(f.ppCompose, "pp_compose", baseRoot, realBaseRoot));
    checks.glslFilesChecked += 7;

    // @section validate_mc3d_export:frame_timing | 校验帧数范围（1..240）、帧率与条带图帧数一致性
    // Cross-check framesPng width/height against fragment VFX_FRAME_COUNT (1..240)
    if (framesMeta.width > 0 && framesMeta.height > 0 && fragMeta.readOk) {
      const pngFrames = framesMeta.width / framesMeta.height;
      if (!Number.isFinite(fragMeta.frameCount)) {
        errors.push(`[${slug}] Entity fragment shader missing VFX_FRAME_COUNT declaration`);
      } else {
        if (!Number.isInteger(fragMeta.frameCount) || fragMeta.frameCount < 1 || fragMeta.frameCount > 240) {
          errors.push(`[${slug}] Entity fragment shader VFX_FRAME_COUNT (${fragMeta.frameCount}) must be an integer in 1..240`);
        }
        if (Math.abs(pngFrames - fragMeta.frameCount) > 1e-6) {
          errors.push(`[${slug}] framesPng frame count mismatch: PNG ${framesMeta.width}/${framesMeta.height} (${pngFrames}) != VFX_FRAME_COUNT (${fragMeta.frameCount})`);
        }
      }
    }
    if (eff.frameCount !== undefined) {
      if (!Number.isInteger(eff.frameCount) || eff.frameCount < 1 || eff.frameCount > 240) {
        errors.push(`[${slug}] Exported frameCount (${eff.frameCount}) must be an integer in 1..240`);
      } else if (Number.isFinite(fragMeta.frameCount) && eff.frameCount !== fragMeta.frameCount) {
        errors.push(`[${slug}] Exported frameCount (${eff.frameCount}) does not match VFX_FRAME_COUNT (${fragMeta.frameCount})`);
      }
    }
    if (eff.fps !== undefined && (!Number.isFinite(eff.fps) || eff.fps < 1 || eff.fps > 60)) {
      errors.push(`[${slug}] Exported fps (${eff.fps}) must be in 1..60`);
    }

    // Check entity.material contract
    const matDef = entMatsObj[eff.materialKey];
    if (!matDef) {
      errors.push(`[${slug}] entity.material missing key: ${eff.materialKey}`);
    } else {
      if (matDef.alphaSrc !== "One" || matDef.alphaDst !== "Zero") {
        errors.push(`[${slug}] Additive entity material must set alphaSrc=One, alphaDst=Zero (K-85)`);
      }
      if (!Array.isArray(matDef.states) || !matDef.states.includes("DisableDepthWrite")) {
        errors.push(`[${slug}] Additive entity material must include DisableDepthWrite`);
      }
    }

    const bodyDef = entMatsObj[eff.bodyMaterialKey];
    if (!bodyDef) {
      errors.push(`[${slug}] entity.material missing dual-pass body key: ${eff.bodyMaterialKey}`);
    } else {
      if (!Array.isArray(bodyDef.defines) || !bodyDef.defines.includes("VFX_PASS_BODY")) {
        errors.push(`[${slug}] Body material must define VFX_PASS_BODY`);
      }
      if (bodyDef.alphaSrc !== "Zero" || bodyDef.alphaDst !== "One") {
        errors.push(`[${slug}] Body material must preserve framebuffer alpha (alphaSrc=Zero, alphaDst=One)`);
      }
      if (eff.isDualInk && !bodyDef.defines.includes("VFX_PASS_INK")) {
        errors.push(`[${slug}] Ink-gold body material must also define VFX_PASS_INK`);
      }
    }

    // @section validate_mc3d_export:secondary_layers | 校验多图层次级实体材质与宏定义契约
    if (Array.isArray(eff.layers) && eff.layers.length > 1) {
      const limit = Math.min(eff.layers.length, 16);
      for (let li = 1; li < limit; li++) {
        const layer = eff.layers[li];
        if (!layer || typeof layer !== "object") {
          errors.push(`[${slug}] Invalid secondary layer metadata at index ${li}`);
          continue;
        }
        const layerDefine = `VFX_LAYER_${li}`;
        if (layer.materialKey) {
          const lMat = entMatsObj[layer.materialKey];
          if (!lMat) {
            errors.push(`[${slug}] entity.material missing secondary layer key: ${layer.materialKey}`);
          } else {
            if (lMat.alphaSrc !== "One" || lMat.alphaDst !== "Zero") {
              errors.push(`[${slug}] Secondary additive material (${layer.materialKey}) must set alphaSrc=One, alphaDst=Zero (K-85)`);
            }
            if (!Array.isArray(lMat.states) || !lMat.states.includes("DisableDepthWrite")) {
              errors.push(`[${slug}] Secondary additive material (${layer.materialKey}) must include DisableDepthWrite`);
            }
            if (!Array.isArray(lMat.defines) || !lMat.defines.includes(layerDefine)) {
              errors.push(`[${slug}] Secondary additive material (${layer.materialKey}) must define ${layerDefine}`);
            }
          }
        }
        if (layer.bodyMaterialKey) {
          const lBody = entMatsObj[layer.bodyMaterialKey];
          if (!lBody) {
            errors.push(`[${slug}] entity.material missing secondary body key: ${layer.bodyMaterialKey}`);
          } else {
            if (!Array.isArray(lBody.defines) || !lBody.defines.includes("VFX_PASS_BODY") || !lBody.defines.includes(layerDefine)) {
              errors.push(`[${slug}] Secondary body material (${layer.bodyMaterialKey}) must define VFX_PASS_BODY and ${layerDefine}`);
            }
            if (lBody.alphaSrc !== "Zero" || lBody.alphaDst !== "One") {
              errors.push(`[${slug}] Secondary body material (${layer.bodyMaterialKey}) must preserve framebuffer alpha (alphaSrc=Zero, alphaDst=One)`);
            }
            if (layer.isDualInk && (!Array.isArray(lBody.defines) || !lBody.defines.includes("VFX_PASS_INK"))) {
              errors.push(`[${slug}] Secondary ink-gold body material (${layer.bodyMaterialKey}) must define VFX_PASS_INK`);
            }
          }
        }
      }
    }

    // Check 5-pass postprocess.material contract
    const passes = eff.postPassMaterials || [];
    if (passes.length !== 5) {
      errors.push(`[${slug}] Expected 5 post-process passes, got ${passes.length}`);
    } else {
      passes.forEach((pName, idx) => {
        const key = `${pName}:pass_common`;
        const pDef = postMatsObj[key] || postMatsObj[pName];
        if (!pDef) {
          errors.push(`[${slug}] postprocess.material missing pass: ${pName}`);
          return;
        }
        if (idx === 0 && pDef.depth_enable !== true) {
          errors.push(`[${slug}] Post-process Pass 0 (${pName}) must set depth_enable: true`);
        }
        if (idx > 0 && pDef.depth_enable === true) {
          errors.push(`[${slug}] Post-process Pass ${idx} (${pName}) must NOT enable depth_enable`);
        }
        if (idx >= 1 && idx <= 3 && pDef.scale !== 0.25) {
          errors.push(`[${slug}] Post-process Pass ${idx} (${pName}) must set scale: 0.25`);
        }
      });
    }
  }

  // Check Python 2.7 scripts
  const pyFiles = Array.isArray(shared.pyFiles) ? shared.pyFiles : [];
  checks.pyFilesChecked = pyFiles.length;
  errors.push(...checkPythonFiles(pyFiles, baseRoot, realBaseRoot, exportResult.pkgName || null));

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checks
  };
}
