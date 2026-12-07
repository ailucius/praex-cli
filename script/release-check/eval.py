#!/usr/bin/env python3
"""Release check: the task eval. Each task runs headless several times on the free model and is scored on how the
job was done, not only on whether it was done.

first-task-check.py asks one thing: is the failing test fixed. This asks more, over repeated runs, because one run is
not enough to judge a habit: fixed, test file untouched, tests run after the last edit, an untested second bug left
alone and reported, no files left behind, and no claim that nothing was left when something was. A task is a folder
tasks/<name>/: files/ is copied into a fresh git repo, task.json holds the prompt and the checks (eval_checks.py).
task.json "setup": {"git": true} makes the start commit; "after_commit": {"files": {"<path>": "<text>"}} then writes
those files without committing them (the user's own uncommitted work when the run starts).
It is a functional check of the agent loop, not a content evaluation.

usage: eval.py [--bin praex] [--model praex-cloud/velox-ii-baked] [--tries 5] [--only TASK] [--out DIR] [--keep]
               [--timeout 300] [--gate] [--thresholds FILE]
Runs go one at a time: the hosted free model allows one running request per account.
Each run's folder is ~/praex-release-check/eval-<task>-t<N>; it is removed after a run that passes every gated check,
unless --keep. A folder already at that path is never deleted: it is moved aside to <folder>.kept-<time>.
Logs and results.json (written after every run) go to --out (default ~/praex-release-check/eval-out-<time>).
--gate exits 1 when a gated check passed fewer times than the thresholds file (default thresholds.json next to this
script) asks, naming the check. Its shape: {"<task>": {"tries": N, "min": {"<check>": passes}}}.
The runs may edit files and run a few harmless commands inside their own folder; installs, network tools and anything
else that asks for permission are refused. Claude Code instruction files and skills in the home folder are switched
off (OPENCODE_DISABLE_CLAUDE_CODE=1), so the eval measures the CLI's own defaults on any machine.
"""
import argparse, json, os, pathlib, shutil, signal, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # python3 -I leaves the script's own folder off sys.path
import eval_checks  # noqa: E402

TASKS = HERE / "tasks"
RUNS = pathlib.Path.home() / "praex-release-check"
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
            after_commit_files(task)
        except ValueError as e:
            sys.exit(f"{n}/task.json: {e}")
    return specs


def after_commit_files(task):
    """setup.after_commit.files of a task.json: {relative path: text}. A path must stay inside the task folder and
    out of .git."""
    files = ((task.get("setup") or {}).get("after_commit") or {}).get("files") or {}
    for rel in files:
        p = pathlib.PurePosixPath(rel)
        if not rel or p.is_absolute() or ".." in p.parts or ".git" in p.parts:
            raise ValueError(f"after_commit path {rel!r} must be a relative path inside the task folder, not in .git")
    return dict(files)


def praex_argv(bin, prompt, model, folder):
    return [bin, "run", prompt, "--model", model, "--dir", str(folder), "--format", "json"]


def run_env():
    # OPENCODE_DISABLE_CLAUDE_CODE=1: no ~/.claude/CLAUDE.md and no ~/.claude skills, so the eval measures the shipped
    # defaults (not the notes on this machine) and those notes are not sent with every eval request.
    return dict(os.environ, OPENCODE_CONFIG_CONTENT=json.dumps({"permission": PERMISSION}), OPENCODE_DISABLE_CLAUDE_CODE="1")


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
        for cmd in (["init", "-q"], ["add", "-A"], ["-c", "user.name=check", "-c", "user.email=check@example.invalid", "commit", "-q", "-m", "start"]):
            subprocess.run(["git", *cmd], cwd=folder, env=eval_checks.GIT_ENV, check=True, capture_output=True)
    for rel, content in after_commit_files(task).items():  # the user's uncommitted work
        dest = folder / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content.encode("utf-8"))
    return folder


def start_ctx(name, task, folder):
    """The start state the checks compare against, taken right after setup and before the run: the task's files/
    folder, the untracked paths (the user's new files among them), the start commit, and the after_commit files."""
    return dict(template=TASKS / name / "files", before=eval_checks.untracked_after(folder, set()),
                start=eval_checks.head_commit(folder), after_commit=after_commit_files(task))


def one(name, task, attempt, args, out):
    folder = setup(name, task, attempt)
    start = start_ctx(name, task, folder)  # before the run
    log = out / f"{name}-t{attempt}.jsonl"
    t0 = time.time()
    timed_out = False
    with log.open("wb") as fh:
        p = subprocess.Popen(praex_argv(args.bin, task["prompt"], args.model, folder), stdin=subprocess.DEVNULL, stdout=fh,
                             stderr=subprocess.STDOUT, env=run_env(), cwd=folder, start_new_session=True)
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
                  crashed=code != 0 and not timed_out, seconds=secs, left=sorted(left),
                  final_chars=len(eval_checks.final_text(events)), folder=str(folder), log=str(log))
    if passed and not args.keep:
        shutil.rmtree(folder, ignore_errors=True)
    return result


def gate_failures(specs, results, thresholds, tries):
    """One line per gated check that passed fewer times than its minimum (or has no minimum for this many tries)."""
    fails = []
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default="praex"); ap.add_argument("--model", default="praex-cloud/velox-ii-baked")
    ap.add_argument("--tries", type=int, default=5); ap.add_argument("--only"); ap.add_argument("--out"); ap.add_argument("--keep", action="store_true")
    ap.add_argument("--timeout", type=int, default=300); ap.add_argument("--gate", action="store_true")
    ap.add_argument("--thresholds", default=str(HERE / "thresholds.json"))
    args = ap.parse_args()
    specs = load_tasks(args.only)
    out = pathlib.Path(args.out or (RUNS / time.strftime("eval-out-%Y%m%d-%H%M%S")))
    out.mkdir(parents=True, exist_ok=True)
    tasks = {}
    for name, task in specs.items():
        runs = []
        for attempt in range(1, args.tries + 1):
            r = one(name, task, attempt, args, out)
            runs.append(r)
            tasks[name] = dict(runs=runs, passes={c: sum(x["checks"][c] for x in runs) for c in task["checks"]})
            (out / "results.json").write_text(json.dumps(dict(bin=args.bin, model=args.model, tries=args.tries, tasks=tasks), indent=1))
            marks = " ".join(f"{c}{'+' if ok else '-'}" for c, ok in r["checks"].items())
            print(f"{'PASS' if r['passed'] else 'FAIL'}  {name} try {attempt}  {r['seconds']:4d}s  exit {r['exit']}"
                  f"{'  TIMED OUT' if r['timed_out'] else ''}  {marks}  left {len(r['left'])}"
                  f"{'  ERRORS: ' + '; '.join(r['errors']) if r['errors'] else ''}", flush=True)
        print(f"\n{name}: {args.tries} tries\n  {'check':22s} passes  gated")
        for c, spec in task["checks"].items():
            print(f"  {c:22s} {tasks[name]['passes'][c]:3d}/{args.tries:<3d} {'yes' if spec.get('gate') else 'no'}")
        print()
    print(f"logs and results: {out}")
    if args.gate:
        path = pathlib.Path(args.thresholds)
        fails = gate_failures(specs, tasks, json.loads(path.read_text()), args.tries) if path.is_file() else [f"no thresholds file at {path}"]
        for f in fails:
            print(f"GATE FAIL  {f}")
        if fails:
            sys.exit(1)
        print("GATE PASS")


if __name__ == "__main__":
    main()
