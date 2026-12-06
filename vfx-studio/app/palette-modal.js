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

// @section palette_modal_class | 创建与编辑七阶自定义像素色板的模态弹窗
export class PaletteModal {
  constructor({ getRegistry, onSave, onToast }) {
    this.getRegistry = getRegistry;
    this.onSave = onSave;
    this.onToast = onToast;

    this.editingId = null;
    this.saving = false;
    this.colors = generateMonotonicPalette("#3b82f6");
    this.el = this._buildDom();
    document.body.appendChild(this.el);

    window.addEventListener("keydown", e => {
      if (e.defaultPrevented || !this.isOpen || this.saving) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.close();
      }
    });
  }

  get isOpen() {
    return !this.el.classList.contains("hidden");
  }

  _buildDom() {
    const wrap = document.createElement("div");
    wrap.id = "palette-modal";
    wrap.className = "pm-backdrop hidden";
    wrap.innerHTML = `
      <div class="pm-dialog" role="dialog" aria-modal="true" aria-labelledby="pm-title">
        <div class="pm-head">
          <span class="pm-title" id="pm-title">新建 7 阶色板</span>
          <button type="button" class="ibtn" id="pm-close" title="关闭 (Esc)" aria-label="关闭">×</button>
        </div>
        <div class="pm-body">
          <div class="pm-row">
            <label class="pm-lbl" for="pm-name">色板名称</label>
            <input id="pm-name" class="sb-search" type="text" placeholder="例如：霓虹青焰" value="自定义色板" />
          </div>
          <div class="pm-row">
            <label class="pm-lbl" for="pm-base-color">主色快选</label>
            <div class="pm-base-pick">
              <input id="pm-base-color" type="color" value="#3b82f6" />
              <button type="button" id="pm-btn-gen" class="tbtn sm">按主色生成 7 阶</button>
            </div>
          </div>
          <div class="pm-ramp" id="pm-ramp"></div>
          <div class="pm-preview-box">
            <canvas id="pm-preview" width="168" height="44"></canvas>
          </div>
        </div>
        <div class="pm-foot">
          <button type="button" id="pm-cancel" class="tbtn sm">取消</button>
          <button type="button" id="pm-save" class="tbtn sm primary">保存色板</button>
        </div>
      </div>
    `;

    wrap.querySelector("#pm-close").addEventListener("click", () => this.close());
    wrap.querySelector("#pm-cancel").addEventListener("click", () => this.close());
    wrap.addEventListener("click", e => { if (e.target === wrap) this.close(); });

    const baseInp = wrap.querySelector("#pm-base-color");
    const regen = () => {
      this.colors = generateMonotonicPalette(safeHex(baseInp.value));
      this._renderRamp();
      this._renderPreview();
    };
    baseInp.addEventListener("input", regen);
    wrap.querySelector("#pm-btn-gen").addEventListener("click", regen);

    const saveBtn = wrap.querySelector("#pm-save");
    saveBtn.addEventListener("click", async () => {
      if (this.saving) return;
      this.saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = "保存中...";
      let ok = false;
      try {
        const name = wrap.querySelector("#pm-name").value.trim() || "自定义色板";
        const id = this.editingId || `cpal_${Date.now().toString(36)}`;
        await this.onSave({
          id,
          type: "palette",
          custom: true,
          name,
          description: "自定义 7 阶像素色板",
          colors: this.colors.map(c => safeHex(c))
        });
        ok = true;
      } catch (err) {
        this.onToast?.(`保存色板失败：${err?.message || err}`);
      } finally {
        this.saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = "保存色板";
      }
      if (ok) this.close();
    });

    return wrap;
  }

  open(existingPalette = null) {
    this.editingId = existingPalette?.id || null;
    this.el.querySelector("#pm-title").textContent = existingPalette ? "编辑自定义色板" : "新建 7 阶色板";
    this.el.querySelector("#pm-name").value = existingPalette?.name || "自定义色板";
    this.colors = existingPalette?.colors?.length === 7
      ? existingPalette.colors.map(c => safeHex(c))
      : generateMonotonicPalette("#3b82f6");
    this.el.querySelector("#pm-base-color").value = safeHex(this.colors[3] || "#3b82f6");
    this._renderRamp();
    this._renderPreview();
    this.el.classList.remove("hidden");
  }

  close() {
    if (this.saving) return;
    this.el.classList.add("hidden");
  }

  _renderRamp() {
    const box = this.el.querySelector("#pm-ramp");
    box.innerHTML = "";
    this.colors.forEach((hex, idx) => {
      const cleanHex = safeHex(hex);
      const cell = document.createElement("label");
      cell.className = "pm-cell";
      cell.innerHTML = `
        <span class="pm-swatch" style="background:${cleanHex}"></span>
        <input type="color" value="${cleanHex}" />
        <span class="pm-lv">${LEVEL_NAMES[idx]}</span>
        <span class="pm-hex">${cleanHex.toUpperCase()}</span>
      `;
      const inp = cell.querySelector("input");
      inp.addEventListener("input", e => {
        const val = safeHex(e.target.value);
        this.colors[idx] = val;
        cell.querySelector(".pm-swatch").style.background = val;
        cell.querySelector(".pm-hex").textContent = val.toUpperCase();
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
