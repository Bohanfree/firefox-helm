# FirefoxHelm v1.2.0

**Firefox MV3 + Zen Native Dual-Engine Browser Bridge** (bundling **Zen Native Bridge `v1.3.0`**) — let AI agents drive your daily Firefox or Zen Browser silently in the background with zero `navigator.webdriver`, zero debugger banners, millisecond interactions, and ultra-lean snapshots.

- **What's new in `v1.2.0` / Zen Bridge `v1.3.0`**:
  - **Lean Zen Snapshots & Deep DOM**: Aligned compact snapshot format (`@1 a Name`) with ancestor-child text deduplication, Gecko closed Shadow DOM (`openOrClosedShadowRoot`), `<slot>` flattening, and Cloudflare/Turnstile challenge filtering; prevents collapsed background tabs from falling back to full-page scans (cutting 9-common-site tokens from `10,983` to **`5,255`**, median first screen `250`).
  - **Millisecond Interactions**: Eliminated redundant double-`rAF` stalls on synchronous DOM fills and instant scrolls — real-browser medians drop to **`2.6 ms` fill** (65× faster), **`1.3 ms` scroll** (64× faster), and **`764 ms` full-flow per site**.
  - **Implicit `noopener` `target="_blank"` Popup Isolation**: Uses native Gecko `openWindowInfo.parent` provenance to route plain `<a target="_blank">` popups silently into `🤖 Agent` without stealing user focus or misclaiming user `relatedToCurrent` tabs.
  - **Zero-Banner Native `uploadFiles()` on Zen**: Two-phase pinned target/document verification with Gecko Fission IPC file injection and zero debugger banner; aborts immediately on cross-origin navigation or same-origin iframe swap.
  - **Per-`clientId` Ephemeral Tab Reclamation & One-Way Lock**: Tracks and reclaims per-runner temporary tabs/popups and empty workspaces across both engines with per-workspace `keepWorkspace()` / `autoClose: false`; RPC can never unlock user takeover; `runner.mjs` adds `-e` / `--eval` with full multi-MB pipe draining.

### Real-Machine Benchmark (Apple Silicon macOS · 13-Site Suite)

| Metric | Zen `1.2.1` | **FirefoxHelm `v1.2.0` (Zen `1.3.0`)** | ChromeHelm `v1.2.1` |
| --- | ---: | ---: | ---: |
| 9 Common Sites · Full-Flow Tokens | 10,983 | **5,255** (-52.2%) | 3,973 |
| First-Screen Snapshot Tokens (median) | 449 | **250** | 215 |
| First-Screen Snapshot Latency (median) | 18.6 ms | **11.3 ms** | 20.8 ms |
| Form Fill Latency (median) | 171.0 ms | **2.6 ms** | 4.4 ms |
| Page Scroll Latency (median) | 83.1 ms | **1.3 ms** | 3.2 ms |
| Single-Site Full Flow (median) | 2,212.3 ms | **764.0 ms** | 2,051.2 ms |
| Debugger Banner | 0 | **0 (including `uploadFiles`)** | 0 default (transient on screenshot/upload) |

![FirefoxHelm v1.2.0 (Zen 1.3.0) 13-Site Benchmark](assets/benchmark-13sites-zh.png)

[简体中文](README.zh-CN.md) · [Skill](skill/SKILL.md) · [Privacy](PRIVACY.md) · [MIT](LICENSE)

Control ordinary HTTP(S) tabs in an existing Firefox 128+ profile using a Manifest V3 event page, a local Node.js 18+ Native Messaging host and the `firefox-browser` Skill. No external npm dependencies, binary patches, remote debugging port, WebDriver session or debugger permission. The bridge does not change `navigator.webdriver`.

## Install the host

From the checkout, run **one** command for your OS. No `npm install` is needed.

| Platform | Command | Per-user registration |
| --- | --- | --- |
| Windows | `node install_win.mjs` | `HKCU\Software\Mozilla\NativeMessagingHosts\com.bohan.firefox_agent_bridge` |
| macOS | `node install_mac.mjs` | `~/Library/Application Support/Mozilla/NativeMessagingHosts/` |
| Linux | `node install_linux.mjs` | `~/.mozilla/native-messaging-hosts/` |
| LibreWolf on Linux | `node install_linux.mjs --librewolf` | `~/.librewolf/native-messaging-hosts/` |

The installer copies `app` and `extension` into `~/.firefox-agent-bridge`, checks SHA-256 ownership and installs the Skill under `.agents`, `.codex`, `.claude`, `.gemini/antigravity` and `.pi/agent`. It does not enable a browser extension. Run `node tools/verify-installed.mjs` (add `--librewolf` where applicable) to check file contents, registration and a temporary isolated Native Host. Sandboxed distributions may not see host paths.

## Zen dual engine (optional)

Without `--zen` installation stays extension-only. For Zen, close Zen and append `--zen` to the Windows, macOS or Linux command above, e.g. `node install_win.mjs --zen --zen-dir "D:\Program Files\Zen Browser"`. The optional path is the Zen program directory or `Zen.app`. Do not combine with `--librewolf`. Run as the profile owner with write access. The installer stages the same extension, Native Host and five Skills, then installs five privileged AutoConfig files from `zen-bridge/`. It never edits executables or `omni.ja`. Foreign AutoConfig or changed files stop installation. Upgrade checks the old `zen-browser-patch` manifest and SHA-256 hashes (pinned v1.2.0 digests for legacy filename lists).

Restart Zen and **load and authorize the add-on below in that Zen profile** for fallback. Use a signed XPI for persistence. `node tools/verify-installed.mjs --zen` checks both deployments, not the live browser. Use `await status()` and `await readBridgeInfo()` for the selected engine. To remove both, disable the add-on, close Zen and append `--zen` to the matching uninstaller. Without that flag the patch and `~/.firefox-agent-bridge/zen-state.json` remain. The optional `--zen-dir` also works for verification and removal.

