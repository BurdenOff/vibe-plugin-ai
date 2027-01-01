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
- **Multi-Tool Support** — every installed AI provider plugin (Claude Code, Codex, Gemini, OpenCode, Copilot, Crush, Goose, Aider, Amp, Pi, Plandex, OpenAI Compatible)

## Supported Tools

The tools come from the AI provider plugins installed in the agent. Each
provider reports whether its CLI (or SDK) is installed, whether a session can
start now, and the next step when it cannot. `GET /api/ai/providers` (and
`/api/ai/sessions/providers`) return `installed`, `ready`, `version`,
`statusMessage` and `nextStep` for every provider; answers are cached for
30 seconds and `?refresh=1` checks again. The list waits at most 3 seconds
for slow status checks (`?wait=<ms>` changes that); a provider whose check
is still running is marked `statusChecking: true` and keeps its last known
state, or has no `installed`/`ready` yet, and its answer is stored when it
arrives. A reply that was stopped, or that failed part-way, is saved in the
session log with the text written so far, marked
`agentMetadata.incomplete` and `stopReason` (`cancelled` or `error`). When the agent's default provider
cannot run, the first ready provider (Claude, Codex, Gemini, OpenCode,
Copilot, OpenAI Compatible, then the rest) is marked `isDefault`;
`configuredDefault` keeps the agent's own choice.

| Provider          | CLI        | Project file                      | Install by hand                                                  |
| ----------------- | ---------- | --------------------------------- | ---------------------------------------------------------------- |
| Claude Code       | `claude`   | `CLAUDE.md`                       | `npm install -g @anthropic-ai/claude-code`                       |
| OpenAI Codex CLI  | `codex`    | `AGENTS.md`                       | `npm install -g @openai/codex`                                   |
| Google Gemini CLI | `gemini`   | `GEMINI.md`                       | `npm install -g @google/gemini-cli` (Node 20+)                   |
| OpenCode          | `opencode` | `AGENTS.md`, `opencode.json`      | `npm install -g opencode-ai@1` (OpenCode 2 is not supported yet) |
| GitHub Copilot    | `copilot`  | `.github/copilot-instructions.md` | `npm install -g @github/copilot` (Node 22+)                      |
| Crush             | `crush`    | `CRUSH.md`                        | `npm install -g @charmland/crush`                                |
| Goose             | `goose`    | `.goosehints`                     | GitHub release of block/goose                                    |
| Aider             | `aider`    | `.aider.conf.yml`                 | `pipx install aider-chat` or `uv tool install`                   |
| Amp               | `amp`      | `AGENTS.md`                       | `bun add -g --trust @ampcode/cli`                                |
| Pi                | `pi`       | `AGENTS.md`                       | `npm install -g @earendil-works/pi-coding-agent`                 |
| Plandex           | `plandex`  | -                                 | GitHub release of plandex-ai/plandex (no Windows)                |
| OpenAI Compatible | (SDK only) | -                                 | set `OPENAI_COMPAT_API_KEY`                                      |

## CLI Commands

```bash
vibe ai list                  # Providers of this agent and tools you can add, with status
vibe ai list --plain          # The same as plain text (no colour codes)
vibe ai list --json           # The same as JSON (also `vibe --json ai list`)
vibe ai check --json          # Readiness of each provider as JSON
vibe ai check                 # Which providers are ready; exits 1 when none is
vibe ai install copilot       # Install a provider's CLI through its plugin
vibe ai init claude           # Create starter config (CLAUDE.md)
vibe ai init codex            # Create AGENTS.md for Codex
vibe ai init copilot          # Create copilot-instructions.md
```

`vibe ai install <provider>` runs the provider plugin's prerequisite
install on the agent (the same step as Plugins > Prerequisites in the web
app) and prints the plugin's reason and next step when it cannot finish.
When the agent is not running, the commands say so and `vibe ai list` falls
back to detecting the known CLIs on this machine. Like `vibe ai run`, these
commands accept `--agent-url http://localhost:<port>` to reach another local
agent, and act on the agent profile that `VIBECONTROLS_PROFILE` names
(`default` when it is not set).

### Run a harness in a terminal session

