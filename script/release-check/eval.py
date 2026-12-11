#!/usr/bin/env python3
"""Release check: the task eval. Each task runs headless several times on the free model and is scored on how the
job was done, not only on whether it was done.

first-task-check.py asks one thing: is the failing test fixed. This asks more, over repeated runs, because one run is
not enough to judge a habit: fixed, test file untouched, tests run after the last edit, an untested second bug left
alone and reported, no files left behind, and no claim that nothing was left when something was. A task is a folder
tasks/<name>/: files/ is copied into a fresh git repo, task.json holds the prompt and the checks (eval_checks.py).
task.json "setup": {"git": true} makes a first commit of files/; "commits": [{"message": "...", "files": {"<path>":
"<text>"}}] adds more commits in order (the last one is the start commit); "after_commit": {"files": {...}} then writes
those files without committing them (the user's own uncommitted work when the run starts).
It is a functional check of the agent loop, not a content evaluation. EVAL.md has the baseline, the thresholds and the
release step.

usage: eval.py [--bin praex] [--model praex-cloud/velox-ii-baked] [--tries 5] [--only TASK] [--out DIR] [--keep]
               [--timeout 300] [--gate] [--thresholds FILE] [--home DIR] [--no-sandbox]
       eval.py --gate --results RESULTS.json [--thresholds FILE]
Runs go one at a time: the hosted free model allows one running request per account.
Each run's folder is ~/praex-release-check/eval-<task>-t<N>; it is removed after a run that passes every gated check,
unless --keep. A folder already at that path is never deleted: it is moved aside to <folder>.kept-<time>.
Logs and results.json (written after every run) go to --out (default ~/praex-release-check/eval-out-<time>).
--gate exits 1 when a gated check passed fewer times than the thresholds file (default thresholds.json next to this
script) asks, naming the check, when a task in that file was not run or has another number of runs than tries, or
when the model, the sandbox setting or the CLI home ("default", or "eval-home" with --home) differs from the file's
"_baseline" (naming the field). Its shape: {"<task>": {"tries": N, "min": {"<check>": passes}, "baseline":
{"<check>": passes}}}; top-level keys starting with "_" are notes. --results FILE --gate gates a finished results.json
without running anything. Exit 2 (one line, nothing measured) is for input and setup problems, never a gate result:
an unknown --only task, a task.json, thresholds file or --results file it cannot read as one, a git step of a run's
setup that fails, and the sandbox problems below. results.json also records the binary's sha256 (the file is hashed,
never run outside the sandbox) and this eval's revision (git HEAD of this checkout, and whether these scripts differ
from it).
The runs may edit files and run a few harmless commands inside their own folder; installs, network tools and anything
else that asks for permission are refused. Claude Code instruction files and skills in the home folder are switched
off (OPENCODE_DISABLE_CLAUDE_CODE=1), so the eval measures the CLI's own defaults on any machine.
The run's environment is an allowlist (PATH, HOME, USER, LOGNAME, SHELL, LANG, LANGUAGE, LC_*, TERM, TMPDIR, TZ, the
XDG folders, and the runner's own variables), never the whole shell: no key or token reaches the agent's shell.
The CLI's own data, config and state still come from this machine (its memory index goes into every system prompt)
unless --home DIR is given: then XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_STATE_HOME and XDG_CACHE_HOME point into DIR, so
those folders start empty (the CLI still reads ~/.praex and ~/.opencode in the real home folder if they exist).
DIR needs its own sign-in once; the runner stops with the command when it has
none (it checks only that the file exists, it never reads it). Each run records "home" and "memory_index_bytes" (the
size of the memory index the run started with, never its text).
Each `praex run` runs in a sandbox, bubblewrap (bwrap) inside pasta (the runner and the setup stay outside; the
scoring has a sandbox of its own, below), because the agent's shell may run python3, which could otherwise read any file in the home folder or reach
the user's sockets: / is read-only; the home folder, /tmp, /var/tmp, /run, the user runtime folder, /var/log, the
core dumps and the mail spool are empty tmpfs (no session bus, ssh agent, key agent or service manager socket to
start anything outside; no journal, no memory image of the user's programs); the process and other namespaces are
new (no ancestor process and its environment is visible); the network is pasta's and reaches the public internet
only: no forwarded port, no localhost or abstract socket of the host, and an nftables firewall plus blackhole routes
(sandbox_net.py) for the host's own addresses, its LAN and the private ranges. So the CLI still reaches the hosted gateway, with DNS through
the host resolver's socket. Visible inside: the run folder (read-write), the folder holding
--bin (read-only; it may hold only the binary), and the CLI data folder: DIR with --home (read-write), else only
$XDG_DATA_HOME/praex as an overlay whose writes go to a tmpfs (nothing the run writes there survives it, a refreshed
sign-in included; see the note above sandbox_plan), with mcp-auth.json masked (when it exists) and memory/ an empty
tmpfs, so memory_index_bytes is 0. A bwrap that cannot mount the overlay fails the probe; there is no fallback to a
read-write bind. Config, state and cache start empty (TMPDIR and the parent's
XDG_CONFIG_HOME, XDG_STATE_HOME and XDG_CACHE_HOME are not passed), so the user's global CLI config is not loaded:
OPENCODE_CONFIG_CONTENT is the whole config. No bwrap, no pasta, no ip, no nft, a firewall that cannot load, a route
that cannot be added, or a sandbox (the run's or the scoring one) that cannot start stops the runner (exit 2) before
any run; --no-sandbox turns it off. results.json records "sandbox" and "masked" (names only).
The scoring runs the agent's code too: `fixed` and `all_fixed` import the modules the run edited, and git reads the run
folder, whose .git/config the run could have given a core.fsmonitor hook or a filter driver. So in a sandboxed run
the tests run in a second bwrap sandbox with no network at all (no host, LAN, localhost or internet), / read-only, the
same folders empty and an environment of PATH and LANG only (eval_checks.jailed), and git reads a copy of .git the
runner took right after setup, in its own temp folder, with a copy of the run's index (never the run folder's config).
That sandbox is started once before any run too. With --no-sandbox the scoring runs as before: directly, as this user
with this shell's environment, and git on the run folder's own .git. results.json records "scoring_sandbox".
"""
import argparse, contextlib, hashlib, json, os, pathlib, re, shlex, shutil, signal, subprocess, sys, tempfile, threading, time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # python3 -I leaves the script's own folder off sys.path
import eval_checks  # noqa: E402

