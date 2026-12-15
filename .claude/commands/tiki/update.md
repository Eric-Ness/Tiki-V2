---
name: update
description: Update the Tiki framework (the Claude Code plugin and/or this project's copied commands and scripts) to the latest release — use when asked to "update Tiki" or "upgrade Tiki"
argument: "[--check]"
tools: Bash, Read
---

# Update Tiki

Bring the Tiki framework up to the latest GitHub release, from the terminal. Tiki reaches a project through up to two channels, and this updates whichever are present:

- **Plugin** (`claude plugin install tiki@tiki-v2`): refreshes the marketplace, updates the plugin, then copies the new scripts into this project's `.claude/tiki/scripts/` right away.
- **Copy install** (`.claude/commands/tiki/`, from the desktop app or `install.js`): re-runs the updated plugin's `install.js` here. Without the plugin, the desktop app's Update badge does it.

With `--check` it only reports what is installed, what the latest release is, and what would run.

This command touches no pipeline state and records nothing in `state.json`.

<instructions>
  <step>Check the updater script is installed in this project:
    ```bash
    test -f .claude/tiki/scripts/update-framework.mjs && echo present || echo missing
    ```
    If `missing`, see `<error type="script-missing">` and stop.
  </step>

  <step>Run the updater (pass `--check` through if the user gave it):
    ```bash
    node .claude/tiki/scripts/update-framework.mjs
    ```
    It prints one line per step (`ran:`, `would run:` or `FAILED:`), `note:` lines for anything the user must do, `error:` lines, and a final `TIKI-UPDATE:` summary line.

    **Stop rule:** if this exits non-zero, STOP. Show the output to the user (see `<error type="update-failed">`) and do not continue this command.

    Do not run `claude plugin ...` commands, `install.js` or `bootstrap-scripts.mjs` yourself, and do not edit `.claude/` or `.tiki/` files: the script does every step and checks the result.
  </step>

  <step>Report to the user, using `<output>`. If the summary says `restart=yes`, tell them plainly that the updated `/tiki:*` commands take effect only after they restart Claude Code (commands are loaded at session start); the project's scripts are already updated. Do not commit anything: a copy install changes `.claude/` files the user may want to review and commit.</step>
</instructions>

<output>
## Tiki update

| Channel | Before | After |
|---------|--------|-------|
| Plugin (`tiki@tiki-v2`) | {version, or "not installed"} | {version} |
| Copy install (`.claude/commands/tiki/`) | {version, or "none"} | {version} |
| Latest release | | {latest} |

{Each step that ran (or would run, with --check).}
{Each note: line, as an action for the user.}

**{Up to date / Updated: restart Claude Code to load the new commands / Update available: run /tiki:update / Action needed: ...}**
</output>

<errors>
  <error type="script-missing" state="none">
    This project's scripts predate `/tiki:update` (it arrived after v1.1.1), so the first update is done by hand. With the plugin, run in any terminal:
    ```
    claude plugin marketplace update tiki-v2
    claude plugin update tiki@tiki-v2
    ```
    then restart Claude Code in this folder: the plugin copies its new scripts in at session start, and `/tiki:update` works from then on. A copy install without the plugin updates from the Tiki desktop app (the Update badge on the project card).
  </error>
  <error type="update-failed" state="none">
    Show the `error:` lines. Common causes: no network or GitHub access (the marketplace refresh fails), the `claude` CLI is not on PATH, or the plugin did not reach the latest release because the marketplace has not picked it up yet. Nothing is left half-done that a second run will not fix: the steps can be re-run safely.
  </error>
</errors>