```bash
vibe ai run                              # list the harnesses this agent can start
vibe ai run claude -s my-task            # start Claude Code in session "my-task" (or attach to it)
vibe ai run codex -- --resume            # everything after -- goes to the harness
vibe ai sdk claude -- --prompt "hello"   # one non-interactive prompt
```

`vibe ai run` and `vibe ai sdk` ask the agent, which has the AI providers and the session manager (`/api/ai/run/*`). They talk to the agent this CLI targets; pass `--agent-url http://localhost:<port>` for another local agent (`vibe list` shows the ports). Errors name the next step: an unknown harness lists the ones the agent can run, and a session already running another harness exits 2 with the `vibe session kill` command. Reach the started session with `vibe session attach <name>`.

### Prompts, contexts, sessions and stats on this agent

```bash
vibe ai prompts list                      # prompt templates stored on the agent (--category, --shared, --limit)
vibe ai prompts search "review"           # search by name and content
vibe ai prompts show <id>                 # one template with its variables
vibe ai contexts list --type markdown_doc # contexts stored on the agent (--search, --limit)
vibe ai contexts show <id>                # one context with its content
vibe ai sessions list --status error      # AI sessions of the agent
vibe ai stats                             # sessions, requests and tokens
```

These commands read from the running agent (`/api/ai/prompts`, `/api/ai/contexts`, `/api/ai/sessions`, `/api/ai/stats/overview`), so they show the same records as the web app. Every one takes `--json`, `--plain` and `--agent-url`. When the agent is not running they say so and name `vibe start`; an unknown ID names the list command; an unknown `--type`, `--status` or `--category` lists the accepted values.

## Sessions from the web app

The plugin serves the AI workbench in the VibeControls web app through the
agent. These parts are configured on the agent:

### Replies written in the background

The web app reaches the agent through the VibeControls gateway, which ends a
request after about 30 seconds. To keep long replies, the app sends
`POST /api/ai/sessions/:id/send` with `"background": true`. The agent then
answers at once with `202 { background: true, turnId, sessionId, status: "running" }`
and writes the reply on its own:

- `GET /api/ai/sessions/:id/turns/:turnId?after=<n>` returns the reply text from
  character `n` on, the new `length`, `status` (`running`, `completed` or
  `failed`), `done`, and when the turn has ended the provider's whole answer
  (`response`, `model`, `tokens`) or its `error`.
- `GET /api/ai/sessions/:id/turns/active` returns the running turn of the
  session, or the newest one that ended in the last 15 minutes, as
  `{ turn }` (`null` when there is none). A client that reloaded uses it to
  find the reply that is still being written.

Providers that report chunks (`streamPrompt`) fill the text as it arrives;
others fill it when they finish. The reply is saved in the session log when
the turn ends, whether a client is watching or not. Any other send in the
same session while a turn runs (with or without `background`) is refused with
`409 { code: "TURN_IN_PROGRESS", turnId }`; stop the running reply with
`POST /api/ai/sessions/:id/cancel` first. Turns are kept in memory, so a
turn that is running when the agent stops is lost; finished turns stay
readable for 15 minutes and are then only in the session log. Deleting a
session forgets its turns at once, a running one included. Without
`background` the route answers as before, with the whole reply.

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

When a provider's usage limit is used up (Claude Code, Codex, Gemini and the
OpenAI and Anthropic APIs; a provider can also throw `ProviderLimitError`),
the queue waits instead of failing: the item goes back to pending for the
reset time the provider stated plus one minute (or 15, 30, 60, 120 and then
240 minutes when it stated none), the attempt is not counted, and the other
queued prompts for that provider wait too while other providers keep
running. Each provider's own limit wording is recognised (plus a stated
HTTP 429); errors about the context window, prompt length, output tokens or
turn limits still fail at once, and a reset such as `resets 3pm
(Europe/Paris)` is read in the time zone it names. Each held item shows `waitingForLimit` in `GET /api/ai/queue`;
`GET /api/ai/queue/limits` lists the paused providers and
`POST /api/ai/queue/limits/:provider/resume` runs their items now (for
example after a plan upgrade). After six limit waits an item fails with the
last limit message.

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

### Estimated AI cost per pull request

