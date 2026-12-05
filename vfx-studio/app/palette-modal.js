/**
 * Custom 7-Step Palette Editor Modal.
 * - Pick 1 base color -> auto-generate luminance-monotonic 7-step pixel ramp
 * - Fine-tune any of the 7 levels (L0 halo .. L6 hot core) with live pixel preview
 */
import { generateMonotonicPalette } from "../sdk/assets/palettes/index.js";
import { safeHex } from "./html.js";
import { renderTexturePreview } from "../sdk/core/preview.js";
import { hexToRgb } from "../sdk/core/math.js";

const LEVEL_NAMES = ["L0 暗底", "L1 暗边", "L2 阴影", "L3 中调", "L4 主色", "L5 高光", "L6 热核"];

export class PaletteModal {
  constructor({ getRegistry, onSave, onToast }) {
    this.getRegistry = getRegistry;
    this.onSave = onSave;
    this.onToast = onToast;

    this.editingId = null;
    this.colors = generateMonotonicPalette("#3b82f6");
    this.el = this._buildDom();
    document.body.appendChild(this.el);
  }

  _buildDom() {
    const wrap = document.createElement("div");
    wrap.id = "palette-modal";
    wrap.className = "pm-backdrop hidden";
    wrap.innerHTML = `
      <div class="pm-dialog">
        <div class="pm-head">
          <span class="pm-title" id="pm-title">新建 7 阶色板</span>
          <button class="ibtn" id="pm-close" title="关闭">×</button>
        </div>
        <div class="pm-body">
          <div class="pm-row">
            <label class="pm-lbl">色板名称</label>
            <input id="pm-name" class="sb-search" type="text" placeholder="例如：霓虹青焰" value="自定义色板" />
          </div>
          <div class="pm-row">
            <label class="pm-lbl">主色快选</label>
            <div class="pm-base-pick">
              <input id="pm-base-color" type="color" value="#3b82f6" />
              <button id="pm-btn-gen" class="tbtn sm">按主色生成 7 阶</button>
            </div>
          </div>
          <div class="pm-ramp" id="pm-ramp"></div>
          <div class="pm-preview-box">
            <canvas id="pm-preview" width="168" height="44"></canvas>
          </div>
        </div>
        <div class="pm-foot">
          <button id="pm-cancel" class="tbtn sm">取消</button>
          <button id="pm-save" class="tbtn sm primary">保存色板</button>
        </div>
      </div>
    `;

    wrap.querySelector("#pm-close").addEventListener("click", () => this.close());
    wrap.querySelector("#pm-cancel").addEventListener("click", () => this.close());
    wrap.addEventListener("click", e => { if (e.target === wrap) this.close(); });

    const baseInp = wrap.querySelector("#pm-base-color");
    const regen = () => {
      this.colors = generateMonotonicPalette(baseInp.value);
      this._renderRamp();
      this._renderPreview();
    };
    baseInp.addEventListener("input", regen);
    wrap.querySelector("#pm-btn-gen").addEventListener("click", regen);

    wrap.querySelector("#pm-save").addEventListener("click", async () => {
      const name = wrap.querySelector("#pm-name").value.trim() || "自定义色板";
      const id = this.editingId || `cpal_${Date.now().toString(36)}`;
      await this.onSave({
        id,
        type: "palette",
        custom: true,
        name,
        description: "自定义 7 阶像素色板",
        colors: [...this.colors]
      });
      this.close();
    });

    return wrap;
  }

  open(existingPalette = null) {
    this.editingId = existingPalette?.id || null;
    this.el.querySelector("#pm-title").textContent = existingPalette ? "编辑自定义色板" : "新建 7 阶色板";
    this.el.querySelector("#pm-name").value = existingPalette?.name || "自定义色板";
    this.colors = existingPalette?.colors?.length === 7
      ? [...existingPalette.colors]
      : generateMonotonicPalette("#3b82f6");
    this.el.querySelector("#pm-base-color").value = this.colors[3] || "#3b82f6";
    this._renderRamp();
    this._renderPreview();
    this.el.classList.remove("hidden");
  }

  close() {
    this.el.classList.add("hidden");
  }

  _renderRamp() {
    const box = this.el.querySelector("#pm-ramp");
    box.innerHTML = "";
    this.colors.forEach((hex, idx) => {
      const cell = document.createElement("label");
      cell.className = "pm-cell";
      cell.innerHTML = `
        <span class="pm-swatch" style="background:${safeHex(hex)}"></span>
        <input type="color" value="${safeHex(hex)}" />
        <span class="pm-lv">${LEVEL_NAMES[idx]}</span>
        <span class="pm-hex">${safeHex(hex).toUpperCase()}</span>
      `;
      const inp = cell.querySelector("input");
      inp.addEventListener("input", e => {
        this.colors[idx] = e.target.value;
        cell.querySelector(".pm-swatch").style.background = e.target.value;
        cell.querySelector(".pm-hex").textContent = e.target.value.toUpperCase();
        this._renderPreview();
      });
      box.appendChild(cell);
    });
  }

  _renderPreview() {
    const c = this.el.querySelector("#pm-preview");
    const ctx = c.getContext("2d");
    const reg = this.getRegistry();
    const tex = reg.get("texture", "crescent_blade");
    if (!tex) return;
    const rgb = this.colors.map(hexToRgb);
    const rgba = renderTexturePreview(tex, c.width, c.height, rgb);
    ctx.putImageData(new ImageData(rgba, c.width, c.height), 0, 0);
  }
}
