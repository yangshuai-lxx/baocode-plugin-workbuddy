# BaoCode WorkBuddy 插件

将 **WorkBuddy 桌面端** 或腾讯官方独立 **CodeBuddy CLI** 接入 **BaoCode**，支持 **Windows、macOS、Linux** 三平台，通过原生双向 `stream-json` 协议提供完整实时流式对话、多账号隔离与调度、积分查询、每日自动签到以及自定义模型（BYOK）。

## 核心特性

- **三平台开箱即用**：支持 Windows（含 WorkBuddy 5.13+ 多版本 `versions/` 目录与注册表识别）、macOS 和 Linux，自动发现运行环境、Node.js 与离线模型目录。
- **双运行环境支持**：可接入已安装的 WorkBuddy 桌面端内置 CLI，也可在插件面板一键安装免 Node.js 的官方独立 CodeBuddy CLI（同样兼容 npm 版）。
- **多账号隔离与调度**：浏览器登录账号使用独立私有环境，不读取、不登出桌面端或终端登录；官方 API Key 存入系统钥匙串；内置 4 种调度策略，同一会话与并发会话互不干扰。
- **模型倍率与限时免费**。常规模型显示倍率或「限时免费」，可手动选择的付费线路集中在列表末尾的「直接消耗积分」分组。自定义模型保留原名。
- **积分查询与每日自动签到**。插件支持查看剩余积分和积分包明细，默认按北京时间每日自动签到，并在 BaoCode 启动时检查当天是否漏签。
- **自定义模型（BYOK）优先**：支持在插件面板直接添加、编辑、删除 `models.json` 中的自定义模型；模型选择器设为「默认」且未填写 `defaultModel` 时，优先选用首个启用的自定义模型。
- **按模型上下文窗口与自动压缩联动**：经 `--help` 探测确认当前 CLI 支持 `--context-window` 且模型元数据（实时 / 离线 / BYOK `models.json`）提供了多档 `contextWindow.supportedLengths` 时，模型选择器会开放上下文档位；切换后不打断当前回合，并在下一轮启动时透传 `--context-window <tokens>`（CLI 同时支持 `--autocompact` 时附加 `--autocompact auto` 跟随窗口）；选回「默认」即重置为 CLI 默认行为。旧版桌面端或 CLI 不支持时自动隐藏档位并正常聊天。
- **三态智能网络代理**：默认仅对 WorkBuddy 官方国内域名直连，其余请求（如海外 BYOK 模型与命令行工具）继续跟随 BaoCode 代理。
- **MCP 隔离与原生协议能力**：默认开启 `--strict-mcp-config`，屏蔽桌面端自带插件 MCP（如微信支付/表格等）以降低内存占用与冷启动耗时；完整支持思考过程、工具调用、消息排队与取消、权限审批（`can_use_tool`）、交互提问（`AskUserQuestion`）、思考档位、MCP 桥接（`--mcp-config`）、上下文用量与文件/对话回退。
- **跨插件无缝接力**：持久化同步标记，在同一 BaoCode 会话内可与 WorkBuddy 和其他插件随时切换并保留完整上下文。

## 安装方法

### 方式一（推荐）：插件面板直接安装

1. 打开 BaoCode，点击侧边栏顶部 **插件**。
2. 选择 **从 GitHub 安装**。
3. 填入以下任一地址：
   - 完整地址：`https://github.com/yangshuai-lxx/baocode-plugin-workbuddy`
   - 简写地址：`github:yangshuai-lxx/baocode-plugin-workbuddy`
4. 在授权确认弹窗中点击确认，等待安装完成。

### 方式二：对话内一键安装

直接在 BaoCode 对话框中发送仓库地址 `https://github.com/yangshuai-lxx/baocode-plugin-workbuddy`（或简写 `github:yangshuai-lxx/baocode-plugin-workbuddy`），让助手帮你安装，并在弹出的确认弹窗中点击同意。

### 方式三：本地目录安装

从 GitHub 仓库下载源码或解压发行压缩包到本地文件夹后，打开 BaoCode 侧边栏顶部 **插件** → 选择本地文件夹安装，指向包含 `package.json` 的目录即可。

