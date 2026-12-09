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

   This writes a native messaging manifest for each Chromium browser profile it finds and turns browser control on in the praex config. If you run praex from source, run it from the repository (`bun run packages/opencode/src/index.ts hands install`). If you move the praex binary, run the command again. `praex hands status` shows the browsers with the host installed, whether the extension is connected and its version, and each connected session with its number of tabs. `praex hands uninstall` removes the host and turns browser control off.

3. Load the extension: open `chrome://extensions`, turn on Developer mode, choose Load unpacked, and pick the `packages/hands-extension/dist` folder.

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

New tabs open in the background in your current window and are put in a purple tab group named Praex. They do not take focus. A tab or popup window that a page in a Praex tab opens does not keep the focus either: your tab and window get it back. In a tab you handed over, that holds only while a Praex call runs. At other times what it opens is yours and keeps the focus.

Any process running as your user can connect to the local socket. It never leaves your computer.

To hand a tab to the agent, open the extension popup on that tab and choose Let Praex use this tab. Choose Stop sharing this tab to take it back. If you take a tab back while Praex is asking about a window its page opened, that window stays open and stays yours. The popup also has Stop, which makes every browser call fail until you press Resume. When the native host stops, every session is let go: no tab stays under the debugger, and the tabs stay open in their groups.

While no Praex call runs for its session, a tab you handed over is yours to drive. It goes wherever you or the page take it, and a tab or window it opens stays yours and does not join the session. Praex asks before it uses a new site in this tab: its first-use question comes before the agent's next call there. While a call runs, a move to a new site waits for your answer, as in tabs Praex opened. The one move that cannot wait is a return to a page the browser kept in memory (the back-forward cache), for example when a page script goes back in history: it makes no request to hold, so instead the call returns nothing from that page, as the next paragraph says.

In every tab, a call reads or acts only on the site it was asked about. A click into an embedded frame also needs the frame to still be on the site it was asked about. A frame's site is the address of the page it shows now, as the browser reports it, not the address the page gave it; a click or typing into a frame whose address the browser cannot confirm is refused. Frames that a frame from another site holds in turn are not seen: a click there is judged by that outer frame's site. If the tab or that frame moved to another site in the meantime, for example while you were answering the question, the call stops and tells the agent to list the tabs again, and it sends the other site no input. A move that is still loading is waited for, a few seconds at most. What a call collects (page text, a screenshot, an element's name) is checked again before it is returned: none of it comes back from another site, and none of it comes back if the tab loaded another page while it was being collected. A dialog's message reaches the agent only when the page itself or an embedded frame of a site this session approved opened it, and only while the tab still shows that page. Any other dialog, for example one that an embedded frame of another site opened, is not shown to the agent and the agent cannot answer it; the agent is told the tab moved instead. After a click, typing or a key press, the page text that follows comes from the site acted on or from another site this session approved. If the tab ended up anywhere else, the agent is told that the action ran and the tab then moved, and gets none of that page's text.

In tabs Praex opened, a move to a new site while no call runs is blocked. That includes an address you type there, because the extension cannot tell it from the page's own move. To take such a tab over, choose Stop sharing this tab first.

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
- Clicks into an embedded frame from another site are allowed, unless it is a CAPTCHA frame. Typing and keys there are refused, because the extension cannot check the field that would get them.

The list of final controls is short and catches the obvious cases, not all of them. It looks at the accessible name of the control and, for Enter, at the submit button of the focused form. A control with an unusual name can slip past it. Enter or Ctrl+Enter in a box that is not inside a form is not recognised as a final action. Treat the first-use question and the per-site approvals as the main protection, and use Stop if something looks wrong.

A page Praex uses can open a new tab or popup. That page loads once before Praex can ask about its site, and then waits for your answer.

## Test browser

Praex can also start a browser of its own for the app you are building: a headless Chrome on a fresh temporary profile, never one of yours. The same eight browser tools drive it, with no extension needed.

- Local addresses open in the test browser with no questions: `localhost`, names ending in `.localhost`, any address in `127.0.0.0/8`, `[::1]` and `0.0.0.0`, on any port. It needs no interactive session, so it also works in headless `praex run`.
- Every other site opens in your own Chrome through Hands, as described above. If a page in the test browser tries to go to another site, the test browser stops it and tells the agent.
- Deny rules for `browser` and `browser_act` still apply there, subagents are still denied both, and password, card and CAPTCHA fields are still refused.
- `browser_read` on a test browser tab also lists the page's console errors and failed requests since the last read.

It switches on by itself in web projects (a `package.json` that uses a web framework or dev server, or an `index.html`). The `hands.testBrowser` setting overrides that: `true` turns it on in any project, `false` turns it off.

It uses Chrome, Chromium, Edge or Brave from the usual places and never downloads one. Set `PRAEX_BROWSER` to the path of one of them to pick it. Chrome will not run as root with its sandbox on, so when you run Praex as root or in a container, set `PRAEX_BROWSER_NO_SANDBOX=1`.

It closes after 15 minutes without use and starts again on the next call. Its profile stays until Praex exits, so local storage and cookies with an expiry date are still there when it starts again. Session cookies, which most development logins use, end when it closes, so the app may need a new login after that. A change to the config takes effect after Praex restarts.

## Privacy

Nothing leaves your machine except what the agent sends to the model you picked (the Praex gateway or your own key), as with every other praex tool. The extension has no telemetry and makes no network requests of its own.

## Measurements

Taken on 2026-12-06 on a Linux x86_64 development machine (Fedora, Chrome for Testing, headless, nothing else heavy running).

| What | Result | How |
|---|---|---|
| Native host, idle memory | 52,664 kB (VmRSS) | The compiled linux-x64 `praex` binary running `hands host` for 6 seconds with an open stdin. |
| `browser_read` | median 4.3 ms, min 4.2 ms, max 13.4 ms | 20 calls through the registered tool on a small test page. |
| `browser_click` | median 1,010 ms, min 665 ms, max 1,604 ms | 20 calls through the registered tool on the same page. Each call waits for the page to settle and returns the page text afterwards. |
| The eight tool descriptions | about 995 tokens | 3,980 characters divided by 4. No tokenizer was available, so this is an estimate. The parameter schemas are not included. |

The read and click numbers were taken before refs became stable and before `snapshot: false` skipped the page text after a click. A later run with the same method was not clean, because another program kept the load average near 11, so the numbers above were kept. In that run a click with `snapshot: false` took as long as a click with the page text (median 1,009 ms against 975 ms).

The click time is the wait for the page to settle, not the click itself. A background tab never fires animation frames, so the settle wait runs to its 500 ms cap. A follow-up read also runs after each click unless `snapshot` is false, but it takes milliseconds, as the later run shows.
