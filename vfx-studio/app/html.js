const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };

// @section esc_html | 转义 HTML 文本与属性值防注入
export const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ESC_MAP[ch]);

// @section safe_hex | 校验并规范六位十六进制颜色值
export const safeHex = value => (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim()))
  ? value.trim()
  : "#5e9eff";

// @section css_escape | 安全转义 CSS 属性选择器键值
export const cssEsc = value => {
  const s = String(value ?? "");
  if (typeof globalThis.CSS?.escape === "function") return globalThis.CSS.escape(s);
  return s.replace(/["\\]/g, "\\$&");
};