## 3 步快速上手

### 第 1 步：准备运行环境

- **已安装 WorkBuddy 桌面端**：保持默认 **运行模式**「自动（桌面端优先）」，插件会自动识别桌面端及其内置 CLI。
- **未安装桌面端**：打开 **插件 → WorkBuddy**，将 **运行模式** 切换为「仅独立 CodeBuddy CLI」，在「本地运行环境」卡片中点击 **安装 CodeBuddy CLI** 并确认，即可安装免 Node.js 的官方独立 CLI（支持 Windows x64、macOS x64/arm64、Linux x64/arm64）；如已通过 npm 安装（`npm install -g @tencent-ai/codebuddy-code`），留空 **独立 CodeBuddy CLI 路径** 即可自动识别。

### 第 2 步：登录或配置模型（三选一）

在 **插件 → WorkBuddy** 的「模型与账号」或「自定义模型」卡片中任选一种方式：

1. **浏览器登录**：完成网页授权后添加浏览器账号。浏览器登录保存在插件私有目录中，与 WorkBuddy 桌面端和终端登录完全隔离、互不影响。
2. **添加 API Key**：填写官方 API Key，密钥会保存在系统钥匙串中，不会明文写入账号索引文件。
3. **自定义模型**：点击 **添加模型** 配置兼容接口，无需登录 WorkBuddy 云端账号也能直接使用。

### 第 3 步：切换开始对话

打开会话窗口，在模型选择器左侧栏选择 **WorkBuddy**，即可开始对话。同一会话内可与其他插件无缝切换并保留上下文。

## 功能说明

### 运行模式与跨平台自动识别

在 **插件 → WorkBuddy** 的 **运行模式**（`runtimeMode`）中可选：

- `auto` — **自动（桌面端优先）**：优先使用 WorkBuddy 桌面端，未检测到时自动查找独立 CodeBuddy CLI。
- `desktop` — **仅 WorkBuddy 桌面端**：默认使用桌面端内置 CLI 与 `~/.workbuddy`。
- `cli` — **仅独立 CodeBuddy CLI**，默认使用 `~/.codebuddy`。**独立 CLI 站点**（`cliEdition`）默认选国内版（`domestic` / `codebuddy.cn`），可切换到国际版（`international` / `codebuddy.ai`）。两站和 WorkBuddy 桌面端各用独立的账号列表，切换站点不影响桌面端。

升级后，若旧 CLI 账号显示已退出，请先选对站点，再用浏览器重新登录或在「添加 API Key」中重新输入原密钥。当前列表中未绑定站点的同一密钥会沿用原账号并激活。

**桌面端自动识别路径**（`appPath` 留空时）：

- **Windows**：
  1. 查询卸载注册表（`HKCU`、`HKLM` 与 `HKLM\SOFTWARE\WOW6432Node` 中的 `InstallLocation`、`DisplayIcon`、`UninstallString`、`QuietUninstallString` 和 `DisplayVersion`），自动展开 `REG_EXPAND_SZ` 变量，遇到非 ASCII 中文路径时通过 UTF-8 PowerShell 兜底查询。
  2. 回退到常见默认目录：`%LOCALAPPDATA%\Programs\WorkBuddy`、`%PROGRAMFILES%\WorkBuddy`、`%PROGRAMFILES(X86)%\WorkBuddy`。
  3. 兼容 **WorkBuddy 5.13+ 多版本目录**：优先读取 `<appDir>\activation.record`，再尝试 `<appDir>\versions\<ver>\resources\app.asar.unpacked\cli\bin\codebuddy` 中最新可用版本；旧版目录 `<appDir>\resources\app.asar.unpacked\cli\bin\codebuddy` 同样支持。
- **macOS**：检查 `/Applications/WorkBuddy.app` 与 `~/Applications/WorkBuddy.app`，定位 `Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`。
- **Linux**：检查 `/opt/apps/workbuddy`、`/opt/WorkBuddy`、`/usr/lib/workbuddy` 和 `~/.local/share/workbuddy`，同时支持多版本 `versions/<ver>/resources/...` 与直装目录结构。

