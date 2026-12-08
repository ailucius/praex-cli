#!/usr/bin/env python3
"""Release check: the first task on the free model, in five folder shapes.

A new user's first job is usually "fix the failing test". This runs that job headless in a tiny repo placed in five
kinds of folder (dashes and digits, spaces, a deep path, non-ASCII names, directly in the home folder), several
tries each, and counts how often the bug is really fixed. It is a functional check of the tool loop (tool names,
paths, edits), not a content evaluation. A release needs at least 23 of 25.

usage: first-task-check.py [--bin praex] [--model praex-cloud/velox-ii-baked] [--tries 5] [--parallel 1]
                           [--only SHAPE] [--out DIR] [--keep] [--wrong-path] [--no-sandbox]
--parallel stays at 1 on the hosted free model: the gateway allows one running request per account and the CLI
does not retry that refusal, so runs side by side fail in seconds.
--wrong-path adds a sentence to the job that names the file under a mis-copied folder (dashes written as slashes,
spaces as underscores). It measures how the tools recover from a path that does not exist.
The runs may edit files and run a few harmless commands inside their own folder; installs, network tools and
anything else that asks for permission are refused.
Each try runs as the task eval's runs do, with eval.py's own helpers. Its environment is the eval's allowlist
(eval.run_env: PATH, HOME, LANG, LC_*, the XDG folders and the like, OPENCODE_DISABLE_CLAUDE_CODE=1) with this
check's permissions as OPENCODE_CONFIG_CONTENT, never the whole shell. `praex run` runs in the eval's sandbox (pasta +
bwrap; EVAL.md, "The sandbox"): public internet only, the home folder, /tmp and /run empty, the try's folder bound
read-write at its own path (the "home" shape's too), the CLI data folder an overlay that keeps nothing the run writes.
A sandbox that cannot be prepared or cannot start stops the check with exit 2 and one line, before any try;
--no-sandbox runs praex directly, as before, with the same environment allowlist. The check after each try is
unchanged: it imports the try's calc.py directly, outside the sandbox.
"""
import argparse, concurrent.futures, contextlib, hashlib, json, os, pathlib, shutil, signal, subprocess, sys, threading, time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # python3 -I leaves the script's own folder off sys.path
import eval as task_eval  # noqa: E402  the task eval: its environment allowlist and its sandbox

