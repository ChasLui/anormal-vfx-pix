/**
 * Authoritative zero-dependency TypeScript contracts for Anormal VFX Pix SDK.
 * Replaces prose interface blocks across asset subskills and agent API docs.
 */

export type WhiteBoxLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type DepthZone = 0 | 1; // 0 = front of character, 1 = behind character
export type BodyArchetype = "detached" | "impact";
export type TraitStage = "trail" | "surface" | "deform" | "overlay";
export type BlendMode = "over" | "max" | "add" | "subtract" | "mask";
export type AudioMaterialId = "steel" | "air" | "arc" | "flame" | "glass" | "gravity" | "blast";
export type PipelineMode = "pixel" | "mc3d";
export type PlaybackMode = "oneshot" | "loop" | "travel";
export type AnchorType = "weapon" | "caster_to_target" | "target" | "caster" | "ground" | "body";

export interface SurfaceBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface SymmetryOptions {
  mirrorX?: boolean;
  mirrorY?: boolean;
  radialSymmetry?: number; // 2..16
}

export interface IndexSurfaceLike {
  readonly w: number;
  readonly h: number;
  readonly level: Uint8Array;
  readonly tint: Uint8Array;
  readonly zone: Uint8Array;
  readonly flowX: Float32Array;
  readonly flowY: Float32Array;
  readonly light: Float32Array;
  readonly lightTint: Uint8Array;
  readonly edgeDist: Uint8Array;
  readonly ucoord: Float32Array;
  readonly edgePoints: Array<[number, number]>;
  readonly hotPoints: Array<[number, number]>;
  activeTint: number;
  activeZone: DepthZone;
  clear(): void;
  scanBounds(): SurfaceBounds;
  index(x: number, y: number): number;
  put(x: number, y: number, lv: WhiteBoxLevel, fx?: number, fy?: number, u?: number, zone?: DepthZone): void;
  putBehind(x: number, y: number, lv: WhiteBoxLevel, zone?: DepthZone): void;
  line(x0: number, y0: number, x1: number, y1: number, lv: WhiteBoxLevel, zone?: DepthZone): void;
  addLight(x: number, y: number, r: number, amount: number, tint?: number): void;
  disk(cx: number, cy: number, r: number, lv: WhiteBoxLevel, fx?: number, fy?: number, zone?: DepthZone): void;
  glint(cx: number, cy: number, ax: number, ay: number, zone?: DepthZone): void;
  poly(
    pts: Array<[number, number]>,
    lvOrFn: WhiteBoxLevel | ((px: number, py: number) => WhiteBoxLevel),
    fx?: number,
    fy?: number,
    zone?: DepthZone
  ): void;
  quadRibbon(
    p0: [number, number],
    p1: [number, number],
    p2: [number, number],
    wStart: number,
    wMid: number,
    wEnd: number,
    lvEdge?: WhiteBoxLevel,
    lvMid?: WhiteBoxLevel,
    lvCore?: WhiteBoxLevel,
    fx?: number,
    fy?: number,
    zone?: DepthZone
  ): void;
  ring(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    width?: number,
    lvCore?: WhiteBoxLevel,
    lvMid?: WhiteBoxLevel,
    lvEdge?: WhiteBoxLevel,
    wobbleFn?: ((angle: number) => number) | null,
    zone?: DepthZone
  ): void;
  addDarkRim(minNeighborLv?: WhiteBoxLevel): void;
  computeFields(maxBand?: number, needDist?: boolean, mask?: number): void;
  snapshot(): { level: Uint8Array; tint: Uint8Array; zone: Uint8Array };
  applySymmetry(opts: SymmetryOptions): void;
}

export interface RenderTelemetry {
  impact: number;
  energy: number;
  headX: number;
  headY: number;
  maxWidth?: number;
  width?: number;
  head?: number;
  length?: number;
  erode?: number;
}

export interface CustomAudioContext {
  sr: number;
  durationSec: number;
  impacts: Array<{ t: number; strength: number; pan: number }>;
  peakSec: number;
  env: Float32Array;
  seed: number;
  rng: () => number;
  params: Record<string, number>;
}

export interface BodyAsset {
  /** Lowercase snake_case identifier. */
  id: string;
  type: "body";
  name: string;
  archetype: BodyArchetype;
  durationSec: number;
  description: string;
  defaultPalette?: string;
  audio: { material: AudioMaterialId | (string & {}) };
  draw(surf: IndexSurfaceLike, t: number): RenderTelemetry;
  audioFx?(L: Float32Array, R: Float32Array, ctx: CustomAudioContext): void;
}

export interface TextureSampleContext {
  s: number;
  v: number;
  rel: number;
  cross: number;
  life: number;
  erode: number;
  reveal: number;
  seed: number;
}

