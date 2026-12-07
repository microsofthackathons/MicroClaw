export default Object.freeze({
  id: "qwen-model-ui-lifecycle",
  family: "cloud-model",
  providerKey: "qwen",
  expectedBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  preferredModels: ["qwen3.8-flash", "qwen3.6-flash", "qwen3.5-flash", "qwen-flash", "qwen-turbo"],
  title: "Feature · 千问模型配置、默认切换、轻量对话与移除闭环（zh-CN）",
  language: "zh-CN",
  uiOnlySupported: true,
  allowedTools: [],
  credentialPaths: ["qwen.apiKey"],
  configDefaults: { qwen: { apiKey: "" } },
  configuration: (config) =>
    typeof config?.qwen?.apiKey === "string" && config.qwen.apiKey.trim() ? [] : ["qwen.apiKey"],
  secrets: (config) => [config?.qwen?.apiKey],
  visuals: {
    "initial-clean": ["初始千问卡片（未配置）", "设置 → 模型页面中千问初始为未配置状态。"],
    "provider-form-opened": [
      "展开千问配置表单",
      "检查预填 DashScope 兼容地址、API Key 密码框、获取入口与空态禁用按钮。",
    ],
    "provider-key-filled": [
      "填入千问 API Key（已遮挡）",
      "凭据输入后验证保存按钮解锁；截图自动遮挡密钥。",
    ],
    "provider-connected": ["千问连接保存成功", "校验通过后卡片状态变为已配置连接，配置落盘。"],
    "model-catalog-menu": [
      "默认模型实时发现列表",
      "展开默认模型选择器，展示千问在线拉取的可用模型。",
    ],
    "default-model-selected": ["已切换默认模型为千问", "默认模型切换完成并热加载至 Gateway。"],
    "cloud-chat-verified": [
      "千问超轻量真实对话",
      "新对话下用最低成本 flash 模型完成 1 轮极短验证码回显。",
    ],
    "provider-panel-connected": ["回到千问管理面板", "展开已配置的千问卡片，展示移除连接入口。"],
    "remove-confirm-dialog": ["移除千问连接确认弹窗", "点击移除连接后的中文警告弹窗与确认按钮。"],
    "provider-removed": ["千问连接已移除", "移除后卡片恢复未配置，默认模型引用清除且 WS 在线。"],
  },
});
