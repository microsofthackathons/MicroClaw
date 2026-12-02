# MicroClaw 内置 OpenClaw 升级手册

更新日期：2026-12-02。本文面向维护者，配合 [安装与事务设计](bundled-runtime-upgrade.md) 使用。
每次升级另建计划和验收记录，不把历史通过结果当作新版本已兼容。

## 1. 升级范围和基线

升级对象是桌面 ZIP/EXE 随附的 `resources/openclaw.asar`，以及最终解出的
`%APPDATA%/microclaw/runtime/openclaw`。全局 npm 的版本不能证明内置核心已升级。

开始前记录 Git HEAD、工作区已有改动、MicroClaw 产品版本、核心版本、Node 版本、
旧安装包/ASAR SHA-256。保留旧产物，在 `build/openclaw-<目标版本>-upgrade/` 保存证据。
使用隔离状态、合成凭据和独立端口验证；不得用真实用户数据做迁移实验。

版本来源必须可追溯：固定官方稳定 tag，下载 npm 元数据和真实发行 tarball，
核对 npm integrity 与官方 GitHub release manifest 的 SHA-256。镜像仅作为下载通道。
核对 `engines.node`、Plugin SDK exports、插件兼容声明和上游迁移说明。
预发布版、插件版本和 Node 主版本均不得因 `latest` 漂移而被隐式选中。

## 2. 必查兼容性矩阵

| 组件 | 主要检查点 | 必须保留的行为 |
| --- | --- | --- |
| MXC / Windows Node | `desktop/src/openclaw-approval-replay-compat.mjs`；`windows-node-mxc-*`；`windows-node-host/` | 一次性审批、命令/CWD/访问声明绑定、远程审批身份、拒绝及未知执行结果处理、宿主锁定、Cron 暂停恢复围栏 |
| 审批显示 / Agent 创建 | `openclaw-approval-display-compat.mjs`、`openclaw-system-agent-input-compat.mjs` | 脱敏显示、原审批权限、参数预检；模块拆分后不能默默丢失功能 |
| 微信 | `plugins/openclaw-weixin/`、资源 staging、`weixin-plugin-convergence.ts` | SDK exports、编译、单账号状态、扫码取消/过期、热加载/退出；MXC ingress、媒体和账号代际围栏 |
| 待办插件 | `plugins/microclaw-todos/`、`desktop/src/todos/`、`desktop/src/installer-bundled-plugins.ts` | 宿主版本检查、工具注册、持久化读写、禁用策略不被覆盖；安装器在 Doctor 前发布新的内容寻址目录 `microclaw-todos-<sha256>` 并同步更新 `plugins.load.paths`，回滚时清理新目录并恢复旧路径 |
| 本地模型 | `local-model-service.ts`、`openclaw-local-model-compat.mjs`、`openclaw-fs-safe-compat.mjs` | 官方 provider 独立固定版本；安装/热加载/下载分别确认；精确模型、缓存、禁用状态保留 |
| 联网搜索 | 默认 Parallel 插件及 `web-search-service` | 官方固定包来源、默认 `parallel-free`、已有配置/密钥不被重置、实际工具注册 |
| 配置和模型 | `default-model-write.ts`、`model-config-application.ts` | config RPC 参数、无重启应用、写入回执、失败不能误报成功 |
| 安装/备份/迁移 | `deployer/assets/upgrade-backup.mjs`、`bundled_upgrade.py`、`windows_setup.py` | 一致性快照、未知源版本拒绝、事务恢复、既有数据读写、拒绝降级；全部自研内置插件（`openclaw-weixin`、`microclaw-todos`）在 Doctor 前随核心一起同步并纳入回滚 |

审查实际发行包的补丁位置和调用语义后才能更新模块名与哈希。保留精确匹配和未知源码拒绝，
不得用通配版本、跳过校验、关闭 MXC、自动重启或重新登录来掩盖不兼容。
补丁已被上游修复时，先证明原安全/行为契约仍成立，再移除该补丁。

第三方插件不必与核心同步升版。记录每个插件的“保留/升级/适配”决策及目标宿主验证结果。
官方界面新增能力不代表 MicroClaw 自定义界面已接入。

## 3. 修改和准备资源