export interface TextureTimelineState {
  head: number;
  tail: number;
  erode: number;
  reveal?: number;
}

export interface TextureAsset {
  id: string;
  type: "texture";
  name: string;
  description: string;
  darkRim?: boolean;
  audio: { material: AudioMaterialId | (string & {}) };
  timeline(life: number, revealFrac: number): TextureTimelineState;
  sample(ctx: TextureSampleContext): WhiteBoxLevel;
  audioFx?(L: Float32Array, R: Float32Array, ctx: CustomAudioContext): void;
}

export interface TraitParamSpec {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
}

export interface TraitApplyContext {
  frame: number;
  life: number;
  impact: number;
  seed: number;
  tele: Partial<RenderTelemetry>;
  stage: { width: number; height: number };
  element: ElementAsset | null;
  state: Record<string, unknown>;
  rng: () => number;
}

export interface TraitAsset {
  id: string;
  type: "trait";
  stage: TraitStage;
  name: string;
  description: string;
  /** Declare true if this trait maintains frame-to-frame history in ctx.state so sparse preview warms up automatically without editing pipeline.js. */
  stateful?: boolean;
  /** Declare true if this trait reads surf.edgeDist / edgePoints / hotPoints. */
  needsFields?: boolean;
  params?: Record<string, TraitParamSpec>;
  apply(surf: IndexSurfaceLike, ctx: TraitApplyContext, params: Record<string, number>): void;
}

export interface ElementMotionParams {
  rise: number;
  jitter: number;
  breakup: number;
  hollowCore: boolean;
}

export interface ElementDecorateContext {
  frame: number;
  life: number;
  impact: number;
  seed: number;
  tele: Partial<RenderTelemetry>;
  stage: { width: number; height: number };
  rng: () => number;
}

export interface ElementAsset {
  id: string;
  type: "element";
  name: string;
  audioKit: string;
  description: string;
  /** 7 Rec.709 luminance-monotonic #rrggbb colors (dark -> bright). */
  palette: [string, string, string, string, string, string, string];
  motion: ElementMotionParams;
  decorate(surf: IndexSurfaceLike, pts: Array<[number, number]>, ctx: ElementDecorateContext): void;
}

export interface PaletteAsset {
  id: string;
  type?: "palette";
  name: string;
  description?: string;
  colors: [string, string, string, string, string, string, string];
  custom?: boolean;
}

export interface AudioMaterialSpec {
  name: string;
  fLo: number;
  fHi: number;
  f2Lo: number;
  f2Hi: number;
  q: number;
  gain: number;
  noiseMix: "pink" | "brown" | "warm";
  ringHz?: number;
  ratios?: number[];
  buzz?: boolean;
  roar?: boolean;
  embers?: boolean;
  ticks?: boolean;
  subPulse?: boolean;
  impactStyle: string;
}

export interface TraitAudioContext {
  midL: Float32Array;
  midR: Float32Array;
  coreL: Float32Array;
  coreR: Float32Array;
  subL: Float32Array;
  subR: Float32Array;
  meta: {
    env: Float32Array;
    impacts: Array<{ t: number; strength: number; pan: number }>;
    peakSec: number;
    durationSec: number;
    seed: number;
  };
  elemKit: ElementAcousticKit | null;
  params: Record<string, number>;
  act0?: number;
  act1?: number;
  alloc?: (slot: number, zero?: boolean) => Float32Array;
  expandCore?: (start: number, end: number) => void;
}

export interface TraitAudioFx {
  kind: "insert" | "send";
  audioTag: string;
  apply(ctx: TraitAudioContext): void | { L: Float32Array; R: Float32Array; gain: number };
}

export interface ElementAcousticKit {
  id: string;
  audioTag: string;
  pitchDrift: number;
  loopL: Float32Array;
  loopR: Float32Array;
  hits: Array<{ L: Float32Array; R: Float32Array }>;
  colorAudio(
    L: Float32Array,
    R: Float32Array,
    intensity: number,
    outL?: Float32Array,
    outR?: Float32Array,
    start?: number,
    end?: number
  ): { L: Float32Array; R: Float32Array };
}

export interface VfxFile {
  format: "vfx-file/1";
  id: string;
  name: string;
  category?: string;
  subtype?: string;
  elements: string[];
  pipeline: PipelineMode;
  playback: { mode: PlaybackMode; frames: number; fps: number };
  anchor: { type: AnchorType; offset?: [number, number]; scale?: number };
  stage: { width: number; height: number; [k: string]: unknown };
  graph: {
    nodes: Array<{ id: string; type: string; x: number; y: number; bypass?: boolean; data: Record<string, unknown> }>;
    wires: Array<{ from: string; to: string; [k: string]: unknown }>;
  };
  customPalettes?: Array<{ id: string; name?: string; colors?: string[]; derive?: Record<string, unknown> }>;
}