手动填写 **WorkBuddy 应用路径**（`appPath`）时，可填入安装目录（如 `C:\Program Files\WorkBuddy` 或 `/opt/apps/workbuddy`）、版本子目录（如 `C:\Program Files\WorkBuddy\versions\5.13.2`）、macOS `.app`（如 `/Applications/WorkBuddy.app`）、主程序可执行文件、`cli` 目录或 `bin/codebuddy`。

**Node.js 自动发现**（`nodePath` 留空时）：

- **桌面端模式**：依次查找 `<configDir>/binaries/node/` 下自带的 Node.js（支持 Windows `versions/current`、`versions/<ver>/node.exe` 及 macOS/Linux `platforms/<platform>-<arch>/versions/<ver>/bin/node`）与系统 `PATH` 中的 `node`（含 Windows `.cmd`/`.bat` 包装脚本）。
- **独立 CLI 模式**：官方原生安装版无需 Node.js；若为 JavaScript 入口，则优先使用 `nodePath`，否则查找系统 `PATH` 中的 `node`。

**离线模型目录**：插件可读取当前模型目录中的 `product-snapshots/*.json`、`cache/acc-product-config-v3.json` 及当前 CLI 的 `product.json`；插件自身账号信息仍严格隔离，不复用桌面端或终端登录凭证。

### 多账号管理与调度策略

在原生账号列表中可执行激活、启用/停用、重命名、排序和删除操作，并选择调度策略：

| 策略名（中文 UI） | 说明 |
| --- | --- |
| **手动指定**（Manual） | 使用当前选中的账号。 |
| **顺序使用**（Fill first） | 按列表顺序优先使用第一个有可用额度的账号（即优先填满）。 |
| **轮询分配**（Round robin） | 为每个新会话轮流分配可用账号；刷新模型列表不会消耗轮询次数。 |
| **剩余额度最多**（Most remaining） | 优先选择已知剩余积分最多的账号。 |

- **并发会话独立**：每个会话绑定自己的账号，切换当前选中账号仅影响新建会话。
- **会话安全保护**：正在被会话使用的账号无法删除；如果某会话绑定的账号被删除、停用或属于另一运行模式，该会话不会静默切换到其他账号继续执行，旧版远程会话 ID 也不会跨私有环境复用。
- **退出浏览器账号**：在「模型与账号」卡片点击 **退出登录**，仅从插件移除当前浏览器账号，不影响桌面端或终端登录。

### 限时免费与直接消耗积分

- 「限时免费」表示当前账号的本地官方数据中有生效的活动。它不代表个人还有免费额度。额度用完或活动结束后，新请求可能消耗积分，以官方结算为准。
- 即使还有限免额度，使用「直接消耗积分」分组里的模型也会扣积分。倍率表示相对价格，每次请求的实际消耗取决于用量。插件不会主动切换到这个分组。
- 活动信息缺失、过期或无法匹配当前账号时，插件只显示已有倍率。可在「模型与账号」里点击「刷新模型」重新读取数据。
- 在插件面板底部的「本地运行环境」卡片里点击「本次更新」，可展开查看新增功能和问题修复。再次点击即可收起。

### 积分查询与每日自动签到

- 仅**浏览器登录**的账号支持积分查询与签到；官方 API Key 与自定义模型不提供用户积分会话。
- 在「积分」卡片点击 **刷新全部积分** 可更新全部已启用浏览器账号的余额；点击 **积分包与模型倍率** / **积分包明细** / **模型倍率**（展开后为 **收起明细**）可查看各积分包和模型消耗倍率。
- 在「每日签到」卡片中可对单个账号点击 **签到**，或在多个账号待签时点击 **全部签到**。卡片徽章显示当前为 **自动** 或 **手动** 模式。
- **自动签到规则**：**每日自动签到**（`autoCheckin`）默认开启，按**北京时间**每日为当前运行环境中已启用的浏览器账号检查并执行签到，BaoCode 启动时自动检查当天是否漏签（系统休眠唤醒后也会检查），已确认签到的账号不会重复请求；遇到临时失败时会按有限间隔（1 / 5 / 30 分钟）重试，并自动与手动点击共享进行中的请求；签到成功后自动刷新积分。
- **重要限制**：BaoCode 关闭期间无法代签，也不支持补签往日。关闭 `autoCheckin` 后仅保留手动签到。