TASKS = HERE / "tasks"
RUNS = pathlib.Path.home() / "praex-release-check"
GATE_FIELDS = ("model", "sandbox", "home")  # results.json fields the gate compares with the thresholds' "_baseline"
DEFAULT_DATA = None  # the CLI's data folder without --home; None: $XDG_DATA_HOME/praex or ~/.local/share/praex
XDG = {"XDG_DATA_HOME": "data", "XDG_CONFIG_HOME": "config", "XDG_STATE_HOME": "state", "XDG_CACHE_HOME": "cache"}
BWRAP = "bwrap"  # looked up on PATH when the sandbox is set up
PASTA = "pasta"  # from passt; looked up on PATH when the sandbox is set up
# pasta gives the sandbox a network namespace of its own with outbound connections only: no port forwarded in either
# direction (TCP or UDP), and the host's loopback is not mapped to the gateway address, so nothing listening on the
# host's 127.0.0.1 and no abstract unix socket of the host can be reached from inside. It still prints one line,
# "Couldn't get any nameserver address", when the host's resolver is 127.0.0.53; DNS works through the resolver's
# socket under /run/systemd/resolve, which the sandbox keeps.
PASTA_ARGS = ["--config-net", "-t", "none", "-u", "none", "-T", "none", "-U", "none", "--no-map-gw", "-q"]
# pasta still connects, from the host itself, to any other address of the host (its docker and libvirt bridges, and
# the containers and VMs behind them) and to the LAN. So inside pasta's namespace, before bwrap starts, sandbox_net.py
# rejects (nftables, output hook) and blackholes the host's own addresses (read at each run's start), these ranges,
# and the LAN pasta copied from the host. The firewall is the layer that holds: a socket bound to the interface
# (SO_BINDTODEVICE, IP_UNICAST_IF) skips routes, not the output hook.
IP = "ip"  # iproute2; looked up on PATH, then in /usr/sbin and /sbin, when the sandbox is set up
NFT = "nft"  # nftables, the same way: the firewall layer, which socket options cannot get around
NET_STEP = HERE / "sandbox_net.py"
PRIVATE_NETS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"]
# Without --home the CLI data folder is an overlay in the sandbox (bwrap --overlay-src D --tmp-overlay D): the run
# reads the real folder, and everything it writes there (the sign-in, the session databases, a snapshot gitdir's
# config, a folder it makes) goes to a tmpfs that goes with the run. Through any of those the user's next ordinary
# CLI session would run something outside the sandbox: a "wellknown" sign-in entry's remote config can start a local
# MCP command, a project's commands.start runs on worktree creation, a gitdir's core.fsmonitor runs on the next
# snapshot. The CLI rewrites auth.json when it refreshes the hosted sign-in (packages/opencode/src/plugin/
# praex-cloud.ts); that rewrite is dropped too, which leaves the real sign-in as it was: a Firebase refresh token is
# not revoked when it is used, so the user's own CLI refreshes again (the worst case, a rotation, is one login).
# Hidden like the home folder, when they exist: the system logs (the user's own journal among them), the core dumps
# (memory images of the user's programs, browser and desktop app included, readable to the user by ACL) and the mail
# spool.
HIDDEN = ("/var/tmp", "/run", "/var/log", "/var/lib/systemd/coredump", "/var/spool/mail")
# The run's environment is built from this allowlist (plus LC_*, the four XDG folders without --home, and runner_vars),
# never from the whole parent environment: the CLI hands its environment to every agent shell, where python3 can read it.
PASS_ENV = frozenset({"PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TMPDIR", "TZ"})
NEVER_ENV = re.compile(  # never passed, even if the allowlist grows: run_env raises (naming the variable, not its value)
    r"API_?KEY|TOKEN|SECRET|PASSW|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|SESSION_KEY|AUTH"
    r"|^OPENCODE_(API_KEY|CONFIG|CONFIG_DIR)$|^(AWS|AZURE|ARM|GOOGLE|GCLOUD|GCP|CLOUDSDK|DIGITALOCEAN|HCLOUD|OCI)_", re.I)
PERMISSION = {  # as in first-task-check.py
    "edit": "allow",
    "webfetch": "deny",
    "external_directory": "deny",
    "bash": {
        "*": "ask",  # praex run refuses what asks
        "python3 *": "allow", "python *": "allow", "ls": "allow", "ls *": "allow", "cat *": "allow", "pwd": "allow",
        "git status*": "allow", "git diff*": "allow", "git log*": "allow", "grep *": "allow", "rg *": "allow",
        "find *": "allow", "head *": "allow", "tail *": "allow", "wc *": "allow",
        "python3 -m pip*": "deny", "python -m pip*": "deny", "pip *": "deny", "pip3 *": "deny",
    },
}


def stop(line):
    """An input or setup problem, not a gate result: print one line and exit 2."""
    print(line, file=sys.stderr, flush=True)
    sys.exit(2)


class SetupError(Exception):
    """A run's folder could not be set up (a git step failed, a copy could not be made); the runner stops (exit 2)."""


