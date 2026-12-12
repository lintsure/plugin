# Lintsure plugin for Claude Code, Grok Build, Codex and Gemini CLI

**Catch your AI coding agent's mistakes before they ship.**

Open-source guardrails for Claude Code and Grok Build, plus Gemini CLI and Codex through adapters. Lintsure keeps your agent working to the rules you set in `.lintsure/rules.yml`, asks you before destructive commands run, and checks the code it writes against the security and compliance standards you connect: OWASP, GDPR, the EU AI Act and more. Everything runs on your machine and sends nothing to lintsure.com. A hosted workspace, still in development, is optional and only used when you add an API key.

**What it does in a session**

| Piece | What it does | When it runs |
| --- | --- | --- |
| Drift Guard | In Claude Code it also checks the files a shell command changed (a script, `sed -i`, a redirect), in git projects, and tells the agent what it found. Checks each edit against your `.lintsure/rules.yml` (code to avoid, files to protect, no new dependencies) and against the code that exists: imports of missing files or packages, imports of names a file doesn't export, copies of existing code, test tampering, lookalike packages, secrets | Before or after each Edit, Write and MultiEdit |
| Danger Guard | Sends risky commands to your permission prompt with the reason and a safer option: deleting (`rm -rf src`, `DROP TABLE`, `git push --force`, `git reset --hard`), printing or sending secrets (`cat .env`, `printenv`), turning off antivirus or clearing logs, making something start on its own, piping a download into a shell, and giving a container the host (`--privileged`, the Docker socket). It reads commands the way the shell runs them, so quoting, `sudo`, `bash -c` and `eval` don't hide them. Text that only mentions them, like `grep "rm -rf"`, passes | Before each shell command |
| Loop Guard | Tells the agent, once, when it has made the same call 5 times with no code change in between (the same failing command, the same file read again), so it changes approach. Edits reset the count. `LINTSURE_LOOP=off` turns it off | After each tool call |
| Threat Guard | Asks before the agent pulls in known AI attack tooling or infrastructure named in public advisories | Before shell commands and edits |
| Memory | Puts your rules, decisions and open findings back in front of the agent after a reset or compaction, kept short. A rule with `when:` files is shown only when the agent edits one of them | Session start and each prompt |
| End-of-task scan | One local scan against the frameworks in your `lintsure.config.yaml`, or all nine when there is none, when a session that changed files ends. Partial findings come with what to check first and the exact change when there is one | When the agent stops |
| Activity log | Writes each catch, correction, decision and scan to `.lintsure/activity.jsonl` (rule, file, line, outcome, project, agent and an id; never code or secrets). A catch in a file outside the project is sent to the workspace without its path. A correction row names the catch the agent went back on. Files marked `lintsure:private` are left out, and are not named to a workspace either. `npx lintsure export --otlp-json` turns it into an OpenTelemetry file | Whenever a guard catches something |
| `lintsure` MCP server | `scan`, `plan_checks`, `explain_rule`, `explain_framework`, `classify` | When the agent calls it |
| Skills | `lintsure-check`, `lintsure-prelaunch`, `lintsure-triage`, `lintsure-rules`, `lintsure-drift-guard` | Claude decides when they apply |

The guards are deterministic pattern checks, not an AI model: fast, the same every time. They are seatbelts, not a sandbox. Not an audit or legal advice.

**Other agents.** Grok Build loads this plugin as it is and runs the same hooks. Gemini CLI (`plugins/lintsure/gemini/hooks.json`) and Codex (`plugins/lintsure/codex/hooks.json`) run the same guards through small adapters. Codex and Gemini CLI get Memory at session start, not at each prompt. The notes below say what differs in Grok Build.

**Skills in other agents.** The skills are standard `SKILL.md` folders. From a clone of this repo, one command copies them to every agent it finds (Codex in `~/.agents/skills`, which OpenCode also reads, in beta, Codex in `~/.codex/skills`, Gemini CLI in `~/.gemini/skills`):

```bash
node scripts/install-skills.mjs            # install for the agents found
node scripts/install-skills.mjs --list     # see where, change nothing
node scripts/install-skills.mjs --dir PATH # any other skills folder
node scripts/install-skills.mjs --uninstall
```

It records what it wrote, never overwrites a folder that isn't its own, and uninstall removes only those folders.

## Install

```bash
/plugin marketplace add lintsure/plugin
/plugin install lintsure@lintsure
```

That is Claude Code. For the other agents:

**Any of them, from the Lintsure CLI.** It shows what it will write first, leaves a hooks file you already have alone, and `--undo` takes it out again:

```bash
npx lintsure plugin
```

**Gemini CLI**, as an extension:

```bash
gemini extensions install https://github.com/lintsure/plugin
```

