# 2026-12-07 · 联网搜索（Parallel / Tavily / Brave）Harbor 实测与修复记录

## 1. 测试设计

- **新增任务**（均为中文界面 `zh-CN`、`allowedTools: ["web_search"]`、复用已配置的默认对话模型）：
  - `web-search-parallel-ui-lifecycle`（免 Key、`parallel-free` / `@openclaw/parallel-plugin`）
  - `web-search-tavily-ui-lifecycle`（需 `tavily.apiKey` `tvly-...`、`tavily` / `@openclaw/tavily-plugin`）
  - `web-search-brave-ui-lifecycle`（需 `brave.apiKey` `BSA...`、`brave` / `@openclaw/brave-plugin`）
- **凭据安全**：`brave.apiKey` 与 `tavily.apiKey` 均声明在 `credentialPaths`，经 Windows DPAPI 加密为 `$secretRef`，截图与证据全程遮挡。
- **验收闭环**：隔离冷启动 → 校验「设置 → 模型 → 联网搜索」初始未配置态 → 选择提供商 / 填 Key → 观测插件热装阶段进度与 `openclaw.json` 落盘 → 新对话执行 1 轮真实 `web_search`（校验 `provider` 与来源 URL 接地引用） → 返回设置页核对持久化与 WS 在线 → 零报错 / 布局 UX 门禁与优雅退出。

---

## 2. 实机运行结果汇总

| 任务 | 插件热装 & 应用耗时 | 1 轮 `web_search` 对话 | 持久化 & 零报错 | 结论 |
|---|---|---|---|---|
| `web-search-parallel-ui-lifecycle` (`2026-12-07__14-00-21`) | **45.5s** (`@openclaw/parallel-plugin`) | **PASS**（18.6s，`provider: parallel-free`，3 条 GitHub OpenClaw URL） | PASS（`uxWarnings = []`） | **`PASS` (`reward = 1.0`)** |
| `web-search-tavily-ui-lifecycle` 修复前 (`2026-12-07__14-16-01`) | **FAIL（134s 后 `config.apply` 30s 超时）** | 未执行 | FAIL（命中真实产品 Bug） | `FAIL` (`reward = 0`) |
| `web-search-tavily-ui-lifecycle` 修复后 (`2026-12-07__14-34-09`) | **142.9s** (`@openclaw/tavily-plugin` + 密钥重载) | **PASS**（19.1s，`provider: tavily`，5 条 OpenClaw URL） | PASS（0 错误；仅 1 条非致命 UX 提示） | **`PASS` (`reward = 1.0`)** |
| `web-search-brave-ui-lifecycle` | 未实跑（无免费套餐 Key，单测与框架校验已就绪） | — | — | `NOT_RUN` |

---

## 3. 发现并修复的产品 Bug（由 Tavily 实测暴露，影响所有需 Key 的搜索提供商）

1. **【P1】配置 Tavily / Brave 联网搜索时 `config.apply` 固定 30s 超时报错**
   - **复现**：选择 Tavily、填入 `tvly-...` 密钥并点击「启用搜索」后，插件热装（`plugins.install`）成功，但随后在「启用搜索」阶段持续约 30 秒后弹出错误提示：
     `保存失败：Error invoking remote method 'config:write': Error: Web search settings could not be confirmed. They may have been saved; reload settings before retrying.`
   - **根因**：
     - 免 Key 的 Parallel 只修改 `tools.web.search.provider`，OpenClaw 仅触发 `tools.web` 轻量热重载（约 **4.3s**）。
     - 需 Key 的 Tavily / Brave 会同时写入 `plugins.entries.<id>.config.webSearch.apiKey`；在 OpenClaw 2026.11.13 `config-reload-plan.ts` 中，任何 `plugins.*` 路径变更均触发同步 `reloadPlugins + disposeMcpRuntimes`（Windows 上耗时约 **34–45s**），且 `config.apply` 会等待重载完成后才返回。
     - `search-provider-plugin.ts` 的 `plugins.install` / `plugins.reload` 均已使用 **300s** 预算，但 `search-config-application.ts` 的 `config.apply` 与 settle 循环仍误用 `MODEL_APPLY_SETTLE_TIMEOUT_MS`（**30s**），导致每次写入密钥必然超时。
   - **修复**：在 `desktop/src/constants.ts` 新增 `SEARCH_CONFIG_APPLY_TIMEOUT_MS = 300_000` 并应用于 `desktop/src/search-config-application.ts` 的 `config.apply` RPC 与 settle 截止时间。

2. **【低】搜索保存失败提示泄露 Electron IPC 原始前缀**
   - **现象**：`SettingsView.vue` 的 `searchAutosave.failed` 直接拼接 `error.message`，显示 `Error invoking remote method 'config:write': Error: ...`。
   - **修复**：统一改为 `formatModelError(error, t)` 剥离 IPC 前缀。

3. **【观察项（非致命 UX 提醒）】下拉切换至需 Key 提供商时立即红字提示**
   - 从 Parallel 切换至 Tavily/Brave 时，因现有 `SettingsView.test.ts` 合约要求切换即刻校验，卡片右上角在用户未点击输入框前会先显示红字 `需要 API 密钥`（由 verifier 记录为 `uxWarnings: ["premature-validation-error-on-provider-select"]`）。

---

## 4. 报告路径

- Parallel **PASS** 报告：`benchmarks/harbor/reports/2026-12-07__14-00-21/web-search-parallel-ui-lifecycle__DkVK5qY/agent/index.html`
- Tavily 修复前失败报告：`benchmarks/harbor/reports/2026-12-07__14-16-01/web-search-tavily-ui-lifecycle__87amsoa/agent/index.html`
- Tavily 修复后 **PASS** 报告：`benchmarks/harbor/reports/2026-12-07__14-34-09/web-search-tavily-ui-lifecycle__6DRKDKt/agent/index.html`
