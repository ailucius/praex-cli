---
name: praex-cli
description: Install, configure, and automate the MIT-licensed Praex coding agent (CLI v0.1.94+) for headless CI tasks, PR shipping (/ship), local scheduled worktree runs (praex schedule), Remote Control phone approvals (/rc), BYOK providers, and offline local GGUF or EU VPC self-hosting with Velox IV and Faber III. Use when a user asks to run Praex CLI, automate coding tasks with Praex, run Velox IV locally with Ollama or llama.cpp, or connect Praex to local vLLM/BYOK endpoints.
license: MIT
metadata:
  author: praex
  homepage: https://praex.ai
  repository: https://github.com/ailucius/praex-cli
---

# Praex CLI

Praex is an MIT-licensed terminal coding agent (CLI v0.1.94+) that reads codebases, edits files, runs shell commands, and supports hosted Praex Gen 3 models, BYOK providers, and offline local or private VPC inference.

## 1. Install and Verify

Linux and macOS:

```bash
curl -fsSL https://praex.ai/install.sh | bash
```

Windows (PowerShell, no admin rights required):

```powershell
irm https://praex.ai/install.ps1 | iex
```

Package managers:

```bash
npm i -g @praex/cli
brew install downoff/tap/praex
```

Verify installation and inspect available models:

```bash
praex --version
praex models
```

Optional: try hosted Velox IV immediately without sign-in, or run `praex login` for 7.5x the free daily allowance and Pro/Max access.

## 2. Headless Automation and CI (`praex run`)

Run non-interactive tasks in scripts or CI pipelines:

```bash
# Default formatted output
praex run "fix failing tests"

# Pin provider/model, reasoning effort, and structured JSON event stream
praex run --model ollama/hf.co/praex/Velox-IV-GGUF:Q4_K_M --variant high --format json "fix failing tests"

# Target a specific directory, attach context files, or trust repo config for a single CI run
praex run --dir ./service --file logs/error.txt --trust-workspace "diagnose the 500 error"
```

Useful flags: `--continue` (`-c`), `--session <id>` (`-s`), `--command <name>`, `--attach <url>`.

Exit codes: `0` on completion, `1` on CLI, config, model, or runtime failure.

Safety: never pass `--dangerously-skip-permissions` outside an isolated sandbox, container, or scratch `HOME` / `XDG_*` environment. Explicit `deny` rules in `praex.json` still apply, while non-denied tool approvals are auto-accepted.

## 3. Built-In Workflows

- **`/ship`** (in-session slash command): commits changes, pushes a branch, opens a PR with `gh`, watches CI checks and review comments, and fixes failures until merge.
- **`praex schedule`**: runs a prompt on the OS scheduler (`systemd`, `launchd`, or Windows Task Scheduler) inside an isolated git worktree onto local branch `praex/schedule/<name>/<date-time>`. Nothing is pushed and your working tree is untouched.
  ```bash
  praex schedule add "run the tests and fix what is simple" --at "weekdays 09:00"
  praex schedule list
  praex schedule runs
  praex schedule run <name>
  praex schedule remove <name>
  ```
  Supported `--at` forms: `weekdays 09:00`, `daily 07:30`, `mon,wed,fri 18:00`, `hourly`, `hourly :30`, `every 6h`. Scheduled runs stay local (60-minute limit; `git push`, `gh` writes, package publishes, and `/ship` are refused). Store credentials with `praex login` or `praex auth login` because OS schedulers do not load shell profile exports.
- **`/rc`** (Remote Control): run `/rc` inside the TUI or start with `praex --rc` (`praex --remote-control`) to keep a local session running and continue or approve actions from the Praex mobile app or `praex.ai/rc` (requires a Praex account).
- **Reasoning effort (`none`, `low`, `medium`, `high`)**: use `/variants` or press `Ctrl+T` in the TUI (shown as `effort:` in the prompt footer), or pass `--variant <level>` to `praex run`.

## 4. Local Offline and EU/Private VPC Setup

### One-line local Ollama (Velox IV)

Run **Velox IV** locally (Apache-2.0, 35B MoE / 3B active, 90.24% executed HumanEval-164 at 165.1 tok/s; optional vision via `mmproj-F16.gguf`):

```bash
ollama run hf.co/praex/Velox-IV-GGUF:Q4_K_M
```

### Minimal `praex.json` (Ollama, `llama-server`, or EU VPC `vLLM`)

Place `praex.json` in your project root (`./praex.json`) or globally at `~/.config/praex/praex.json` (restart Praex after editing; keep only the provider block you use):

```json
{
  "$schema": "https://praex.ai/config.json",
  "model": "ollama/hf.co/praex/Velox-IV-GGUF:Q4_K_M",
  "provider": {
    "ollama": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ollama (local)",
      "options": { "baseURL": "http://localhost:11434/v1" },
      "models": {
        "hf.co/praex/Velox-IV-GGUF:Q4_K_M": { "name": "Velox IV (GGUF Q4_K_M)" }
      }
    },
    "llama-cpp": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "llama.cpp (local)",
      "options": { "baseURL": "http://localhost:8080/v1" },
      "models": {
        "velox-iv": { "name": "Velox IV (llama-server)" }
      }
    },
    "eu-vpc": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "EU Private VPC (vLLM)",
      "options": {
        "baseURL": "https://vllm.eu-internal.example/v1",
        "apiKey": "{env:VPC_VLLM_API_KEY}"
      },
      "models": {
        "praex/Velox-IV": { "name": "Velox IV" },
        "praex/Faber-III": { "name": "Faber III" }
      }
    }
  }
}
```

### BYOK providers

Export any supported provider key or store it with `praex auth login` (usage with your own key is free and unlimited):

```bash
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY
praex
```

## 5. Links

- Downloads and installers: https://praex.ai/download
- Self-hosted and EU VPC guide: https://praex.ai/self-hosted
- Model and agent comparisons: https://praex.ai/compare
- MCP integration guide: https://praex.ai/mcp
- Open weights on Hugging Face: https://huggingface.co/collections/praex/praex-open-coding-models
