# FirefoxHelm v1.2.0

**Firefox MV3 + Zen 原生特权双引擎浏览器桥**（内嵌 **Zen 原生桥 `v1.3.0`**）——让 AI 在你日常使用的原版 Firefox 或 Zen 浏览器中后台静默操作网页，零 `navigator.webdriver`、零调试横幅、毫秒级交互与极省 Token 快照。

- **`v1.2.0` / Zen 原生桥 `v1.3.0` 重点升级**：
  - **Zen 紧凑快照与深度穿透**：对齐 ChromeHelm 紧凑引用格式（`@1 a 名称`）与祖先文本消重，支持 Gecko 闭合 Shadow DOM（`openOrClosedShadowRoot`）、`<slot>` 展开与 Cloudflare/Turnstile 验证码屏蔽，后台标签不再退化为全页扫描；13 站同机复测中共同 9 站总 Token 从 `10,983` 降至 **`5,255`**（首屏中位 `250`）。
  - **毫秒级交互提速**：去除同步 DOM 写值/滚动后的无意义双帧 `rAF` 死等，实测 `fill` 从 `171.0 ms` 降至 **`2.6 ms`**（快 65×）、`scroll` 从 `83.1 ms` 降至 **`1.3 ms`**（快 64×）、单站全流程中位仅 **`764 ms`**。
  - **隐式 `noopener` 外链弹窗静默隔离**：通过 `BrowserDOMWindow` 原生 `openWindowInfo.parent` 精确识别普通 `<a target="_blank">` 外链弹窗，直接归入 `🤖 Agent` 空间不进用户主空间，且严格区分用户 `relatedToCurrent` 手开标签绝不误收。
  - **Zen 独占零横幅原生 `uploadFiles()`**：两阶段绑定目标文件控件与文档身份，经 Gecko Fission IPC 原生注入文件，不弹出任何调试横幅；发生跨站导航或同源 iframe 替换立即中止。
  - **按 `clientId` 精准回收与单向接管锁**：双引擎均支持按任务隔离回收临时标签/子标签与空工作区、按工作区粒度的 `keepWorkspace()` / `autoClose: false`，严禁通过 RPC 解锁用户接管；`runner.mjs` 新增 `-e` / `--eval` 并修复大管道输出截断。

### 真实同机对比（Apple Silicon macOS · 13 站同口径复测）

| 指标 | 旧 Zen `1.2.1` | **FirefoxHelm `v1.2.0`（Zen `1.3.0`）** | ChromeHelm `v1.2.1` |
| --- | ---: | ---: | ---: |
| 共同 9 站全流程总 Token | 10,983 | **5,255**（-52.2%） | 3,973 |
| 首屏快照 Token（中位） | 449 | **250** | 215 |
| 首屏快照耗时（中位） | 18.6 ms | **11.3 ms** | 20.8 ms |
| 填表 `fill` 耗时（中位） | 171.0 ms | **2.6 ms** | 4.4 ms |
| 滚屏 `scroll` 耗时（中位） | 83.1 ms | **1.3 ms** | 3.2 ms |
| 单站全流程耗时（中位） | 2,212.3 ms | **764.0 ms** | 2,051.2 ms |
| 日常调试横幅 | 0 | **0（含 `uploadFiles`）** | 默认 0（截图/上传瞬时闪现） |

![FirefoxHelm v1.2.0 (Zen 1.3.0) 13 站同机全流程实测](assets/benchmark-13sites-zh.png)

[English](README.md) · [Skill](skill/SKILL.md) · [隐私政策](PRIVACY.md) · [MIT](LICENSE)

在已登录的 Firefox 128+ 中操作普通 HTTP(S) 页面。架构为 MV3 事件页、Node.js 18+ 本地 Native Messaging 宿主和 `firefox-browser` Skill。不依赖外部 npm 包，不修改浏览器二进制，不开启远程调试端口，不建立 WebDriver 会话，不改写 `navigator.webdriver`，不申请调试器权限。

## 安装本地宿主

进入仓库，按平台选一条命令，无需 `npm install`。

