---
name: init
description: Install / initialize Tiki in the current project (set up .tiki/, gitignore, and check git and GitHub) — use when asked to "install Tiki" or "set up Tiki here"
argument: "[--dry-run]"
tools: Bash, Read
---

# Initialize Tiki in This Project

Set up the current project so the `/tiki:*` pipeline can run in it, without the desktop app. This is the terminal counterpart of the desktop's "Initialize Tiki here". Safe to run again: it never overwrites existing state, config or `.gitignore` lines, and it reports what was already in place.

This command touches no pipeline state and records nothing in `state.json`: there is no work item yet.

<instructions>
  <step>Check the framework scripts are installed in this project:
    ```bash
    test -f .claude/tiki/scripts/init-project.mjs && echo present || echo missing
    ```
    If `missing`, see `<error type="scripts-missing">` and stop.
  </step>

  <step>Run the initializer (pass `--dry-run` through if the user gave it):
    ```bash
    node .claude/tiki/scripts/init-project.mjs --json
    ```
    **Stop rule:** if this exits non-zero, STOP. Show the output to the user and do not continue this command.

    It prints one `TIKI-INIT:` line, any `WARNING:` lines, then a JSON report. It creates `.tiki/state.json` and `.tiki/config.json` only if absent, stamps `.tiki/.framework-version`, and appends Tiki's runtime files to `.gitignore` if they are missing. Do not create or edit any of those files yourself.
  </step>

  <step>Check GitHub access (read-only; skip if the report says `git=no`):
    ```bash
    gh auth status 2>&1 | head -3
    gh repo view --json nameWithOwner,hasIssuesEnabled --jq '"\(.nameWithOwner) issues=\(.hasIssuesEnabled)"' 2>&1
    ```
    Tiki works against GitHub issues, so note if `gh` is not logged in, the repo is not on GitHub, or issues are disabled.
  </step>

  <step>Report to the user, using `<output>`. Then suggest the next step:
    - an existing project with issues: `/tiki:get <number>` or `/tiki:yolo <number>`;
    - a blank project: `/tiki:scaffold` to interview the idea into a brief and an issue spine.
    Do not commit anything; tell the user that `.tiki/config.json` and the `.gitignore` change are meant to be committed.
  </step>
</instructions>

<output>
## Tiki initialized in {project}

| Item | Status |
|------|--------|
| `.tiki/state.json` | {created / present} (not committed: machine-local) |
| `.tiki/config.json` | {created / present} |
| `.tiki/.framework-version` | {version} |
| `.gitignore` | {created / updated: lines added / present} |
| git / origin | {yes + origin, or what is missing} |
| GitHub (`gh`) | {repo and issues, or what is missing} |

{Each WARNING line, with its fix.}

**Next:** {/tiki:get N, /tiki:yolo N, or /tiki:scaffold}
</output>

<errors>
  <error type="scripts-missing" state="none">
    The Tiki scripts are not in `.claude/tiki/scripts/` yet. With the Claude Code plugin, they are copied in when a session starts, so restart Claude Code in this folder and run `/tiki:init` again. If the plugin is not installed, install it once (any terminal):
    ```
    claude plugin marketplace add Eric-Ness/Tiki-V2
    claude plugin install tiki@tiki-v2
    ```
    Or copy-install from a clone of Tiki-V2: `node <clone>/packages/framework/install.js` (run inside this project).
  </error>
  <error type="init-failed" state="none">
    `init-project.mjs` exited non-zero: show its output. Exit 1 means a bad option or the folder is not a directory; exit 2 means a file could not be written (check permissions on the project folder).
  </error>
</errors>
