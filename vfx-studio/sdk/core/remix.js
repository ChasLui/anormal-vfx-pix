/**
 * Deterministic Procedural Variant / Remix Engine for vfx-file/1 projects.
 * Deep-clones and mutates palette, seed, element, trait, symmetry, and timing
 * using mulberry32 while preserving valid node-graph topology.
 */
import { ELEMENT_IDS, LAYER_NODE_TYPES } from "./categories.js";
import { validateVfxFile } from "./vfx-file.js";
import { clamp, mulberry32 } from "./math.js";

const ELEMENT_TAG_MAP = {
  fire: "fire",
  ice: "ice",
  thunder: "lightning",
  venom: "poison",
  void: "dark",
  holy: "holy",
  wind: "wind",
  water: "water",
  earth: "earth",
  blood: "blood",
  arcane: "arcane"
};

const SYMMETRY_CANDIDATES = [
  { label: "mirrorX", transform: { mirrorX: true } },
  { label: "mirrorY", transform: { mirrorY: true } },
  { label: "mirrorXY", transform: { mirrorX: true, mirrorY: true } },
  { label: "radial3", transform: { radialSymmetry: 3 } },
  { label: "radial4", transform: { radialSymmetry: 4 } },
  { label: "radial6", transform: { radialSymmetry: 6 } },
  { label: "radial8", transform: { radialSymmetry: 8 } }
];

const TIMING_SCALES = [0.65, 0.8, 1.25, 1.5];
const TIMING_OFFSETS = [-2, -1, 1, 2, 3];

// @section alloc_unique_id | 在现有标识集合外确定性分配唯一节点或连线标识
function allocUniqueId(existingSet, prefix) {
  let k = 1;
  while (existingSet.has(`${prefix}_${k}`)) k++;
  const id = `${prefix}_${k}`;
  existingSet.add(id);
  return id;
}

// @section resolve_candidate_pool | 按注册表、工程自定义色板与用户覆盖解析确定性候选资产池
function resolveCandidatePool(customList, assetType, registry, fallbackList, excludeIds = null, extraIds = null) {
  let pool;
  if (Array.isArray(customList) && customList.length > 0) {
    pool = customList.filter(id => typeof id === "string" && id.trim()).map(id => id.trim());
  } else if (registry && typeof registry.listCurated === "function") {
    pool = registry.listCurated(assetType).map(a => a.id);
    if (typeof registry.listCustom === "function") {
      for (const a of registry.listCustom(assetType)) {
        if (a?.id) pool.push(a.id);
      }
    }
    if (extraIds && extraIds.size > 0) pool.push(...extraIds);
  } else if (registry && typeof registry.list === "function") {
    pool = registry.list(assetType).map(a => a.id);
    if (extraIds && extraIds.size > 0) pool.push(...extraIds);
  } else {
    pool = fallbackList.slice();
    if (extraIds && extraIds.size > 0) pool.push(...extraIds);
  }
  if (registry && typeof registry.get === "function") {
    pool = pool.filter(id => Boolean(registry.get(assetType, id)) || Boolean(extraIds && extraIds.has(id)));
  }
  if (excludeIds) {
    const filtered = pool.filter(id => !excludeIds.has(id));
    if (filtered.length > 0) pool = filtered;
  }
  return [...new Set(pool)];
}

// @section shuffle_deterministic | 使用确定性伪随机源执行 Fisher-Yates 洗牌
function shuffleDeterministic(list, rng) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

// @section default_trait_params | 从注册表提取特性资产默认参数字典
function defaultTraitParams(traitId, registry) {
  const def = registry?.get?.("trait", traitId);
  const out = {};
  if (def?.params && typeof def.params === "object") {
    for (const [k, spec] of Object.entries(def.params)) {
      out[k] = spec.value;
    }
  }
  return out;
}

// @section wrap_hue_shift | 将色相偏移角度折返至正负 180 度有效区间
function wrapHueShift(deg) {
  let d = ((deg % 360) + 360) % 360;
  if (d > 180) d -= 360;
  return Math.round(d);
}

