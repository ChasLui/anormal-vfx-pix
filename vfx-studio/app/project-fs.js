/**
 * Frontend API client for disk-backed /api/fs/* and /api/templates.
 * Includes per-file 1-second debounced autosave & manual saveNow().
 */

// @section project_fs_class | 封装本地项目目录文件读写与生成接口通信客户端
export class ProjectFS {
  constructor({ onStatus = () => {}, onError = () => {} } = {}) {
    this.onStatus = onStatus;
    this.onError = onError;
    this._timers = new Map();
    this._inFlight = new Map();
    this._saveSeq = new Map();
  }

  async _json(url, opts = {}) {
    let res;
    try {
      res = await fetch(url, {
        headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
        ...opts
      });
    } catch (err) {
      if (err?.name === "AbortError" || opts.signal?.aborted) {
        const ce = new Error("请求已取消");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`连接本地 VFX Studio 服务中断（${err?.message || "Failed to fetch"}），请确认服务仍在运行后重试`);
    }
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || (data.errors ? data.errors.join("; ") : `HTTP ${res.status}`));
    }
    return data;
  }

  async fetchTree() {
    const res = await this._json("/api/fs/tree");
    return res.entries || res.roots || [];
  }

  async fetchTemplates() {
    const res = await this._json("/api/templates");
    return res.templates || [];
  }

  async fetchCatalog() {
    const res = await this._json("/api/catalog");
    return res.catalog || { hidden: [], customPalettes: [] };
  }

  async saveCatalog(catalog) {
    return this._json("/api/catalog", {
      method: "PUT",
      body: JSON.stringify(catalog)
    });
  }

  async fetchShapes() {
    const res = await this._json("/api/shapes");
    return res.shapes || [];
  }

  async saveShape(shape) {
    const res = await this._json("/api/shapes", {
      method: "POST",
      body: JSON.stringify({ shape })
    });
    return res;
  }

  async deleteShape(id) {
    const res = await this._json(`/api/shapes?id=${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
    return res.shapes || [];
  }

  async exportSketchRequest(payload) {
    return this._json("/api/shapes/sketch-request", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  async fetchAiConfig() {
    const res = await this._json("/api/ai/config");
    return res.config;
  }

  async saveAiConfig(patch) {
    const res = await this._json("/api/ai/config", {
      method: "PUT",
      body: JSON.stringify(patch)
    });
    return res.config;
  }

  async testAiConnection(draft = {}, { signal = null } = {}) {
    let res;
    try {
      res = await fetch("/api/ai/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        return { ok: false, cancelled: true, error: "已取消连通性测试" };
      }
      return { ok: false, error: `无法连接本地 VFX Studio 服务（${err?.message || "Failed to fetch"}）` };
    }
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok) {
      return { ...data, ok: false, error: data.error || `HTTP ${res.status}` };
    }
    return data;
  }

  async fetchGeneratedManifest() {
    const res = await this._json("/api/generated/manifest");
    return res.assets || [];
  }

  async deleteGeneratedAsset(kind, id) {
    const res = await this._json(`/api/generated/entry?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
    return res.assets || [];
  }

  async revertGeneratedAsset(kind, id) {
    return this._json("/api/generated/revert", {
      method: "POST",
      body: JSON.stringify({ kind, id })
    });
  }

  async requestGenerateHandoff(jobId, { signal = null } = {}) {
    if (!jobId) return { ok: false };
    return this._json("/api/generate/handoff", {
      method: "POST",
      body: JSON.stringify({ jobId }),
      signal
    });
  }

  // @section export_mc3d | 请求导出三维资源包并保留校验告警
  async exportMc3d(fileObj, { namespace = "pixvfx", outSubdir = null, signal = null } = {}) {
    let res;
    try {
      res = await fetch("/api/export/mc3d", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: fileObj, namespace, outSubdir }),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("请求已取消");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`连接本地 VFX Studio 服务中断（${err?.message || "Failed to fetch"}），请确认服务仍在运行后重试`);
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      throw new Error(`导出响应解析失败（HTTP ${res.status}）`);
    }

    const isObj = Boolean(data && typeof data === "object" && !Array.isArray(data));
    const hasRelOutDir = isObj && typeof data.relOutDir === "string" && data.relOutDir.trim().length > 0;
    const hasValidation = isObj && Boolean(data.validation && typeof data.validation === "object" && !Array.isArray(data.validation));
    if (res.ok && (hasRelOutDir || hasValidation)) {
      return data;
    }

    const errList = isObj && Array.isArray(data.errors)
      ? data.errors.map(item => String(item ?? "").trim()).filter(Boolean)
      : (hasValidation && Array.isArray(data.validation.errors)
          ? data.validation.errors.map(item => String(item ?? "").trim()).filter(Boolean)
          : []);
    const baseErr = isObj && typeof data.error === "string" && data.error.trim() ? data.error.trim() : "";
    let detail = "";
    if (baseErr && errList.length) {
      const summary = errList.slice(0, 3).join("；") + (errList.length > 3 ? ` 等 ${errList.length} 项` : "");
      detail = `${baseErr}：${summary}`;
    } else if (errList.length) {
      detail = errList.slice(0, 3).join("；") + (errList.length > 3 ? ` 等 ${errList.length} 项` : "");
    } else if (baseErr) {
      detail = baseErr;
    } else {
      detail = !res.ok ? `HTTP ${res.status}` : "导出响应缺少输出目录";
    }
    const err = new Error(detail);
    err.status = res.status;
    if (errList.length) err.errors = errList;
    throw err;
  }

  async generateAsset(
    targetKind,
    prompt,
    {
      mode = "fast",
      customAudio = false,
      editAsset = null,
      sketchContext = null,
      regenerateWithSketch = false,
      resumeThinking = "",
      resumeCode = "",
      onMeta = null,
      onProgress = null,
      signal = null
    } = {}
  ) {
    let res;
    try {
      res = await fetch("/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/x-ndjson, application/json"
        },
        body: JSON.stringify({
          targetKind,
          prompt,
          mode,
          customAudio,
          editAsset,
          sketchContext,
          regenerateWithSketch,
          resumeThinking,
          resumeCode
        }),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("已取消生成");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`连接本地 VFX Studio 服务中断（${err?.message || "Failed to fetch"}），请确认服务仍在运行后重试`);
    }

    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("application/x-ndjson") || !res.body?.getReader) {
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const ge = new Error(data.error || (data.errors ? data.errors.join("; ") : `HTTP ${res.status}`));
        ge.resumeDraft = data.resumeDraft || null;
        throw ge;
      }
      return data;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let finalResult = null;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg = null;
          try { msg = JSON.parse(trimmed); } catch { continue; }
          if (msg.type === "meta") {
            onMeta?.(msg);
          } else if (msg.type === "progress") {
            onProgress?.(msg);
          } else if (msg.type === "result") {
            finalResult = msg.data;
          }
        }
      }
      buf += decoder.decode();
    } catch (err) {
      reader.cancel().catch(() => {});
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("已取消生成");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`生成流意外中断（${err?.message || "stream closed"}），请重试`);
    }
    if (buf.trim()) {
      try {
        const msg = JSON.parse(buf.trim());
        if (msg.type === "meta") onMeta?.(msg);
        else if (msg.type === "progress") onProgress?.(msg);
        else if (msg.type === "result") finalResult = msg.data;
      } catch {}
    }

    if (!finalResult) {
      throw new Error(res.ok ? "生成流提前结束，未收到最终结果，请重试" : `生成失败（HTTP ${res.status}）`);
    }
    if (finalResult.cancelled) {
      const ce = new Error("已取消生成");
      ce.cancelled = true;
      ce.resumeDraft = finalResult.resumeDraft || null;
      throw ce;
    }
    if (finalResult.ok === false) {
      const ge = new Error(finalResult.error || "生成失败");
      ge.resumeDraft = finalResult.resumeDraft || null;
      throw ge;
    }
    return finalResult;
  }

  async readFile(relPath) {
    const res = await this._json(`/api/fs/file?path=${encodeURIComponent(relPath)}`);
    return res.data;
  }

  async writeFile(relPath, fileObj) {
    return this._json(`/api/fs/file?path=${encodeURIComponent(relPath)}`, {
      method: "PUT",
      body: JSON.stringify(fileObj)
    });
  }

  async mkdir(relPath) {
    return this._json("/api/fs/mkdir", {
      method: "POST",
      body: JSON.stringify({ path: relPath })
    });
  }

  async move(from, to) {
    return this._json("/api/fs/move", {
      method: "POST",
      body: JSON.stringify({ from, to })
    });
  }

  async remove(relPath) {
    this.cancelSave(relPath);
    this.cancelSavesUnder(relPath);
    const pending = this._inFlight.get(relPath);
    if (pending) await pending.catch(() => {});
    const prefix = `${relPath}/`;
    const childPending = [];
    for (const [k, p] of this._inFlight) {
      if (k.startsWith(prefix)) childPending.push(p.catch(() => {}));
    }
    if (childPending.length) await Promise.all(childPending);
    return this._json(`/api/fs/entry?path=${encodeURIComponent(relPath)}`, {
      method: "DELETE"
    });
  }

  /**
   * Schedule a debounced write (1000ms) for `relPath`.
   */
  scheduleSave(relPath, getLatestObj, onSaved) {
    if (this._timers.has(relPath)) clearTimeout(this._timers.get(relPath));
    this._timers.set(
      relPath,
      setTimeout(() => {
        this._timers.delete(relPath);
        const latest = getLatestObj();
        if (latest) this.saveNow(relPath, latest, onSaved);
      }, 1000)
    );
  }

  cancelSave(relPath) {
    if (this._timers.has(relPath)) {
      clearTimeout(this._timers.get(relPath));
      this._timers.delete(relPath);
    }
  }

  cancelSavesUnder(folderPath) {
    const prefix = `${folderPath}/`;
    for (const [k, timer] of this._timers) {
      if (k === folderPath || k.startsWith(prefix)) {
        clearTimeout(timer);
        this._timers.delete(k);
      }
    }
  }

  async saveNow(relPath, fileObj, onSaved) {
    this.cancelSave(relPath);
    const seq = (this._saveSeq.get(relPath) || 0) + 1;
    this._saveSeq.set(relPath, seq);
    this.onStatus(relPath, "saving");

    const prev = this._inFlight.get(relPath);
    const run = (async () => {
      if (prev) await prev.catch(() => {});
      return this.writeFile(relPath, fileObj);
    })();
    this._inFlight.set(relPath, run);

    try {
      const res = await run;
      const isLatest = this._saveSeq.get(relPath) === seq && !this._timers.has(relPath);
      if (isLatest) {
        this.onStatus(relPath, "saved");
      }
      if (onSaved) onSaved(null, res);
      return true;
    } catch (err) {
      if (this._saveSeq.get(relPath) === seq) {
        this.onStatus(relPath, "error", err.message);
      }
      this.onError(err.message);
      if (onSaved) onSaved(err);
      return false;
    } finally {
      if (this._inFlight.get(relPath) === run) {
        this._inFlight.delete(relPath);
      }
    }
  }
}