**Codex**, as a plugin. Add the marketplace, install Lintsure from `/plugins`, then review its hooks under `/hooks`, because Codex doesn't run a plugin's hooks until you have:

```bash
codex plugin marketplace add lintsure/plugin
```

**Grok Build** reads Claude Code plugins on its own, so a Lintsure plugin installed for Claude Code already runs there. Without Claude Code, add `lintsure/plugin` as a marketplace from `/marketplace` in Grok Build and install Lintsure.

In Grok Build the guards still block a risky command or edit (an "ask" becomes a refusal that tells the agent to ask you), and the Loop and Drift Guard notes reach the agent. Grok Build doesn't show the agent what a hook prints at session start or on each prompt, so Memory's rules and dashboard messages don't reach it there. Run `rules.mjs sync` from the rules skill to write your rules to `AGENTS.md`, which Grok Build reads at the start of each session, in the terminal and in its app. In the terminal it also reads `.grok/rules/lintsure.md`.

If a guard misbehaves in any of these agents, [open an issue](https://github.com/lintsure/plugin/issues).

**Local (no account):** that's it. Without a key (`LINTSURE_API_KEY`, or one saved by `lintsure send`), nothing goes to lintsure.com: no rules sync, no reports, no connection to the hosted workspace. Your rules come from `.lintsure/rules.yml` in your repo. The only things that leave your machine are the ones any npm user already does: `npx` downloads the engine, and Drift Guard's package check looks up the name and version of a package your agent adds on npm and OSV (turn that off with `LINTSURE_PACKAGES=offline`). Once a day, at the start of a session, the plugin reads its own `plugin.json` from GitHub (raw.githubusercontent.com, nothing sent but the request) to tell you when a newer version is out. It never updates itself. Turn that off with `LINTSURE_UPDATE_CHECK=off`.

**Hosted workspace (in development):** set your key (create one at lintsure.com/app/keys) before starting Claude Code, and add the workspace connector:

```bash
export LINTSURE_API_KEY=lsk_...
claude mcp add --transport http lintsure-workspace https://lintsure.com/mcp --header "Authorization: Bearer $LINTSURE_API_KEY"
```

Once `lintsure send --yes` has run with that key and the workspace accepted it, the key is kept in `~/.lintsure/credentials.json` (in your home folder, never in a project). From then on the hooks stay connected in every session, even when `LINTSURE_API_KEY` is not set in the agent's shell. A key in the shell still wins. To disconnect: `lintsure send --forget`.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `LINTSURE_API_KEY` | none (or the key `lintsure send` saved) | Connects the workspace. With a key the hooks fetch your workspace rules, decisions and messages. They send each catch (rule, file, line and a one-line detail that can quote a short piece of the changed line), and each scan's open findings with the project name, repo, branch and commit. The hooks never send the local log in `.lintsure/activity.jsonl`. To give the workspace a project's earlier history, run `npx lintsure send` in the project: it shows what would go, and sends only with `--yes`. Without a key, your code stays with you and your agent. With a key, the workspace can receive these short pieces of code, so the dashboard can show where the problem is. |
| `LINTSURE_HOOK` | on | `off` turns off every guard and the end-of-task check. |
| `LINTSURE_DRIFT`, `LINTSURE_DANGER`, `LINTSURE_THREAT`, `LINTSURE_LOOP` | on | `off` turns off that one guard. `LINTSURE_DRIFT=off` also turns off Memory. |
| `LINTSURE_LOOP_SAME` | 5 | How many identical calls in a row count as a loop. The lowest is 2. |
| `LINTSURE_PACKAGES` | online | `offline` stops the lookup of new packages on npm and OSV. |
| `LINTSURE_UPDATE_CHECK` | on | `off` stops the once-a-day look at GitHub for a newer plugin version. |
| `LINTSURE_ACTIVITY` | on | `off` stops writing `.lintsure/activity.jsonl`. |
| `LINTSURE_MEMORY_CHARS` | 3500 | How long Memory may get before lists are shortened to "(+N more)". |
| `LINTSURE_RECORD` | off | `1` saves each hook input (paths relative, keys masked) to `.lintsure/replay/inbox.jsonl`, for the guard replay test in `scripts/replay.mjs`. |
| `LINTSURE_URL` | `https://lintsure.com` | Workspace address (for local development: `http://127.0.0.1:8787`). |

## Try it locally

```bash
claude --plugin-dir ./plugins/lintsure
```

## What it doesn't do

- The guards are pattern checks on what the agent is about to do. They can miss things and they are not a sandbox: keep your normal permission settings.
- The end-of-task scan reads source files only. It doesn't test a running app or check your dependencies for known vulnerabilities.
- Lintsure reports what its checks found. It is not an audit, a certification or legal advice.
