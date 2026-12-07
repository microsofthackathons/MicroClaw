export default Object.freeze({
  id: "settings-ui-smoke",
  family: "settings-smoke",
  title: "Feature · 设置轻量子页（通用 / 用量 / 隐私 / 关于）聚合冒烟（zh-CN）",
  language: "zh-CN",
  uiOnlySupported: true,
  allowedTools: [],
  credentialPaths: [],
  configDefaults: {},
  configuration: () => [],
  secrets: () => [],
  visuals: {
    "general-initial": [
      "通用设置初始状态",
      "检查网关已连接状态、重启网关与导出日志入口，以及浅色主题默认态。",
    ],
    "general-dark-theme": [
      "深色主题切换",
      "切换深色主题后根元素类与 settings.themeMode 实时持久化，随后恢复浅色。",
    ],
    "usage-verified": [
      "用量统计页面",
      "用量统计加载完成且无报错，验证手动刷新按钮可用与布局完整。",
    ],
    "privacy-basic": [
      "隐私设置（基础保护）",
      "验证默认基础保护激活且 5 个敏感信息检测开关处于禁用状态。",
    ],
    "privacy-strict": [
      "隐私设置（严格保护）",
      "切至严格保护解锁 5 个 PII 开关并验证开关持久化，随后恢复基础保护。",
    ],
    "about-verified": [
      "关于页面与真实构建版本",
      "核对真实打包产物 build-info 版本与 commit、复制版本号、检查更新按钮与法律链接。",
    ],
  },
});
