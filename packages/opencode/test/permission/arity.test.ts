import { test, expect } from "bun:test"
import { BashArity } from "../../src/permission/arity"

test("arity 1 - unknown commands default to first token", () => {
  expect(BashArity.prefix(["unknown", "command", "subcommand"])).toEqual(["unknown"])
  expect(BashArity.prefix(["touch", "foo.txt"])).toEqual(["touch"])
})

test("arity 2 - two token commands", () => {
  expect(BashArity.prefix(["git", "checkout", "main"])).toEqual(["git", "checkout"])
  expect(BashArity.prefix(["docker", "run", "nginx"])).toEqual(["docker", "run"])
})

test("arity 3 - three token commands", () => {
  expect(BashArity.prefix(["aws", "s3", "ls", "my-bucket"])).toEqual(["aws", "s3", "ls"])
  expect(BashArity.prefix(["npm", "run", "dev", "script"])).toEqual(["npm", "run", "dev"])
})

test("longest match wins - nested prefixes", () => {
  expect(BashArity.prefix(["docker", "compose", "up", "service"])).toEqual(["docker", "compose", "up"])
  expect(BashArity.prefix(["consul", "kv", "get", "config"])).toEqual(["consul", "kv", "get"])
})

test("exact length matches", () => {
  expect(BashArity.prefix(["git", "checkout"])).toEqual(["git", "checkout"])
  expect(BashArity.prefix(["npm", "run", "dev"])).toEqual(["npm", "run", "dev"])
})

test("edge cases", () => {
  expect(BashArity.prefix([])).toEqual([])
  expect(BashArity.prefix(["single"])).toEqual(["single"])
  expect(BashArity.prefix(["git"])).toEqual(["git"])
})

// "Allow always" is saved for the project, so its pattern must never be wider than what was on the screen.
const always = (command: string) => BashArity.always(command.split(" "), command)

test("always: ordinary commands keep their prefix", () => {
  expect(always("git checkout main")).toBe("git checkout *")
  expect(always("npm run dev -- --port 3")).toBe("npm run dev *")
  expect(always("ls -la")).toBe("ls *")
  expect(always("bun test src/a.test.ts")).toBe("bun test *")
})

test("always: a program that runs code is allowed for that script or module only", () => {
  expect(always("python3 -m unittest -v")).toBe("python3 -m unittest *")
  expect(always("python -m pytest tests/a.py")).toBe("python -m pytest *")
  expect(always("python3 scripts/build.py --fast")).toBe("python3 scripts/build.py *")
  expect(always(".venv/bin/python3.12 manage.py migrate")).toBe(".venv/bin/python3.12 manage.py *")
  expect(always("node server.js --port 3")).toBe("node server.js *")
  expect(always("bash scripts/test.sh fast")).toBe("bash scripts/test.sh *")
  expect(always("bun build.ts --watch")).toBe("bun build.ts *")
  expect(always("deno run main.ts")).toBe("deno run main.ts *")
})

test("always: inline code and options in front are allowed as typed, nothing more", () => {
  for (const command of [
    "python3 -c print(1)",
    "python -m",
    "python3",
    "node -e console.log(1)",
    "node --import ./hook.js app.js",
    "bash -c ls",
    "sh -lc ls",
    "bun -e 1",
    "deno run -A main.ts",
    "perl -ne print",
  ])
    expect(always(command)).toBe(command)
})

test("always: a runner is allowed for what it runs", () => {
  expect(always("npx vitest run a")).toBe("npx vitest *")
  expect(always("uvx ruff check")).toBe("uvx ruff *")
  expect(always("uv run pytest -q")).toBe("uv run pytest *")
  expect(always("uv run python -m pytest -q")).toBe("uv run python -m pytest *")
  expect(always("poetry run git push origin main")).toBe("poetry run git push *")
  expect(always("pnpm exec tsc --noEmit")).toBe("pnpm exec tsc *")
  expect(always("uv run python -c print(1)")).toBe("uv run python -c print(1)")
  expect(always("npx -y some-package")).toBe("npx -y some-package")
  expect(always("uv sync --frozen")).toBe("uv sync *")
  expect(always("uv pip install ruff")).toBe("uv pip install *")
  expect(always("pipx install ruff")).toBe("pipx install *")
})

test("always: a wrapper is allowed as typed, because it would let any command through", () => {
  for (const command of [
    "timeout 60 pytest",
    "env CI=1 npm test",
    "sudo ls",
    "nohup ./serve",
    "xargs rm",
    "eval ls",
    "ssh host ls",
    "/usr/bin/time make",
  ])
    expect(always(command)).toBe(command)
})

test("always: a command as typed is not saved when it holds a wildcard, which would match other commands", () => {
  expect(always("python3 -c print(2*3)")).toBeUndefined()
  expect(always("timeout 5 ls ?.txt")).toBeUndefined()
  expect(always("python3 scripts/*.py")).toBeUndefined()
})
