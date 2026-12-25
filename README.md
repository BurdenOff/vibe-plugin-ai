# @vibecontrols/vibe-plugin-ai

AI tool management plugin for [VibeControls Agent](https://www.npmjs.com/package/@vibecontrols/agent).

## Installation

```bash
vibe plugin install @vibecontrols/vibe-plugin-ai
```

Or install globally alongside the agent:

```bash
npm install -g @vibecontrols/vibe-plugin-ai
```

## Features

- **Tool Detection** — Detect installed AI coding tools
- **Tool Installation** — Install AI tools via CLI
- **Config Management** — Initialize project configs for AI tools (CLAUDE.md, AGENTS.md, etc.)
- **Multi-Tool Support** — Claude Code, OpenCode, Codex, Copilot, Cursor Agent

## Supported Tools

| Tool           | CLI Command  | Config Files                           |
| -------------- | ------------ | -------------------------------------- |
| Claude Code    | `claude`     | `CLAUDE.md`, `.claude/settings.json`   |
| OpenCode       | `opencode`   | `OPENCODE.md`, `.opencode/config.json` |
| Codex CLI      | `codex`      | `AGENTS.md`, `codex.json`              |
| GitHub Copilot | `gh copilot` | `.github/copilot-instructions.md`      |
| Cursor Agent   | `cursor`     | `.cursor/rules`, `.cursorrules`        |

## CLI Commands

```bash
vibe ai list                  # List all AI tools and their status
vibe ai check                 # Quick check which tools are installed
vibe ai install claude-code   # Install an AI tool
vibe ai init claude-code      # Create starter config (CLAUDE.md)
vibe ai init codex            # Create AGENTS.md for Codex
vibe ai init copilot          # Create copilot-instructions.md
```

### Run a harness in a terminal session

```bash
vibe ai run                              # list the harnesses this agent can start
vibe ai run claude -s my-task            # start Claude Code in session "my-task" (or attach to it)
vibe ai run codex -- --resume            # everything after -- goes to the harness
vibe ai sdk claude -- --prompt "hello"   # one non-interactive prompt
```

`vibe ai run` and `vibe ai sdk` ask the agent, which has the AI providers and the session manager (`/api/ai/run/*`). They talk to the agent this CLI targets; pass `--agent-url http://localhost:<port>` for another local agent (`vibe list` shows the ports). Errors name the next step: an unknown harness lists the ones the agent can run, and a session already running another harness exits 2 with the `vibe session kill` command. Reach the started session with `vibe session attach <name>`.

## Sessions from the web app

The plugin serves the AI workbench in the VibeControls web app through the
agent. These parts are configured on the agent:

### File attachments

Files attached to a chat message are uploaded to the agent first
(`POST /api/ai/sessions/:id/files/base64`, or multipart on
`POST /api/ai/sessions/:id/files`) and stored under
`<agent data dir>/ai-files/<session id>/`. The message then names them in
`attachmentIds`; the plugin passes each one to the AI tool as a `file`
context. Text files up to 256 KB are included in the prompt; every file also
carries its path on disk, so CLI tools can open images and large files.
A message that names an unknown file is refused, so a file is never dropped
without notice.

Limits (`GET /api/ai/files/limits`), changeable with environment variables:

| Limit            | Default | Variable                        |
| ---------------- | ------- | ------------------------------- |
| Files per upload | 20      | `VIBE_AI_FILES_MAX_COUNT`       |
| Bytes per file   | 25 MB   | `VIBE_AI_FILES_MAX_BYTES`       |
| Bytes per upload | 50 MB   | `VIBE_AI_FILES_MAX_TOTAL_BYTES` |

### MCP servers per session

The agent's MCP servers are read from `<agent data dir>/mcp-config.json`
(or `~/.config/mcp/config.json`), in the usual format:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "..." }
    }
  }
}
```

`GET /api/ai/mcp/servers` lists them without `env` values.
`POST /api/ai/sessions/:id/mcp/selection` with `{ "serverIds": [...] }` sets
exactly which of them a session may use (an empty list allows none). Before
each prompt the plugin hands the chosen servers to providers that declare
`mcpSupport` (Claude Code in CLI mode); a session without a saved selection
keeps the tool's own MCP configuration.

Server definitions only ever come from the agent's own config file. The
session settings `mcpConfig` and `additionalDirectories` belong to the
agent: a value sent in `POST /api/ai/sessions` or
`PUT /api/ai/sessions/:id/config` is dropped, and so is `metadata.directory`
on contexts sent with a message. The folders a provider CLI may read are the
agent's own attachment folders for that message, nothing else.

### Prompt queue

`POST /api/ai/dispatch/compose` prepares a prompt (template, variables,
contexts); `POST /api/ai/queue/enqueue` queues it for a session, now or at
`scheduledAt`. The queue runs on the agent, so the agent must be online at
that time (items whose time passed while it was off run at the next start).
`GET /api/ai/queue/:id` returns the response, model and token counts of a
finished item, and `POST /api/ai/queue/:id/retry` runs a failed or cancelled
item again.

### Activity events

Every prompt run through VibeControls (chat, dispatch and queue) reports
`task.started` and then `task.completed` or `task.failed` to the workspace,
where they appear under AI, Activity. Events carry the AI tool, session,
model, duration and token counts, never prompt or response text. A run
counts once toward the workspace's monthly "AI Tool Sessions" quota: the
started event is metered, and the end is recorded with `finishAiToolEvent`,
which the workspace accepts once per started event. When the workspace
refuses an event (for example, quota reached) reporting pauses for ten
minutes; prompts keep working. Set `VIBE_AI_ACTIVITY_EVENTS=off` on the
agent to stop sending them.

## Requirements

- VibeControls Agent >= 1.1.0
- Node.js >= 18.0.0

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
