#!/usr/bin/env python3
"""Release check: the first task on the free model, in five folder shapes.

A new user's first job is usually "fix the failing test". This runs that job headless in a tiny repo placed in five
kinds of folder (dashes and digits, spaces, a deep path, non-ASCII names, directly in the home folder), several
tries each, and counts how often the bug is really fixed. It is a functional check of the tool loop (tool names,
paths, edits), not a content evaluation. A release needs at least 23 of 25.

usage: first-task-check.py [--bin praex] [--model praex-cloud/velox-ii-baked] [--tries 5] [--parallel 1]
                           [--only SHAPE] [--out DIR] [--keep] [--wrong-path]
--parallel stays at 1 on the hosted free model: the gateway allows one running request per account and the CLI
does not retry that refusal, so runs side by side fail in seconds.
--wrong-path adds a sentence to the job that names the file under a mis-copied folder (dashes written as slashes,
spaces as underscores). It measures how the tools recover from a path that does not exist.
The runs may edit files and run a few harmless commands inside their own folder; installs, network tools and
anything else that asks for permission are refused.
"""
import argparse, concurrent.futures, hashlib, json, os, pathlib, shutil, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent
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
    env = dict(os.environ, OPENCODE_CONFIG_CONTENT=json.dumps({"permission": PERMISSION}))
    prompt = PROMPT
    if args.wrong_path:
        home = str(pathlib.Path.home())
        wrong = home + str(folder)[len(home):].replace("-", "/").replace(" ", "_")
        prompt = f"{PROMPT} The code is in {wrong}/calc.py."
    log = out / f"{shape}-t{attempt}.jsonl"
    t0 = time.time()
    timed_out = False
    with log.open("wb") as fh:
        try:
            p = subprocess.run([args.bin, "run", prompt, "--model", args.model, "--dir", str(folder), "--format", "json"],
                               stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT, env=env, timeout=args.timeout, cwd=folder)
            code = p.returncode
        except subprocess.TimeoutExpired:
            code, timed_out = -1, True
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
    args = ap.parse_args()
    out = pathlib.Path(args.out or (pathlib.Path.home() / "praex-release-check" / time.strftime("run-%Y%m%d-%H%M%S")))
    out.mkdir(parents=True, exist_ok=True)
    shapes = [args.only] if args.only else list(SHAPES)
    jobs = [(s, a) for a in range(1, args.tries + 1) for s in shapes]
    results = []
    with concurrent.futures.ThreadPoolExecutor(args.parallel) as ex:
        for r in ex.map(lambda j: one(j[0], j[1], args, out), jobs):
            results.append(r)
            print(f"{'PASS' if r['passed'] else 'FAIL'}  {r['shape']:14s} try {r['attempt']}  {r['seconds']:4d}s  exit {r['exit']}"
                  f"{'  TIMED OUT' if r['timed_out'] else ''}{'' if r['test_unchanged'] else '  TEST FILE CHANGED'}  {'; '.join(r['notes'])}", flush=True)
    passed = sum(r["passed"] for r in results)
    (out / "results.json").write_text(json.dumps(dict(bin=args.bin, model=args.model, wrong_path=args.wrong_path, passed=passed, total=len(results), results=results), indent=1))
    by = {s: sum(r["passed"] for r in results if r["shape"] == s) for s in shapes}
    print(f"\n{passed} of {len(results)} passed  |  per shape: " + ", ".join(f"{s} {n}/{args.tries}" for s, n in by.items()) + f"  |  logs: {out}")
    need = 23 if len(results) == 25 and not args.wrong_path else None
    sys.exit(0 if (need is None or passed >= need) else 1)


if __name__ == "__main__":
    main()