1. 更新 `deployer/openclaw_version.py`、`build.ps1`、独立依赖脚本以及当前发布配置。
2. 更新自研插件的宿主声明、构建检查和真实宿主测试入口；保留旧版本迁移夹具。
3. 适配 MXC 等源码绑定点、配置 API 和本地模型宿主能力表。
4. 为目标核心补充轻量备份契约，保证未来同版修复和下一次升级可产生恢复点。
5. 更新必要的锁文件，递增 MicroClaw 产品版本；不手改生成资源。
6. 准备新版 Node/ASAR、微信和 Windows Node 资源，核对打包前后实际核心版本。

## 4. 验证顺序

先执行有真实目标包输入的补丁哈希/变换/语法测试，再运行相关单元测试、类型检查和 lint。
`MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR` 必须指向目标核心真实包；缺包导致的 skip 不算通过。

常用入口（以当前 `package.json` 为准）：

```powershell
npm run test:todos --prefix desktop
npm run test:weixin-runtime --prefix desktop
npm run test:prepared-resources --prefix desktop
```

真实宿主验证包括微信运行时加载、
本地模型安装/热加载/下载取消、模型配置写入以及 MXC 正向与负向审批路径。
记录每条测试的命令、环境变量名（不含秘密）、退出码、日志路径和通过/失败/跳过数量。
HTTP mock、真实 Gateway、真实第三方服务是不同层次，分别报告。

桌面交互另跑 `benchmarks/harbor` 的 Goals G01/G03，使用本次打包的完整应用目录、独立 profile 和仓库外凭据配置。
G03 的显式多 Agent 配置可以发现单 Agent 测试隐藏的会话归属问题。11.13 的 MXC 目录拒绝自检也必须携带
readiness Agent 与当前 transition 的会话归属，不能把 `AGENT_SELECTION_REQUIRED` 当作目录拒绝成功。
结果读取每项 `verifier/result.json`，保留失败首轮与修复重跑，正常退出同样属于验收条件。
微信手机扫码与真实收发单列人工验收，未执行写 `NOT_RUN`。

同时检查模型实际收到的工具说明：11.13 的通用 Windows `exec` 描述曾与 MicroClaw Windows Node
的 CMD transport/显式 PowerShell 指引冲突。`tools.catalog` 可能只返回简短标签，须核对真实
`tool_search` 输出；说明修正也要固定模块摘要、验证非目标平台不变，并保留审批和拒绝约束。
报告写入错误与编码解析错误须单独归因。原证据复核时记录证据、输出和验证器摘要，保留原判定，
不得把复核说成新一轮模型执行，也不得放宽来源、作用范围或执行证明来取得通过。

## 5. 覆盖升级与恢复验收

当前 ASAR 安装路径跨核心版本时，在恢复点之后先通过桌面准备助手
`--prepare-installer-runtime --prepare-installer-weixin --prepare-installer-bundled-plugins`
同步升级全部自研内置插件（`openclaw-weixin`、`microclaw-todos`），
并更新已有 `openclaw.json` 的 `plugins.load.paths`（不覆盖用户禁用策略或自定义插件路径），
再运行目标版本 `doctor --fix --non-interactive`，以及受控 Gateway 和 Agent 历史读取校验。
新安装和同核心版本修复在无需迁移旧微信授权时不执行跨版本 Doctor。
2026-11-09 旧 npm 流程的“跳过 Doctor”说明不能用于当前 ASAR 跨版本流程。
实现依据：`WindowsSetup._prepare_desktop_runtime`、`_validate_bundled_upgrade` 和
`_validate_bundled_migration`。

> **关键约束（自研插件必须先于 Doctor 升级）**：OpenClaw 2026.11.13 起，独立运行的
> `doctor --non-interactive` 只要遇到已加载插件注册失败，就会以非零退出码失败
> （`Doctor finished with plugin load errors.`）。因为 `microclaw-todos` 绑定严格宿主版本且存放在
> `~/.openclaw/bundled-plugins/microclaw-todos-<sha256>` 并由 `plugins.load.paths` 引用，
> 不能等桌面首次启动再更新；否则 Doctor 会加载旧版插件并触发整次升级回滚。
> 后续新增任何强绑定 OpenClaw 版本的自研插件，也必须同步接入安装器准备回执、`BundledUpgrade`
> 事务回滚和升级前配置路径更新。

用旧安装产物在隔离环境建立真实数据库、消息、工作区、附件、已启用的基线自研插件
（`microclaw-todos` 等）及插件状态和权限策略，然后：

