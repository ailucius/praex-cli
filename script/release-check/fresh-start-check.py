#!/usr/bin/env python3
"""Release check: the server keeps answering through a new user's first minute.

With a tool or plugin of the user's own, the first folder a server opens on a fresh profile starts background setup
(the config folder installs the plugin package). In CLI 0.1.67 that setup ran npm's vulnerability audit on the server's own thread and the server
answered nothing for about 72 seconds (measured 6 Dec 2026; fixed in 0.1.68). Nothing in the release path ran a
fresh profile, so it shipped. This check runs `praex serve` with an empty home and one small tool in the config
folder, opens one folder, then asks /global/health every 250 ms until a few seconds after the install landed. It fails on any answer slower than --stall-ms (default 2000), on a
first folder request slower than 10 s, or on a server that does not stop within 15 s of SIGTERM.

It is a functional check of the server (responsiveness, startup, shutdown), not a content evaluation. It needs the
npm registry for the plugin install. When the install does not land in the window and the registry answers, the check
fails, because it then no longer tests what it is for; without the registry it judges the stalls and says so.

usage: fresh-start-check.py --bin PATH [--secs 60] [--stall-ms 2000] [--keep]
exit 0 = PASS, 1 = FAIL, 2 = could not run
"""
import argparse, json, os, shutil, signal, socket, subprocess, sys, tempfile, time
import urllib.error, urllib.parse, urllib.request


REGISTRY = "https://registry.npmjs.org"
AFTER_SECS = 20  # how long to go on asking after the install landed: 0.1.67 went silent about 9 s after it
TOOL = '''export default { description: "Says hello", args: {}, async execute() { return "hello" } }\n'''


class NotUp(Exception):
    """The server never answered; skip straight to shutdown."""


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def get(base, path, timeout):
    """(status or error text, seconds). A timeout comes back as ("timeout", timeout)."""
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(base + path, timeout=timeout) as r:
            return r.status, time.monotonic() - t0
    except urllib.error.HTTPError as e:
        return e.code, time.monotonic() - t0
    except (TimeoutError, socket.timeout):
        return "timeout", time.monotonic() - t0
    except Exception as e:  # refused, reset: the server is not (or no longer) there
        return type(e).__name__, time.monotonic() - t0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--bin", required=True)
    ap.add_argument("--secs", type=int, default=60)
    ap.add_argument("--stall-ms", type=int, default=2000)
    ap.add_argument("--keep", action="store_true", help="keep the work folder")
    a = ap.parse_args()
    binp = os.path.abspath(os.path.expanduser(a.bin))
    if not os.access(binp, os.X_OK):
        print(f"could not run: {binp} is not an executable file")
        return 2

    work = tempfile.mkdtemp(prefix="praex-fresh-start-")
    for d in ["home", "config", "data", "state/praex", "cache", "proj"]:
        os.makedirs(os.path.join(work, d), exist_ok=True)
    # first-run marker: skip the welcome flow, which a headless server never shows anyway
    open(os.path.join(work, "state/praex/first-run"), "w").close()
    # Without a tool or plugin of the user's own nothing is installed, and there would be nothing to test.
    os.makedirs(os.path.join(work, "config/praex/tools"))
    with open(os.path.join(work, "config/praex/tools/hello.ts"), "w") as f:
        f.write(TOOL)
    subprocess.run(["git", "init", "-q", os.path.join(work, "proj")], check=False)
    env = {
        "HOME": f"{work}/home", "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "en_US.UTF-8",
        "XDG_CONFIG_HOME": f"{work}/config", "XDG_DATA_HOME": f"{work}/data", "XDG_STATE_HOME": f"{work}/state",
        "XDG_CACHE_HOME": f"{work}/cache", "OPENCODE_DISABLE_AUTOUPDATE": "1", "PRAEX_DISABLE_AUTOUPDATE": "1",
    }
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    log = open(os.path.join(work, "serve.log"), "w")
    proc = subprocess.Popen([binp, "serve", "--port", str(port)], env=env, stdout=log, stderr=subprocess.STDOUT)
    problems, notes, slow = [], [], []
    stall = a.stall_ms / 1000
    landed = None
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and get(base, "/global/health", 1)[0] != 200:
            if proc.poll() is not None:
                break
            time.sleep(0.1)
        code, _ = get(base, "/global/health", 2)
        if code != 200:
            problems.append(f"server did not answer /global/health within 15 s (last: {code})")
            raise NotUp
        code, dt = get(base, "/session?directory=" + urllib.parse.quote(f"{work}/proj"), 30)
        notes.append(f"first folder request {code} in {round(dt * 1000)} ms")
        if code != 200:
            problems.append(f"first folder request answered {code}")
        elif dt > 10:
            problems.append(f"first folder request took {dt:.1f} s")
        plugin = f"{work}/config/praex/node_modules/@opencode-ai/plugin/package.json"
        t0 = time.monotonic()
        # Each health request may wait a little past the stall limit, so a stall is seen as soon as it passes the
        # limit instead of when it ends (0.1.67's lasted 72 s).
        while time.monotonic() - t0 < a.secs:
            code, dt = get(base, "/global/health", stall + 3)
            at = round(time.monotonic() - t0)
            if code == "timeout" or dt > stall:
                slow.append([at, round(dt * 1000)])
                problems.append(f"health answer {'timed out after' if code == 'timeout' else 'took'} "
                                f"{round(dt * 1000)} ms at {at} s (limit {a.stall_ms} ms)")
                break
            if code != 200:
                problems.append(f"health answered {code} at {at} s")
                break
            if landed is None and os.path.exists(plugin):
                landed = at
            if landed is not None and time.monotonic() - t0 > landed + AFTER_SECS:
                break
            time.sleep(0.25)
        if landed is None and not problems:
            if get(REGISTRY, "/@opencode-ai%2fplugin/latest", 10)[0] == 200:
                problems.append(f"plugin install did not land in {a.secs} s although the npm registry answers")
            else:
                notes.append("npm registry not reachable: stalls judged without the plugin install")
        elif landed is not None:
            notes.append(f"plugin installed at {landed} s")
    except NotUp:
        pass
    finally:
        ts = time.monotonic()
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(15)
                notes.append(f"stopped {round(time.monotonic() - ts, 1)} s after SIGTERM")
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(5)
                problems.append("server did not stop within 15 s of SIGTERM")
        else:
            problems.append(f"server exited early with code {proc.returncode} (log: {work}/serve.log)")
            a.keep = True
        log.close()

    verdict = "FAIL" if problems else "PASS"
    print(f"{verdict} fresh start  |  " + "; ".join(problems + notes))
    print(json.dumps({"verdict": verdict, "problems": problems, "notes": notes, "slow": slow,
                      "work": work if a.keep or problems else None}))
    if not (a.keep or problems):
        shutil.rmtree(work, ignore_errors=True)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