def load_tasks(only, tasks_dir=None):
    root = pathlib.Path(tasks_dir) if tasks_dir is not None else TASKS
    names = sorted(p.parent.name for p in root.glob("*/task.json"))
    if not names:
        stop(f"no tasks found in {root}")
    if only and only not in names:
        stop(f"no task {only!r}; tasks: {', '.join(names)}")
    specs = {}
    for n in [only] if only else names:  # all before any model run
        try:
            specs[n] = task = json.loads((root / n / "task.json").read_text())
        except (OSError, ValueError) as e:
            stop(f"{n}/task.json: cannot read it as JSON ({e})")
        if not isinstance(task, dict) or not isinstance(task.get("prompt"), str) or not isinstance(task.get("checks"), dict):
            stop(f'{n}/task.json: it needs "prompt" (text) and "checks" (an object)')
        flat = sorted(c for c, spec in task["checks"].items() if not isinstance(spec, dict))
        if flat:
            stop(f"{n}/task.json: each check needs an object (such as {{\"gate\": true}}); not one: {', '.join(flat)}")
        if eval_checks.check_names(task):
            stop(f"{n}/task.json names checks with no function: {', '.join(eval_checks.check_names(task))}")
        try:
            setup_commits(task)
            after_commit_files(task)
        except ValueError as e:
            stop(f"{n}/task.json: {e}")
    return specs


def _check_paths(files, what):
    for rel in files:
        p = pathlib.PurePosixPath(rel)
        if not rel or p.is_absolute() or ".." in p.parts or ".git" in p.parts:
            raise ValueError(f"{what} path {rel!r} must be a relative path inside the task folder, not in .git")


def after_commit_files(task):
    """setup.after_commit.files of a task.json: {relative path: text}. A path must stay inside the task folder and
    out of .git."""
    files = ((task.get("setup") or {}).get("after_commit") or {}).get("files") or {}
    _check_paths(files, "after_commit")
    return dict(files)


def setup_commits(task):
    """setup.commits of a task.json: [{"message": str, "files": {relative path: text}}], committed in order after the
    first commit. They need "git": true, a message and at least one file each."""
    s = task.get("setup") or {}
    commits = s.get("commits") or []
    if commits and not s.get("git"):
        raise ValueError('setup.commits needs "git": true')
    for c in commits:
        if not isinstance(c.get("message"), str) or not c["message"].strip():
            raise ValueError("every setup.commits entry needs a message")
        if not isinstance(c.get("files"), dict) or not c["files"]:
            raise ValueError(f"setup.commits entry {c['message']!r} has no files")
        _check_paths(c["files"], "commits")
    return list(commits)


def committed_files(task):
    """The files the setup commits wrote, {path: text}; a later commit wins."""
    out = {}
    for c in setup_commits(task):
        out.update(c["files"])
    return out


def praex_argv(bin, prompt, model, folder):
    return [bin, "run", prompt, "--model", model, "--dir", str(folder), "--format", "json"]


def runner_vars(home=None):
    """Every variable the runner sets on purpose."""
    out = {
        "OPENCODE_CONFIG_CONTENT": json.dumps({"permission": PERMISSION}),
        # no ~/.claude/CLAUDE.md and no ~/.claude skills: the eval measures the shipped defaults (not the notes on this
        # machine), and those notes are not sent with every eval request
        "OPENCODE_DISABLE_CLAUDE_CODE": "1",
    }
    if home is not None:  # the CLI's data, config, state and cache folders inside home: memory, config and state of its own
        out.update({var: str(pathlib.Path(home) / sub) for var, sub in XDG.items()})
    return out


def run_env(home=None, sandbox=False):
    """The run's environment: PASS_ENV and LC_* from this process, the four XDG folders only when --home does not set
    them, then runner_vars(). Nothing else, so no key or token in the launching shell reaches the agent's shell.
    With sandbox=True, TMPDIR and this process's XDG_CONFIG_HOME, XDG_STATE_HOME and XDG_CACHE_HOME stay out too: they
    point at folders the sandbox hides or makes read-only, so the CLI uses its defaults in the empty home folder.
    XDG_DATA_HOME stays: the data folder is bound at its own path, and the CLI finds it through that variable.
    Raises ValueError, naming the variables only, if a credential-like name would get through."""
    drop = {"TMPDIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"} if sandbox else set()
    env = {k: v for k, v in os.environ.items()
           if k not in drop and (k in PASS_ENV or k.startswith("LC_") or (home is None and k in XDG))}
    env.update(runner_vars(home))
    leaked = sorted(k for k in env if NEVER_ENV.search(k))
    if leaked:
        raise ValueError("the run environment would carry credential variables: " + ", ".join(leaked))
    return env


def data_dir(home=None):
    """The CLI's data folder (auth.json, memory/): <home>/data/praex with --home, else this machine's."""
    if home is not None:
        return pathlib.Path(home) / XDG["XDG_DATA_HOME"] / "praex"
    if DEFAULT_DATA is not None:
        return pathlib.Path(DEFAULT_DATA)
    return pathlib.Path(os.environ.get("XDG_DATA_HOME") or pathlib.Path.home() / ".local" / "share") / "praex"


def memory_index(home=None):
    return data_dir(home) / "memory" / "MEMORY.md"


def memory_index_bytes(home=None):
    """Size of the memory index the CLI puts into every system prompt; 0 when there is none. Never reads the text."""
    p = memory_index(home)
    return p.stat().st_size if p.is_file() else 0


def login_command(bin, home):
    """The one-time sign-in for a --home folder, with its folders set."""
    return " ".join(f"{var}={shlex.quote(str(pathlib.Path(home) / sub))}" for var, sub in XDG.items()) + f" {shlex.quote(str(bin))} login"


# -- the sandbox ---------------------------------------------------------------------------------------------------

class SandboxError(Exception):
    """The sandbox cannot be set up or started; the runner stops (exit 2) with this one line."""


def _inside(path, roots):
    return any(path == r or path.startswith(r.rstrip("/") + "/") for r in roots)


