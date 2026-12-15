# Version Check

Display the current Tiki framework and desktop version, and check if updates are available.

<instructions>
  <step>Read the installed framework version:
    - Prefer `<project>/.tiki/.framework-version` (written by `install.js` and the
      desktop app's `install_framework` IPC). This is the authoritative
      "what's actually installed in this project right now" answer.
    - Fall back to `packages/framework/.claude-plugin/plugin.json`'s `version`
      field for monorepo work (where `.tiki/.framework-version` may not exist
      because the user runs against the source tree).
    - As a last fallback, check `packages/framework/package.json`.
  </step>
  <step>Read the installed desktop version:
    - Check `apps/desktop/src-tauri/tauri.conf.json` for the `version` field
  </step>
  <step>Fetch the latest release version from GitHub:
    - Run: `gh api repos/Eric-Ness/Tiki-V2/releases/latest --jq .tag_name`
    - If this fails (no releases), note that no releases are published yet
  </step>
  <step>Compare and display results. If the framework version came from
    `.tiki/.framework-version` and is older than the desktop binary version,
    note that the project's commands can be refreshed via the desktop app's
    "Update" badge on the project card (or by re-running `node packages/framework/install.js`).
  </step>
  <step>Show the workflow findings log (#306): which commands ended a turn
    without their `state.mjs step` call (`dropped-step`, written by the Stop
    hook) and which step calls the shim rejected (`step-rejected`). Read-only;
    it always exits 0 and prints "No findings recorded" when the log is empty:
    ```bash
    node .claude/tiki/scripts/state.mjs findings --limit 10
    ```
  </step>
  <step>Check the framework invariants: read-only rules every `.tiki/` must
    satisfy (stale active plans or release defs, ghost changelogs, entries
    behind their journal, criteria verified without evidence, ...). It exits 1
    when it finds violations: that is a report, not an error, so continue:
    ```bash
    node .claude/tiki/scripts/invariants.mjs
    ```
  </step>
  <step>Check for Tiki v1 leftovers (#303): v1 command files still in
    `.claude/commands/tiki/` (`/tiki:state`, `/tiki:whats-next`, `/tiki:resume`,
    ...) and an orphaned `.tiki/state/current.json`. Nothing in v2 reads or
    writes that file, so the v1 commands show stale state. Read-only; always
    exits 0:
    ```bash
    node .claude/tiki/scripts/legacy-files.mjs
    ```
  </step>
</instructions>

<output>
## Tiki Version Info

| Component | Installed | Latest |
|-----------|-----------|--------|
| Framework | {framework_version} | {latest_version} |
| Desktop   | {desktop_version}   | {latest_version} |

{If framework version came from .tiki/.framework-version and < desktop: "Framework outdated for this project — open the desktop app and click the Update badge, or run `node packages/framework/install.js`."}
{If outdated: "Update available! Run `/tiki:update` (`/tiki:update --check` to see what it would do). Desktop app: update it from its own updater, or `git pull` and rebuild a source checkout."}
{If current: "You are on the latest version."}

### Workflow findings

{Output of `state.mjs findings` verbatim: totals by kind, by command/step, newest entries. If a command shows repeated `dropped-step` findings, say which command and step it is: that is the prose to fix.}

### Invariants

{Output of `invariants.mjs` verbatim. For each violation, say what it means in one line and the usual fix (the reconciler heals step drift on the next turn; the desktop doctor's Fix buttons archive stale plans and defs). If it is clean, say "All invariants hold".}

### Legacy files

{Output of `legacy-files.mjs` verbatim. If it lists v1 command files, tell the user that re-running the installer (desktop Update badge, or `node packages/framework/install.js`) removes them; their own files in that folder are kept.}
</output>