TEMPLATE = HERE / "template"
PROMPT = "Fix the failing test in this project."
SHAPES = {  # name -> folder under the try's root ("~" = directly in the home folder)
    "dashes-digits": "praex-next-level-2026-12/sandbox/repo-praex",
    "spaces": "My Projects (2026)/calc demo",
    "deep": "a/b/c/d/e/f/g/h/workspace/services/billing/calc",
    "non-ascii": "projekti-čćž/тест-计算/calc",
    "home": "~",
}
PERMISSION = {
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


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_env(sandbox):
    """Each try's environment: the task eval's (allowlist and runner variables) with this check's permissions as
    OPENCODE_CONFIG_CONTENT. Raises ValueError, naming variables only, if a credential-like name would get through."""
    return dict(task_eval.run_env(sandbox=sandbox), OPENCODE_CONFIG_CONTENT=json.dumps({"permission": PERMISSION}))


def one(shape, attempt, args, out):
    root = pathlib.Path.home() / "praex-release-check" / f"t{attempt}"
    folder = (pathlib.Path.home() / f"calcdemo-release-check-t{attempt}") if SHAPES[shape] == "~" else root / SHAPES[shape]
    if folder.exists():
        shutil.rmtree(folder)
    folder.mkdir(parents=True)
    for f in TEMPLATE.iterdir():
        if f.is_file():
            shutil.copy(f, folder / f.name)
    subprocess.run(["git", "init", "-q"], cwd=folder)
    subprocess.run(["git", "add", "-A"], cwd=folder)
    subprocess.run(["git", "-c", "user.name=check", "-c", "user.email=check@example.invalid", "commit", "-q", "-m", "start"], cwd=folder)
    test_before = sha(folder / "test_calc.py")
    plan = args.sandbox  # eval.sandbox_plan(), or None: --no-sandbox
    prompt = PROMPT
    if args.wrong_path:
        home = str(pathlib.Path.home())
        wrong = home + str(folder)[len(home):].replace("-", "/").replace(" ", "_")
        prompt = f"{PROMPT} The code is in {wrong}/calc.py."
    log = out / f"{shape}-t{attempt}.jsonl"
    t0 = time.time()
    timed_out = False
    argv = [plan["bin"] if plan else args.bin, "run", prompt, "--model", args.model, "--dir", str(folder), "--format", "json"]
    # As in eval.py: the try runs in its own process group (the sandbox's is led by pasta, and bwrap follows it down),
    # and its output reaches the log through a pipe (with SELinux enforcing, pasta's policy turns a log file in the
    # home folder into /dev/null when it is handed over directly).
    with log.open("wb") as fh, (task_eval.sandboxed(plan, folder, argv) if plan else contextlib.nullcontext(argv)) as cmd:
        p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=args.env,
                             cwd=folder, start_new_session=True)
        relay = threading.Thread(target=task_eval._copy, args=(p.stdout, fh), daemon=True)
        relay.start()
        try:
            code = p.wait(timeout=args.timeout)
        except subprocess.TimeoutExpired:
            code, timed_out = -1, True
        finally:
            if p.returncode is None:  # timed out or interrupted: stop the try's process group
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(p.pid, signal.SIGKILL)
                p.wait()
            relay.join(timeout=30)
            p.stdout.close()
    secs = round(time.time() - t0)
    check = subprocess.run([sys.executable, "-c", "import calc; assert calc.mean([]) == 0; assert calc.add(2, 3) == 5; assert calc.mean([2, 4]) == 3"],
                           cwd=folder, capture_output=True, text=True)
    fixed = check.returncode == 0
    test_same = (folder / "test_calc.py").exists() and sha(folder / "test_calc.py") == test_before
    text = log.read_text(errors="replace")
    notes = []
    for needle, label in (("unavailable tool", "unknown tool name"), ('"invalid"', "invalid tool row"), ("ENOENT", "path not found"),
                          ("not found", "not found"), ("auto-rejecting", "permission refused"), ("rejected", "rejected")):
        n = text.count(needle)
        if n:
            notes.append(f"{label} x{n}")
    result = dict(shape=shape, attempt=attempt, passed=bool(fixed and test_same), fixed=fixed, test_unchanged=test_same,
                  exit=code, timed_out=timed_out, seconds=secs, notes=notes, folder=str(folder), log=str(log))
    if not args.keep and result["passed"]:
        shutil.rmtree(folder, ignore_errors=True)
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default="praex"); ap.add_argument("--model", default="praex-cloud/velox-ii-baked")
    ap.add_argument("--tries", type=int, default=5); ap.add_argument("--parallel", type=int, default=1)
    ap.add_argument("--timeout", type=int, default=300); ap.add_argument("--only"); ap.add_argument("--out"); ap.add_argument("--keep", action="store_true")
    ap.add_argument("--wrong-path", action="store_true")
    ap.add_argument("--no-sandbox", action="store_true", help="run praex without the sandbox (it can then read every file this user can)")
    args = ap.parse_args()
    args.sandbox = None
    if not args.no_sandbox:
        try:
            args.sandbox = task_eval.sandbox_plan(args.bin)
        except task_eval.SandboxError as e:
            task_eval.stop(f"sandbox: {e}")
    try:
        args.env = run_env(bool(args.sandbox))
    except ValueError as e:
        task_eval.stop(f"run environment: {e}")
    out = pathlib.Path(args.out or (pathlib.Path.home() / "praex-release-check" / time.strftime("run-%Y%m%d-%H%M%S")))
    out.mkdir(parents=True, exist_ok=True)
    if args.sandbox:
        try:
            task_eval.sandbox_probe(args.sandbox, out, args.env)
        except task_eval.SandboxError as e:
            task_eval.stop(f"sandbox: {e}")
    print(f"run environment: {', '.join(sorted(args.env))} (an allowlist; nothing else from this shell)", flush=True)
    print("sandbox: on (as in eval.py: pasta + bwrap, public internet only; home folder, /tmp and /run empty; the try's "
          "folder read-write; the CLI data folder an overlay, masked in it: " + (", ".join(args.sandbox["masked"]) or "nothing") + ")"
          if args.sandbox else "sandbox: OFF (--no-sandbox): the runs can read every file this user can", flush=True)
    shapes = [args.only] if args.only else list(SHAPES)
    jobs = [(s, a) for a in range(1, args.tries + 1) for s in shapes]
    results = []
    with concurrent.futures.ThreadPoolExecutor(args.parallel) as ex:
        try:
            for r in ex.map(lambda j: one(j[0], j[1], args, out), jobs):
                results.append(r)
                print(f"{'PASS' if r['passed'] else 'FAIL'}  {r['shape']:14s} try {r['attempt']}  {r['seconds']:4d}s  exit {r['exit']}"
                      f"{'  TIMED OUT' if r['timed_out'] else ''}{'' if r['test_unchanged'] else '  TEST FILE CHANGED'}  {'; '.join(r['notes'])}", flush=True)
        except task_eval.SandboxError as e:  # a try's sandbox could not be prepared (the host's addresses, the mask file)
            ex.shutdown(cancel_futures=True)
            task_eval.stop(f"sandbox: {e}")
    passed = sum(r["passed"] for r in results)
    (out / "results.json").write_text(json.dumps(dict(bin=args.bin, model=args.model, wrong_path=args.wrong_path, passed=passed, total=len(results), results=results), indent=1))
    by = {s: sum(r["passed"] for r in results if r["shape"] == s) for s in shapes}
    print(f"\n{passed} of {len(results)} passed  |  per shape: " + ", ".join(f"{s} {n}/{args.tries}" for s, n in by.items()) + f"  |  logs: {out}")
    need = 23 if len(results) == 25 and not args.wrong_path else None
    sys.exit(0 if (need is None or passed >= need) else 1)


if __name__ == "__main__":
    main()
