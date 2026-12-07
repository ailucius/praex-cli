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
script) asks, naming the check, or when a task in that file was not run. Its shape: {"<task>": {"tries": N, "min":
{"<check>": passes}, "baseline": {"<check>": passes}}}; top-level keys starting with "_" are notes. --results FILE
--gate gates a finished results.json without running anything.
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
Each `praex run` runs in a bubblewrap sandbox (bwrap; the runner, the setup and the scoring stay outside), because the
agent's shell may run python3, which could otherwise read any file in the home folder: / is read-only, the home
folder and /tmp are empty tmpfs, the process and other namespaces are new (no ancestor process and its environment is
visible), and the network is shared so the CLI reaches the hosted gateway. Visible inside: the run folder
(read-write), the folder holding --bin (read-only), and the CLI data folder (read-write): DIR with --home, else only
$XDG_DATA_HOME/praex (the sign-in and the session database), with mcp-auth.json masked (when it exists) and memory/
an empty tmpfs, so memory_index_bytes is 0. Config, state and cache start empty, so the user's global CLI config is
not loaded: OPENCODE_CONFIG_CONTENT is the whole config. No bwrap, or a sandbox that cannot start, stops the runner
(exit 2) before any run; --no-sandbox turns it off. results.json records "sandbox" and "masked" (names only).
"""
import argparse, contextlib, json, os, pathlib, re, shlex, shutil, signal, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # python3 -I leaves the script's own folder off sys.path
import eval_checks  # noqa: E402

TASKS = HERE / "tasks"
RUNS = pathlib.Path.home() / "praex-release-check"
DEFAULT_DATA = None  # the CLI's data folder without --home; None: $XDG_DATA_HOME/praex or ~/.local/share/praex
XDG = {"XDG_DATA_HOME": "data", "XDG_CONFIG_HOME": "config", "XDG_STATE_HOME": "state", "XDG_CACHE_HOME": "cache"}
BWRAP = "bwrap"  # looked up on PATH when the sandbox is set up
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


def load_tasks(only):
    names = sorted(p.parent.name for p in TASKS.glob("*/task.json"))
    if only and only not in names:
        sys.exit(f"no task {only!r}; tasks: {', '.join(names)}")
    specs = {n: json.loads((TASKS / n / "task.json").read_text()) for n in ([only] if only else names)}
    for n, task in specs.items():  # before any model run
        if eval_checks.check_names(task):
            sys.exit(f"{n}/task.json names checks with no function: {', '.join(eval_checks.check_names(task))}")
        try:
            setup_commits(task)
            after_commit_files(task)
        except ValueError as e:
            sys.exit(f"{n}/task.json: {e}")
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


def run_env(home=None):
    """The run's environment: PASS_ENV and LC_* from this process, the four XDG folders only when --home does not set
    them, then runner_vars(). Nothing else, so no key or token in the launching shell reaches the agent's shell.
    Raises ValueError, naming the variables only, if a credential-like name would get through."""
    env = {k: v for k, v in os.environ.items() if k in PASS_ENV or k.startswith("LC_") or (home is None and k in XDG)}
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


def sandbox_plan(bin, home=None):
    """What every sandboxed run mounts besides its own run folder:
    {"bwrap", "bin" (absolute path), "ro", "rw", "tmpfs", "null" (paths), "masked" (names only, for results.json)}.
    ro: the folder holding the binary (and the folder of its target when it is a link). rw: DIR with --home, else the
    CLI data folder. tmpfs: the home folder, /tmp, and without --home the data folder's memory/. null: without --home,
    the data folder's mcp-auth.json when it exists (read as empty). No file is opened here. Raises SandboxError."""
    bwrap = shutil.which(BWRAP)
    if not bwrap:
        raise SandboxError(f"{BWRAP} (bubblewrap) was not found; install it, or pass --no-sandbox to run without the sandbox")
    found = shutil.which(str(bin))
    if not found:
        raise SandboxError(f"no executable {bin}")
    exe, user_home = pathlib.Path(found).absolute(), pathlib.Path.home()
    ro = sorted({str(exe.parent), str(exe.resolve().parent)})
    if str(user_home) in ro:
        raise SandboxError(f"{exe} sits directly in the home folder; the sandbox shows the binary's folder, so give it a folder of its own")
    tmpfs, null, masked = [str(user_home), "/tmp"], [], []
    if home is not None:
        rw = [str(home)]
    else:
        data = data_dir(None)
        if not data.is_dir():
            raise SandboxError(f"no CLI data folder at {data}; sign in once with `{bin} login`")
        rw = [str(data)]
        if (data / "mcp-auth.json").exists():
            null.append(str(data / "mcp-auth.json"))
            masked.append("mcp-auth.json")
        tmpfs.append(str(data / "memory"))
        masked.append("memory/")
    return dict(bwrap=bwrap, bin=str(exe), ro=ro, rw=rw, tmpfs=tmpfs, null=null, masked=masked)