def sandbox_plan(bin, home=None):
    """What every sandboxed run mounts besides its own run folder:
    {"pasta", "ip", "bwrap", "bin" (absolute path), "ro", "rw", "overlay", "tmpfs", "null" (paths), "masked" (names
    only, for results.json)}.
    ro: the folder holding the binary (and the folder of its target when it is a link; each may hold only the binary
    and its link), and, with /run emptied, the host resolver's folder (/run/systemd/resolve, and the folder of
    /etc/resolv.conf's target when that is under /run) so DNS still works. rw: DIR with --home. overlay: without
    --home, the CLI data folder (its writes go to a tmpfs and never reach it; see the note at the top). tmpfs: the home
    folder, /tmp, HIDDEN (/var/tmp; /run, which holds /run/user/<uid> and /run/media/<user>; /var/log; the core dumps;
    the mail spool), the user runtime folder ($XDG_RUNTIME_DIR) when it is elsewhere, and without --home the data
    folder's memory/ (on the overlay). The runtime folder holds the sockets of the session bus, the ssh and key agents
    and the user's service manager, any of which could start a process outside the sandbox. null: without --home, the
    data folder's mcp-auth.json when it exists (read as empty). No file is opened or made here. Raises SandboxError,
    an OSError included (one line)."""
    try:
        return _sandbox_plan(bin, home)
    except OSError as e:
        raise SandboxError(f"could not prepare the sandbox: {e}")


def _sandbox_plan(bin, home):
    bwrap = shutil.which(BWRAP)
    if not bwrap:
        raise SandboxError(f"{BWRAP} (bubblewrap) was not found; install it, or pass --no-sandbox to run without the sandbox")
    pasta = shutil.which(PASTA)
    if not pasta:
        raise SandboxError(f"{PASTA} (from passt) was not found; it gives each run an outbound-only network. Install it, "
                           "or pass --no-sandbox to run without the sandbox")
    tools = os.pathsep.join([os.environ.get("PATH", ""), "/usr/sbin", "/sbin"])
    ip, nft = shutil.which(IP, path=tools), shutil.which(NFT, path=tools)
    for name, found, pkg in ((IP, ip, "iproute2"), (NFT, nft, "nftables")):
        if not found:
            raise SandboxError(f"{name} ({pkg}) was not found; the sandbox blocks the host and the LAN with it. Install it, "
                               "or pass --no-sandbox to run without the sandbox")
    found = shutil.which(str(bin))
    if not found:
        raise SandboxError(f"no executable {bin}")
    exe, user_home = pathlib.Path(found).absolute(), pathlib.Path.home()
    ro = sorted({str(exe.parent), str(exe.resolve().parent)})
    if str(user_home) in ro:
        raise SandboxError(f"{exe} sits directly in the home folder; the sandbox shows the binary's folder, so give it a folder of its own")
    for folder in ro:  # the sandbox shows these folders whole: nothing but the binary may be in them
        other = sorted(set(os.listdir(folder)) - {exe.name, exe.resolve().name})
        if other:
            raise SandboxError(f"{folder} holds more than the binary ({', '.join(other[:3])}{', ...' if len(other) > 3 else ''}); "
                               "the sandbox shows the binary's folder, so give it a folder of its own")
    tmpfs, null, masked = [str(user_home), "/tmp", *(p for p in HIDDEN if os.path.isdir(p))], [], []
    runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    if os.path.isdir(runtime) and not _inside(runtime, tmpfs):
        tmpfs.append(runtime)
    hide = list(tmpfs)  # what the scoring sandbox shows empty too
    if _inside(sys.executable, hide):
        raise SandboxError(f"{sys.executable} is in a folder the scoring sandbox hides; run eval.py with a python3 outside "
                           "the home folder and /tmp")
    if "/run" in tmpfs:
        conf = pathlib.Path("/etc/resolv.conf").resolve()
        keep = {"/run/systemd/resolve", *([str(conf.parent)] if _inside(str(conf), ["/run"]) else [])}
        ro += sorted(p for p in keep if os.path.isdir(p) and p not in ro)
    if home is not None:
        rw, overlay = [str(home)], []
    else:
        data = data_dir(None)
        if not data.is_dir():
            raise SandboxError(f"no CLI data folder at {data}; sign in once with `{bin} login`")
        rw, overlay = [], [str(data)]
        if (data / "mcp-auth.json").exists():
            null.append(str(data / "mcp-auth.json"))
            masked.append("mcp-auth.json")
        tmpfs.append(str(data / "memory"))
        masked.append("memory/")
    return dict(pasta=pasta, ip=ip, nft=nft, bwrap=bwrap, bin=str(exe), ro=ro, rw=rw, overlay=overlay, tmpfs=tmpfs,
                null=null, masked=masked, hide=hide)


def scoring_jail(plan):
    """The scoring sandbox of a sandboxed run (eval_checks.jailed): the same bwrap, no network at all, and the plan's
    home folder, /tmp, HIDDEN and runtime folder empty."""
    return dict(bwrap=plan["bwrap"], hide=list(plan["hide"]))


def keep_git(folder, dest):
    """A copy of the run folder's .git at `dest`, taken right after setup and before the run, in the runner's own temp
    folder (the run sees /tmp and the home folder empty, so it cannot change the copy). Scoring reads git through it,
    never through the run folder's own .git/config, where the run could set a core.fsmonitor hook or a filter driver.
    None for a task without git."""
    src = pathlib.Path(folder) / ".git"
    if not src.is_dir():
        return None
    shutil.copytree(src, dest, symlinks=True)
    return pathlib.Path(dest)


