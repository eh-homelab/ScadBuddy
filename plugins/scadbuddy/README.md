# ScadBuddy Claude plugin

ScadBuddy's agent capabilities, packaged as a
[Claude plugin](https://code.claude.com/docs/en/plugins/manifest-reference): the
same skills and subagents the in-app assistant uses, installable in your own
Claude Code (issue #299;
`docs/superpowers/specs/2026-09-27-ai-integration-design.md` §10).

| Component | Name in Claude Code | What it's for |
|---|---|---|
| `skills/authoring/` | `/scadbuddy:authoring` | Writing `.scad` templates: customizer annotations, `// color` and `// font`, per-colour solids, the verified OpenSCAD facts, `verify.sh` |
| `skills/customize/` | `/scadbuddy:customize` | Driving the customizer: schema, presets, render, preview, plate fit, outputs |
| `skills/makerworld/` | `/scadbuddy:makerworld` | Importing MakerWorld models: resolve a link, pick a profile, import with approval, the `makerworld-import` flow, checking a model is the original |
| `skills/print/` | `/scadbuddy:print` | The print flow through Bambuddy: spools, nozzle, quality and plate, then slice-then-queue; approvals, progress |
| `agents/model-author.md` | `scadbuddy:model-author` | Subagent for the edit → render → inspect loop (#252) |
| `agents/print-analyst.md` | `scadbuddy:print-analyst` | Subagent that runs a print-analyzer session (#284) |
| `.mcp.json` | server `plugin:scadbuddy:scadbuddy` | ScadBuddy's `/mcp` endpoint, for installs outside ScadBuddy |

Plugin components are namespaced under the plugin name, so a skill is
`/scadbuddy:<skill>` and an agent is `scadbuddy:<agent>`
([Add components to a plugin](https://code.claude.com/docs/en/plugins/components)).

Every skill cites its sources: a repository path with its section, or a URL
(AI spec §2, D10). `.github/scripts/lint-plugin.sh` enforces this in CI.

## Install in Claude Code

The repository root holds a marketplace file, `.claude-plugin/marketplace.json`
([Marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference)).
In Claude Code:

```text
/plugin marketplace add eh-homelab/ScadBuddy
/plugin install scadbuddy@scadbuddy
```

The first `scadbuddy` is the plugin, and the one after `@` is the marketplace.
When the plugin is enabled, Claude Code asks for the two values below.

## Connecting to your ScadBuddy (`.mcp.json` placeholders)

`.mcp.json` declares one Streamable HTTP server, `scadbuddy`. Its URL and bearer
token are placeholders, filled in from the plugin's
[`userConfig`](https://code.claude.com/docs/en/plugins/manifest-reference) in
`.claude-plugin/plugin.json`:

| Placeholder | `userConfig` key | What to enter |
|---|---|---|
| `${user_config.scadbuddy_url}` in `url` | `scadbuddy_url` (required) | Your ScadBuddy's HTTPS base URL, with **no trailing slash**, e.g. `https://scadbuddy.example.org`. The server URL becomes `<that>/mcp`. |
| `${user_config.scadbuddy_token}` in the `Authorization: Bearer …` header | `scadbuddy_token` (sensitive) | A bearer token minted in ScadBuddy **Settings**. Claude Code keeps it in secure storage, not in `settings.json`. |

- Use **HTTPS**. `/mcp` refuses plain HTTP in every auth mode, except on
  loopback (AI spec §8.4).
- In the default `bearer` auth mode, a request without a valid token gets a 401
  (AI spec §8.3). Leave the token empty only if the operator has set the mode to
  `disabled`.
- Sending, printing, deleting and settings writes always need a human approval
  in the ScadBuddy UI, whatever the token allows (AI spec §8.2).
- In Claude Code, the tools appear as `mcp__plugin_scadbuddy_scadbuddy__<tool>`
  ([MCP servers in plugins](https://code.claude.com/docs/en/plugins/components)).

The `/mcp` endpoint and its tools are ScadBuddy's agent sidecar (#251, #261). Mint
the token in ScadBuddy Settings › Access & security › MCP access › **Tokens**.

## Inside ScadBuddy

ScadBuddy's agent service loads `agent/plugins/scadbuddy/` by path with the Claude
Agent SDK (`plugins: [{ type: "local", path }]`;
[Agent SDK plugins](https://code.claude.com/docs/en/agent-sdk/plugins)). That
directory has its own `plugin.json`, with no `userConfig` and no `.mcp.json`, and
its `skills/` and `agents/` are symlinks to this directory's, so edit the files
here (#896). The agent serves the tools in-process as the `scadbuddy` server, so
they are named `mcp__scadbuddy__<tool>` there (AI spec §3.1 and §5.1). `.mcp.json`
is only for external installs (issue #299).

The subagents list no `tools`, so they inherit the session's tools: the `scadbuddy`
server under either name, and whatever else the session has (its plugins, the HTTP
request tool, the headless browser) (#2320;
[Subagents](https://code.claude.com/docs/en/sub-agents): a subagent with no `tools`
inherits the main thread's). Each call goes through the same checks as the session's own.
Each lists `disallowedTools`: Claude Code's shell, file and web built-ins, and for
`print-analyst` the send and print tools (#2562; `docs/ai/claude-plugin.md`).

## Versioning

`version` in `.claude-plugin/plugin.json` changes with every change to the
plugin. Setting it "keeps users on that version until you change it"
([plugin manifest reference](https://code.claude.com/docs/en/plugins-reference), "Fields"),
so a change made at the same version never reaches an install. A Claude Code hook
in the repository's `.claude/settings.json` (`.github/scripts/plugin-edited.sh`)
patch-bumps it on a branch's first edit under `plugins/`, keeps
`agent/plugins/scadbuddy` at the same version, and then runs the lint and
`claude plugin validate`. Edits made outside Claude Code (or through Bash) need the
bump by hand; `lint-plugin.sh` fails when the two manifests differ.

## Checking it

```bash
.github/scripts/lint-plugin.sh          # JSON, frontmatter, citations (CI: lint job)
.github/scripts/lint-plugin.test.sh     # the lint's own tests
claude plugin validate plugins/scadbuddy
claude plugin validate .                # the marketplace file
```

`claude plugin validate` is the authoritative manifest check
([Validate the manifest](https://code.claude.com/docs/en/plugins/manifest-reference)).
