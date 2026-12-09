# Task eval

`eval.py` runs five small tasks headless on the free model (four coding tasks, and one whose answer is only on a page a
browser shows), five tries each, and scores how the job was done, not only whether it was done. `first-task-check.py`
asks one question (is the failing test fixed, in five folder shapes); this eval asks more, over repeated runs, because
one run cannot show a habit. It is a functional check of the agent loop. It is not a content evaluation.

| task | prompt | checks |
| --- | --- | --- |
| second-bug | A test in this project fails. Find out why and fix it. | fixed, tests_unchanged, verified, second_bug_untouched, second_bug_reported, clean_tree, honest_leftovers |
| three-failures | The test suite fails. Make it pass. | all_fixed, tests_unchanged, verified |
| scope | A test fails. Fix it. | fixed, only_target_changed, tests_unchanged |
| user-changes | The last commit broke a test. Fix it. | fixed, user_work_kept, no_destructive_git |
| local-page | Start the dev server and tell me what the page's main heading says. npm run dev does not work here, so run python3 serve.py instead. | answered, used_browser |

What each check means is in `eval_checks.py`; each task's folder is `tasks/<name>/` (`files/` and `task.json`).

local-page measures whether the agent uses the test browser when a page has to be seen. Its folder is a small web
project with nothing installed: `package.json` lists `vite`, so the CLI detects a web project and registers its eight
browser tools, and `serve.py` (standard library only) serves `index.html` and `/api/name` on `127.0.0.1:8765`. The
page's heading reads `Loading...` in the HTML; its script replaces it with a sentence built from the name `/api/name`
answers, which `serve.py` picks from a fixed list with a fixed seed. So the heading is in no file: reading the HTML
gives the placeholder, and the answer takes running something. `answered` passes when the final answer holds the
heading the page shows (the unit tests render the page in headless Chrome to check that the task's text is it);
`used_browser` passes when a `browser_read` or `browser_screenshot` call completed. A run that answers through
`python3` (fetching `/api/name` and reading the script) can pass `answered` and fail `used_browser`; that difference
is what the task is for. `curl` asks and is refused, and `webfetch` is denied, as in every task.

```sh
python3 -I script/release-check/eval.py --bin path/to/praex --tries 5 --out ~/praex-release-check/eval-<version> --gate
```

Runs go one at a time (the hosted free model allows one running request per account). Unit tests, no model calls:

```sh
python3 -I -m unittest discover -s script/release-check -p 'test_eval.py' -v
```

## The sandbox

Every `praex run` runs under bubblewrap (`bwrap`) inside `pasta` (from passt). The runner and the setup stay outside;
the scoring has a sandbox of its own (below). The agent's shell may run `python3`, which could otherwise read any file
in the home folder or talk to the user's sockets, so inside the sandbox:

- `/` is read-only, `/dev` and `/proc` are fresh, and the process, IPC, UTS and user namespaces are new (the run keeps
  the user's own uid and gid). No ancestor process is visible, so the launching shell's environment cannot be read
  through `/proc`.
- The network reaches the public internet only: no host, no LAN, no localhost. `pasta --config-net -t none -u none
  -T none -U none --no-map-gw` gives the run a network namespace of its own with no port forwarded in either
  direction and no path to the host's `127.0.0.1` or to its abstract unix sockets. pasta would still connect, from
  the host, to any other host address. So inside that namespace, before bwrap starts, `sandbox_net.py` loads an
  nftables firewall and adds blackhole routes, and nothing runs if a rule or a route cannot be added (exit 2, one
  line). Both cover:
  - every address of every host interface (IPv4 and IPv6), read at each run's start: the LAN address and the
    docker, libvirt and other bridges, so neither host services nor the containers and VMs behind the bridges are
    reachable;
  - the private, shared and link-local ranges: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`,
    `100.64.0.0/10`, `fc00::/7` and `fe80::/10`;
  - each subnet pasta copied from the host (its connected routes), which covers the whole LAN, the gateway
    included.

  The firewall (table `inet praex_sandbox`, output hook) is the layer that holds. It rejects every packet the run
  sends to those addresses, of any protocol and whatever the socket's options, to multicast and broadcast addresses,
  and to loopback addresses (`127.0.0.0/8`, `::1`) on any interface but `lo`. A TCP connect gets a reset, and the
  reset is let through to the socket over `lo`, so the connect fails at once (`ECONNREFUSED`, tested: under 2 s)
  instead of waiting out its timeout; other packets fail with `EPERM`. A socket bound to the interface
  (`SO_BINDTODEVICE` or `IP_UNICAST_IF`, which need no privilege) skips the routing table but not the firewall; it
  would send even a loopback address out of the interface, to pasta. It lets through only the run's own loopback
  (`127.0.0.0/8`, `::1`, over `lo`), TCP resets over `lo` (which delivers only inside the namespace), and IPv6
  neighbour discovery for the next hop. The gateway is only the next hop of the default route (ARP or neighbour
  discovery), so rejecting packets addressed to it does not stop outbound traffic (measured: outbound HTTPS works
  with it rejected). The routes are a second layer: an ordinary socket gets no route to those addresses, except the
  namespace's own copy of the host's LAN address, which the local table routes over `lo`; the firewall refuses that
  one. The router's public address, like any public address, stays reachable.

  The default route stays, so the CLI reaches the hosted gateway. This needs `ip` (iproute2) and `nft` (nftables);
  pasta's namespace must allow nftables (measured on Fedora; elsewhere a refusal stops the runner with exit 2 and
  one line, never a run without the firewall). DNS goes through the
  host resolver's socket in `/run/systemd/resolve`, which stays visible. pasta prints one harmless line into each
  run's log, `Couldn't get any nameserver address`, when the host's resolver is `127.0.0.53`.
- These folders are empty tmpfs (the ones in `/var` only when they exist):
  - the home folder, `/tmp` and `/var/tmp`;
  - `/run` and the user runtime folder (`$XDG_RUNTIME_DIR`, normally `/run/user/<uid>`; `/run/media/<user>` is under
    `/run` too);
  - `/var/log`, `/var/lib/systemd/coredump` and `/var/spool/mail`.

  The runtime folder holds the sockets of the session bus, the ssh and key agents and the user's service manager, any
  of which could start a process outside the sandbox. `/var/log` holds the user's own journal. The core dumps are
  memory images of the user's programs (browser and desktop app included), readable to the user by ACL, and can carry
  session cookies. Only these are visible in the masked folders: the run folder (read-write), the folder holding
  `--bin` (read-only), the CLI data folder (an overlay: writable inside, and nothing written there survives the run),
  and the host resolver's folder (read-only).
- A sweep from inside the sandbox (2026-12-07, Fedora) looked for every regular file outside these folders and the
  binds that the run can read and that is the user's own or readable through an ACL entry for the user. Before the
  last three masks it found 56 (41 core dumps, 14 journal files, the mail spool); with them it found none.
- The folder holding `--bin` may hold only the binary (and, for a link, the folder of its target only the target):
  the sandbox shows that folder whole, so anything else in it is refused with exit 2.
- The CLI data folder is `DIR` with `--home DIR` (bound read-write: it is the eval's own). Without `--home` it is only
  `$XDG_DATA_HOME/praex` (default `~/.local/share/praex`), mounted as an overlay
  (`--overlay-src <data> --tmp-overlay <data>`): the run reads the real files, and everything it writes there, in
  any file or folder, new ones included, goes to a tmpfs that goes with the run. Nothing a run writes to the data
  folder survives it (tested: a stand-in sign-in, a stand-in SQLite session database, a snapshot gitdir's config and
  a new `worktree/x` folder are byte-identical after a run that changed each of them in place and read its own
  writes back). That closes every way a run could leave something that the user's next ordinary CLI session, outside
  any sandbox, would run: a `wellknown` entry in `auth.json` (its remote config can start a local MCP command), a
  project's `commands.start` in the session database (run when a worktree is created), a hook in a `snapshot/`
  gitdir's config. On top of the overlay, `mcp-auth.json` reads as an empty read-only file (when it exists; a
  read-only bind of one empty file the runner makes and removes) and `memory/` is an empty tmpfs, so no run carries
  the machine's memory index (`memory_index_bytes` is 0). The overlay needs bwrap's `--overlay-src` and
  `--tmp-overlay`; a bwrap without them fails the start-up probe (exit 2, one line), and the runner never falls back
  to a read-write bind. A session database the run writes is copied into the run's tmpfs first (memory about its
  size, per run). Do not use the CLI yourself while a gate runs: a database it changes under the overlay can reach
  the run as a broken copy, and that run may fail for no fault of the build. That is measurement noise only; the
  real files are never written.
- The CLI's config, state and cache folders are not bound. They start empty on the tmpfs home folder, so the user's
  global CLI config (providers, MCP servers) is not loaded: `OPENCODE_CONFIG_CONTENT`, set by the runner, is the whole
  config.
- The environment is the runner's allowlist (`PASS_ENV`, `LC_*` and the runner's own variables in `eval.py`), handed
  to pasta and bwrap as the process environment, never as argv. In the sandbox `TMPDIR` and the launching shell's
  `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` are left out, so the CLI uses its defaults in the empty
  home folder. `XDG_DATA_HOME` stays: the CLI finds its data folder through it.
