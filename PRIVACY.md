# FirefoxHelm Privacy Policy / 隐私政策

## English

**Local data handling.** FirefoxHelm runs entirely on your device. The extension communicates with its local host via Firefox Native Messaging; the host accepts authenticated requests only on `127.0.0.1`. FirefoxHelm operates no cloud service, collects no telemetry or analytics, and does not upload web page content, cookies, or form data. Page content, screenshots, and input values needed for a requested operation travel only through the local bridge to the calling local client. The bridge does not export Firefox’s cookie store. Websites you choose to visit or submit to and any external services used by your chosen agent client are separate from FirefoxHelm. The popup opens GitHub only when you click a link.

**Snapshots.** Non-password values and selections may be included. Nonempty password inputs are marked without their values. Screenshots may include sensitive visible content. The extension provides no file upload or native input API.

**Optional Zen bridge.** `--zen` installs privileged AutoConfig scripts outside the XPI. They support native mouse and keyboard events and share the existing Zen profile's default cookie context. The separate local RPC credential is stored in `~/.zen-agent-bridge/bridge.json`; the local health endpoint reports browser metadata. `zen-state.json` stores only the deployment flag, directory, time and version. Add `--zen` to the uninstaller to remove the unchanged patch and deployment state.

**Firefox permissions and their purposes:**

| Manifest permission | Purpose |
| --- | --- |
| `tabs` | Find and manage tabs for browser tasks and identify the active tab for the popup. |
| `tabGroups` | Organize agent workspace tabs into Firefox tab groups. |
| `scripting` | Run local scripts for page interaction and show or restore the takeover capsule. |
| `activeTab` | Allow the toolbar action to work on the current tab following a user gesture. |
| `nativeMessaging` | Communicate with the separately installed local Native Host. |
| `storage` | Keep workspace state for the session and preserve the takeover lock across Firefox restarts. |
| `webNavigation` | Track frames and navigation to route page operations and validate the active capsule document. |
| `alarms` | Check workspace lease expiry periodically and maintain the local host connection. |
| `http://*/*`, `https://*/*` | Access ordinary HTTP(S) pages for user-directed browser work and the takeover capsule, including eligible embedded frames. |

**Human control.** The local client and the toolbar popup may pause automation and give control to you. Once you take over, only your real click on **交还 Agent** in the page’s bottom-right capsule resumes automation. The popup can reveal the capsule but cannot unlock it. FirefoxHelm does not solve or bypass CAPTCHAs or browser verification; complete those steps yourself before returning control.

**Uninstall.** Disable or remove the extension at `about:addons`, then run the [matching uninstall script](README.md#tests--clean-uninstallation). It removes the Native Messaging registration and unchanged installed files, preserving your Firefox profile, personal files, and modified files.

## 简体中文

**本地数据处理。** FirefoxHelm 完全在设备本地运行：扩展通过 Firefox Native Messaging 与本地宿主通信，宿主仅在 `127.0.0.1` 接收经身份校验的请求。FirefoxHelm 不运营云端服务器，不收集遥测或统计数据，不上传网页内容、Cookie 或表单数据。执行你发起的操作时，相关网页内容、截图和输入值仅经本地桥转给发起请求的本地客户端；本地桥不导出 Firefox 的 Cookie 存储。你主动访问或提交数据的网站，以及所选 Agent 客户端使用的外部服务，均独立于 FirefoxHelm。弹窗中的 GitHub 链接仅在你点击后打开。

**页面快照。** 可能包含非密码值及选项，非空密码框只作标记，不返回密码值。截图可能包含可见的敏感内容。本扩展不提供文件上传或原生输入接口。

**可选 Zen 桥。** `--zen` 安装独立于 XPI 的特权 AutoConfig 脚本，支持原生鼠标、键盘事件，沿用 Zen 当前配置的默认 Cookie 容器。本地 RPC 凭据单独保存在 `~/.zen-agent-bridge/bridge.json`，本地健康检查提供浏览器元数据。`zen-state.json` 只保存部署标记、目录、时间和版本。卸载时加 `--zen` 可清理未修改的补丁及部署状态。

**Firefox 权限及用途：**

| 权限 | 用途 |
| --- | --- |
| `tabs` | 为浏览器任务查找、管理标签页，并为弹窗识别当前标签页。 |
| `tabGroups` | 将 Agent 工作区的标签页归入 Firefox 标签组。 |
| `scripting` | 运行本地页面交互脚本，并显示或恢复接管胶囊。 |
| `activeTab` | 在用户主动点击工具栏按钮后，对当前标签页执行该操作。 |
| `nativeMessaging` | 与单独安装的本地宿主通信。 |
| `storage` | 在当前会话保存工作区状态，并在 Firefox 重启后保留人工接管锁。 |
| `webNavigation` | 跟踪框架与导航，将操作发往正确页面，并校验胶囊所在文档是否仍有效。 |
| `alarms` | 定期检查工作区租约是否到期，并保持本地宿主连接。 |
| `http://*/*`、`https://*/*` | 在普通 HTTP(S) 网页及符合条件的嵌入框架内，执行用户发起的浏览器任务并显示接管胶囊。 |

**人工接管。** 本地客户端和工具栏弹窗只能暂停自动操作、交由你接管。接管后，必须由你本人点击网页右下角胶囊里的「交还 Agent」，自动操作才会恢复。弹窗可以显示胶囊，但不能解锁。FirefoxHelm 不求解或绕过验证码及浏览器人机验证，请自行完成验证后再交还控制权。

**无损卸载。** 在 `about:addons` 禁用或移除此扩展，然后运行[对应系统的卸载脚本](README.zh-CN.md#测试与无损卸载)。脚本仅移除 Native Messaging 注册项和未修改的安装文件，保留 Firefox 用户资料、个人文件及已修改的文件。
