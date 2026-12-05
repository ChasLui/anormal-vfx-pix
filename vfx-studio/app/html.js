const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
export const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ESC_MAP[ch]);
export const safeHex = value => /^#[0-9a-f]{6}$/i.test(value) ? value : "#5e9eff";