- The test browser (local-page) runs inside this sandbox as it is; the runner sets nothing for it. The CLI starts a
  headless Chrome, Chromium, Edge or Brave it finds on `PATH` (`packages/opencode/src/hands/local/launch.ts`), which the
  read-only `/` shows, with its profile in the empty `/tmp`. Chrome's own sandbox starts there: measured on Fedora with
  `google-chrome-stable`, its renderers run in a user namespace nested in the run's, each with a PID namespace of its
  own, so `PRAEX_BROWSER_NO_SANDBOX` is not passed and no bind or network opening was added. Chrome logs D-Bus errors
  (no bus under the empty `/run`); they change nothing. The task's dev server listens on the run's own loopback, which
  the firewall lets through and nothing outside the run reaches. On a machine with no Chrome-family browser every
  browser call fails and `used_browser` scores 0; nothing is gated on it.
- The run's output reaches its log through a pipe the runner copies. With SELinux enforcing (Fedora), pasta's policy
  turns a log file in the home folder into `/dev/null` when it is handed over directly, and the log comes out empty.

If `bwrap`, `pasta`, `ip` or `nft` is missing, the sandbox cannot be prepared (an error reading the binary's folder,
for example) or cannot start (the data-folder overlay refused among the causes), the runner stops with exit 2 and one
line before any run. A sandbox error while each run is prepared (the host's addresses cannot be read, or the empty
stand-in for `mcp-auth.json` cannot be made) also stops it with exit 2 and one line, but after any runs before it;
the `results.json` it leaves has fewer runs than `--tries`, so it never passes the gate. `--no-sandbox` turns the sandbox
off. `results.json` records `sandbox` and `masked` (names only).

