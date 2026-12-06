# Praex Hands

Praex Hands is a Chrome extension that lets the praex coding agent use your browser when you ask it to. The agent can open pages, read them, click, type, press keys, scroll and take screenshots. It works in tabs it opened itself and in tabs you hand over. Every other tab is invisible to it.

## Install for development

Requirements: the `praex` command, Chrome (or another Chromium browser) with a profile that has been opened at least once, and Bun.

1. Build the extension:

   ```
   cd packages/hands-extension
   bun run build
   ```

   The output goes to `packages/hands-extension/dist`.

2. Register the native host so the extension can reach praex:

   ```
   praex hands install
   ```

   This writes a native messaging manifest for each Chromium browser profile it finds and turns browser control on in the praex config. If you run praex from source, run it from the repository (`bun run packages/opencode/src/index.ts hands install`). If you move the praex binary, run the command again. `praex hands status` shows the browsers with the host installed, whether the extension is connected and which sessions are connected. `praex hands uninstall` removes the host and turns browser control off.

3. Load the extension: open `chrome://extensions`, turn on Developer mode, choose Load unpacked, and pick the `dist` folder.

The extension has a fixed id, so the host manifest only allows that one extension to talk to it.

## How the bridge works

Four parts talk in a line:

```
praex  <-- local socket -->  native host  <-- native messaging -->  extension  <-- debugger -->  tabs
```

- The extension runs in Chrome. It owns the tabs it controls, reads pages, and sends mouse and keyboard input through the Chrome debugger.
- Chrome starts the native host (`praex hands host`) when the extension connects. The host does no work of its own. It passes messages between Chrome and a Unix socket in a private folder (mode 0600, folder 0700). When Chrome closes the connection, the host removes the socket and exits.
- praex connects to that socket from the terminal app or the desktop app. Each praex session sees only the tabs it opened or was handed.
- The eight browser tools (`browser_tabs`, `browser_navigate`, `browser_read`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_key`, `browser_scroll`) turn the agent's calls into messages on that socket.

New tabs open in the background in your current window and are put in a purple tab group named Praex. They do not take focus.

Any process running as your user can connect to the local socket. It never leaves your computer.

To hand a tab to the agent, open the extension popup on that tab and choose Let Praex use this tab. Choose Stop sharing this tab to take it back. The popup also has Stop, which makes every browser call fail until you press Resume. Sharing a tab means moving around that tab's own site is not treated as a new site by the extension. Praex still asks its own first-use question for that site in the session.

## Permissions

The tools exist only in sessions that carry the destructive-action guard rule: the terminal app, the desktop app and Remote Control. Everywhere else (headless `praex run`, editor integrations) they answer that browser tools work in interactive Praex sessions only. Subagents are denied both browser permissions, so only the main session drives the browser.

There are two permissions. `browser` covers looking (read, scroll, navigate, screenshot). `browser_act` covers acting (click, type, key). Both are keyed on the page's origin. Approving reads on a site does not approve clicks there. "Allow always" lasts for this run of praex.

| Situation | Manual mode | Auto mode |
|---|---|---|
| First use of a site in a session: navigate, read or act on a new origin, or a page sending the tab there | asks, flagged by the guard ("First time Praex uses mail.example.com in your browser this session") | asks (same) |
| Reading, scrolling, navigating, screenshots on a site already used this session | asks; "Allow always" covers that site's reads for this run | runs |
| Click, type, key on a site already used this session | asks separately from reads; "Allow always" covers that site's actions for this run | runs |
| Click or Enter on a control whose name reads as final (send, buy, pay, order, delete, remove, publish, submit, confirm, transfer and similar), accepting a `confirm` dialog | asks every time (guard) | asks every time (guard) |
| Password field, card field, CAPTCHA frame | refused | refused |
| Tabs you did not hand over | invisible | invisible |
| After Stop | refused until Resume | refused until Resume |

Details of the refusals:

- Password fields, fields whose autocomplete is `current-password`, `new-password`, `one-time-code` or `cc-*`, fields named like a card number, CVC or expiry, and anything inside a CAPTCHA frame (reCAPTCHA, hCaptcha, Cloudflare Turnstile, Arkose). The tool error tells the agent to ask you to do that step.
- Embedded frames the extension cannot check are refused for the same reason.

The list of final controls is short and catches the obvious cases, not all of them. It looks at the accessible name of the control and, for Enter, at the submit button of the focused form. A control with an unusual name can slip past it. Treat the first-use question and the per-site approvals as the main protection, and use Stop if something looks wrong.

## Privacy

Nothing leaves your machine except what the agent sends to the model you picked (the Praex gateway or your own key), as with every other praex tool. The extension has no telemetry and makes no network requests of its own.

## Measurements

Taken on 2026-12-06 on a Linux x86_64 development machine (Fedora, Chrome for Testing, headless, nothing else heavy running).

| What | Result | How |
|---|---|---|
| Native host, idle memory | 52,664 kB (VmRSS) | The compiled linux-x64 `praex` binary running `hands host` for 6 seconds with an open stdin. |
| `browser_read` | median 4.3 ms, min 4.2 ms, max 13.4 ms | 20 calls through the registered tool on a small test page. |
| `browser_click` | median 1,010 ms, min 665 ms, max 1,604 ms | 20 calls through the registered tool on the same page. Each call waits for the page to settle and returns the page text afterwards. |
| The eight tool descriptions | about 970 tokens | 3,876 characters divided by 4. No tokenizer was available, so this is an estimate. The parameter schemas are not included. |

The click time is most likely the wait for the page to settle, not the click itself. The test page loads nothing over the network and the tab was in the background. This was not investigated further.