| 平台 | 命令 | 当前用户注册位置 |
| --- | --- | --- |
| Windows | `node install_win.mjs` | `HKCU\Software\Mozilla\NativeMessagingHosts\com.bohan.firefox_agent_bridge` |
| macOS | `node install_mac.mjs` | `~/Library/Application Support/Mozilla/NativeMessagingHosts/` |
| Linux | `node install_linux.mjs` | `~/.mozilla/native-messaging-hosts/` |
| Linux 的 LibreWolf | `node install_linux.mjs --librewolf` | `~/.librewolf/native-messaging-hosts/` |

宿主与扩展副本安装到 `~/.firefox-agent-bridge/{app,extension}`，用 SHA-256 清单检查归属。Skill 同步到 `.agents`、`.codex`、`.claude`、`.gemini/antigravity` 和 `.pi/agent`。安装器不代替用户加载扩展。运行 `node tools/verify-installed.mjs` 检查注册、安装文件及临时隔离宿主；LibreWolf 追加 `--librewolf`。沙盒版浏览器可能无法访问这些宿主路径。

## Zen 双引擎（可选）

不加 `--zen` 仍是纯扩展安装。使用 Zen 时先关闭 Zen，在上表对应系统命令后加 `--zen`，例如 `node install_win.mjs --zen --zen-dir "D:\Program Files\Zen Browser"`。可选路径指向 Zen 安装目录或 `Zen.app`，不可与 `--librewolf` 混用。请以有目录写权限的当前用户执行。安装器部署宿主、扩展副本和五端 Skill，并安装 `zen-bridge/` 中 5 个特权 AutoConfig 文件，不改二进制或 `omni.ja`。遇到第三方 AutoConfig 或已修改文件会中止；接管旧 `zen-browser-patch` 时核对清单和 SHA-256，只有文件名的旧清单使用内置 v1.2.0 指纹。

重启 Zen 后，**仍需按下节在该 Zen 配置中加载并授权扩展**，否则没有保底通道。长期使用需签名 XPI。`node tools/verify-installed.mjs --zen` 校验两个引擎的安装文件和宿主，不代替浏览器实测。禁用扩展、退出 Zen 后，在对应卸载命令后加 `--zen` 一并清理；不加则保留补丁及 `~/.firefox-agent-bridge/zen-state.json`。校验与卸载均支持 `--zen-dir`。

- `FIREFOX_HELM_BACKEND=auto`（默认）先根据 `~/.zen-agent-bridge/bridge.json` 探测本地 `/health`（600 毫秒，默认 19222），再回落到 `~/.firefox-agent-bridge/bridge.json`（默认 19444）。禁止打印凭据。已部署 Zen 但掉桥时，成功回落会在 `await status()` 和 `await readBridgeInfo()` 返回 `fallbackFromZen: true`，每进程只提示一次。升级掉桥后重跑安装命令加 `--zen`，再重启 Zen。
- 批处理前可用 `setBackend('zen')`、`setBackend('extension')` 或同名环境变量值锁定引擎。强制 Zen 离线即报错。两浏览器同时运行时，指定 Firefox 应锁定 `extension`。不要跨引擎复用标签 ID、租约或页面引用；中途换桥请重新打开目标。
- `zen-native` 默认静默使用 `gZenWorkspaces` 的 `🤖 Agent` 临时空间，沿用默认 Cookie 容器，支持原生嵌套文件夹和可信鼠标、键盘合成事件。`fill`、`selectOption` 显式派发的 DOM 事件不可信。截图返回实际格式，无法编码 JPEG 时为 PNG。`extension` 将 `mode: 'workspace'` 映射为默认模式并附 `note`，`trusted: true` 一律报错。

## 加载扩展