`GET /api/ai/reports/pr-cost?vibeId=<id>&days=30&minMerged=3` answers what
the AI sessions on this agent cost for each pull request they produced.

- While a session produces output the agent notes the repository, the
  branch and the commit of its working folder (at most once a minute, with
  read-only Git commands). Every branch seen is kept, because coding tools
  often create a branch while they work. A lane's branch is always
  recorded with the lane's repository, also when the coding tool moved to
  another branch or the lane was finished and its worktree removed.
- Sessions that ran before the agent had this report are linked only when
  their branch is known for certain, which is the case for lanes. Other
  older sessions stay unlinked and are listed under sessions with no pull
  request, because their folder's current branch may belong to a later
  pull request. A report runs Git for an older session at most once while
  the agent runs, also when its folder turns out not to be a repository.
- Each branch is matched to the pull requests opened from it in the same
  repository, through the GitOps provider plugin connected on this agent
  (GitHub, GitLab, Bitbucket or Azure DevOps). If the provider is not
  connected, the report says so and how to connect it.
- Rows are per coding tool (harness) and model: sessions, pull requests
  opened, merged, closed and still open, the estimated cost, and the cost
  per merged pull request once at least `minMerged` (default 3) are merged.
  Sessions with no pull request are listed on their own so unused work is
  visible.
- Several sessions on one pull request are added together and the pull
  request is counted once. A session linked to several pull requests has
  its cost split equally between them.
- Amounts are estimates in US dollars from the logged token counts and the
  provider's list prices, for your own keys and subscriptions. VibeControls
  AI credits are never included. A session with no token counts, or a model
  with no list price, is shown as unknown, never as zero.
- There is no per-person view. Nothing is sent to the VibeControls service:
  the report is computed when you ask for it, and holds no message text.

### AI tool posture (shared only with the owner's consent)

When the agent's owner turns on "Share AI tool posture with this workspace"
in the web app, the plugin reports which coding agents and MCP servers the
machine is configured with, so security readers can see them under the
Security tab ("AI tools"). It is off by default. Turning it off deletes the
snapshot and its findings in the workspace.

- Read: the user configuration of Claude Code (`~/.claude.json`,
  `~/.claude/settings.json`, or `CLAUDE_CONFIG_DIR`), Codex CLI
  (`~/.codex/config.toml`, or `CODEX_HOME`), Gemini CLI
  (`~/.gemini/settings.json`) and GitHub Copilot CLI (`~/.copilot/` or
  `$XDG_CONFIG_HOME/.copilot/`), plus `.mcp.json`, `.claude/settings.json`,
  `.codex/config.toml` and `.gemini/settings.json` in the folders of the vibes
  attached to this agent. The same home-relative locations are used on
  Linux, Windows and macOS. The version comes from `<cli> --version`.
- Sent, and nothing else: harness and version; default autonomy (ask, edits,
  full); MCP server name and transport; for servers started through npx,
  bunx, pnpm dlx or uvx, the package name when it matches registry grammar
  and whether its version is pinned; user file or repository file, with the
  path inside the repository. Environment values, headers, URLs, hosts,
  arguments and commands are read only to classify a server and never leave
  the machine. Values that look like credentials are removed, and the report
  is capped at 200 servers and 64 KB.
- A file that cannot be read or parsed marks that harness `PARSE_ERROR`, and
  a harness without a file or CLI is `NOT_INSTALLED`: neither is shown as
  clean.
- It runs when the agent starts, every six hours, and on "Check now" (at most
  once every five minutes). It asks the workspace first and reads nothing
  while sharing is off.
- `GET /api/ai/posture` shows the outcome of the last check and exactly what
  it sent; the agent log has the same payload. `POST /api/ai/posture/check`
  runs a check.

### Lanes: one Git worktree per session

Two AI sessions that share a folder overwrite each other's files. A lane
gives a session its own branch and working copy, made with
`git worktree add`, so several sessions can work in one repository at once.

- `GET /api/ai/lanes/repo?path=<folder>` says whether the folder is in a Git
  repository and lists the branches a lane can start from. Folders that are
  not Git repositories do not offer lanes (`LANES_NOT_GIT`).
