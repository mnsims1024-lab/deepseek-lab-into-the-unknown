# DeepSeek Lab — Into the Unknown

A transparent, local-first AI agent harness and model lab inspired by **DeepSeek Harness (`dsh`)**, powered directly by your local **Ollama** server (`$0.00` extra API cost), with a built-in **Claude Code × Ollama Bridge** and a live **GitHub Plugins & Skills Hub**.

## Features

- **Agent Lab (DeepSeek Harness Clone + Live X-Ray)**
  - Modular toggleable harness plugins (`fs_list`, `fs_read`, `fs_write`, `ollama_inspect`, `shell_exec`, `claude_delegate`)
  - Live streaming `<think>` reasoning trace cards alongside tool-call cards and tok/s telemetry
  - 4-stage real-time **Harness Pipeline Visualizer** + raw **HTTP Wire Payload Inspector**
  - Append-only JSONL session trajectories (`sessions/*.jsonl`) with Replay & Fork support
- **Brain Puller (Local Ollama Manager)**
  - Lists installed & VRAM-active Ollama models, inspects Modelfiles (`/api/show`), and pulls DeepSeek/coding models (`deepseek-r1`, `deepseek-coder-v2`, `deepseek-v4.1-flash:cloud`, `qwen3-coder`) with live streaming progress
- **Claude Code × Ollama Bridge**
  - Routes Claude Code CLI to Ollama's Anthropic Messages API (`/v1/messages`) via `ANTHROPIC_BASE_URL=http://127.0.0.1:11434`
  - Includes a live `/v1/messages` X-Ray probe, an in-UI streaming Claude Code runner (`--output-format stream-json`), and copyable `ollama launch claude`, `ollama launch dsh`, and `cordis.patch.yml` snippets
- **GitHub Plugins & Skills Hub**
  - Curated official & community ecosystems (`anthropics/claude-plugins-official`, `anthropics/skills`, `deepseek-ai/deepseek-harness`, `modelcontextprotocol/servers`, etc.)
  - Live GitHub search sorted by stars + pre-install repo inspector (`marketplace.json`, `SKILL.md` files, README, license)
  - 1-click `SKILL.md` installation into DeepSeek Lab (and optionally `~/.claude/skills`) with live skill injection into the Agent Lab harness, plus 1-click `git clone`

- **Permissions & Rules Drawer**
  - ON/OFF switches for each capability: read & list files, create & edit files, run shell/build/test commands, inspect Ollama models, delegate to Claude Code, and allow paths outside the workspace
  - Agent step limit (Unlimited, 15, 30 or 50), command/delegate timeout (No Timeout, 2, 5 or 10 minutes) and Claude Code permission mode (Full Autonomy, Accept File Edits Only, or Plan / Read-Only)
  - 3 presets: 🔒 Safe Read-Only, 🛠 Workspace Builder, ⚡ Full Autonomy (No Shutdowns)
  - Your own plain-English rules box, added to the agent's and Claude Code's instructions with highest priority
  - Settings save automatically in the browser

## Quick Start

### Prerequisites
- [Node.js](https://nodejs.org/) v20+ (zero external npm dependencies required!)
- [Ollama](https://ollama.com/) running locally on `http://127.0.0.1:11434`
- Optional: [Claude Code CLI](https://claude.com/) and `git` for the Claude Bridge and GitHub cloning features

### Run Locally
```bash
npm start
```
Then open **http://127.0.0.1:3085** in your browser.

### Optional Environment Variables
| Variable | Default | Description |
|---|---|---|
| `PORT` | `3085` | Local web UI port |
| `HOST` | `127.0.0.1` | Bind host |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Local Ollama base URL |
| `GITHUB_TOKEN` | *(none)* | Optional GitHub token for higher GitHub API search rate limits |
| `LAB_EXTRA_ORIGINS` | *(none)* | Extra page addresses allowed to send jobs, comma separated |

## Safety: Own-Page Guard
The lab can run shell commands and Claude Code with no stops, so it only takes jobs from its own page.

- Requests to `/api/` from other websites open in your browser are refused (403), and the server no longer sends an open `Access-Control-Allow-Origin: *` header.
- Look-alike addresses that point back at your computer are refused (Host header check).
- Jobs must be sent as JSON, which other websites can't do without asking first.
- Tools on your own computer that send no browser Origin (like `curl`) still work.
- Each refusal is printed in the lab's window as `[own-page guard] refused ...`.
- Good to know: "Allow Paths Outside Workspace" covers the file tools only. With "Run Shell" ON or Claude Code in Full Autonomy, the agent can reach anything your Windows account can, so Safe Read-Only or Workspace Builder is the safer choice when you aren't watching.
- Opening the lab from another address on purpose? Set `LAB_EXTRA_ORIGINS` (comma separated, like `http://192.168.1.20:3085`).

## License
MIT
