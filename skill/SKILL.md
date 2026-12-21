---
name: firefox-browser
description: Operate logged-in Firefox or Zen via native Zen Workspaces or a FirefoxHelm extension host, with silent background tabs, compact snapshots and explicit manual takeover.
version: 1.2.0
---

# Firefox Browser

Batch actions into one UTF-8 script using `scripts/runner.mjs`. Use the existing logged-in profile. For Zen, install with `node install_<os>.mjs --zen [--zen-dir <path>]`, restart Zen and enable the FirefoxHelm add-on in that profile for fallback. No remote-debugging port is required.

`FIREFOX_HELM_BACKEND=auto` probes Zen first (19222, 600 ms), then the extension (19444). Use `setBackend('zen')` or `setBackend('extension')` before operations to lock the intended browser, especially when both are running. Forced Zen fails offline. Inspect `(await status()).engine` and `await readBridgeInfo()`; never print either bridge.json. `fallbackFromZen: true` means rerun the installer with `--zen` after the task. Never transfer refs or tab IDs between engines. Do not switch to bypass a takeover.

On `zen-native`, omit `mode` or use `workspace` for silent `🤖 Agent` in `gZenWorkspaces`, default cookie jar and native nested folders (`parentFolderId`). Gecko mouse and key events support trusted input; `fill` and `selectOption` dispatch untrusted DOM change events. Check the actual screenshot format (PNG fallback). On `extension`, explicit `workspace` maps to the default with a note.

```powershell
[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)
@'
await enterWorkspace('Agent', { create: true, switchTo: false })
await openTab('https://example.com/', { active: false, waitLoad: true })
console.log(await viewportSnapshot())
'@ | node "$env:USERPROFILE\.agents\skills\firefox-browser\scripts\runner.mjs"
```

- Inspect `status().then(value => value.capabilities)` first. Leave mode unset: Firefox 139+ with grouping uses a collapsed `🤖 Agent` group; older versions request a separate unfocused window. Only use group helpers with `tabGroups: true`. Avoid `active: true`, `activate: true`, and `switchTo: true` unless explicitly authorized. If HTTP(S) access is missing, ask the user to grant it in the popup.
- Each runner has a 120-second idle lease, renewed while its batch runs. On normal exit/handled signals it releases automatically. `await keepWorkspace()` or `autoClose: false` preserves it. In another batch use `listWorkspaces()` and pass the `workspaceId` or re-enter the exact name and mode. Windows forced process termination relies on lease expiration.
- For page actions select an explicit tab first. Use `viewportSnapshot({ maxChars: 16000, bufferPx: 120, fullPage: false, diff: false })` to scan open/closed page Shadow DOM and supported visible child frames, including `about:blank` and `about:srcdoc` under HTTP(S). Refs such as `@f21_4` are scoped to the runner/tab/document. Re-scan after navigation or a stale ref. `observe`, `readerArticle`, `pageInfo`, `compactSnapshot` are available.
- Extension `click`, `hover`, `fill`, `selectOption`, `press`, `type`, `scroll` use DOM events. Extension `trusted: true` and uploads fail explicitly on the extension backend. Zen native supports uploads from absolute local file paths. Use `screenshot(path, { fullPage: true, format: "jpeg", quality: 82, scale: 1 })` without a debugger.
- Navigation: `navigate`, `back`, `forward`, `reload`, `waitForLoad`; use HTTP(S) or exact `about:blank`. Prefer `waitFor(selector)`, `waitFor({ text: '成功', ignoreCase: true })`, `waitFor({ url: '/done' })` or `waitFor({ urlRegex: '/done$', timeoutMs: 5000 })` over CSP-sensitive `waitFor({ expr })` and `evalInPage`. `selectOption(target, valueOrLabel)` matches the value first. Snapshots can contain non-password form data; avoid exposing sensitive details.
- On both engines, `openTab` and navigation accept `waitUntil` with `waitLoad: true`. The default `'auto'` prefers `complete` and otherwise requires 1.2 seconds of stable `interactive` on the same HTTP(S) document. A shorter deadline returns `timedOut`. Use `'domcontentloaded'` (alias `'interactive'`) for immediate DOM readiness or `'complete'` for full load. Standalone forms: `waitForLoad(10000)`, `waitForLoad({ timeoutMs: 10000, waitUntil: 'complete' })`, or `waitForLoad(10000, { waitUntil: 'domcontentloaded' })`.
- In a hidden Zen tab, an undelivered form click can fall back to DOM activation (`trusted: false`). An explicit `trusted: true` never falls back. Check the resulting field state before submitting.
- Tabs/workspaces: `listWorkspaces`, `enterWorkspace`, `switchWorkspace`, `removeWorkspace`, `complete`, `keepWorkspace`, `openTab`, `listTabs`, `selectTab`, `closeTab`, `moveTabsToWorkspace`, `pinTab`, `unpinTab`, `unloadTabs`.
- Groups/folders: `listTabGroups`, `createTabGroup`, `updateTabGroup`, `addTabsToGroup`, `removeTabsFromGroup`, `ungroupTabGroup`, `closeTabGroup`, `unloadGroup`. Zen aliases: `listFolders`, `createFolder`, `updateFolder`, `addTabsToFolder`, `removeTabsFromFolder`, `moveFolderToWorkspace`, `ungroupFolder`, `deleteFolder`, `unloadFolder`. Firefox has no nested folders or Essentials; nesting becomes a flat group with a warning. Explicit close operations are destructive; use only on requested tabs/groups. Discard reports actual outcomes and skips active/already discarded tabs.
- Diagnostics: `status()`, `health()`, `await readBridgeInfo()` (no token), `sleep(ms)`. On the extension `debugConsole()` reports unsupported, and `hidePill()` deliberately does not hide the takeover control.

Never attempt to solve or bypass a CAPTCHA, browser challenge, or login requirement. If the target content is already rendered normally and does not require verification, continue read-only inspection without calling `setOwnership('user')`. If the target is actually blocked by a CAPTCHA, browser challenge, or login wall, stop immediately: for background read-only tasks, close only the temporary tabs created by this task and report the block; call `setOwnership('user')` to hand control back only when the user actually needs to complete verification or sign-in on that page to continue the current session. During takeover, writes, eval, expression waits, debugger actions, active tab changes, and automatic tab cleanup are blocked. Only the person at Firefox can click `交还 Agent` in the capsule; there is no RPC unlock. If an already-open HTTP(S) page shows no capsule, click the FirefoxHelm toolbar action on that page to restore it. The bridge does not activate Firefox for you.
