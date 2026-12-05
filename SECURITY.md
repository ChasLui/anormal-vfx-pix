# 安全策略 (Security Policy)

## 支持版本

目前仅对 `main` 分支最新提交提供安全修复支持。

## 信任模型与内置安全边界

Anormal VFX Pix 设计为**本地单机工作室与离线渲染 SDK**，内置多层纵深防御：

- **回环网络隔离**：`vfx-studio/server.mjs` 与 `vfx preview` 默认仅监听 `127.0.0.1`，并校验 `Host`、`Origin` 与 Fetch Metadata 请求头，阻断跨站与 DNS Rebinding 访问。
- **文件系统边界**：静态资源与项目目录读写均进行路径规范化、符号链接解析（`realpath`）与 Windows 保留设备名校验，阻止目录穿越和符号链接逃逸。
- **严格 CSP 与安全响应头**：静态页面强制 `script-src 'self'`、`X-Content-Type-Options: nosniff` 与 `X-Frame-Options: DENY`。
- **AI 生成代码双门禁**：所有生成或安装的插件均先经 `staticSafetyCheck` 静态扫描（阻断 `eval`、`Function`、原型链篡改、动态 `import()`、Node 内置模块与 `Math.random()`），再在独立受限 Node 子进程（启用权限模型）内完成 5 帧沙箱试跑；Node 侧重新加载已落盘插件时也会再次复检静态安全与目录边界。
- **凭据保护**：本地 `.ai-config.json` 在 POSIX 下以 `0600` 权限写入且位于 `.gitignore` 范围；所有错误输出自动对 API Key、Bearer Token 与 URL 凭据脱敏。

## 报告安全漏洞

如发现潜在安全漏洞（例如沙箱逃逸、路径穿越、XSS、命令注入或凭据泄露），**请勿直接公开提交 Issue**。请通过以下任一方式私下联系维护者：

1. 在 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 页面提交私密安全通告；或
2. 联系仓库所有者 `@ChasLui`，附上复现步骤、影响范围与环境信息（OS、Node 版本）。

我们将在确认收到后的 72 小时内回复评估进展，并在发布修复后致谢报告者。
