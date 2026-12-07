export default Object.freeze({
  id: "web-search-parallel-ui-lifecycle",
  family: "web-search",
  providerId: "parallel-free",
  pluginId: "parallel",
  displayName: "Parallel",
  requiresKey: false,
  title: "Feature · 联网搜索 Parallel（免 Key）热装、真实搜索与持久化闭环（zh-CN）",
  language: "zh-CN",
  uiOnlySupported: false,
  allowedTools: ["web_search"],
  prompt:
    '请调用一次 web_search 搜索 "OpenClaw GitHub"，只用一句话回复找到的一个标题和完整链接，不要多余解释。',
  credentialPaths: [],
  configuration: () => [],
  secrets: () => [],
  visuals: {
    "initial-clean": ["初始联网搜索卡片（未配置）", "设置 → 模型页面中联网搜索初始为未配置状态。"],
    "provider-selected": [
      "Parallel 免 Key 入口",
      "默认选中 Parallel 并显示无需 API 密钥提示及启用搜索按钮。",
    ],
    "provider-installing": [
      "Parallel 插件热安装中",
      "点击启用搜索后显示安装/启用实时阶段进度与计时。",
    ],
    "provider-configured": [
      "Parallel 联网搜索已保存",
      "插件热加载激活，状态显示已保存，启用按钮收起。",
    ],
    "search-chat-verified": [
      "真实调用 web_search 对话",
      "新对话下触发 Parallel web_search 工具并返回带来源链接的回复。",
    ],
    "persistence-verified": [
      "联网搜索持久化状态",
      "回到设置 → 模型页确认 Parallel 保持已配置且 WS 在线。",
    ],
  },
});
