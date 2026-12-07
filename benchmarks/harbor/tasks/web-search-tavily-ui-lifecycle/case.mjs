export default Object.freeze({
  id: "web-search-tavily-ui-lifecycle",
  family: "web-search",
  providerId: "tavily",
  pluginId: "tavily",
  displayName: "Tavily",
  requiresKey: true,
  credentialSection: "tavily",
  title: "Feature · 联网搜索 Tavily 配置、插件热装、真实搜索与持久化闭环（zh-CN）",
  language: "zh-CN",
  uiOnlySupported: false,
  allowedTools: ["web_search"],
  prompt:
    '请调用一次 web_search 搜索 "OpenClaw GitHub"，只用一句话回复找到的一个标题和完整链接，不要多余解释。',
  credentialPaths: ["tavily.apiKey"],
  configDefaults: { tavily: { apiKey: "" } },
  configuration: (config) =>
    typeof config?.tavily?.apiKey === "string" && config.tavily.apiKey.trim()
      ? []
      : ["tavily.apiKey"],
  secrets: (config) => [config?.tavily?.apiKey],
  visuals: {
    "initial-clean": ["初始联网搜索卡片（未配置）", "设置 → 模型页面中联网搜索初始为未配置状态。"],
    "provider-selected": [
      "选择 Tavily 提供商",
      "切换至 Tavily 后展示 API Key 密码框与获取密钥入口。",
    ],
    "provider-key-filled": [
      "填入 Tavily API Key（已遮挡）",
      "输入 tvly-... 密钥并触发保存；截图自动遮挡凭据。",
    ],
    "provider-installing": ["Tavily 插件热安装中", "显示 @openclaw/tavily-plugin 热装与激活进度。"],
    "provider-configured": [
      "Tavily 联网搜索已保存",
      "插件热加载激活，状态显示已保存且密钥安全落盘。",
    ],
    "search-chat-verified": [
      "真实调用 Tavily web_search 对话",
      "新对话下触发 Tavily web_search 工具并返回带来源链接的回复。",
    ],
    "persistence-verified": [
      "联网搜索持久化状态",
      "回到设置 → 模型页确认 Tavily 保持已配置且 WS 在线。",
    ],
  },
});
