<p align="center">
  <a href="https://praex.ai">
    <img src=".github/assets/praex-mark.png" width="96" alt="Praex" />
  </a>
</p>
<h1 align="center">Praex</h1>
<p align="center">The AI coding agent that answers the question.</p>
<p align="center">
  <a href="https://praex.ai">praex.ai</a> ·
  <a href="https://praex.ai/download">Download</a> ·
  <a href="https://praex.ai/chat">Chat in the browser</a> ·
  <a href="https://praex.ai/blog/gen-3-faber-iii-velox-iv">Gen 3 write-up</a> ·
  <a href="https://huggingface.co/collections/praex/praex-open-coding-models">Open weights</a>
</p>

<p align="center">
  <img src=".github/assets/praex-tui.png" width="760" alt="Praex in the terminal explaining a Python file" />
</p>

---

Praex is an open source (MIT) AI coding agent for the terminal. It reads your codebase, edits files, runs commands, and keeps sessions you can come back to. Try **Velox IV** right away with no sign-in, sign in with Google for 25x the daily allowance, or use your own API key or local model.

## Install

```bash
curl -fsSL https://praex.ai/install.sh | bash
```

On Windows, in PowerShell (no admin rights needed):

```powershell
irm https://praex.ai/install.ps1 | iex
```

Or with a package manager:

```bash
npm i -g @praex/cli
brew install downoff/tap/praex
```

npm and Homebrew installs leave updates to npm and Homebrew (`npm i -g @praex/cli@latest`, `brew upgrade praex`).