1. **直接安装官方已签名包（推荐，重启与升级永久保留）**：从 GitHub Release 下载已由 Mozilla AMO 签名的 `firefox-helm-v1.2.0-signed.xpi`（扩展显示名 `FoxHelm`，固定 ID `firefox-helm@bohan.dev`），在 Firefox / Zen 中打开 `about:addons` → 右上角齿轮 → **「从文件安装附加组件」** 选择该文件安装。
2. **自行打包与签名**：运行 `node tools/build-xpi.mjs` 生成未签名的 `dist/firefox-helm-v1.2.0.xpi`；如需自行签名分发，可提交至 [Mozilla AMO 开发者中心](https://addons.mozilla.org/developers/) 选择自行分发（Self-distributed / Unlisted）。
3. **临时调试**：在 `about:debugging#/runtime/this-firefox` 选择「临时载入附加组件」，打开本地副本的 `extension/manifest.json` 或 XPI，重启后失效。开发版、Nightly、ESR、LibreWolf 也可按各自签名策略加载本地包。无需为测试修改安全设置。
4. 点击工具栏上的 **FoxHelm** 图标，如提示缺少权限，点击「授权网页访问（必需）」并确认，必要时刷新已有页面。检查宿主连接状态。每台主机只启用一个 Firefox/Zen 配置。

## 批处理示例

将 UTF-8 脚本通过管道交给 `node skill/scripts/runner.mjs`、传入脚本路径，或使用 `-e` / `--eval` 直接执行短脚本。Runner 会在本机直接运行 Node 代码，并非沙盒，只执行可信脚本。

```js
const { capabilities, defaultMode } = await status()
console.log(capabilities, defaultMode)
await enterWorkspace('Agent')
await openTab('https://example.com/', { active: false, waitLoad: true })
if ((await waitFor({ text: 'example domain', ignoreCase: true })).found) {
  console.log(await viewportSnapshot(), await readerArticle())
  console.log(await screenshot('example.jpg', { format: 'jpeg', quality: 82, fullPage: true, scale: 1 }))
}
```

- Firefox 139+ 检测到分组 API 后默认使用折叠的 `🤖 Agent` 组，跟踪有来源标签的子页。128–138 缺少该能力时请求独立非聚焦窗口，实际焦点由系统决定。显式请求组或文件夹会提示版本要求；旧版可能对新清单字段给出警告。
- 有 `documentId` 时（153+）按活跃文档投递，否则用 `frameId` 加 URL 校验。跳转后请刷新引用。支持开放及闭合的页面 Shadow DOM 和允许访问的子框架，不适用于浏览器受限页面或受保护验证组件。
- 快照包含勾选、选项、展开、只读等状态与非密码值。支持 `selectOption('#city', '上海')`、`fill`、`click`、`hover`、`press`、`type`、`scroll`。优先用 `waitFor('#receipt')`、`waitFor({url:'/done'})`、`waitFor({urlRegex:'/done$'})`，避免表达式受 CSP 限制。`readerArticle()` 可识别中文新闻和政务正文容器。
- 扩展引擎后台截图使用 `tabs.captureTab`，支持视口及整页，不挂调试器。默认 PNG，JPEG 质量 1–100（默认 82），缩放 0.1–2，缩放后上限 3200 万像素。传入 `null` 返回缓冲区。在纯扩展引擎下，`trusted: true` 和 `uploadFiles` 明确报错，不会静默降级；在 Zen 原生引擎下二者均原生零横幅支持。

## 安全与接管

扩展宿主仅监听 `127.0.0.1:19444`，端口冲突时自动改用空闲端口。请求上限 16 MiB，大响应自动分片，重组上限 64 MiB。禁止打印 `bridge.json` 中的凭据。Windows 管道 `bohan-firefox-agent-…`、状态目录和 Skill 与 ChromeHelm、ZenAgent 各自独立。

工作区租约为 120 秒，运行时自动续租，正常退出清理临时标签；`keepWorkspace()` 可保留。遇到验证或登录拦截立即停止。工具栏或 `setOwnership('user')` 可暂停写入、截图、表达式和自动清理。只有用户本人点击页面胶囊「交还 Agent」才可解锁，RPC 无法恢复控制权。

## 测试与无损卸载

`npm test` 覆盖协议、隔离安装、控制器、DOM 与打包。Windows 注册表由测试替身模拟，DOM 用独立 Chromium 模拟 Gecko 特权属性，不等同于 Firefox 实机验收。安装后运行 `node self-check.mjs`（访问 example.com）及 `node tools/bench-local.mjs --rounds=3 --json`（本地表单）。安装校验器调用 `tools/probe-native.mjs` 探测宿主。需要重绘图标时，先运行 `node tools/build-icons.mjs` 再打包。

先移除或停用扩展，再运行 `node uninstall_win.mjs`、`node uninstall_mac.mjs` 或 `node uninstall_linux.mjs`；LibreWolf 追加 `--librewolf`。保留已修改文件和个人配置。

## 社区与友链

- [LINUX DO](https://linux.do/)：欢迎在社区交流使用体验、反馈问题与提出改进建议。

## 开源协议

[MIT](LICENSE)

## 隐私

[隐私政策（简体中文 / English）](PRIVACY.md)
