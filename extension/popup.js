const api = globalThis.browser ?? globalThis.chrome;
const elements = Object.fromEntries(Array.from(document.querySelectorAll("[id]"), (element) => [element.id, element]));
const { version, indicator, connection, ownership, workspaces, reconnect, takeover, feedback } = elements;
const command = elements["install-command"];
const copyCommand = elements["copy-command"];
const showPill = elements["show-pill"];
let status;
let busy = false;
const sites = { origins: ["http://*/*", "https://*/*"] };
const permissionNotice = elements["permission-notice"];
async function checkPermissions() {
  permissionNotice.hidden = await api.permissions.contains(sites).catch(() => false);
}
elements["grant-access"].addEventListener("click", async () => {
  try {
    const granted = await api.permissions.request(sites);
    await checkPermissions();
    notice(granted ? "网页访问已授权。如有需要，请刷新已打开的页面。" : "未授权，网页操作将不可用。");
  } catch { notice("无法请求授权，请在扩展管理页检查网站权限。"); }
});
void checkPermissions();

function render() {
  const connected = status?.connected === true;
  const paused = status?.ownership === "user";
  version.textContent = `v${status?.version ?? api.runtime.getManifest().version}`;
  indicator.dataset.state = connected ? "connected" : "disconnected";
  connection.textContent = connected ? "已连接" : "未连接";
  elements["host-help"].hidden = connected;
  workspaces.textContent = `当前工作区：${status?.activeWorkspaces ?? 0}`;
  workspaces.hidden = !status;
  ownership.textContent = !status ? "暂无法读取" : paused ? "👤 你正在接管中" : "🤖 Agent 运行中";
  elements["return-hint"].hidden = !paused;
  elements["takeover-controls"].hidden = status?.ownership !== "agent";
  elements["tab-hint"].hidden = !status || status.tabSupported;
  showPill.disabled = busy || !status?.tabSupported;
  reconnect.disabled = takeover.disabled = busy;
}

function notice(text) {
  feedback.textContent = text;
  feedback.hidden = !text;
}

const send = (action) => api.runtime.sendMessage({ channel: "firefox-agent-popup", action });

async function request(action) {
  if (busy) return;
  busy = true;
  showPill.disabled = reconnect.disabled = takeover.disabled = true;
  notice("");
  try {
    const result = await send(action);
    if (!result) throw new Error();
    status = result;
    if (action === "showPill" && result.tabSupported) window.close();
  } catch {
    notice(action === "showPill" ? "此页面无法显示胶囊。请切换到普通网页后重试。" : "操作未确认，请重新检测。");
  } finally {
    busy = false;
    render();
  }
}

version.textContent = `v${api.runtime.getManifest().version}`;
copyCommand.disabled = true;
void api.runtime.getPlatformInfo().then(({ os }) => {
  const installer = { mac: "install_mac.mjs", win: "install_win.mjs", linux: "install_linux.mjs" }[os];
  command.textContent = installer ? `node ${installer}` : "请查看 GitHub 安装说明";
  copyCommand.disabled = !installer;
}).catch(() => { command.textContent = "请查看 GitHub 安装说明"; });
copyCommand.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    notice("已复制安装命令。");
  } catch { notice("未能复制，请选中命令后手动复制。"); }
});
for (const [button, action] of [[reconnect, "reconnect"], [takeover, "takeover"], [showPill, "showPill"]]) {
  button.addEventListener("click", () => void request(action));
}
void request("status");
setInterval(() => {
  if (busy) return;
  const previous = status;
  void send("status").then((result) => {
    if (!result || busy || previous !== status) return;
    status = result;
    render();
  }).catch(() => {});
}, 1500);