Prebuilt binaries for Linux x64, macOS (Apple Silicon and Intel) and Windows x64, with SHA256 checksums, are also on the [Releases](https://github.com/ailucius/praex-cli/releases) page.

Agent skill (`skills.sh`): `npx skills add ailucius/praex-cli`

## Use your own key

Set the provider's usual environment variable and start Praex:

```bash
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, ...
praex
```

Or store a key with `praex auth login`. Works with OpenAI, Anthropic, Gemini, Groq, DeepSeek, Mistral, OpenRouter, xAI, and any OpenAI-compatible endpoint. `praex models` lists what is available. Usage with your own key is unlimited and free.

## Local models

Point Praex at Ollama, LM Studio, llama.cpp, vLLM or any other OpenAI-compatible server. Put this in `praex.json` in your project (or in `~/.config/praex/praex.json` for every project):

```json
{
  "$schema": "https://praex.ai/config.json",
  "provider": {
    "ollama": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ollama (local)",
      "options": { "baseURL": "http://localhost:11434/v1" },
      "models": {
        "qwen3-coder:30b": { "name": "Qwen3 Coder 30B", "limit": { "context": 64000, "output": 8000 } }
      }
    }
  }
}
```

**Ollama: raise the context length first.** On a graphics card with less than 24 GB, Ollama gives a model 4,096 tokens, less than the first prompt of a coding session, and drops the rest without an error. Set the context length to at least 64,000 in the Ollama app's settings, or start the server with `OLLAMA_CONTEXT_LENGTH=64000 ollama serve`. Praex tells you when a local server cut the prompt.

`limit.context` is the context length your server really gives the model: Praex shortens a long session before it is full. Without it, a local session is never shortened.

## Praex Gen 3 models (hosted and open weights)

Praex post-trains its own open-weight coding-agent models and serves them on its own GPUs. Try Velox IV right away with no sign-in, run `praex login` for 25x the daily allowance and Pro/Max access, or run the open weights on your own hardware from [Hugging Face](https://huggingface.co/collections/praex/praex-open-coding-models):

| Tier | Model | Open weights and verified benchmarks | Plan |
|---|---|---|---|
| **Velox IV** | Fast daily driver (`Qwen4-35B-A3B` SFT + GRPO, 4 effort levels) | [Apache-2.0 LoRA](https://huggingface.co/praex/Velox-IV) · `93.90%` HumanEval, `9/9` gBench, `43.70%` LiveCodeBench v6 | Free |
| **Faber III** | Deeper coding and reasoning (`DeepSeek-V4.1-Flash-1017` LoRA) | [MIT LoRA](https://huggingface.co/praex/Faber-III) · `75.28%` (`67/89`) Terminal-Bench 2.1, `67.26%` (`76/113`) DeepSWE v1.1 | Pro ($20/mo) |
| **Lucia IV** | 262k frontier flagship | Prior gen [Lucia III](https://huggingface.co/praex/Lucia-III) weights on Hugging Face | Max (opens soon) |

Full training recipes, evaluation methodology, and compute cost breakdown: [Gen 3 write-up](https://praex.ai/blog/gen-3-faber-iii-velox-iv).

**No nannying.** Praex models answer the question without moralizing, lecturing, or refusing legitimate work. There is a hard floor for genuinely dangerous content, and nothing else.

## Highlights

- **TUI** built for real work: folded tool output, sessions, themes
- **Permission modes** · manual approval by default, stricter checks for destructive commands, loosen when you trust it
- **`/ship`** · commit, push a branch, open a PR with `gh`, watch CI and review comments, and fix failures until you merge
- **`praex schedule`** · run a prompt on your OS timer (systemd, launchd, Task Scheduler) in an isolated worktree onto a local branch
- **`/rc`** · Remote Control: keep a session running here and continue or approve it from your phone or the web (Praex account)
- **Built-in test browser** · automatically inspects local web apps (`localhost`) with rendered page and console checks
- **Headless runs** · `praex run "fix the failing test"` for scripts and CI, `praex serve` for a local server
- **Cross-turn loop protection** · detects repeated single-call and multi-step tool cycles before they burn context
- **Web search** on hosted tiers, permission-gated per query
- **Memory** · persistent per-user memory across sessions

## Scheduled runs

`praex schedule` runs a prompt on a timer, started by your operating system's scheduler, so it works while Praex is closed.

```bash
praex schedule add "run the tests and fix what is simple" --at "weekdays 09:00"
praex schedule list
praex schedule runs
praex schedule run <name>      # run it once now
praex schedule remove <name>
```

- **`--at` forms**: `weekdays 09:00`, `daily 07:30`, `mon,wed,fri 18:00`, `hourly`, `hourly :30`, `every 6h`. Times are local.
- **Where results go**: each run works in its own copy of the folder and leaves its changes on a local branch named `praex/schedule/<name>/<date-time>`. Nothing is pushed, and your own checkout is never touched. A run that changes nothing leaves no branch.
- **Outward actions are refused**: scheduled runs are refused `git push`, GitHub writes through `gh` (pull requests, issues, releases, repositories, gists, workflows and runs, secrets, variables and labels, and `gh api`), and package publishing with npm, pnpm, yarn or bun, including common wrapped forms such as `git -C . push`, `env git push`, `/usr/bin/git push` or `sh -c 'git push'`. This is best effort against a determined prompt: a script file or a program's own code that pushes is not read. A run has a 60 minute limit.
- **Permissions**: scheduled runs use auto mode, so they can read outside the project and fetch web pages. Do not schedule prompts that act on untrusted text (issues, web pages, mail) you would not let run unattended.
- **Config rules**: ask rules in your config are treated as in auto mode (the run goes ahead); deny rules still hold. A destructive action the guard would ask about is refused.
- **Environment**: runs start from the OS scheduler, not your shell, so provider keys and proxy settings exported only in your shell profile are not available to them. Sign in with `praex login` or store keys with `praex auth login`. `praex schedule add` names any `*_API_KEY` variables it sees in your shell (never their values). On Linux and macOS the `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` values set when you add a schedule are kept for its runs.
- **Linux**: runs start only while you are logged in, unless you run `loginctl enable-linger $USER` once.
- **macOS**: a run due while the Mac sleeps starts when it wakes. A run due while it is shut down is skipped.
- **Windows**: a console window may appear when a run starts. The XDG values above are not kept, so add schedules from a shell whose `XDG_*` settings match what the Task Scheduler sees (usually none).
- **Remove**: `praex schedule remove <name>` removes the timer and asks Git to remove the working copy when it has no pending changes (ignored files such as `node_modules` do not count). Result branches and history stay available. If Git refuses, Praex prints the folder to inspect.
- **Recovery**: if a previous save failed, later runs stop before touching pending edits. Inspect the folder shown in `praex schedule runs`, save the changes on a branch, and retry. Uninstall keeps the data and state directories when scheduled working copies remain.
- **Upgrades**: a schedule runs the `praex` found on your PATH when you added it (a Homebrew or other package manager link survives upgrades). `praex schedule list` flags a binary that is gone: remove the schedule and add it again.

Scheduling needs the installed `praex` binary and a git repository on a branch with at least one commit.

## Build from source

Requires [Bun](https://bun.sh).

```bash
bun install
cd packages/opencode
bun run script/build.ts --single
./dist/opencode-linux-x64/bin/opencode --version
```

## Built on OpenCode

Praex is a fork of [OpenCode](https://github.com/anomalyco/opencode) (MIT). We keep its excellent agent core, including support for every provider above, and add our own work on top: stricter permission checks for destructive commands, cross-turn loop protection, an agent loop that carries on when a step stalls or a headless run stops on a question nobody can answer, `/ship` for PR and CI loops, `praex schedule` for OS-scheduled local worktree runs, a built-in local test browser, Remote Control (`/rc`), persistent memory, and optional Gen 3 open-weight hosted models. Upstream attribution is preserved in [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

[MIT](LICENSE)
