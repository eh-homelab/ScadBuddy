# Shells on the fleet's machines

Open a shell on a fleet machine from the browser, or run one command there. It runs in tmux on the
machine, it is recorded, and you can play the recording back later
([#11495](https://github.com/eh-homelab/ScadBuddy/issues/11495); design
[2026-12-23-fleet-machine-shell-design.md](../superpowers/specs/2026-12-23-fleet-machine-shell-design.md)).

It is off until a person turns on "Let people open shells on fleet machines"
(`fleet_tmux_shell`, Settings, Administration). While "Let anyone use any fleet machine's tmux"
(`fleet_tmux_any_person`) is also on, every person signed in gets a shell on every machine.

## Open one

Each machine on the Fleet page that you may use has "Shell" (`components/fleet/shell/ShellControl.tsx`),
also a machine with no session. The dialog takes:

- **Command**: optional, typed or put in from "Snippets" (below). With one, the shell ends when the command does. With none, it is the
  machine user's login shell.
- **Folder**: the home folder, or one a session of the machine used.
- **Record what I type**: off by default, and fixed once the shell is open. On, every key goes into
  the recording, passwords typed at a hidden prompt too. The shell's page says so while it is on.

It opens the shell's page, `/fleet/shells/<id>` (`pages/FleetShellPage.tsx`), whose live terminal
starts the shell. The terminal is the session page's
([fleet-session-page.md](fleet-session-page.md)): the same keys, mouse, paste rules, history and key bar,
except that tmux's prefix opens no second pane, which would not be recorded.
The shell keeps running when the page closes, when the machine's fleetd restarts or updates, and
when ScadBuddy restarts. "Stop" ends it. At the machine, `tmux attach` reaches it as well.

## An MCP client's shells and commands

A ScadBuddy MCP client may ask for a shell (`fleet_shell_open`) or one command in a known
folder (`fleet_command_run`) while `person_routes_also_allow` names `delegated` and `fleet_tmux_shell` is on
([#11773](https://github.com/eh-homelab/ScadBuddy/issues/11773)). A person signed in reads the machine, the folder
and the whole command and approves each one; it is then that person's shell, recorded as any other, and starts with
no page open. No tool types into a shell. A command's exit code and the end of its output, with credentials redacted
by their shape, go to the client that asked; to read them needs `unredacted` and the approval of that call by a person who may read the shell. An
assistant session gets none of this: another browser caller may have written its turn (`tools/go/core/README.md`, "The assistant's actions").

## Snippets

"Snippets" on a running shell's page holds the commands you saved
(`components/fleet/shell/SnippetLibrary.tsx`), the most used first, with a search. "New" saves one
with a name, the command and a note. Only you see yours, and they are the same on every machine.

"Run" types the command into the shell and presses Enter. Turn "Run right away" off on a snippet
that you want to change each time: its button is then "Fill in", which only types it. A command of
several lines always runs: many programs run each line as it arrives, so it cannot only be filled
in. In the Shell dialog a pick only fills the command field.

Creating, changing, deleting and using a snippet each publish the event `fleet.snippet`, with the
snippet's name and never its command. "ScadBuddy / Fleet" in Grafana charts them.

## The recording

Everything the shell shows is recorded from its first byte, whether or not a page is open. The
machine sends it to ScadBuddy about once a second and writes nothing to its disk. If ScadBuddy is
away for long, the shell goes on and up to 16 MB waits in the machine's memory; what comes after
that is left out, and the recording has a mark that says how much.

A shell that ended shows its recording in place of the terminal
(`components/fleet/shell/CastPlayer.tsx`): play and pause, a position to drag, 1 to 8 times the
speed, "Shorten pauses" (on: no pause is longer than a second), the marks, and what was typed when
that was recorded. It opens at the end, with what the shell showed last. "Play the recording so
far" does the same for a shell that still runs. "Download" gives the `.cast` file, which the
[asciinema](https://docs.asciinema.org/) program plays too. A recording over 32 MB is only offered
as a file.

The person who opened a shell sees it, and the person whose machine it ran on. The Fleet page
lists them under "Shells", the newest first. "Archive", there and on the shell's page, takes a shell
that does not run out of that list and keeps its recording
([#11802](https://github.com/eh-homelab/ScadBuddy/issues/11802)); "Show archived" lists those, with
"Unarchive". Both people see the same mark. "Delete" removes a shell that does not run, with its
recording. The two limits on the fleet's uploads (Settings, Administration, "Advanced: fleet
upload retention") cover recordings as well, archived or not.

## How it works

Core holds the shells and their recordings (`tools/go/core/README.md`, "Recorded shells"), and
`fleetd shell` runs and records each one (`tools/go/fleetd/README.md`, "Recorded shells"). The page
reads core's routes (`api/fleetShells.ts`, `api/fleetSnippets.ts`), which Python does not serve.

Tests: `pages/FleetShellPage.test.tsx`, `components/fleet/shell/cast.test.ts`,
`components/fleet/shell/SnippetLibrary.test.tsx`,
`pages/FleetPage.test.tsx`, `e2e/fleet.spec.ts`. Mocks: `mocks/features/fleetShells.ts`
(`addShell`, `endShell`, `closeShellTerminals`) and `mocks/features/fleetSnippets.ts` (`addSnippet`).
