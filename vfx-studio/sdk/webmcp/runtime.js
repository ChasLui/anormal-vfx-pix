/**
 * W3C WebMCP Browser Runtime (zero-dependency, strictly browser-safe):
 * - Prefers document.modelContext (Chrome 150+ W3C spec) over navigator.modelContext
 * - Uses spec registerTool(tool, { signal }) / AbortController lifecycle (never deprecated provideContext/clearContext)
 * - Fast deterministic JSON Schema subset validator
 * - Standard MCP/WebMCP result envelope & non-invasive __VFX_WEBMCP__ facade
 */

// @section now_ms | 获取浏览器与 Node 通用的高精度毫秒时间戳
function nowMs() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

// @section detect_model_context_host | 探测 W3C document.modelContext 或 navigator.modelContext 宿主
export function detectModelContextHost(env = globalThis) {
  let docCtx = null;
  let navCtx = null;
  try {
    docCtx = env && typeof env === "object" && env.document && typeof env.document === "object"
      ? env.document.modelContext || null
      : null;
  } catch {
    docCtx = null;
  }

  if (docCtx && typeof docCtx === "object") {
    return {
      kind: "document",
      host: docCtx,
      supportsRegister: typeof docCtx.registerTool === "function",
      supportsUnregister: typeof docCtx.unregisterTool === "function"
    };
  }

  try {
    navCtx = env && typeof env === "object" && env.navigator && typeof env.navigator === "object"
      ? env.navigator.modelContext || null
      : null;
  } catch {
    navCtx = null;
  }

  if (navCtx && typeof navCtx === "object") {
    return {
      kind: "navigator",
      host: navCtx,
      supportsRegister: typeof navCtx.registerTool === "function",
      supportsUnregister: typeof navCtx.unregisterTool === "function"
    };
  }

  return {
    kind: "none",
    host: null,
    supportsRegister: false,
    supportsUnregister: false
  };
}

// @section format_tool_result | 封装符合 WebMCP 规范的文本与结构化工具返回体
export function formatToolResult(data, { text = null, isError = false } = {}) {
  let resolvedText;
  if (typeof text === "string") {
    resolvedText = text;
  } else if (typeof data === "string") {
    resolvedText = data;
  } else {
    try {
      resolvedText = JSON.stringify(data);
    } catch {
      resolvedText = String(data);
    }
  }
  return {
    content: [{ type: "text", text: resolvedText }],
    structuredContent: data,
    ...(isError ? { isError: true } : {})
  };
}

// @section matches_json_type | 判断单值是否满足 JSON Schema 基础类型声明
function matchesJsonType(value, expectedType) {
  if (expectedType === "null") return value === null;
  if (expectedType === "array") return Array.isArray(value);
  if (expectedType === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (expectedType === "string") return typeof value === "string";
  if (expectedType === "boolean") return typeof value === "boolean";
  if (expectedType === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expectedType === "number") return typeof value === "number" && Number.isFinite(value);
  return true;
}

// @section deep_equal_primitive_or_json | 校验枚举值与输入值的确定性深层相等性
function jsonValueEquals(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonValueEquals(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!jsonValueEquals(a[k], b[k])) return false;
  }
  return true;
}