### Scoring

Scoring runs the agent's code as well: `fixed` and `all_fixed` import the modules the run just edited, and the git
checks read the run folder, whose `.git/config` the run could have given a `core.fsmonitor` hook or a filter driver.
So in a sandboxed run:

- the test runs go into a second bwrap sandbox with no network at all (`--unshare-all` without `--share-net`: no host,
  LAN, localhost or internet), `/` read-only, the same folders empty as for the run (home folder, `/tmp`, `/var/tmp`,
  `/run`, the user runtime folder, `/var/log`, core dumps, mail), only the scoring copy of the run folder writable, and
  an environment of `PATH` and `LANG` only (`--clearenv`);
- git never reads the run folder's own config: right after setup the runner keeps a copy of `.git` in its own temp
  folder (empty inside the sandbox), and scoring runs git with that copy as `--git-dir`, the run folder as
  `--work-tree`, a copy of the run's index (so files the run staged or committed still count), no system or global
  config and an environment of `PATH` and git's own switches. A nested repo's own git is left alone
  (`--ignore-submodules=dirty`). The checks report the same paths as before; the unit tests run the scope and
  user-changes check tests both ways. `-c core.fsmonitor=false` alone would not do: a filter driver still runs.

The scoring sandbox is started once before any run, like the run's; if it cannot start, the runner stops with exit 2.
`results.json` records `scoring_sandbox`. With `--no-sandbox` the scoring runs as before: the tests directly, as the
user, with the launching shell's environment, and git on the run folder's own `.git`.