def sandbox_argv(plan, folder, argv, null_fds):
    """bwrap around argv: new namespaces with the network shared, / read-only, a fresh /dev and /proc, then the plan's
    mounts and the run folder (read-write), parents before children so a bind inside the home folder lands on the
    empty tmpfs. Each masked file becomes an empty read-only file read from one of `null_fds` (open on /dev/null; a
    bind of /dev/null itself is mounted nodev by bwrap and reads "Permission denied", not empty). No value from the
    environment goes into argv: bwrap hands the subprocess's env (run_env) on unchanged."""
    if len(null_fds) != len(plan["null"]):
        raise ValueError("one /dev/null descriptor per masked file")
    ops = [*((p, ["--tmpfs", p]) for p in plan["tmpfs"]), *((p, ["--ro-bind", p, p]) for p in plan["ro"]),
           *((p, ["--bind", p, p]) for p in [*plan["rw"], str(folder)]),
           *((p, ["--ro-bind-data", str(fd), p]) for p, fd in zip(plan["null"], null_fds))]
    order = sorted(range(len(ops)), key=lambda i: (len(pathlib.PurePosixPath(ops[i][0]).parts), i))
    out = [plan["bwrap"], "--unshare-all", "--share-net", "--die-with-parent", "--new-session",
           "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
    for i in order:
        out += ops[i][1]
    return out + ["--chdir", str(folder), "--", *argv]


@contextlib.contextmanager
def sandboxed(plan, folder, argv):
    """(the bwrap argv, the descriptors to hand it): one /dev/null descriptor per masked file, closed afterwards."""
    fds = [os.open(os.devnull, os.O_RDONLY) for _ in plan["null"]]
    try:
        yield sandbox_argv(plan, folder, argv, fds), tuple(fds)
    finally:
        for fd in fds:
            os.close(fd)


def sandbox_probe(plan, folder, env):
    """Start the sandbox once, around `test -x <binary>`, before any model run. Raises SandboxError with bwrap's first
    line when it cannot start."""
    try:
        with sandboxed(plan, folder, [shutil.which("test") or "/usr/bin/test", "-x", plan["bin"]]) as (cmd, fds):
            p = subprocess.run(cmd, env=env, pass_fds=fds, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SandboxError(f"the sandbox could not start: {type(e).__name__}: {e}")
    if p.returncode != 0:
        lines = p.stderr.strip().splitlines()
        raise SandboxError("the sandbox could not start: " + (lines[0] if lines else f"{plan['bin']} is not executable inside it"))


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
            subprocess.run(["git", *cmd], cwd=folder, env=eval_checks.GIT_ENV, check=True, capture_output=True)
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


def one(name, task, attempt, args, out):
    home = getattr(args, "home", None)
    plan = getattr(args, "sandbox", None)  # sandbox_plan(), or None: no sandbox
    folder = setup(name, task, attempt)
    start = start_ctx(name, task, folder)  # before the run
    memory = 0 if plan and home is None else memory_index_bytes(home)  # what this run starts with (memory/ masked: none)
    argv = praex_argv(plan["bin"] if plan else args.bin, task["prompt"], args.model, folder)
    log = out / f"{name}-t{attempt}.jsonl"
    t0 = time.time()
    timed_out = False
    # the sandbox (bwrap --die-with-parent) goes down with its process group
    with log.open("wb") as fh, (sandboxed(plan, folder, argv) if plan else contextlib.nullcontext((argv, ()))) as (cmd, fds):
        p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT, env=run_env(home), cwd=folder,
                             start_new_session=True, pass_fds=fds)
        try:
            code = p.wait(timeout=args.timeout)
        except subprocess.TimeoutExpired:
            code, timed_out = -1, True
        finally:
            if p.returncode is None:  # timed out or interrupted: stop the run's own process group (praex and its children)
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                p.wait()
    secs = round(time.time() - t0)
    left = eval_checks.untracked_after(folder, start["before"])  # taken before any check runs
    events = eval_checks.load_events(log)
    ctx = dict(start, new_untracked=left, timed_out=timed_out, exit=code)
    errors = []
    checks = eval_checks.score(task, folder, events, ctx, errors=errors)
    passed = all(checks[c] for c, spec in task["checks"].items() if spec.get("gate"))
    result = dict(task=name, attempt=attempt, passed=passed, checks=checks, errors=errors, exit=code, timed_out=timed_out,
                  crashed=code != 0 and not timed_out, seconds=secs, longest_silence=eval_checks.longest_silence(events), left=sorted(left),
                  final_chars=len(eval_checks.final_text(events)), home=str(home) if home is not None else "default",
                  memory_index_bytes=memory, sandbox=bool(plan), folder=str(folder), log=str(log))
    if passed and not args.keep:
        shutil.rmtree(folder, ignore_errors=True)
    return result


def gate_failures(specs, results, thresholds, tries):
    """One line per gated check that passed fewer times than its minimum (or has no minimum for this many tries), and
    one per task in the thresholds file that was not run (top-level keys starting with "_" are notes, not tasks)."""
    fails = [f"{name}: not run; the gate needs every task in the thresholds file"
             for name in thresholds if not name.startswith("_") and name not in results]
    for name, task in specs.items():
        t = thresholds.get(name) or {}
        if t and t.get("tries") != tries:
            fails.append(f"{name}: the thresholds are for {t.get('tries', 'an unstated number of')} tries, this run had {tries}")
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


def gate(specs, results, tries, path):
    """Print one GATE FAIL line per failure and exit 1, or print GATE PASS."""
    path = pathlib.Path(path)
    fails = gate_failures(specs, results, json.loads(path.read_text()), tries) if path.is_file() else [f"no thresholds file at {path}"]
    for f in fails:
        print(f"GATE FAIL  {f}")
    if fails:
        sys.exit(1)
    print("GATE PASS")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default="praex"); ap.add_argument("--model", default="praex-cloud/velox-ii-baked")
    ap.add_argument("--tries", type=int, default=5); ap.add_argument("--only"); ap.add_argument("--out"); ap.add_argument("--keep", action="store_true")
    ap.add_argument("--timeout", type=int, default=300); ap.add_argument("--gate", action="store_true")
    ap.add_argument("--thresholds", default=str(HERE / "thresholds.json"))
    ap.add_argument("--home", help="give the runs their own CLI data, config, state and cache folders inside DIR")
    ap.add_argument("--no-sandbox", action="store_true", help="run praex without the bwrap sandbox (it can then read every file this user can)")
    ap.add_argument("--results", help="with --gate: gate this finished results.json instead of running the tasks (no model call)")
    args = ap.parse_args()
    if args.results:
        if not args.gate:
            ap.error("--results needs --gate")
        done = json.loads(pathlib.Path(args.results).expanduser().read_text())
        specs = load_tasks(None)
        unknown = sorted(set(done["tasks"]) - set(specs))
        if unknown:
            sys.exit(f"{args.results} has tasks with no task folder: {', '.join(unknown)}")
        print(f"gating {args.results}: {done.get('bin')}, {done['tries']} tries, sandbox {done.get('sandbox', 'not recorded')}")
        gate({n: specs[n] for n in done["tasks"]}, done["tasks"], done["tries"], args.thresholds)
        return
    specs = load_tasks(args.only)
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
    env_names = sorted(run_env(args.home))  # raises before any run if a credential-like name would get through
    print(f"run environment: {', '.join(env_names)} (an allowlist; nothing else from this shell)", flush=True)
    out = pathlib.Path(args.out or (RUNS / time.strftime("eval-out-%Y%m%d-%H%M%S")))
    out.mkdir(parents=True, exist_ok=True)
    masked = args.sandbox["masked"] if args.sandbox else []
    if args.sandbox:
        try:
            sandbox_probe(args.sandbox, out, run_env(args.home))
        except SandboxError as e:
            print(f"sandbox: {e}", file=sys.stderr)
            sys.exit(2)
        print("sandbox: on (bwrap): home folder and /tmp empty, config, state and cache fresh; masked in the CLI data folder: "
              f"{', '.join(masked) or 'nothing'}", flush=True)
    else:
        print("sandbox: OFF (--no-sandbox): the runs can read every file this user can", flush=True)
    tasks = {}
    for name, task in specs.items():
        runs = []
        for attempt in range(1, args.tries + 1):
            r = one(name, task, attempt, args, out)
            runs.append(r)
            tasks[name] = dict(runs=runs, passes={c: sum(x["checks"][c] for x in runs) for c in task["checks"]})
            (out / "results.json").write_text(json.dumps(dict(bin=args.bin, model=args.model, tries=args.tries, env=env_names,
                                                              sandbox=bool(args.sandbox), masked=masked, tasks=tasks), indent=1))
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
        gate(specs, tasks, args.tries, args.thresholds)


if __name__ == "__main__":
    main()