- `POST /api/ai/sessions` with `lane: { repoPath, baseRef?, branch? }`
  creates the branch (default `lane/<name>-<id>`) and its worktree, and
  starts the session there. The lane's folder cannot be changed afterwards
  through the session config.
- `GET /api/ai/lanes` lists open lanes with the branch, changed file count
  and ahead/behind (against the upstream once the branch is pushed, else the
  base branch).
- `POST /api/ai/lanes/:id/finish` removes the worktree and keeps the branch.
  While the lane has uncommitted files or commits on no remote it refuses
  with `LANE_HAS_UNSAVED_WORK`, the list of files and commits, and a
  confirmation code; send the request again with `confirm: <code>` to
  proceed. The code only covers the work it named.

Worktrees live under `<agent data dir>/lanes/<repo>-<hash>/<lane>`, never
inside your repository. Git always runs without a shell. Limits per agent:
`VIBE_AI_MAX_LANES` open lanes (default 8) and `VIBE_AI_LANES_MIN_FREE_MB`
free disk (default 2048). Creating, finishing and refusing lanes is written
to the agent's audit log as `ai.lane.*` events; list them with
`vibe audit list --event 'ai.lane.*'`. When the agent starts it
marks lanes whose folder was deleted as missing and registers worktrees it
finds under the lanes folder without a record, so nothing is lost track of.

- `GET /api/ai/lanes/:id/diff` returns the lane's changes against the point
  it left its base branch: its commits, staged and unstaged edits and new
  files, as one unified diff with per-file counts (cut at `maxBytes`,
  default 1 MiB). The web app shows it as the live diff preview of each lane
  on the vibe's Git tab.
- `POST /api/ai/lanes/cloud-apply` brings the patch of a cloud coding job
  back to this machine. The platform calls it for "Apply to a lane" with the
  patch it stored for the job; it is not meant to be called by hand. The
  folder must be a checkout of the repository the job ran on (one of its
  configured remotes points at the same host and path). The job's base commit
  is fetched from that remote when it is missing, a new lane is created at it
  (setup commands do not run), and the patch is checked with
  `git apply --check` and then applied, uncommitted. Nothing is committed or
  pushed. A truncated patch, an unknown base, a conflicting patch (the files
  are named), a foreign checkout, the lane limit and the disk floor are
  refused with the reason, and a lane made for a patch that does not apply is
  removed again. Both outcomes are audited as `ai.lane.cloud_applied` and
  `ai.lane.cloud_refused`.

#### Lane setup: `.vibe-worktree-setup`

A new lane is a clean checkout, so files Git does not track (`.env`,
`node_modules`, local certificates) are missing there. Put a
`.vibe-worktree-setup` file at the repository root and every new lane is
prepared the same way, one step per line:

```text
# Lines run in order when a lane is created.
link .env              # link the main checkout's file or folder into the lane
link node_modules      # a folder becomes a junction on Windows
copy .env.local        # the lane gets its own copy
run bun install        # runs in the lane folder, without a shell
```

- Paths are relative to the repository root and must stay inside it (no
  absolute paths, no `..`, nothing under `.git`). Sources are read only
  from the main checkout and targets written only inside the lane, after
  following links. A target the lane already has is left alone.
- `link` and `copy` always run. On Windows without Developer Mode a file
  link is not allowed, so the file is copied and the step says so.
- `run` starts the program directly: no pipes, `&&`, redirects or shell
  variables (use one `run` line per command, or call a script). Commands get
  `VIBE_LANE_PATH`, `VIBE_LANE_BRANCH` and `VIBE_LANE_REPO_ROOT`, stop after
  `VIBE_AI_LANE_SETUP_TIMEOUT_SEC` seconds (default 600) and run in the
  background, so the session can start at once. Because a command is code
  running on your machine, commands follow the Full Auto rule: they run for
  a caller on the agent machine, or when the operator sets
  `VIBE_ALLOW_LANE_SETUP_COMMANDS=1` (or allows remote Full Auto). Otherwise
  the step is marked skipped with that next step.
- The result of every step is stored on the lane (`setup`), written to the
  audit log as `ai.lane.setup`, and `POST /api/ai/lanes/:id/setup` runs the
  file again. The links are removed before the lane's folder, so finishing
  or pruning a lane never touches what they point to, and they do not count
  as unsaved work.