### 自定义模型（BYOK）

在「自定义模型」卡片点击 **添加模型**，或在已有条目上点击 **编辑** / **删除** 即可管理模型（新版 BaoCode 显示完整表单；仅支持单字段输入的旧版宿主会分步引导填写同样字段）。

- 表单支持配置：**模型 ID**、**接口地址**（HTTPS 或本机 HTTP）、**API 密钥**、**展示名称**、**供应商**、**上下文上限或档位**（如 `128K, 256K, 1M`）、**最大输出 token**、**工具调用**、**图片输入**、**深度思考**、**思考档位**（`minimal` / `low` / `medium` / `high` / `xhigh` / `max`）与 **默认思考档位**。
- 所有改动写入当前模型目录的 `models.json`（默认桌面端为 `~/.workbuddy`，独立 CLI 为 `~/.codebuddy`）；共用该目录的桌面端或终端也会看到相同的模型改动。
- 已启用的模型以 `custom-local:<id>` 作为 ID 显示。当模型选择器设为「默认」且 **默认模型 ID**（`defaultModel`）留空时，插件会自动优先选用首个启用的自定义模型。
- 无需登录 WorkBuddy 云端账号，也可直接使用自定义模型。

> [!WARNING]
> **密钥存储安全提示**：与存于系统钥匙串的官方 API Key 账号不同，按底层 CLI 要求，自定义模型的 API Key 会**明文**保存在本机 `models.json` 及各账号的私有副本中。请妥善保护相关本地文件权限，切勿提交到代码仓库或分享给他人。插件不会将已保存的密钥回填到编辑表单，也不会输出到状态面板。

### 网络代理模式（`proxyMode`）

聊天、插件发起的登录、模型刷新与积分签到共用同一 `proxyMode` 配置规则（状态面板「本地运行环境」卡片中展示的是已配置规则，而非实时探测结果）：

| 模式 | UI 文案 | 官方国内服务 | 其他服务 |
| --- | --- | --- | --- |
| `bypass-workbuddy`（默认推荐） | **智能分流（推荐）** | 将 `workbuddy.cn`、`codebuddy.cn`、`copilot.tencent.com`、`tencentbuddy.com`、`galileotelemetry.tencent.com` 加入 `NO_PROXY` / `no_proxy`（国内积分与签到直连，保留本机与已有 `NO_PROXY` 例外） | 跟随 BaoCode 代理（无 BaoCode 代理时跟随环境代理；均未配置时不额外添加代理），保留本机与已有 `NO_PROXY` 例外 |
| `follow` | **跟随 BaoCode** | 跟随 BaoCode 代理或环境代理，保留本机（`localhost`、`127.0.0.1`、`::1`）与已有 `NO_PROXY` 例外 | 同上 |
| `system` | **不使用 BaoCode 代理** | 清除 BaoCode 及常见代理环境变量（积分与签到直连；不承诺自动使用系统代理） | 清除 BaoCode 及常见代理环境变量，由运行环境 / CLI 自行处理（不承诺自动使用系统代理） |

- **兼容旧配置**：仍兼容旧版 `bypassProxy` 字段（`bypassProxy: false` 映射为 `follow`，`bypassProxy: true` 映射为 `system`）。
- **状态面板地址脱敏**：展示代理地址时仅输出脱敏后的协议与主机端口（不含用户名/密码）；`system` 模式不展示宿主代理地址。
- **打开桌面端**：在卡片点击 **打开 WorkBuddy** 启动桌面端时，始终会清除 BaoCode 的代理环境变量。

### 协议与账号安全

