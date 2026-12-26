# Security

## IMPORTANT

We do not accept AI generated security reports. We receive a large number of
these and we absolutely do not have the resources to review them all. If you
submit one that will be an automatic ban from the project.

## Threat Model

### Overview

OpenCode is an AI-powered coding assistant that runs locally on your machine. It provides an agent system with access to powerful tools including shell execution, file operations, and web access.

### Sandbox

By default Praex does **not** sandbox the agent. The permission system exists as a UX feature to help users stay aware of what actions the agent is taking - it prompts for confirmation before executing commands, writing files, etc. However, it is not designed to provide security isolation.

An optional sandbox (`"sandbox": true` in the config, or `PRAEX_SANDBOX=1`) limits where shell commands can write, using `bwrap` on Linux and `sandbox-exec` on macOS. Commands in it cannot read `~/.ssh`, `~/.aws`, `~/.gnupg` or the Praex sign-in file, and the project's Git hooks and Git config are read-only (those of submodules and nested repositories are not). It does not limit network access, it does not cover MCP servers, and it is not available on Windows.

`"sandbox": "auto"` (or `PRAEX_SANDBOX=auto`, Linux only) also takes away the network, the other processes and the sockets of other programs (the session bus, Docker, the display, tmux), hides the sign-ins of common tools (`gh`, `gcloud`, `kubectl`, npm, Git and others) and the Praex data folder, and gives build caches a folder of their own. In return, shell commands in it run without asking. The destructive-action check, your own `deny` rules and `ask` rules for certain commands still apply. A command that needs more has to say so and is then asked about as usual; a `praex run` cannot leave the sandbox at all, except with `--dangerously-skip-permissions`. A project's own config cannot turn this on for you. Known limits: a socket another program opens while a command is running, and files in the project that another tool runs later (an editor task, a direnv file). Where the system does not allow the isolation, commands ask as before.

If you need true isolation, run Praex inside a Docker container or VM.

### Server Mode

Server mode is opt-in only. When enabled, set `OPENCODE_SERVER_PASSWORD` to require HTTP Basic Auth. Without this, the server runs unauthenticated (with a warning). It is the end user's responsibility to secure the server - any functionality it provides is not a vulnerability.

### Out of Scope

| Category                        | Rationale                                                               |
| ------------------------------- | ----------------------------------------------------------------------- |
| **Server access when opted-in** | If you enable server mode, API access is expected behavior              |
| **Sandbox escapes**             | The permission system is not a sandbox (see above)                      |
| **LLM provider data handling**  | Data sent to your configured LLM provider is governed by their policies |
| **MCP server behavior**         | External MCP servers you configure are outside our trust boundary       |
| **Malicious config files**      | Users control their own config; modifying it is not an attack vector    |

---

# Reporting Security Issues

Praex is built on [OpenCode](https://github.com/anomalyco/opencode) (MIT). Report issues to the project that owns
the code:

- **Praex** (this repository, the Praex gateway and hosted models, sign-in and billing, the desktop app and its
  downloads, Remote Control and the relay, or anything Praex changed): email davor@praex.ai (the contact in
  https://praex.ai/.well-known/security.txt). Please do not open a public issue.
- **Upstream OpenCode** (a problem that also exists in unmodified OpenCode): report it to OpenCode through their
  [security advisory form](https://github.com/anomalyco/opencode/security/advisories/new) as well, and tell us so we
  can ship their fix.

We acknowledge reports within 6 business days and keep you informed until a fix ships. Fixes go to the latest
release; please reproduce on it before reporting.