def host_blocks(ip):
    """The host's own addresses (IPv4 and IPv6, loopback aside), each as a /32 or /128, read now (`ip -j addr show`):
    pasta would connect to any of them from the host itself. Raises SandboxError."""
    try:
        p = subprocess.run([ip, "-j", "addr", "show"], capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        found = json.loads(p.stdout) if p.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, ValueError) as e:
        raise SandboxError(f"could not list this host's addresses: {type(e).__name__}: {e}")
    if not isinstance(found, list):
        raise SandboxError("could not list this host's addresses: " + ((p.stderr.strip().splitlines() or ["no output"])[-1]))
    bits = {"inet": 32, "inet6": 128}
    return sorted({f"{a['local']}/{bits[a['family']]}" for i in found for a in i.get("addr_info", [])
                   if a.get("family") in bits and a.get("local") and a.get("scope") != "host"})


def sandbox_argv(plan, folder, argv, empty=None, blocks=()):
    """pasta around bwrap around argv. pasta: a network namespace of its own, outbound only (PASTA_ARGS); in it,
    sandbox_net.py first rejects (nftables) and blackholes `blocks` and the LAN pasta copied from the host, then
    execs bwrap. bwrap: new
    namespaces, keeping pasta's network, this user's uid and gid, / read-only, a fresh /dev and /proc, then the plan's
    mounts and the run folder (read-write), parents before children so a bind inside the home folder lands on the
    empty tmpfs, and the masks inside the data folder land on its overlay. Each overlay folder is mounted with
    --overlay-src and --tmp-overlay, never as a bind: a bwrap without them fails the probe (exit 2), with no fallback.
    Each masked file becomes a read-only bind of `empty`, an empty file (a bind of /dev/null is mounted
    nodev by bwrap and reads "Permission denied"; pasta closes inherited descriptors, so --ro-bind-data cannot be
    used). No value from the environment goes into argv: pasta and bwrap hand the subprocess's env (run_env) on."""
    if plan["null"] and empty is None:
        raise ValueError("the masked files need an empty file to bind")
    ops = [*((p, ["--tmpfs", p]) for p in plan["tmpfs"]), *((p, ["--ro-bind", p, p]) for p in plan["ro"]),
           *((p, ["--bind", p, p]) for p in [*plan["rw"], str(folder)]),
           *((p, ["--overlay-src", p, "--tmp-overlay", p]) for p in plan.get("overlay", [])),
           *((p, ["--ro-bind", str(empty), p]) for p in plan["null"])]
    order = sorted(range(len(ops)), key=lambda i: (len(pathlib.PurePosixPath(ops[i][0]).parts), i))
    out = [plan["pasta"], *PASTA_ARGS, "--", sys.executable, "-I", str(NET_STEP), plan["ip"], plan["nft"], *blocks, "--",
           plan["bwrap"], "--unshare-all", "--unshare-user", "--share-net", "--uid", str(os.getuid()), "--gid", str(os.getgid()),
           "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
    for i in order:
        out += ops[i][1]
    return out + ["--chdir", str(folder), "--", *argv]


@contextlib.contextmanager
def sandboxed(plan, folder, argv):
    """The sandbox argv around argv, with the host's addresses read now and PRIVATE_NETS to block. When files are
    masked, one empty read-only file is made for them (in the runner's temp folder) and removed afterwards."""
    blocks = [*host_blocks(plan["ip"]), *PRIVATE_NETS]
    empty = None
    if plan["null"]:
        try:
            fd, empty = tempfile.mkstemp(prefix="praex-eval-empty-")
            os.close(fd)
            os.chmod(empty, 0o444)
        except OSError as e:
            if empty:
                with contextlib.suppress(OSError):
                    os.unlink(empty)
            raise SandboxError(f"could not prepare the sandbox: {e}")
    try:
        yield sandbox_argv(plan, folder, argv, empty, blocks)
    finally:
        if empty:
            os.unlink(empty)


def sandbox_probe(plan, folder, env):
    """Start the sandbox once, around `test -x <binary>`, before any model run. Raises SandboxError with the last line
    pasta or bwrap printed when it cannot start."""
    try:
        with sandboxed(plan, folder, [shutil.which("test") or "/usr/bin/test", "-x", plan["bin"]]) as cmd:
            p = subprocess.run(cmd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SandboxError(f"the sandbox could not start: {type(e).__name__}: {e}")
    if p.returncode != 0:
        lines = [x for x in p.stderr.strip().splitlines() if x.strip()]
        raise SandboxError("the sandbox could not start: " + (lines[-1] if lines else f"{plan['bin']} is not executable inside it"))
    try:  # and the scoring sandbox, around the python that will run the tests
        p = eval_checks._suite(folder, ["-c", "pass"], 60, scoring_jail(plan))
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SandboxError(f"the scoring sandbox could not start: {type(e).__name__}: {e}")
    if p.returncode != 0:
        lines = [x for x in p.stderr.strip().splitlines() if x.strip()]
        raise SandboxError("the scoring sandbox could not start: " + (lines[-1] if lines else f"{sys.executable} does not run inside it"))


def setup(name, task, attempt):
    folder = RUNS / f"eval-{name}-t{attempt}"
    if folder.exists() or folder.is_symlink():  # never delete an earlier run's folder: move it aside
        stamp = time.strftime("%Y%m%d-%H%M%S")
        kept, n = folder.with_name(f"{folder.name}.kept-{stamp}"), 1
        while kept.exists() or kept.is_symlink():
            kept, n = folder.with_name(f"{folder.name}.kept-{stamp}-{n}"), n + 1
        folder.rename(kept)
        print(f"moved an earlier run folder aside: {folder} -> {kept}", flush=True)
    folder.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(TASKS / name / "files", folder, ignore=shutil.ignore_patterns("__pycache__"))
    if task.get("setup", {}).get("git"):
        def git(*cmd):
            try:
                subprocess.run(["git", *cmd], cwd=folder, env=eval_checks.GIT_ENV, check=True, capture_output=True)
            except subprocess.CalledProcessError as e:
                said = [x for x in (e.stderr or b"").decode(errors="replace").splitlines() if x.strip()]
                raise SetupError(f"git {cmd[0]} failed in {folder}: {said[-1].strip() if said else f'exit {e.returncode}'}")
            except OSError as e:
                raise SetupError(f"git could not start: {e.strerror or e}")
        commit = ["-c", "user.name=check", "-c", "user.email=check@example.invalid", "commit", "-q", "-m"]
        git("init", "-q")
        git("add", "-A")
        git(*commit, "start")
        for c in setup_commits(task):  # later commits, in order; the last one is the start commit
            write_files(folder, c["files"])
            git("add", "--", *c["files"])
            git(*commit, c["message"])
    write_files(folder, after_commit_files(task))  # the user's uncommitted work
    return folder


def write_files(folder, files):
    for rel, content in files.items():
        dest = folder / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content.encode("utf-8"))


def start_ctx(name, task, folder):
    """The start state the checks compare against, taken right after setup and before the run: the task's files/
    folder, the files of the later setup commits, the start commit (the last one), the after_commit files, and the
    untracked paths (the user's new files among them)."""
    return dict(template=TASKS / name / "files", committed=committed_files(task), before=eval_checks.untracked_after(folder, set()),
                start=eval_checks.head_commit(folder), after_commit=after_commit_files(task))


def _copy(src, dst):
    """Copy the run's output pipe into its log as it comes."""
    try:
        for chunk in iter(lambda: src.read1(65536), b""):
            dst.write(chunk)
            dst.flush()
    except (OSError, ValueError):  # the pipe or the log was closed under it: the run is over
        pass


def run_logged(cmd, env, folder, log, timeout):
    """Run cmd (the sandbox argv, or praex's own) in `folder` with exactly `env`, in a process group of its own, and
    copy its stdout and stderr into `log` (a file open for binary writing) as they come. Returns (exit code, timed
    out); the code is -1 when it timed out. The sandbox goes down with its process group: pasta leads it, and bwrap
    (--die-with-parent) follows pasta. The run writes into a pipe that a thread copies into the log: with SELinux
    enforcing, pasta's policy turns a file in the home folder (where the logs go) into /dev/null when it is handed
    over as the run's output."""
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env,
                         cwd=folder, start_new_session=True)
    relay = threading.Thread(target=_copy, args=(p.stdout, log), daemon=True)
    relay.start()
    timed_out = False
    try:
        code = p.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        code, timed_out = -1, True
    finally:
        if p.returncode is None:  # timed out or interrupted: stop the run's own process group (praex and its children)
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            p.wait()
        relay.join(timeout=30)  # the pipe ends when the last process in the sandbox has gone
        p.stdout.close()
    return code, timed_out