#### Pruning stale lanes

When the agent starts, and every six hours while it runs, it tidies the
lanes folder (also on demand with `POST /api/ai/lanes/prune`, `dryRun: true`
to preview):

- A lane idle for `VIBE_AI_LANE_STALE_DAYS` days (default 14; idle means no
  session activity, no commit and no change to the lane) that holds no
  uncommitted files and no commits missing elsewhere is finished: its folder
  is removed and its branch kept. A lane that holds work is never removed;
  it is reported as kept with the reason. `0` turns this off.
- A lane whose folder is gone is first marked missing, and closed only
  after it has been missing for more than a day, so a lane on a removable or
  network disk works again when the disk comes back. Git's worktree entry is
  pruned only when the lane is closed.
- Finished lanes leave the list after `VIBE_AI_LANE_HISTORY_DAYS` days
  (default 30; `0` keeps them).

Before a new lane is refused for the lane limit or low disk, the same
pruning runs once to make room. Every prune that changes something is
written to the audit log as `ai.lane.pruned`.

#### Overlap warnings between lanes

Separate worktrees stop two sessions from overwriting each other, but the
clash only moves to merge time. The agent therefore compares the paths each
active lane changed against the commit it started from (committed, staged,
unstaged and new files) and lists, for every lane, the other lanes of the
same repository that changed the same paths (`overlaps` on each item of
`GET /api/ai/lanes`, or `GET /api/ai/lanes/overlaps`). Lanes are the same
repository when their `origin` remote is the same after normalising
(`git@host:Org/Repo.git` and `https://host/org/repo` match), or, without a
remote, when they come from the same folder.

- This check is always on and nothing leaves the machine.
- Lock files (`bun.lock`, `package-lock.json`, `yarn.lock`, `go.sum`, ...)
  and generated folders (`node_modules/`, `dist/`, `build/`,
  `__generated__/`, ...) never count. Add your own patterns, one per line in
  `.gitignore` style, to a `.vibe-overlap-ignore` file in the repository.
- When Git cannot read a lane the answer says `unavailable`, never "no
  overlap".

**Across machines (opt-in per vibe).** When the vibe owner or an agent
admin turns on "Warn about overlaps with other machines", the agent sends
the workspace service, for each active lane of that vibe: the lane id and
name, the branch, a repository key (SHA-256 of the normalised remote salted
with the workspace), the base commit and up to 500 changed paths. Never file
contents, diffs or the remote URL. It sends only when that set changes,
plus a heartbeat every 60 seconds, at most one report every 5 seconds, 20
lanes and 60 KB per report; larger reports are cut and marked partial. The
service keeps reports for about two minutes and tells each lane who else
touches its files. `GET /api/ai/lanes/tracking` shows the state (`off`,
`on`, `unavailable`, `agent-too-old`). When Git cannot read an opted-in lane,
that lane is listed in `unavailableLanes` and the state is `unavailable`,
never `on`: other machines cannot compare with it until it reads again.

#### Linking commits to AI sessions

When the vibe owner or an agent admin turns on "Link commits to AI
sessions", the agent looks at each lane's HEAD every 10 seconds (it never
installs a Git hook, so tracing can never block or slow a commit) and adds a
Git note under `refs/notes/vibecontrols` to each new commit:

```json
{
  "version": "0.1.0",
  "timestamp": "...",
  "vcs": { "type": "git", "revision": "<sha>" },
  "tool": { "name": "vibecontrols", "version": "..." },
  "contributor": { "type": "ai", "model_id": "<model>" },
  "metadata": {
    "vibecontrols": {
      "session_id": "...",
      "lane_id": "...",
      "agent_id": "...",
      "vibe_id": "...",
      "harness": "claude",
      "committed_at": "..."
    }
  }
}
```