- **MCP 隔离**：**仅暴露 BaoCode 的 MCP 服务**（`strictMcpConfig`）默认开启并透传 `--strict-mcp-config`，避免桌面端自带插件 MCP（如微信支付/表格等）在会话中拉起额外进程；如需使用桌面端自带 MCP 可关闭该项。
- **私有账号环境与凭证过滤**：CLI 子进程使用独立的私有 home、设置与认证路径（项目工作目录不变）；会过滤继承的 API Key、登录 Token 等环境变量及宿主 `NODE_OPTIONS`；桌面端身份环境变量仅传给桌面端内置 CLI，不会泄露给独立 CLI；项目配置和 `extraArgs` 不能覆盖受管账号、设置来源或会话恢复标识。
- **最小权限积分查询**：查积分与签到仅使用现有 access token，绝不使用 refresh token；登录过期时需重新登录。
- **在线探测节流**：按账号共享 CLI 实时探测结果并缓存 60 秒；探测失败时保留本地模型目录，刷新操作绝不读取共享登录文件。
- **干净退出与静默运行**：退出时统一清理所有活跃会话、探测任务和子进程；Windows 下拉起 CLI 子进程始终使用 `windowsHide: true`，不弹黑色控制台窗口。

## 完整配置项说明

以下为 `package.json` 中 `configSchema` 的全部 11 个配置项，均可在 **插件 → WorkBuddy** 中直接调整：

| 中文名称 | 键名 | 类型 | 默认值 | 用途说明 |
| --- | --- | --- | --- | --- |
| 每日自动签到 | `autoCheckin` | `boolean` | `true` | 每天按北京时间为当前运行环境中已启用的浏览器账号签到；启动时检查当天是否漏签，关闭后仅手动签到。 |
| 默认模型 ID | `defaultModel` | `string` | 留空（自动） | 模型选择器设为「默认」时使用的模型 ID（如 `custom-local:deepseek-v4.1-flash`）；留空优先选首个启用的自定义模型，其次使用 CLI 当前模型。 |
| 运行模式 | `runtimeMode` | `enum` | `auto` | 可选 `auto`（自动（桌面端优先））、`desktop`（仅 WorkBuddy 桌面端）、`cli`（仅独立 CodeBuddy CLI）。 |
| 独立 CLI 站点 | `cliEdition` | `enum` | `domestic` | 可选 `domestic`（国内版 `codebuddy.cn`，默认）或 `international`（国际版 `codebuddy.ai`）；仅作用于独立 CodeBuddy CLI，不影响桌面端。 |
| 独立 CodeBuddy CLI 路径 | `cliPath` | `string` | 留空（自动检测） | 手动指定独立 CodeBuddy CLI 命令或 JavaScript 入口路径；留空自动查找原生版或 npm 版。 |
| WorkBuddy 应用路径 | `appPath` | `string` | 留空（自动检测） | 指定桌面端安装目录（如 `C:\Program Files\WorkBuddy`）、`versions/<ver>`、macOS `.app`、可执行文件、`cli` 目录或 `bin/codebuddy`。 |
| 数据目录 | `configDir` | `string` | `~/.workbuddy` 或 `~/.codebuddy` | `models.json`、离线模型元数据与内置运行时的来源目录（绝不是插件保存私有账号的目录）。 |
| Node.js 路径 | `nodePath` | `string` | 留空（自动检测） | 手动指定 Node.js 可执行文件；桌面端优先用自带 Node 再用系统 Node，独立 CLI 的 JS 入口默认使用系统 Node。 |
| 网络代理模式 | `proxyMode` | `enum` | `bypass-workbuddy` | 可选 `bypass-workbuddy`（智能分流（推荐））、`follow`（跟随 BaoCode）或 `system`（不使用 BaoCode 代理）。 |
| 仅暴露 BaoCode 的 MCP 服务 | `strictMcpConfig` | `boolean` | `true` | 开启时透传 `--strict-mcp-config`，屏蔽桌面端自带插件 MCP，仅暴露 BaoCode 提供的 MCP 服务。 |
| 额外 CLI 参数 | `extraArgs` | `string` | 留空 | 在 BaoCode 会话中传给 CLI 的额外参数，禁止覆盖受管账号、设置来源或会话恢复参数。 |

## 常见问题排查（FAQ）