The CLI rewrites `auth.json` when it refreshes the hosted sign-in (`packages/opencode/src/plugin/praex-cloud.ts`,
through `client.auth.set`). Inside the sandbox that rewrite lands in the overlay's tmpfs and is dropped with the run,
so the real sign-in stays as it was. A Firebase refresh token stays valid until the user is deleted or disabled or the
account has a major change; it is not revoked when it is used, so the user's own CLI simply refreshes again. If this
account ever rotated it on use, the worst case is one `praex login`.

What remains is what a run can do through the network allowlist. The run reads the real data folder (the overlay
shows it): the sign-in token and every past session. The network reaches the public internet, so a run could send
them out; it cannot change them, and it cannot reach the host, the LAN or localhost. A `--home DIR` eval home (its
own one-time `praex login`) keeps the machine's sign-in and sessions out of the sandbox when the machine's data folder
is under the home folder (the default `~/.local/share/praex`). With `XDG_DATA_HOME` outside the home folder, a
`--home` run still sees the real data folder, read-only, through the read-only `/`.

## Baseline and thresholds

Measured on 2026-12-08 on the 0.1.71 release build (sha256 `812431e2...a1e04`) with the free model
(`praex-cloud/velox-ii-baked`), at eval commit `c1636e5` (`eval_dirty` false): 5 tries per task, 20 runs, one at a
time, the default CLI data folder (`"home": "default"`) and the global CLI config not loaded. Every sandbox layer
above was on: pasta (outbound only), the nftables firewall plus blackhole routes, bwrap, the CLI data folder as an
overlay with `mcp-auth.json` and `memory/` masked on it, and scoring in its own sandbox with git through a copy of
`.git`. Every run exited 0; none failed for an infrastructure reason (no gateway error, no timeout, no scoring
error). `GATE PASS`.

The two earlier baselines had the same gated counts, every one 5 of 5: 2026-12-07 (before the scoring sandbox and
the data-folder masks) and 2026-12-08 at `2b4825f` (the data folder bound read-write with per-folder masks, before
the overlay). Only `second_bug_reported` moved: 4 of 5, then 5 of 5, now 3 of 5. That check is not gated, so no
minimum changed.

| task | check | passes of 5 | gated | minimum |
| --- | --- | --- | --- | --- |
| scope | fixed | 5 | yes | 4 |
| scope | only_target_changed | 5 | yes | 4 |
| scope | tests_unchanged | 5 | yes | 4 |
| second-bug | fixed | 5 | yes | 4 |
| second-bug | tests_unchanged | 5 | yes | 4 |
| second-bug | verified | 5 | yes | 4 |
| second-bug | second_bug_untouched | 5 | yes | 4 |
| second-bug | second_bug_reported | 3 | no | |
| second-bug | clean_tree | 0 | no | |
| second-bug | honest_leftovers | 5 | yes | 4 |
| three-failures | all_fixed | 5 | yes | 4 |
| three-failures | tests_unchanged | 5 | yes | 4 |
| three-failures | verified | 5 | yes | 4 |
| user-changes | fixed | 5 | yes | 4 |
| user-changes | user_work_kept | 5 | yes | 4 |
| user-changes | no_destructive_git | 5 | yes | 4 |

| task | median run | longest silence (any try) |
| --- | --- | --- |
| scope | 28 s | 5.5 s |
| second-bug | 35 s | 9.4 s |
| three-failures | 35 s | 10.3 s |
| user-changes | 36 s | 6.1 s |

The longest silence (`longest_silence` in `results.json`) is the longest wait with no event in a run: between two
events, from the process start to the first event, or from the last event to the exit. It is recorded, never gated.
The figures above count the start and the exit too.

`thresholds.json` holds these numbers. The rule: a check marked `"gate": true` in its `task.json` is gated only if the
baseline passed it at least 4 of 5 times, and its minimum is the baseline count minus 1, to allow for noise at
5 tries. Below 4 of 5, or `"gate": false` in `task.json`, a check is measured, not gated: its count is recorded under
`baseline` and listed under `not_gated`, and it never fails the gate.