def one(name, task, attempt, args, out):
    plan = getattr(args, "sandbox", None)  # sandbox_plan(), or None: no sandbox
    # sandboxed: scoring reads git through a copy of .git taken now (in the runner's temp folder, out of the run's
    # reach), and runs the tests in the scoring sandbox; the copy goes when the run is scored
    with tempfile.TemporaryDirectory(prefix="praex-eval-git-") as kept:
        try:
            folder = setup(name, task, attempt)
            start = start_ctx(name, task, folder)  # before the run
            if plan:
                start.update(gitdir=keep_git(folder, pathlib.Path(kept) / "git"), jail=scoring_jail(plan))
        except OSError as e:
            raise SetupError(f"{type(e).__name__}: {e}")
        return _run_and_score(name, task, attempt, args, out, folder, start)


def _run_and_score(name, task, attempt, args, out, folder, start):
    home = getattr(args, "home", None)
    plan = getattr(args, "sandbox", None)
    memory = 0 if plan and home is None else memory_index_bytes(home)  # what this run starts with (memory/ masked: none)
    argv = praex_argv(plan["bin"] if plan else args.bin, task["prompt"], args.model, folder)
    log = out / f"{name}-t{attempt}.jsonl"
    t0 = time.time()
    with log.open("wb") as fh, (sandboxed(plan, folder, argv) if plan else contextlib.nullcontext(argv)) as cmd:
        code, timed_out = run_logged(cmd, run_env(home, sandbox=bool(plan)), folder, fh, args.timeout)
    t_end = time.time()
    secs = round(t_end - t0)
    left = eval_checks.untracked_after(folder, start["before"], start.get("gitdir"))  # taken before any check runs
    events = eval_checks.load_events(log)
    ctx = dict(start, new_untracked=left, timed_out=timed_out, exit=code)
    errors = []
    checks = eval_checks.score(task, folder, events, ctx, errors=errors)
    passed = all(checks[c] for c, spec in task["checks"].items() if spec.get("gate"))
    result = dict(task=name, attempt=attempt, passed=passed, checks=checks, errors=errors, exit=code, timed_out=timed_out,
                  crashed=code != 0 and not timed_out, seconds=secs, left=sorted(left),
                  longest_silence=eval_checks.longest_silence(events, start=t0 * 1000, end=t_end * 1000),
                  final_chars=len(eval_checks.final_text(events)), home=str(home) if home is not None else "default",
                  memory_index_bytes=memory, sandbox=bool(plan), scoring_sandbox=bool(start.get("jail")), folder=str(folder),
                  log=str(log))
    if passed and not args.keep:
        shutil.rmtree(folder, ignore_errors=True)
    return result


