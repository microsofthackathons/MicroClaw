export default Object.freeze({
  id: "minimax-model-ui-lifecycle",
  family: "cloud-model",
  providerKey: "minimax",
  expectedBaseUrl: "https://api.minimax.cn/v1",
  preferredModels: [
    "MiniMax-M3.1-Flash",
    "MiniMax-M3-Flash",
    "MiniMax-M2.5-Flash",
    "MiniMax-M2.5-highspeed",
    "MiniMax-M3",
    "MiniMax-M1",
  ],
  title: "Feature · MiniMax 模型配置、默认切换、轻量对话与移除闭环（zh-CN）",
  language: "zh-CN",
  uiOnlySupported: true,
  allowedTools: [],
  credentialPaths: ["minimax.apiKey"],
  configDefaults: { minimax: { apiKey: "" } },
  configuration: (config) =>
    typeof config?.minimax?.apiKey === "string" && config.minimax.apiKey.trim()
      ? []
      : ["minimax.apiKey"],
  secrets: (config) => [config?.minimax?.apiKey],
  visuals: {
    "initial-clean": [
      "初始 MiniMax 卡片（未配置）",
      "设置 → 模型页面中 MiniMax 初始为未配置状态。",
    ],
    "provider-form-opened": [
      "展开 MiniMax 配置表单",
      "检查预填 MiniMax API 地址、API Key 密码框、获取入口与空态禁用按钮。",
    ],
    "provider-key-filled": [
      "填入 MiniMax API Key（已遮挡）",
      "凭据输入后验证保存按钮解锁；截图自动遮挡密钥。",
    ],
    "provider-connected": ["MiniMax 连接保存成功", "校验通过后卡片状态变为已配置连接，配置落盘。"],
    "model-catalog-menu": [
      "默认模型实时发现列表",
      "展开默认模型选择器，展示 MiniMax 在线拉取的可用模型。",
    ],
    "default-model-selected": ["已切换默认模型为 MiniMax", "默认模型切换完成并热加载至 Gateway。"],
    "cloud-chat-verified": [
      "MiniMax 超轻量真实对话",
      "新对话下用最低成本 flash 模型完成 1 轮极短验证码回显。",
    ],
    "provider-panel-connected": [
      "回到 MiniMax 管理面板",
      "展开已配置的 MiniMax 卡片，展示移除连接入口。",
    ],
    "remove-confirm-dialog": [
      "移除 MiniMax 连接确认弹窗",
      "点击移除连接后的中文警告弹窗与确认按钮。",
    ],
    "provider-removed": [
      "MiniMax 连接已移除",
      "移除后卡片恢复未配置，默认模型引用清除且 WS 在线。",
    ],
  },
});