The shape follows the draft [Agent Trace](https://agent-trace.dev) format
0.1.0. A note holds only opaque ids, the harness, the model and the time:
never prompt text, code, user or machine names. Read one with
`git notes --ref=vibecontrols show <sha>`.

- Only commits made in the lane are traced: the lane's own first-parent line,
  without merge commits and without anything another local branch, a
  remote-tracking branch or a tag already has. Commits brought in by merging
  or rebasing onto main, or from a colleague's branch, get no note and stay
  unknown.
- The agent adds `refs/notes/vibecontrols` to `notes.rewriteRef`, so a local
  `git commit --amend` or `git rebase` carries the note to the new commit. On
  its next look the agent rewrites that copied note for the new commit and
  reports the new commit, so the lookup finds it. When many commits arrive at
  once, the oldest 100 are traced first and the rest on the next looks.
- Notes are never pushed by the agent on its own. To share them, use
  `POST /api/ai/lanes/:id/push-trace-notes` (`{"remote":"origin"}`), the
  "Push trace notes" action in the app.
- The agent also reports each traced commit (ids only) to the workspace
  service so the app and the VS Code extension can open the session behind
  a commit for people who may see it.
- At most 2,000 commits per agent per day are traced; the rest are counted
  as skipped. A failed note or report is logged and retried once; the
  commit is never changed.
- Commits made outside a lane, by an older agent, or rewritten on the
  server (squash merges, rebase merges on GitHub) have no note and show as
  unknown.

### Bake-offs: one task on two or three harnesses

A bake-off sends one prompt to two or three AI harnesses installed on this
agent at the same time. Each entrant runs in its own lane, all from the same
base commit, so the results can be compared side by side. The web app starts
it from the New Session dialog and shows the comparison.

- **Limits.** Two or three entrants, checked by the agent. A cost cap (USD,
  per entrant, up to 500) and a time limit (minutes, per entrant, up to 240)
  are required. One bake-off runs on an agent at a time. Every entrant needs a
  free lane: a bake-off that would go over `VIBE_AI_MAX_LANES` is refused
  before anything starts. If one entrant cannot start (for example its
  harness is signed out), the sessions and lanes already made are removed
  again.
- **Entrants change code, so they run in CLI mode.** A harness's SDK mode
  (used by default when an API key is set) can only chat and cannot change a
  file, so every entrant runs through the harness's command-line tool, which
  uses the same key or sign-in. A harness without a command-line tool on the
  agent, or one that only has an SDK mode, is refused before anything starts
  with `BAKEOFF_HARNESS_CHAT_ONLY` and the install step.
- **Same rules as a session.** Entrants are started through the agent's own
  session routes, so the permission-mode checks and the remote Full Auto gate
  apply to each of them. A bake-off never raises the mode you picked. Only
  your own harnesses, keys and subscriptions are used; nothing is sent to a
  cloud service by the bake-off itself.
- **Estimate.** `POST /api/ai/bakeoffs/estimate` gives the median cost of up
  to 20 recent sessions of the same harness and model on this agent, from
  their logged token counts and the provider's list prices. With no such
  sessions the answer is "no estimate" (`null`), never zero.
- **Guards while running.** The agent checks running entrants every five
  seconds. An entrant whose estimated cost reaches the cap is stopped and
  marked `stopped_at_cap`; one that runs past the time limit is stopped and
  marked `timed_out`. Harnesses that log no token counts cannot be stopped by
  the cap, so the time limit is their guard. A failed, crashed, timed-out or
  capped entrant is marked with its reason and never stops the others.
- **Comparison.** Per entrant: status and reason, changed files, lines added
  and removed, the result of the vibe's proof checks (`passed`, `failed` or
  `not_configured`), duration, tokens and the estimated cost (`null` when
  unknown). The full diff is `GET /api/ai/lanes/<laneId>/diff`. One run is one
  sample, not a benchmark.
- **Winner.** `POST /api/ai/bakeoffs/<id>/winner` keeps the winner's lane and
  branch, stops entrants that still run and finishes the other lanes with the
  Finish-lane rules: their branches are kept, and when uncommitted work would
  be discarded the agent answers `BAKEOFF_CONFIRM_NEEDED` with a confirmation
  code per lane and finishes nothing until you send the codes. The other
  lanes go through the Finish-lane route itself, so on an agent with proof
  checks (BOFF-23754) each one is recorded with a "finished without checks"
  proof pack. A winner whose lane was already finished elsewhere (for example
  by idle clean-up) is refused with `BAKEOFF_WINNER_NOT_READY`. Nothing is
  merged, pushed or turned into a pull request.