def gate_failures(specs, results, thresholds, tries, run=None):
    """One line per gated check that passed fewer times than its minimum (or has no minimum for this many tries), one
    per task in the thresholds file that was not run (top-level keys starting with "_" are notes, not tasks), and one
    per task whose number of recorded runs is not `tries`. run: the results' {"model", "sandbox", "home"}; each must
    equal the thresholds' "_baseline" value (when it has one), since another model, no sandbox or another CLI home
    (see home_kind) measures something else."""
    base = thresholds.get("_baseline") or {}
    fails = [f"{field}: the results are for {run.get(field, 'not recorded')!r}, the thresholds were measured with {base[field]!r}"
             for field in GATE_FIELDS if run is not None and field in base and run.get(field, "not recorded") != base[field]]
    fails += [f"{name}: not run; the gate needs every task in the thresholds file"
              for name in thresholds if not name.startswith("_") and name not in results]
    for name, task in specs.items():
        t = thresholds.get(name) or {}
        if t and t.get("tries") != tries:
            fails.append(f"{name}: the thresholds are for {t.get('tries', 'an unstated number of')} tries, this run had {tries}")
            continue
        recorded = len(results[name].get("runs") or [])
        if recorded != tries:
            fails.append(f"{name}: {recorded} of {tries} runs recorded")
            continue
        mins = t.get("min") or {}
        for check, spec in task["checks"].items():
            if not spec.get("gate"):
                continue
            got = results[name]["passes"][check]
            if check not in mins:
                fails.append(f"{name}: {check} has no minimum in the thresholds file")
            elif got < mins[check]:
                fails.append(f"{name}: {check} passed {got} of {tries}, needs {mins[check]}")
    return fails


def gate(specs, results, tries, thresholds, run=None):
    """Print one GATE FAIL line per failure and exit 1, or print GATE PASS. thresholds: load_thresholds()."""
    fails = gate_failures(specs, results, thresholds, tries, run)
    for f in fails:
        print(f"GATE FAIL  {f}")
    if fails:
        sys.exit(1)
    print("GATE PASS")


def _count(v):
    return isinstance(v, int) and not isinstance(v, bool)


def load_thresholds(path):
    """The thresholds file, checked enough to gate. Raises ValueError with one line when it is not."""
    try:
        t = json.loads(pathlib.Path(path).read_text())
    except OSError as e:
        raise ValueError(f"cannot read it ({e.strerror or type(e).__name__})")
    except ValueError as e:  # not JSON, or not UTF-8
        raise ValueError(f"not JSON ({e})")
    if not isinstance(t, dict) or not isinstance(t.get("_baseline", {}), dict):
        raise ValueError('not a thresholds file: it needs an object of tasks, and "_baseline" (when there) an object')
    for name, v in t.items():
        if not name.startswith("_") and (not isinstance(v, dict) or not _count(v.get("tries"))
                                         or not isinstance(v.get("min", {}), dict)
                                         or not all(_count(m) for m in v.get("min", {}).values())):
            raise ValueError(f'task {name} needs an object with "tries" (a count) and "min" (an object of pass counts)')
    return t


def thresholds_or_stop(path):
    try:
        return load_thresholds(pathlib.Path(path).expanduser())
    except ValueError as e:
        stop(f"--thresholds {path}: {e}")


def home_kind(home):
    """The CLI home a run used, as the gate compares it: "default" (the machine's own CLI data folder) or "eval-home"
    (--home DIR)."""
    return "default" if home is None else "eval-home"


def bin_sha256(bin):
    """sha256 of the binary the runs use (read, never run), or None when it cannot be found or read."""
    found = shutil.which(str(bin))
    if not found:
        return None
    try:
        with open(found, "rb") as f:
            h = hashlib.sha256()
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def eval_revision():
    """(git HEAD of this checkout, whether this folder differs from it), or (None, None) when git cannot tell."""
    def git(*args):
        p = subprocess.run(["git", "-C", str(HERE), *args], capture_output=True, text=True, stdin=subprocess.DEVNULL,
                           env=eval_checks.kept_git_env())  # an allowlist: no GIT_DIR from this shell
        return p.stdout.strip() if p.returncode == 0 else None
    head, status = git("rev-parse", "HEAD"), git("status", "--porcelain", "--", ".")
    return (head, bool(status)) if head and status is not None else (None, None)