// @section validate_schema_node | 递归按 JSON Schema 子集规则校验值并收集路径错误
function validateNode(value, schema, pathStr, errors) {
  if (!schema || typeof schema !== "object") return;

  // @section validate_type_and_enum | 校验节点类型声明与枚举白名单
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    let matched = false;
    for (let i = 0; i < types.length; i++) {
      if (matchesJsonType(value, types[i])) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      errors.push(`${pathStr}: expected type ${types.join("|")}`);
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    let found = false;
    for (let i = 0; i < schema.enum.length; i++) {
      if (jsonValueEquals(value, schema.enum[i])) {
        found = true;
        break;
      }
    }
    if (!found) {
      errors.push(`${pathStr}: value is not in allowed enum`);
      return;
    }
  }

  // @section validate_scalar_bounds | 校验字符串长度与数值上下界约束
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${pathStr}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${pathStr}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    return;
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${pathStr}: value ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${pathStr}: value ${value} > maximum ${schema.maximum}`);
    }
    return;
  }

  // @section validate_array_items | 校验数组长度范围与子项模式
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${pathStr}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${pathStr}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === "object") {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items, `${pathStr}[${i}]`, errors);
      }
    }
    return;
  }

  // @section validate_object_props | 校验对象必填字段、属性子模式与额外键限制
  if (value !== null && typeof value === "object") {
    if (Array.isArray(schema.required)) {
      for (let i = 0; i < schema.required.length; i++) {
        const reqKey = schema.required[i];
        if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${pathStr}.${reqKey}: required property missing`);
        }
      }
    }

    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
    for (const k in value) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      const propVal = value[k];
      if (propVal === undefined) continue;
      if (props && Object.prototype.hasOwnProperty.call(props, k)) {
        validateNode(propVal, props[k], `${pathStr}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${pathStr}.${k}: additional property not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(propVal, schema.additionalProperties, `${pathStr}.${k}`, errors);
      }
    }
  }
}

// @section compile_fast_schema_validator | 预编译 JSON Schema 顶层对象快速校验器（合法路径零分配）
function compileSchemaFastCheck(schema) {
  if (!schema || typeof schema !== "object") return null;
  if (schema.type !== "object") return null;
  const required = Array.isArray(schema.required) ? schema.required : null;
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  const disallowExtra = schema.additionalProperties === false;
  const hasExtraSchema = Boolean(schema.additionalProperties && typeof schema.additionalProperties === "object");
  const propRules = props ? Object.create(null) : null;
  if (props) {
    for (const k of Object.keys(props)) {
      const ps = props[k];
      if (!ps || typeof ps !== "object") {
        propRules[k] = null;
        continue;
      }
      const isSimpleScalar = (
        typeof ps.type === "string"
        && (ps.type === "string" || ps.type === "boolean" || ps.type === "number" || ps.type === "integer" || ps.type === "object")
        && !ps.properties
        && !ps.required
        && !ps.items
        && ps.additionalProperties === undefined
      );
      if (isSimpleScalar) {
        propRules[k] = {
          simple: true,
          type: ps.type,
          enumSet: Array.isArray(ps.enum) ? new Set(ps.enum) : null,
          minLength: typeof ps.minLength === "number" ? ps.minLength : -1,
          maxLength: typeof ps.maxLength === "number" ? ps.maxLength : -1,
          minimum: typeof ps.minimum === "number" ? ps.minimum : -Infinity,
          maximum: typeof ps.maximum === "number" ? ps.maximum : Infinity
        };
      } else {
        propRules[k] = { simple: false, schema: ps };
      }
    }
  }

  return function fastCheckObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return false;
    }
    if (required) {
      for (let i = 0; i < required.length; i++) {
        const rk = required[i];
        if (value[rk] === undefined || !Object.prototype.hasOwnProperty.call(value, rk)) {
          return false;
        }
      }
    }
    for (const k in value) {
      const pv = value[k];
      if (pv === undefined) continue;
      if (propRules && k in propRules) {
        const rule = propRules[k];
        if (rule === null) continue;
        if (rule.simple) {
          const rt = rule.type;
          if (rt === "string") {
            if (typeof pv !== "string") return false;
            if (rule.minLength >= 0 && pv.length < rule.minLength) return false;
            if (rule.maxLength >= 0 && pv.length > rule.maxLength) return false;
          } else if (rt === "boolean") {
            if (typeof pv !== "boolean") return false;
          } else if (rt === "object") {
            if (pv === null || typeof pv !== "object" || Array.isArray(pv)) return false;
          } else if (rt === "integer") {
            if (typeof pv !== "number" || !Number.isInteger(pv) || pv < rule.minimum || pv > rule.maximum) return false;
          } else if (rt === "number") {
            if (typeof pv !== "number" || !Number.isFinite(pv) || pv < rule.minimum || pv > rule.maximum) return false;
          }
          if (rule.enumSet && !rule.enumSet.has(pv)) return false;
        } else {
          const subErrs = [];
          validateNode(pv, rule.schema, `$.${k}`, subErrs);
          if (subErrs.length > 0) return false;
        }
      } else if (disallowExtra) {
        return false;
      } else if (hasExtraSchema) {
        const subErrs = [];
        validateNode(pv, schema.additionalProperties, `$.${k}`, subErrs);
        if (subErrs.length > 0) return false;
      }
    }
    return true;
  };
}

// @section validate_input_against_schema | 按 JSON Schema 子集确定性校验工具入参
export function validateInputAgainstSchema(input, schema) {
  if (!schema || typeof schema !== "object") {
    return { ok: true, errors: [] };
  }
  const errors = [];
  validateNode(input, schema, "$", errors);
  return { ok: errors.length === 0, errors };
}

// @section extract_signal_and_client | 从调用参数统一解析 AbortSignal 与 ModelContextClient
function extractClientAndSignal(clientOrSignal, toolSignal) {
  let client = null;
  let callerSignal = null;
  if (clientOrSignal && typeof clientOrSignal === "object") {
    if (typeof clientOrSignal.aborted === "boolean" && typeof clientOrSignal.addEventListener === "function") {
      callerSignal = clientOrSignal;
    } else {
      client = clientOrSignal;
      if (clientOrSignal.signal && typeof clientOrSignal.signal.aborted === "boolean") {
        callerSignal = clientOrSignal.signal;
      }
    }
  }
  const effectiveSignal = callerSignal || toolSignal || null;
  const isAborted = Boolean(callerSignal?.aborted || toolSignal?.aborted);
  return { client, signal: effectiveSignal, isAborted };
}

// @section is_tool_result_envelope | 判断返回值是否已是标准 WebMCP 结果信封
function isFormattedEnvelope(val) {
  return Boolean(
    val
    && typeof val === "object"
    && Array.isArray(val.content)
    && Object.prototype.hasOwnProperty.call(val, "structuredContent")
  );
}

// @section webmcp_runtime_class | W3C WebMCP 工具注册、调度与生命周期运行时
export class WebMcpRuntime {
  // @section runtime_ctor | 初始化宿主探测、工具表与可选全局只读门面
  constructor({
    host = null,
    env = globalThis,
    accelerator = null,
    exposeGlobal = true,
    namespace = "vfx"
  } = {}) {
    this._env = env;
    this._accelerator = accelerator || null;
    this._namespace = typeof namespace === "string" && namespace.trim() ? namespace.trim() : "vfx";
    this._exposeGlobal = Boolean(exposeGlobal);
    this._tools = new Map();
    this._disposed = false;
    this._globalFacade = null;

    if (host && typeof host === "object") {
      this._hostInfo = {
        kind: "custom",
        host,
        supportsRegister: typeof host.registerTool === "function",
        supportsUnregister: typeof host.unregisterTool === "function"
      };
    } else {
      this._hostInfo = detectModelContextHost(env);
    }

    if (this._exposeGlobal && this._env && typeof this._env === "object") {
      this._attachGlobalFacade();
    }
  }

  // @section runtime_attach_global | 在宿主全局对象上无侵入挂载只读 __VFX_WEBMCP__ 门面
  _attachGlobalFacade() {
    const facade = Object.freeze({
      version: "1.0.0",
      namespace: this._namespace,
      getHostInfo: () => this.getHostInfo(),
      getTools: () => this.getTools(),
      executeTool: (name, input, clientOrSignal) => this.executeTool(name, input, clientOrSignal),
      getMetrics: () => this.getMetrics(),
      dispose: () => this.dispose()
    });
    this._globalFacade = facade;
    try {
      this._env.__VFX_WEBMCP__ = facade;
    } catch {
      // Ignore read-only global environments safely
    }
  }

  // @section runtime_register_tool | 注册单个 W3C WebMCP 工具并绑定 AbortController 生命周期
  registerTool(descriptor) {
    if (this._disposed) {
      throw new Error("Cannot register tool on a disposed WebMcpRuntime");
    }
    if (!descriptor || typeof descriptor !== "object") {
      throw new TypeError("Tool descriptor must be an object");
    }
    const name = typeof descriptor.name === "string" ? descriptor.name.trim() : "";
    if (!name) {
      throw new TypeError("Tool descriptor requires a non-empty string name");
    }
    if (typeof descriptor.execute !== "function") {
      throw new TypeError(`Tool "${name}" requires an execute function`);
    }

    if (this._tools.has(name)) {
      this.unregisterTool(name);
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const toolSignal = controller ? controller.signal : null;
    const fastCheck = descriptor.inputSchema ? compileSchemaFastCheck(descriptor.inputSchema) : null;
    let toolStatsRef = this._accelerator?.acquireToolStats ? this._accelerator.acquireToolStats(name) : null;

    // @section runtime_wrapped_execute | 包装工具执行器提供预编译零分配校验、中止检测与同步快路径
    const recordMetric = (dur, cacheHit, coalesced, isErr) => {
      const acc = this._accelerator;
      if (!acc) return;
      if (typeof acc.recordCallDirect === "function") {
        toolStatsRef = acc.recordCallDirect(name, toolStatsRef, dur, cacheHit, coalesced, isErr);
      } else {
        acc.recordCall(name, dur, { cacheHit, coalesced, error: isErr });
      }
    };

    const finalizeEnvelope = (rawRes, t0) => {
      const envelope = isFormattedEnvelope(rawRes) ? rawRes : formatToolResult(rawRes);
      const sc = envelope.structuredContent;
      const cacheHit = Boolean(sc && typeof sc === "object" && sc.cached === true);
      const coalesced = Boolean(sc && typeof sc === "object" && sc.coalesced === true);
      const isErr = Boolean(envelope.isError || (sc && typeof sc === "object" && sc.ok === false));
      recordMetric(nowMs() - t0, cacheHit, coalesced, isErr);
      return envelope;
    };

    const wrappedExecute = (rawInput = {}, clientOrSignal = null) => {
      const t0 = nowMs();
      let client = null;
      let signal = toolSignal;
      let isAborted = Boolean(toolSignal?.aborted);
      if (clientOrSignal !== null && clientOrSignal !== undefined) {
        const extracted = extractClientAndSignal(clientOrSignal, toolSignal);
        client = extracted.client;
        signal = extracted.signal;
        isAborted = extracted.isAborted;
      }
      if (isAborted) {
        recordMetric(nowMs() - t0, false, false, true);
        return Promise.resolve(formatToolResult(
          { ok: false, error: `Tool "${name}" execution aborted`, code: "ABORTED" },
          { isError: true }
        ));
      }

      const normalizedInput = rawInput === undefined || rawInput === null ? {} : rawInput;
      if (fastCheck !== null) {
        if (!fastCheck(normalizedInput)) {
          const check = validateInputAgainstSchema(normalizedInput, descriptor.inputSchema);
          recordMetric(nowMs() - t0, false, false, true);
          return Promise.resolve(formatToolResult(
            { ok: false, error: "Invalid tool input", validationErrors: check.errors },
            { isError: true }
          ));
        }
      } else if (descriptor.inputSchema) {
        const check = validateInputAgainstSchema(normalizedInput, descriptor.inputSchema);
        if (!check.ok) {
          recordMetric(nowMs() - t0, false, false, true);
          return Promise.resolve(formatToolResult(
            { ok: false, error: "Invalid tool input", validationErrors: check.errors },
            { isError: true }
          ));
        }
      }

      const execArg2 = client !== null
        ? client
        : (clientOrSignal !== null && clientOrSignal !== undefined ? clientOrSignal : (signal ? { signal } : null));
      try {
        const rawRes = descriptor.execute(normalizedInput, execArg2);
        if (rawRes && typeof rawRes.then === "function") {
          return rawRes.then(
            resolved => finalizeEnvelope(resolved, t0),
            err => {
              recordMetric(nowMs() - t0, false, false, true);
              return formatToolResult(
                { ok: false, error: err?.message || String(err) },
                { isError: true }
              );
            }
          );
        }
        return Promise.resolve(finalizeEnvelope(rawRes, t0));
      } catch (err) {
        recordMetric(nowMs() - t0, false, false, true);
        return Promise.resolve(formatToolResult(
          { ok: false, error: err?.message || String(err) },
          { isError: true }
        ));
      }
    };

    const publicDescriptor = {
      name,
      ...(typeof descriptor.title === "string" ? { title: descriptor.title } : {}),
      description: typeof descriptor.description === "string" ? descriptor.description : "",
      ...(descriptor.inputSchema ? { inputSchema: descriptor.inputSchema } : {}),
      ...(descriptor.outputSchema ? { outputSchema: descriptor.outputSchema } : {}),
      ...(descriptor.annotations ? { annotations: { ...descriptor.annotations } } : {})
    };

    // @section runtime_host_registration | 按 W3C registerTool 规范向宿主注册并支持无信号参数降级
    let registeredInHost = false;
    const host = this._hostInfo.host;
    if (host && typeof host.registerTool === "function") {
      const w3cTool = { ...publicDescriptor, execute: wrappedExecute };
      if (toolSignal) {
        try {
          host.registerTool(w3cTool, { signal: toolSignal });
          registeredInHost = true;
        } catch {
          try {
            host.registerTool(w3cTool);
            registeredInHost = true;
          } catch {
            registeredInHost = false;
          }
        }
      } else {
        try {
          host.registerTool(w3cTool);
          registeredInHost = true;
        } catch {
          registeredInHost = false;
        }
      }
    }

    this._tools.set(name, {
      descriptor: publicDescriptor,
      execute: wrappedExecute,
      controller,
      registeredInHost
    });

    return { ...publicDescriptor, registeredInHost };
  }

  // @section runtime_register_tools | 批量注册多个 W3C WebMCP 工具描述
  registerTools(descriptors) {
    if (!Array.isArray(descriptors)) return [];
    const out = [];
    for (let i = 0; i < descriptors.length; i++) {
      out.push(this.registerTool(descriptors[i]));
    }
    return out;
  }

  // @section runtime_unregister_tool | 中止单工具信号并从宿主与内部表注销
  unregisterTool(name) {
    const entry = this._tools.get(name);
    if (!entry) return false;
    this._tools.delete(name);
    if (entry.controller) {
      try {
        entry.controller.abort();
      } catch {
        // Ignore abort callback errors
      }
    }
    const host = this._hostInfo.host;
    if (entry.registeredInHost && host && typeof host.unregisterTool === "function") {
      try {
        host.unregisterTool(name);
      } catch {
        // Ignore host unregister errors after abort
      }
    }
    return true;
  }

  // @section runtime_get_tools | 返回已注册全部工具的只读元数据列表
  getTools() {
    const list = [];
    for (const entry of this._tools.values()) {
      list.push({
        ...entry.descriptor,
        ...(entry.descriptor.annotations ? { annotations: { ...entry.descriptor.annotations } } : {})
      });
    }
    return list;
  }

  // @section runtime_execute_tool | 按工具名调度执行并返回标准 WebMCP 结果信封
  executeTool(name, input = {}, clientOrSignal = null) {
    const entry = this._tools.get(name);
    if (!entry) {
      return Promise.resolve(formatToolResult(
        { ok: false, error: `Unknown WebMCP tool "${name}"`, code: "TOOL_NOT_FOUND" },
        { isError: true }
      ));
    }
    return entry.execute(input, clientOrSignal);
  }

  // @section runtime_get_host_info | 返回当前模型上下文宿主类型与能力摘要
  getHostInfo() {
    return {
      kind: this._hostInfo.kind,
      hasHost: Boolean(this._hostInfo.host),
      supportsRegister: this._hostInfo.supportsRegister,
      supportsUnregister: this._hostInfo.supportsUnregister,
      namespace: this._namespace,
      toolCount: this._tools.size
    };
  }

  // @section runtime_get_metrics | 聚合输出扁平化加速指标、宿主信息与工具清单
  getMetrics() {
    const accel = this._accelerator ? this._accelerator.getMetrics() : null;
    return {
      ...(accel || {}),
      host: this.getHostInfo(),
      toolCount: this._tools.size,
      tools: [...this._tools.keys()],
      accelerator: accel
    };
  }

  // @section runtime_dispose | 注销所有已注册工具并清理全局门面引用
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const names = [...this._tools.keys()];
    for (let i = 0; i < names.length; i++) {
      this.unregisterTool(names[i]);
    }
    if (this._exposeGlobal && this._env && typeof this._env === "object") {
      try {
        if (this._env.__VFX_WEBMCP__ === this._globalFacade) {
          delete this._env.__VFX_WEBMCP__;
        }
      } catch {
        // Ignore read-only global environments safely
      }
    }
    this._globalFacade = null;
  }
}
