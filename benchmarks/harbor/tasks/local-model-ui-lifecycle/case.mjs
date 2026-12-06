export default Object.freeze({
  id: "local-model-ui-lifecycle",
  family: "local-model",
  title: "Feature · 本地模型冷安装、对话与移除闭环（含弹窗 UX 评估）",
  language: "zh-CN",
  uiOnlySupported: true,
  targetModelRef: "llama-cpp/qwen3.5-4b-q4_k_m",
  expectedCacheFile:
    "hf_unsloth_Qwen3.5-4B-GGUF_e87f176479d0855a907a41277aca2f8ee7a09523_Qwen3.5-4B-Q4_K_M.gguf",
  expectedDownloadBytes: 2740937888,
  allowedTools: [],
  credentialPaths: [],
  configuration: () => [],
  secrets: () => [],
  visuals: {
    "catalog-opened": [
      "本地模型目录卡片",
      "设置 → 模型 → 本地模型展开后的首屏视口位置、硬件摘要与推荐模型入口（zh-CN）。",
    ],
    "catalog-scrolled": [
      "本地模型完整目录",
      "滚动展开后的完整 4 个预置本地模型卡片及磁盘体积/来源提示。",
    ],
    "provider-consent": [
      "插件权限确认区",
      "首次安装 llama.cpp 运行时触发的插件能力与权限审查界面。",
    ],
    "download-consent": [
      "模型下载确认弹窗",
      "展示主模型/向量模型/运行时磁盘体积与 CPU/GPU 运行模式提示。",
    ],
    "download-installing-runtime": [
      "安装运行时进度弹窗",
      "下载并热加载 llama.cpp 插件期间的弹窗反馈与禁用态。",
    ],
    "download-runtime-progress": [
      "运行时下载进度弹窗",
      "准备 llama.cpp 运行时二进制期间的进度文案与体积/速率展示。",
    ],
    "download-progress": ["模型下载实时进度", "展示确定百分比、已下载 GB 体积与 MB/s 实时速率。"],
    "model-activating": ["模型激活与验证中", "下载完成后切换并验证本地模型时的弹窗状态。"],
    "model-installed": [
      "本地模型已就绪",
      "模型设置页展示本地模型已连接且 Qwen3.5 4B 设为默认模型。",
    ],
    "local-chat-verified": [
      "本地模型真实对话",
      "聊天页使用 llama-cpp/qwen3.5-4b-q4_k_m 完成首轮冷加载与次轮热推理。",
    ],
    "local-panel-installed": [
      "本地模型已安装管理面板",
      "对话完成后回到设置 → 模型展开本地模型卡片，展示模型状态与移除连接入口。",
    ],
    "remove-confirm-dialog": [
      "移除连接确认弹窗",
      "点击移除连接后弹出的中文警告确认框与磁盘文件保留说明。",
    ],
    "provider-removed": [
      "移除连接完成状态",
      "llama.cpp 停用且默认引用清空后，模型设置页恢复未连接且 WS 在线。",
    ],
  },
});