1. 正常覆盖升级：恢复归档校验 → 新运行时与全部自研内置插件就绪 → `plugins.load.paths` 同步 → Doctor → Gateway 就绪 → 所有 Agent 历史读取 → 内置插件完整性复核 → 提交。
2. 验证既有内容、账号身份、自研插件目标版本与加载路径、用户禁用策略和缓存保留，并能新建会话/写入。
3. 重启及同版重装，验证幂等；未来升级快照接口也须在目标核心上执行。
4. 注入迁移失败和发布中断，验证恢复旧程序、旧版自研内置插件（含移除新 `microclaw-todos-<sha256>` 并恢复旧 `plugins.load.paths`）与旧数据；WAL/SHM 不能污染恢复后的数据库。
5. 验证损坏备份、活跃数据库所有者、未知源码和降级都会拒绝继续，证据保留。

目录隔离不等于系统隔离。完整图形安装涉及 HKCU、快捷方式、Defender，必须在独立 VM/测试账号验证。
本机可验证冻结安装器的数据/桌面路径，但不得称为完整系统安装验收。
隔离覆盖升级夹具不得只用 `"plugins": {"allow": []}` 跳过自研插件加载；基线包中存在的
`microclaw-todos` 须在 `seed` 阶段真实部署并启用，确保 Doctor 与回滚验证覆盖实际插件升级路径。

可复用入口是 `scripts/verify_bundled_runtime_upgrade.py` 和
`scripts/verify_bundled_history.cjs`。用项目 `.venv/Scripts/python.exe` 执行，
读取冻结载荷需要其中的 PyInstaller。先编译桌面 TypeScript，再按顺序运行：

```powershell
$upgradeRoot = 'build/openclaw-2026.11.13-upgrade'
$fixtureRoot = "$upgradeRoot/migration"
.\.venv\Scripts\python.exe scripts/verify_bundled_runtime_upgrade.py --phase seed --fixture-root $fixtureRoot --baseline-zip "$upgradeRoot/baseline/microclaw-portable.zip"
# 以下三次使用同一份目标 ZIP、清单及冻结安装器载荷。
$inputs = @('--fixture-root', $fixtureRoot, '--target-zip', "$upgradeRoot/build-source/dist/microclaw-portable.zip", '--target-manifest', "$upgradeRoot/build-source/dist/install-manifest.json", '--frozen-payload', "$upgradeRoot/build-source/dist/MicroClawInstaller")
.\.venv\Scripts\python.exe scripts/verify_bundled_runtime_upgrade.py @inputs --phase rollback
.\.venv\Scripts\python.exe scripts/verify_bundled_runtime_upgrade.py @inputs --phase upgrade
.\.venv\Scripts\python.exe scripts/verify_bundled_runtime_upgrade.py @inputs --phase repair
```

`seed` 拒绝覆盖既有夹具。`rollback` 在真实 Doctor 和历史准入完成后注入失败，
验证恢复旧核心及旧数据；`upgrade` 验证新版读写及重启；`repair` 验证同版重复安装。
每一步分别产生 JSON 结果和日志。测试目录必须位于本仓库 `build/` 下，使用合成凭据。

Windows Gateway 子进程必须复用 `getGatewayProcessStdio()` 的 overlapped stdin，
并等待 `/readyz`。同步匿名管道会阻塞继承 stdin 的后台子进程；单纯延长启动超时不能修复。
真实进程应清除 `VITEST`/`NODE_ENV=test`；隔离 HOME 时，显式传入构建配置的 npm registry，
不能依赖用户目录中的 `.npmrc`。并行重建资源时的耗时不作为正式性能结论。

若开发目录的原生资源正在被运行中的实例占用，保留该实例，在隔离源码副本中构建。
复制依赖后验证 `npm ls --depth=0`，并使 workspace 依赖指向该副本，避免安装器混入其他目录的包。

## 6. 交付与结果

交付记录必须包含产品/核心/Node/各插件版本、官方包摘要、兼容性矩阵、测试结果、
ASAR/ZIP/EXE 摘要及未验证项目。明确区分代码适配、实际产物、隔离迁移、完整系统安装和线上发布。
只有已执行的检查可以标记通过；历史记录、单元通过或 HTTP 200 不能代替实际版本和数据校验。
未经验证的插件不得宣称可用。签名和发布按实际结果记录，线上推送独立于本地升级开发。
