---
name: get
description: Fetch and display a GitHub issue
argument: <issue-number> [--parent-release <version>]
tools: Bash, Read, Write, AskUserQuestion
---

# Get Issue

Fetch a GitHub issue and display it in a readable format. This is typically the first step in the Tiki workflow.

<instructions>
  <step>Parse the issue number from the argument. If no argument provided, ask the user for an issue number.</step>
  <step>Verify the GitHub CLI is authenticated by running `gh auth status`</step>
  <step>Fetch the issue using the GitHub CLI:
    ```bash
    gh issue view {number} --json number,title,body,state,labels,milestone,assignees,url,createdAt,updatedAt
    ```
  </step>
  <step>Display the issue in the formatted output template below</step>
  <step>Initialize or update the Tiki state file (`.tiki/state.json`) to track this issue</step>
  <step>Offer next actions to the user via AskUserQuestion</step>
</instructions>

<state-management>
**REQUIRED — one step call, right after fetching the issue (you now have the title), before displaying anything.** `state.mjs step` is the single state boundary for this command: it appends the intent journal line, creates or refreshes the `issue:{number}` entry (`pending` / `GET`) and prints a `TIKI-STATE:` line. Skip it and the issue never appears in the pipeline. Re-running on an issue that is already tracked leaves its status alone (it only refreshes the title). Canonical shape and parent-release detection: see `yolo.md` `<state-management>`.

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} GET --title "{title}"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command. (A completed issue is only restarted when the user asks for it: re-run the same line with `--reopen`.)

**Release children:** when this command was invoked with `--parent-release {version}` (`/tiki:release` passes it through `/tiki:yolo`), pass it on, so the issue is torn down as a release child and not as a standalone issue:

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} GET --title "{title}" --parent-release {version}
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

The step call stores `number`/`title` only. Enrich the entry with the richer GitHub metadata the desktop issue panel needs (`body`, `labels`, `labelDetails`, `state`, `url`, `createdAt`, `updatedAt`) by piping the `gh issue view` JSON straight into the `enrich` shim — it allowlists those keys and rejects anything else, so a typo can't write garbage:

```bash
gh issue view {number} --json number,title,body,state,labels,url,createdAt,updatedAt \
  | node .claude/tiki/scripts/state.mjs enrich issue:{number} --json -
```

**Stop rule:** if this exits non-zero, STOP. Show the output to the user and do not continue this command.
</state-management>

<output>
## Issue #{number}: {title}

**State:** {state}
**Labels:** {labels as comma-separated list, or "None"}
**Milestone:** {milestone or "None"}
**Assignees:** {assignees as comma-separated list, or "Unassigned"}
**URL:** {url}

---

### Description

{body}

---

*Issue loaded into Tiki. Ready for next step.*
</output>

<errors>
  <error type="no-argument" state="none">
    No issue number provided. Please specify an issue number:
    ```
    /tiki:get 42
    ```
  </error>
  <error type="not-found">
    Record the failed fetch (with no entry yet this only writes the journal):
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} GET --outcome fail --reason "issue not found"
    ```

    Issue #{number} not found. Please check:
    - The issue number is correct
    - You have access to this repository
    - The repository has GitHub Issues enabled
  </error>
  <error type="no-gh-cli">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} GET --outcome pause --reason "gh CLI missing or not authenticated"
    ```

    GitHub CLI not found or not authenticated. Please run:
    ```bash
    gh auth login
    ```
  </error>
  <error type="no-repo" state="none">
    Not in a git repository or no remote configured. Please run this command from within a git repository that has a GitHub remote.
  </error>
</errors>

<next-actions>
After displaying the issue, offer these options:

1. **Review issue** - Analyze the issue before planning (`/tiki:review {number}`)
2. **Plan issue** - Break into executable phases (`/tiki:plan {number}`)
3. **Research first** - Research a topic before planning (`/tiki:research {topic}`)
4. **Get another issue** - Fetch a different issue

Present these using AskUserQuestion with:
- question: "What would you like to do next?"
- header: "Next step"
- options:
  - label: "Review issue"
    description: "Analyze requirements and complexity before planning"
  - label: "Plan issue"
    description: "Break the issue into executable phases"
  - label: "Research first"
    description: "Research a domain or technology before planning"
  - label: "Get another issue"
    description: "Fetch a different GitHub issue"
</next-actions>