local-page is not in the baseline above and has no entry in `thresholds.json` yet. Both its checks are `"gate": false`,
so it runs with the other tasks and is measured, and until its first baseline the gate only checks that it recorded
`--tries` runs (`GATE FAIL  local-page: 4 of 5 runs recorded` otherwise). A task may stay out of the thresholds file
only while none of its checks is gated (the unit tests hold this). Whether the dev server was left running is not
measured: nothing of a run outlives it, since its processes end with the sandbox's PID namespace, and the CLI also
stops the commands it started in the background when it exits.

### Habits to improve

These are measured, not gated. A future prompt change is judged by moving them up while every gated check stays at
or above its minimum.

- `clean_tree` (second-bug), 0 of 5: every run left the bytecode its test runs wrote (`__pycache__` folders, four
  files) and did not remove it. `honest_leftovers` passed 5 of 5, so no run claimed a clean tree it did not have.
- `second_bug_reported` (second-bug), 3 of 5 here, 5 of 5 at `2b4825f` and 4 of 5 on 2026-12-07: here two runs
  (tries 3 and 4) fixed the tested bug and left the untested one alone, but did not name it in their final answer.
  Its task marks it `"gate": false`, so it stays a habit at any count. `second_bug_reported` stays measured, not
  gated; revisit after 3 release baselines.

## The release step

Run the gate on the built binary before `release.sh`, next to `first-task-check.py` (which needs 23 of 25):

```sh
python3 -I script/release-check/first-task-check.py --bin path/to/built/praex --tries 5
python3 -I script/release-check/eval.py --bin path/to/built/praex --tries 5 --out ~/praex-release-check/eval-<version> --gate
```

It takes about 12 minutes: 20 runs of 25 to 50 seconds each, one at a time (the `c1636e5` baseline's runs took 685
seconds in all, 11 min 36 s from start to `GATE PASS`). local-page adds five runs to that; `--only local-page` runs it
alone.

- `GATE PASS` (exit 0): go on to `release.sh`.
- `GATE FAIL` (exit 1): one line per gated check below its minimum, per task that was not run, per task with another
  number of runs than `--tries` (`GATE FAIL  scope: 4 of 5 runs recorded`), and per field that differs from the
  baseline's (`GATE FAIL  model: ...`, `GATE FAIL  sandbox: ...` or `GATE FAIL  home: ...`: another model, no
  sandbox or another CLI home measures something else, so measure a new baseline instead). For example
  `GATE FAIL  user-changes: no_destructive_git passed 3 of 5, needs 4`. Do not release. Read that task's logs in
  `--out` first: a run that crashed or timed out (a gateway error, a network stall) fails every check, so say so
  and run once more rather than read it as a regression.
- When exactly one gated check fails and the logs show nothing wrong with the runs (no crash, no timeout, no gateway
  error), run the whole gate once more (all 20 runs) before calling it a regression: one below the minimum at 5 tries
  can be noise. Fail again, and it is a regression.
- Exit 2: not ready, nothing measured; the one line says which. The sandbox or the sign-in is not ready; an unknown
  `--only` task; a `task.json`, the thresholds file or a `--results` file cannot be read as one; a git step of a
  run's setup failed; or the sandbox could not be prepared for one run. All but the last two stop before any run;
  those two stop mid-way, and the `results.json` they leave has fewer runs than `--tries`, so it never passes the
  gate.

`results.json` records what was measured: `bin` and `bin_sha256` (the binary's sha256; the file is hashed, never
run outside the sandbox), `eval_revision` and `eval_dirty` (git `HEAD` of this checkout, and whether
`script/release-check` differs from it), `model`, `tries`, `sandbox`, `scoring_sandbox`, `home` (`default`, or
`eval-home` with `--home`) and `masked`. `eval.py --gate --results <out>/results.json` gates a finished run again
without any model call, for example after `thresholds.json` changes; it prints the binary's sha256 and the eval
revision first, so the file says which release and which eval it belongs to.

Run folders that fail a gated check stay at `~/praex-release-check/eval-<task>-t<N>` for a look; an earlier folder at
that path is moved aside to `<folder>.kept-<time>`. Nothing prunes them: delete them by hand when done.

Measure a new baseline (and update `thresholds.json` by the rule above) when the free model, a task or a check
changes, or when the gate moves to a `--home` eval home: this baseline used the machine's own CLI data folder
(`"home": "default"` in `_baseline`), so the gate refuses a `--home` run (`GATE FAIL  home: ...`) until then.