**1. 提示「未在当前设备发现可用的运行环境」怎么办？**
- 已装桌面端但未识别：先启动一次 WorkBuddy 桌面端，或在 **WorkBuddy 应用路径**（`appPath`）手动填入安装目录（如 `C:\Program Files\WorkBuddy`、`/Applications/WorkBuddy.app` 或 `/opt/apps/workbuddy`）。
- 没装桌面端：将 **运行模式** 改为「仅独立 CodeBuddy CLI」，在卡片中点击 **安装 CodeBuddy CLI** 一键安装官方原生版，或自行执行 `npm install -g @tencent-ai/codebuddy-code` 后点击刷新。

**2. 提示「未找到当前运行模式所需的 Node.js」怎么办？**
- 桌面端模式：请先启动一次 WorkBuddy 桌面端以生成自带 Node 运行时，或在 **Node.js 路径**（`nodePath`）填写系统 Node.js 可执行文件路径。
- 独立 CLI 模式：改用插件面板一键安装的官方原生独立版（免 Node.js），或安装系统 Node.js 并在 `nodePath` 中指定路径。

**3. 登录、对话或积分查询超时怎么办？**
- 确认 **网络代理模式**（`proxyMode`）保持默认的 `bypass-workbuddy`（国内域名直连）。
- 如果你的本地代理规则与 WorkBuddy 冲突，可切换为 `system`（不使用 BaoCode 代理，积分与签到直连，其余由 WorkBuddy 自行处理）后重试；如果使用海外自定义模型且需要走代理，请保持 `bypass-workbuddy` 或 `follow`。

**4. 登录失效，或切换运行模式后看不到原来的账号？**
- 浏览器账号与运行环境绑定：桌面端模式与独立 CLI 模式各自独立维护账号列表，切回原运行模式即可看到对应账号。
- 若积分查询或对话提示 **请重新登录**，说明该账号 access token 已过期，在「模型与账号」卡片重新点击 **浏览器登录** 即可（插件不会使用 refresh token 静默续期）。

**5. 添加了自定义模型，但列表或默认对话里没有生效？**
- 检查 **数据目录**（`configDir`）是否指向实际存放 `models.json` 的目录（桌面端默认 `~/.workbuddy`，独立 CLI 默认 `~/.codebuddy`），并点击 **刷新模型**。
- 确认 `models.json` 中的条目未设置 `"disabled": true`、格式合法且无重复模型 ID；同时确保模型选择器为「默认」且 **默认模型 ID** 留空（或已明确填成 `custom-local:<你的ID>`）。

**6. 积分没有自动签到？**
- 仅已启用的**浏览器登录**账号支持自动签到（API Key 与自定义模型不支持）。
- 确认 **每日自动签到**（`autoCheckin`）已开启；BaoCode 关闭期间不会代签，也不支持补签往日。重启 BaoCode 后会自动检查当天是否漏签。

## 官方参考文档

- [CodeBuddy 原生与 npm 安装文档](https://www.codebuddy.cn/docs/cli/installation)
- [WorkBuddy 概览](https://www.workbuddy.cn/docs/workbuddy/Overview)
- [CodeBuddy CLI](https://copilot.tencent.com/cli)
- [MCP 集成文档](https://copilot.tencent.com/docs/cli/mcp)
- [Hooks 指南](https://copilot.tencent.com/docs/cli/hooks)
- [Bash 沙箱文档](https://copilot.tencent.com/docs/cli/bash-sandboxing)

## 图标说明、开源协议与第三方致谢

### 图标说明

`icon.svg` 源自 WorkBuddy 官方图标，仅用于标识 WorkBuddy 插件，版权与商标归腾讯 / WorkBuddy 原权利方所有，不包含在本项目 MIT 协议授权范围内。

### 开源协议

本项目基于 [MIT License](../LICENSE) 开源。

### 第三方致谢

账号隔离、积分查询、每日签到、自定义模型与安装支持等能力参考并借鉴了 [baocode-plugin-codebuddy-code](https://github.com/hulisang/baocode-plugin-codebuddy-code)（MIT 许可证）：

```text
Copyright (c) 2026 Hu Lisang

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