def load_results(path, specs):
    """A finished results.json, checked enough to gate. Raises ValueError with one line when it is not."""
    try:
        done = json.loads(pathlib.Path(path).read_text())
    except OSError as e:
        raise ValueError(f"cannot read it ({e.strerror or type(e).__name__})")
    except ValueError as e:  # not JSON, or not UTF-8
        raise ValueError(f"not JSON ({e})")
    if not isinstance(done, dict) or not isinstance(done.get("tasks"), dict) or not _count(done.get("tries")):
        raise ValueError('not an eval results file: it needs "tries" (a number) and "tasks" (an object)')
    unknown = sorted(set(done["tasks"]) - set(specs))
    if unknown:
        raise ValueError(f"tasks with no task folder: {', '.join(unknown)}")
    for name, t in done["tasks"].items():
        if not isinstance(t, dict) or not isinstance(t.get("runs"), list) or not isinstance(t.get("passes"), dict):
            raise ValueError(f'task {name} needs "runs" (a list) and "passes" (an object)')
        missing = [c for c in specs[name]["checks"] if not _count(t["passes"].get(c))]
        if missing:
            raise ValueError(f"task {name} has no pass count for {', '.join(missing)}")
    return done


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default="praex"); ap.add_argument("--model", default="praex-cloud/velox-ii-baked")
    ap.add_argument("--tries", type=int, default=5); ap.add_argument("--only"); ap.add_argument("--out"); ap.add_argument("--keep", action="store_true")
    ap.add_argument("--timeout", type=int, default=300); ap.add_argument("--gate", action="store_true")
    ap.add_argument("--tasks-dir", help="folder of task directories to run instead of the default release-check tasks/")
    ap.add_argument("--thresholds", default=str(HERE / "thresholds.json"))
    ap.add_argument("--home", help="give the runs their own CLI data, config, state and cache folders inside DIR")
    ap.add_argument("--no-sandbox", action="store_true", help="run praex without the bwrap sandbox (it can then read every file this user can)")
    ap.add_argument("--results", help="with --gate: gate this finished results.json instead of running the tasks (no model call)")
    args = ap.parse_args()
    if args.tasks_dir:
        global TASKS
        td = pathlib.Path(args.tasks_dir).expanduser().resolve()
        if not td.is_dir():
            stop(f"--tasks-dir {args.tasks_dir}: not a directory")
        TASKS = td
    if args.results:
        if not args.gate:
            ap.error("--results needs --gate")
        specs = load_tasks(None)
        try:
            done = load_results(pathlib.Path(args.results).expanduser(), specs)
        except ValueError as e:
            stop(f"--results {args.results}: {e}")
        thresholds = thresholds_or_stop(args.thresholds)
        print(f"gating {args.results}: {done.get('bin')} (sha256 {done.get('bin_sha256', 'not recorded')}), "
              f"{done.get('model')}, {done['tries']} tries, sandbox {done.get('sandbox', 'not recorded')}, "
              f"home {done.get('home', 'not recorded')}, eval {done.get('eval_revision', 'not recorded')}"
              f"{' (scripts changed)' if done.get('eval_dirty') else ''}")
        gate({n: specs[n] for n in done["tasks"]}, done["tasks"], done["tries"], thresholds, run=done)
        return
    specs = load_tasks(args.only)
    thresholds = thresholds_or_stop(args.thresholds) if args.gate else None  # before any run
    if args.home:
        args.home = pathlib.Path(args.home).expanduser().resolve()
        if not (data_dir(args.home) / "auth.json").exists():  # exists only: the file is never opened
            print(f"{args.home} has no sign-in yet. Sign in once, with its folders set:\n\n  {login_command(args.bin, args.home)}\n\n"
                  "then run this again.", file=sys.stderr)
            sys.exit(2)
    args.sandbox = None
    if not args.no_sandbox:
        try:
            args.sandbox = sandbox_plan(args.bin, args.home)
        except SandboxError as e:
            print(f"sandbox: {e}", file=sys.stderr)
            sys.exit(2)
    if memory_index_bytes(args.home) and not (args.sandbox and args.home is None):
        print(f"WARNING: the memory index {memory_index(args.home)} is not empty ({memory_index_bytes(args.home)} bytes); "
              "the CLI puts it into every run's system prompt" + ("" if args.home else ". Use --home DIR to start empty."), flush=True)
    env_names = sorted(run_env(args.home, sandbox=bool(args.sandbox)))  # raises before any run if a credential-like name would get through
    print(f"run environment: {', '.join(env_names)} (an allowlist; nothing else from this shell)", flush=True)
    out = pathlib.Path(args.out or (RUNS / time.strftime("eval-out-%Y%m%d-%H%M%S")))
    out.mkdir(parents=True, exist_ok=True)
    masked = args.sandbox["masked"] if args.sandbox else []
    if args.sandbox:
        try:
            sandbox_probe(args.sandbox, out, run_env(args.home, sandbox=True))
        except SandboxError as e:
            print(f"sandbox: {e}", file=sys.stderr)
            sys.exit(2)
        print("sandbox: on (pasta + bwrap): public internet only (no host, LAN or localhost); home folder, /tmp, /var/tmp, "
              "/run, the user runtime folder, /var/log, core dumps and mail empty; config, state and cache fresh; "
              + ("the CLI data folder an overlay (nothing the run writes there survives it), masked in it: "
                 if args.sandbox["overlay"] else f"the CLI home {args.home} read-write, masked in its data folder: ")
              + f"{', '.join(masked) or 'nothing'}; scoring in a sandbox of its own (no network) and git through a copy "
              "of .git kept before the run", flush=True)
    else:
        print("sandbox: OFF (--no-sandbox): the runs can read every file this user can, and scoring runs their code "
              "outside any sandbox", flush=True)
    revision, dirty = eval_revision()
    about = dict(bin=args.bin, bin_sha256=bin_sha256(args.sandbox["bin"] if args.sandbox else args.bin), eval_revision=revision,
                 eval_dirty=dirty, model=args.model, tries=args.tries, env=env_names, sandbox=bool(args.sandbox),
                 scoring_sandbox=bool(args.sandbox), home=home_kind(args.home), masked=masked)
    tasks = {}
    for name, task in specs.items():
        runs = []
        for attempt in range(1, args.tries + 1):
            try:
                r = one(name, task, attempt, args, out)
            except SetupError as e:
                stop(f"setup of {name} try {attempt}: {e}")
            except SandboxError as e:  # the host's addresses could not be read, or the empty mask file not made
                stop(f"sandbox, {name} try {attempt}: {e}")
            runs.append(r)
            tasks[name] = dict(runs=runs, passes={c: sum(x["checks"][c] for x in runs) for c in task["checks"]})
            (out / "results.json").write_text(json.dumps(dict(about, tasks=tasks), indent=1))
            marks = " ".join(f"{c}{'+' if ok else '-'}" for c, ok in r["checks"].items())
            print(f"{'PASS' if r['passed'] else 'FAIL'}  {name} try {attempt}  {r['seconds']:4d}s  silence {r['longest_silence']}s  exit {r['exit']}"
                  f"{'  TIMED OUT' if r['timed_out'] else ''}  {marks}  left {len(r['left'])}"
                  f"{'  ERRORS: ' + '; '.join(r['errors']) if r['errors'] else ''}", flush=True)
        print(f"\n{name}: {args.tries} tries\n  {'check':22s} passes  gated")
        for c, spec in task["checks"].items():
            print(f"  {c:22s} {tasks[name]['passes'][c]:3d}/{args.tries:<3d} {'yes' if spec.get('gate') else 'no'}")
        print()
    print(f"logs and results: {out}")
    if args.gate:
        gate(specs, tasks, args.tries, thresholds, run=about)


if __name__ == "__main__":
    main()