- **Cancel all.** `POST /api/ai/bakeoffs/<id>/cancel` stops every running
  entrant; the lanes are kept.
- **Storage and restart.** The group, its measurements and the winner are kept
  in the agent's storage (namespace `ai:bakeoffs`). After an agent restart,
  entrants that were running are marked `interrupted`; their lanes and
  branches are kept and a winner can still be picked. The audit events
  `ai.bakeoff.started`, `ai.bakeoff.winner` and `ai.bakeoff.cancelled` record
  who did what, without the prompt.

### Proof packs: checks the agent runs itself

A coding agent can say that its work builds and passes its tests. A proof
pack is the VibeControls agent checking that for itself, on the lane's
working copy, so a reviewer does not have to run everything again.

- A vibe has up to ten checks, for example `bun run build`, `bun test` and
  `bun run lint`. Each is one command with its own time limit (10 seconds to
  30 minutes, default 10 minutes). Checks run without a shell: write
  `a && b` as two checks or as a package script. A bare program name is
  looked up on the agent's own PATH only, never in the lane's folder: the
  coding agent could otherwise put a program of the same name in
  `node_modules/.bin`, which Git ignores, so the diff would not show it.
  To run a program from the repository, name its path (`./gradlew`,
  `./node_modules/.bin/eslint`); the pack then flags that check.
  `GET /api/ai/proof/settings?vibeId=<id>` reads them and
  `POST /api/ai/proof/settings` saves them; the workspace lets only the
  agent's administrators save them, because they decide what the agent runs.
- `POST /api/ai/proof/runs` with `{ laneId }` runs the checks one after the
  other in the lane's worktree with `CI=true` and answers at once with the
  running pack; read it with `GET /api/ai/proof/packs/:id`, stop it with
  `POST /api/ai/proof/packs/:id/cancel`. One run per lane and two per agent
  at a time. A time limit or a cancel stops the whole process tree.
- A pack records the commit, whether there were uncommitted changes, the
  diff against the lane's base and, per check, the command, the program
  that was started (with `programInWorktree` when it lies in the lane's
  folder; the pack counts these in `checksFromWorktree`), exit code,
  duration and the last 64 KB of its output. The output is redacted first:
  values of environment variables whose names look secret, well-known token
  formats, passwords in URLs, `Authorization` values and secret-looking
  `name=value` pairs are replaced with `[redacted]`.
- Only a check that exited with 0 inside its time limit is `passed`.
  `failed`, `timed_out`, `cancelled`, `skipped` and `error` (for example a
  command that is not installed) never count as passed, and a pack is
  `passed` only when every check passed.
- Every read compares the working copy with a fingerprint taken when the
  checks ended (commit, changes to tracked files, new files that Git does
  not ignore). If the code changed, the pack's `freshness` is `changed`.
  After the lane is finished, the branch tip is compared instead.
- When a vibe has checks, `POST /api/ai/lanes/:id/finish` refuses with
  `LANE_CHECKS_NOT_RUN` until a pack ran on the current code. Send
  `skipChecks: true` to finish anyway; the pack then lists every check as
  skipped. Turn this off with `requireBeforeFinish: false`.
- A bake-off runs the vibe's checks on every entrant that completed and
  shows each result next to the entrant. If that lane's checks are already
  running (for example started from the Proof dialog), it follows that run
  instead of starting a second one. When you pick a winner, the other lanes
  are finished through the route above with `skipChecks: true`: a lane whose
  pack still matches its code keeps that pack, and only a lane without a
  current pack (its entrant did not complete, or its code changed after the
  checks) gets a skipped pack. Their branches are kept and nothing of them
  is merged.
- One run per lane and at most two runs per agent at a time. Two requests
  for the same lane that arrive together start one run; the other is
  refused with `PROOF_RUN_ACTIVE` and the id of the running pack, and a
  third lane is refused with `PROOF_BUSY` until a run ends.
- Packs are kept on the agent, with the AI sessions they belong to, for 30
  days by default (`retentionDays`, 1 to 365), and at most 20 per lane. A run
  cut short by an agent restart is marked `interrupted`.

Screenshots of web pages are not part of the first version: the browser
plugin refuses local addresses, so pages served by the lane cannot be
captured safely yet.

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