- `FIREFOX_HELM_BACKEND=auto` (default) probes `~/.zen-agent-bridge/bridge.json` and loopback `/health` (600 ms; normally 19222) before using `~/.firefox-agent-bridge/bridge.json` (normally 19444). Never print either credential file. If Zen was deployed but is offline, successful fallback reports `fallbackFromZen: true` and one recovery hint per process. After an update, rerun the installer with `--zen` and restart Zen.
- Use `setBackend('zen')` or `setBackend('extension')` before the batch, or set the environment variable accordingly. Forced Zen fails offline. If both browsers run, force `extension` for Firefox. Never reuse tab IDs, leases or refs across engines. Reopen the target if the engine changes mid-task.
- `zen-native` defaults to silent `gZenWorkspaces` (`🤖 Agent`, default cookie jar) and supports nested folders and trusted Gecko mouse/key synthesis. Explicit DOM `input`/`change` events from `fill` and `selectOption` are not trusted. Screenshots report the actual format (PNG if JPEG encoding isn't available). On `extension`, `mode: 'workspace'` maps to the default with a note; `trusted: true` always fails.

## Load the add-on

1. **Permanent installation with signed XPI (recommended):** download the Mozilla AMO-signed `firefox-helm-v1.2.0-signed.xpi` (display name `FoxHelm`, pinned ID `firefox-helm@bohan.dev`) from GitHub Releases. In Firefox / Zen, open `about:addons` → gear menu → **Install Add-on From File…**. Persists across restarts and browser upgrades.
2. **Build & self-sign from source:** run `node tools/build-xpi.mjs` to generate the unsigned `dist/firefox-helm-v1.2.0.xpi`, then submit it for Mozilla AMO [self-distribution (unlisted) signing](https://addons.mozilla.org/developers/) if distributing custom builds.
3. **Temporary development:** in `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and select the local `extension/manifest.json` or XPI. Temporary loading ends on restart. Developer Edition, Nightly, ESR and LibreWolf may also allow local XPI installation subject to their signing policies. Do not change security settings for this test.
4. Click the **FoxHelm** toolbar icon, click **授权网页访问（必需）** if requested and confirm HTTP(S) access. Reload existing pages if needed. Check the Native Host indicator. Use one enabled Firefox/Zen profile per host.

## Run a batch

Pipe UTF-8 JavaScript to `node skill/scripts/runner.mjs`, pass a script path, or pass inline code with `-e` / `--eval`. Use only trusted scripts; the runner executes local Node code, not a sandbox.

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

- Firefox 139+ with group APIs defaults to a collapsed `🤖 Agent` group, tracking opener-linked child tabs. Without the APIs (128–138), workspaces request an unfocused window; explicit groups and folders fail with a version hint. Window focus is ultimately platform-dependent. Older versions may warn about newer manifest keys.
- With document IDs (153+), messages and injections target the active document. Otherwise routing uses frame ID and URL. After navigation, refresh refs. Open and closed page shadow roots and eligible child frames are supported; privileged browser pages and protected challenges are excluded.
- Snapshots include checked, selected, expanded, read-only and non-password field values. Use `selectOption('#city', '上海')`, `fill`, `click`, `hover`, `press`, `type`, `scroll`, `waitFor('#receipt')`, `waitFor({url:'/done'})` or `waitFor({urlRegex:'/done$'})`. Prefer declarative waits over CSP-sensitive expressions. `readerArticle()` recognizes Chinese news and government layouts.
- On the extension backend, `tabs.captureTab` captures a background viewport or full document without a debugger banner. PNG by default, JPEG quality 1–100 (default 82), scale 0.1–2, at most 32 million scaled pixels. Pass `null` for an in-memory buffer. On `extension`, `trusted: true` and `uploadFiles` **fail** cleanly; on `zen-native`, both work natively with zero debugger banner.

## Boundaries and takeover

The extension host accepts authenticated loopback requests at `127.0.0.1:19444` (free port fallback). Requests are limited to 16 MiB; large replies use native chunks with a 64 MiB reassembly cap. Never print the secret in `bridge.json`. The `bohan-firefox-agent-…` Windows pipe and state directory are separate from ChromeHelm and ZenAgent.

Runner leases last 120 seconds and renew automatically; normal exit releases temporary tabs. `keepWorkspace()` preserves them. If verification or login blocks a task, stop. The popup or `setOwnership('user')` pauses writes, screenshots, eval and cleanup. Only a real click on **交还 Agent** in the page capsule resumes automation. No RPC unlock.

## Tests & Clean Uninstallation

`npm test` exercises the protocol, isolated installer, controllers, DOM and archive. Windows registry operations are mocked. The DOM fixture uses isolated Chromium with a simulated Gecko shadow getter, not a Firefox acceptance run. For live checks after installation run `node self-check.mjs` (opens example.com) and `node tools/bench-local.mjs --rounds=3 --json` (loopback form). `tools/probe-native.mjs` is used by the installer verifier. Regenerate the optional source icons with `node tools/build-icons.mjs` before rebuilding.

Disable or remove the extension first. Run `node uninstall_win.mjs`, `node uninstall_mac.mjs` or `node uninstall_linux.mjs` (add `--librewolf` for that target). Modified files and personal profiles are preserved.

## Community

- [LINUX DO](https://linux.do/): Welcome to share your experience, report issues, and suggest improvements.

## License

[MIT](LICENSE)

## Privacy

[Privacy Policy (English / 简体中文)](PRIVACY.md)