// @section remix_vfx_file | 确定性批量生成并校验程序化特效变体集合
export function remixVfxFile(
  fileObj,
  registry,
  {
    count = 6,
    seed = 1337,
    palettes = null,
    elements = null,
    traits = null,
    varySeed = true,
    varyPalette = true,
    varyElement = false,
    varyTrait = false,
    varySymmetry = false,
    varyTiming = false,
    hueShift = 0
  } = {}
) {
  if (!fileObj || typeof fileObj !== "object" || Array.isArray(fileObj)) {
    return { ok: false, sourceId: "", seed: 1337, count: 0, variants: [] };
  }

  const safeCount = clamp(Math.round(Number.isFinite(count) ? count : 6), 1, 64);
  const baseSeed = Number.isFinite(seed) ? (seed >>> 0) : 1337;
  const masterRng = mulberry32(baseSeed);

  // @section remix_vfx_file:prepare_pools | 构建色板、元素与修饰特性的确定性洗牌候选池
  const customPaletteIds = new Set(
    Array.isArray(fileObj.customPalettes)
      ? fileObj.customPalettes
        .filter(cp => cp && typeof cp === "object" && typeof cp.id === "string" && cp.id.trim())
        .map(cp => cp.id.trim())
      : []
  );
  const palPool = shuffleDeterministic(
    resolveCandidatePool(
      palettes,
      "palette",
      registry,
      ["azure", "aurum", "crimson", "jade", "amethyst", "elem_fire", "elem_ice", "elem_thunder", "elem_venom", "elem_void", "elem_holy"],
      new Set(["mono"]),
      customPaletteIds
    ),
    masterRng
  );
  const elPool = shuffleDeterministic(
    resolveCandidatePool(
      elements,
      "element",
      registry,
      ["fire", "ice", "thunder", "venom", "void", "holy", "wind", "water", "earth", "blood", "arcane"]
    ),
    masterRng
  );
  const traitPool = shuffleDeterministic(
    resolveCandidatePool(
      traits,
      "trait",
      registry,
      [
        "afterimage", "edge_crackle", "fbm_erosion", "glitch_tear", "impact_frame", "cross_flare", "shock_rings",
        "chromatic_split", "speed_lines", "gravity_pull", "pixel_dither", "heat_shimmer", "runic_orbit"
      ]
    ),
    masterRng
  );
  const symPool = shuffleDeterministic(SYMMETRY_CANDIDATES, masterRng);

  const variants = [];
  const sourceId = typeof fileObj.id === "string" ? fileObj.id : "vfx";
  const sourceName = typeof fileObj.name === "string" ? fileObj.name : "特效";
  const hasHueShift = Number.isFinite(hueShift) && hueShift !== 0;

  // @section remix_vfx_file:generate_variants | 逐项深拷贝并施加确定性图拓扑与参数变异
  for (let index = 0; index < safeCount; index++) {
    const vSeed = ((Math.imul(baseSeed ^ 0x9e3779b9, index + 1) + Math.floor(masterRng() * 0x7fffffff)) >>> 0) || (index + 1);
    const rng = mulberry32(vSeed);
    const variant = structuredClone(fileObj);
    if (!variant.graph || typeof variant.graph !== "object") {
      variant.graph = { nodes: [], wires: [] };
    }
    if (!Array.isArray(variant.graph.nodes)) variant.graph.nodes = [];
    if (!Array.isArray(variant.graph.wires)) variant.graph.wires = [];

    variant.id = `${sourceId}_rx_${index + 1}`;
    variant.name = `${sourceName} · 变体 ${index + 1}`;

    const nodes = variant.graph.nodes;
    const wires = variant.graph.wires;
    const nodeIds = new Set(nodes.map(n => n?.id).filter(Boolean));
    const wireIds = new Set(wires.map(w => w?.id).filter(Boolean));
    const layerNodes = nodes.filter(n => n && !n.bypass && LAYER_NODE_TYPES.has(n.type));
    const changes = [];

    // 1. Seed variation across layer nodes
    if (varySeed && layerNodes.length > 0) {
      let firstNewSeed = 0;
      for (let li = 0; li < layerNodes.length; li++) {
        const ln = layerNodes[li];
        if (!ln.data || typeof ln.data !== "object") ln.data = {};
        const nextSeed = Math.max(1, Math.floor(rng() * 99998) + 1);
        ln.data.seed = nextSeed;
        if (li === 0) firstNewSeed = nextSeed;
      }
      changes.push(`seed:${firstNewSeed}`);
    }

    // 2. Palette & optional hueShift variation
    const palNodes = nodes.filter(n => n && !n.bypass && n.type === "palette");
    if (varyPalette && palPool.length > 0) {
      const chosenPal = palPool[index % palPool.length];
      if (palNodes.length > 0) {
        for (let pi = 0; pi < palNodes.length; pi++) {
          const pn = palNodes[pi];
          if (!pn.data || typeof pn.data !== "object") pn.data = {};
          pn.data.assetId = chosenPal;
          delete pn.data.custom;
        }
      } else if (layerNodes.length > 0) {
        const pid = allocUniqueId(nodeIds, "n_rx_pal");
        const newPalNode = { id: pid, type: "palette", x: 70, y: 240, bypass: false, data: { assetId: chosenPal } };
        nodes.push(newPalNode);
        palNodes.push(newPalNode);
        for (let li = 0; li < layerNodes.length; li++) {
          wires.push({ id: allocUniqueId(wireIds, "w_rx_pal"), from: pid, to: layerNodes[li].id, port: "palette" });
        }
      }
      changes.push(`palette:${chosenPal}`);
    }

    if (hasHueShift) {
      const stepHue = wrapHueShift(hueShift * (index + 1));
      if (stepHue !== 0) {
        if (palNodes.length > 0) {
          for (let pi = 0; pi < palNodes.length; pi++) {
            const pn = palNodes[pi];
            if (!pn.data || typeof pn.data !== "object") pn.data = {};
            pn.data.derive = { ...(pn.data.derive || {}), hueShift: stepHue };
          }
        } else {
          for (let li = 0; li < layerNodes.length; li++) {
            const ln = layerNodes[li];
            if (!ln.data || typeof ln.data !== "object") ln.data = {};
            ln.data.paletteTransform = { ...(ln.data.paletteTransform || {}), hueShift: stepHue };
          }
        }
        changes.push(`hue:${stepHue > 0 ? `+${stepHue}` : stepHue}`);
      }
    }

    // 3. Element variation
    if (varyElement && elPool.length > 0) {
      const chosenEl = elPool[index % elPool.length];
      const elNodes = nodes.filter(n => n && !n.bypass && n.type === "element");
      if (elNodes.length > 0) {
        for (let ei = 0; ei < elNodes.length; ei++) {
          const en = elNodes[ei];
          if (!en.data || typeof en.data !== "object") en.data = {};
          en.data.assetId = chosenEl;
        }
      } else if (layerNodes.length > 0) {
        const eid = allocUniqueId(nodeIds, "n_rx_el");
        nodes.push({ id: eid, type: "element", x: 70, y: 360, bypass: false, data: { assetId: chosenEl } });
        wires.push({ id: allocUniqueId(wireIds, "w_rx_el"), from: eid, to: layerNodes[0].id, port: "element" });
      }
      const baseEl = registry?.get?.("element", chosenEl)?.baseElementId || chosenEl;
      const tag = ELEMENT_TAG_MAP[chosenEl] || ELEMENT_TAG_MAP[baseEl];
      if (tag && ELEMENT_IDS.includes(tag)) {
        variant.elements = [tag];
      }
      changes.push(`element:${chosenEl}`);
    }

    // 4. Trait variation
    if (varyTrait && traitPool.length > 0) {
      const chosenTrait = traitPool[index % traitPool.length];
      const traitNodes = nodes.filter(n => n && !n.bypass && n.type === "trait");
      const params = defaultTraitParams(chosenTrait, registry);
      if (traitNodes.length > 0) {
        const target = traitNodes[index % traitNodes.length];
        if (!target.data || typeof target.data !== "object") target.data = {};
        target.data.assetId = chosenTrait;
        target.data.params = params;
      } else if (layerNodes.length > 0) {
        const tid = allocUniqueId(nodeIds, "n_rx_tr");
        nodes.push({ id: tid, type: "trait", x: 200, y: 320, bypass: false, data: { assetId: chosenTrait, params } });
        wires.push({ id: allocUniqueId(wireIds, "w_rx_tr"), from: tid, to: layerNodes[0].id, port: "trait" });
      }
      changes.push(`trait:${chosenTrait}`);
    }

    // 5. Spatial symmetry variation
    if (varySymmetry && layerNodes.length > 0) {
      const pick = symPool[index % symPool.length];
      for (let li = 0; li < layerNodes.length; li++) {
        const ln = layerNodes[li];
        if (!ln.data || typeof ln.data !== "object") ln.data = {};
        ln.data.transform = { ...pick.transform };
      }
      changes.push(`symmetry:${pick.label}`);
    }

    // 6. Timing offset/scale variation
    if (varyTiming && layerNodes.length > 0) {
      const scale = TIMING_SCALES[Math.floor(rng() * TIMING_SCALES.length)];
      const offset = TIMING_OFFSETS[Math.floor(rng() * TIMING_OFFSETS.length)];
      for (let li = 0; li < layerNodes.length; li++) {
        const ln = layerNodes[li];
        if (!ln.data || typeof ln.data !== "object") ln.data = {};
        ln.data.timeScale = scale;
        ln.data.timeOffset = offset;
      }
      changes.push(`timing:${scale}x/${offset >= 0 ? `+${offset}` : offset}f`);
    }

    const check = validateVfxFile(variant, registry);
    variants.push({
      index,
      label: changes.length ? changes.join(" · ") : `变体 ${index + 1}`,
      seed: vSeed,
      changes,
      file: variant,
      valid: check.ok,
      errors: check.errors
    });
  }

  return {
    ok: variants.every(v => v.valid),
    sourceId,
    seed: baseSeed,
    count: variants.length,
    variants
  };
}
