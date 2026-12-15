/**
 * Command-file guards for script-owned artifacts (#307, #308, #312).
 *
 *   #307  ship.md finalizes state with ONE `state.mjs ship-finalize` call, and
 *         it comes BEFORE `git commit`; the old remove / append-history /
 *         SHIP-ok / plan-mv teardown after the commit is gone.
 *   #308  no command creates a plan with the Write tool or moves one with
 *         `mv`; plan.md saves through `plan.mjs write`. /tiki:release passes
 *         --parent-release to /tiki:yolo, and yolo/get pass it on.
 *   #312  release.md (and scaffold.md) never Write or `mv` a release def;
 *         `state.mjs release create|archive` own it.
 *
 * Each guard has a self-check against a bad fixture so a regex that silently
 * stops matching is caught too.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = path.resolve(__dirname, "..", "commands");
const read = (file) => fs.readFileSync(path.join(COMMANDS_DIR, file), "utf-8").replace(/\r\n/g, "\n");
const allCommandFiles = () => fs.readdirSync(COMMANDS_DIR).filter((f) => f.endsWith(".md")).sort();

// --- #307 -------------------------------------------------------------------

export function shipOrderProblems(content) {
  const problems = [];
  const finalize = content.search(/node\s+\S*state\.mjs\s+ship-finalize\s+issue:\{number\}/);
  const commit = content.search(/^\s*git commit\b/m);
  if (finalize === -1) problems.push("no `state.mjs ship-finalize issue:{number}` call");
  if (commit === -1) problems.push("no literal `git commit` line");
  if (finalize !== -1 && commit !== -1 && finalize > commit) {
    problems.push("ship-finalize comes after `git commit` (the commit must contain the teardown)");
  }
  for (const [re, what] of [
    [/node\s+\S*state\.mjs\s+remove\b/, "state.mjs remove"],
    [/node\s+\S*state\.mjs\s+append-history\b/, "state.mjs append-history"],
    [/node\s+\S*state\.mjs\s+step\s+issue:\{number\}\s+SHIP\s+--outcome\s+ok\b/, "step SHIP --outcome ok"],
  ]) {
    if (re.test(content)) problems.push(`still calls ${what} (ship-finalize does it)`);
  }
  return problems;
}

test("ship.md runs ship-finalize before git commit and no piecemeal teardown (#307)", () => {
  assert.deepEqual(shipOrderProblems(read("ship.md")), []);
});

test("guard self-check: the ship-order guard catches the pre-#307 flow", () => {
  const old = [
    "git commit -F msg",
    "node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome ok",
    "node .claude/tiki/scripts/state.mjs remove issue:{number}",
    "node .claude/tiki/scripts/state.mjs append-history issue --number {number}",
    "node .claude/tiki/scripts/state.mjs ship-finalize issue:{number}",
  ].join("\n");
  const problems = shipOrderProblems(old);
  assert.ok(problems.some((p) => p.includes("after `git commit`")), problems.join("; "));
  assert.ok(problems.some((p) => p.includes("remove")));
  assert.ok(problems.some((p) => p.includes("append-history")));
  assert.ok(problems.some((p) => p.includes("SHIP --outcome ok")));
});

test("yolo.md closes SHIP with ship-finalize, never step SHIP --outcome ok (#307)", () => {
  const yolo = read("yolo.md");
  assert.match(yolo, /node\s+\S*state\.mjs\s+ship-finalize\s+issue:\{number\}/);
  assert.doesNotMatch(yolo, /node\s+\S*state\.mjs\s+step\s+issue:\{number\}\s+SHIP\s+--outcome\s+ok\b/);
});

// --- #308 / #312: no Write tool / mv on plans or release defs ------------------

// A line that writes or moves a plan or release-def JSON by hand.
const HAND_WRITE_RE = /(\bmv\b|`Write`|\bWrite tool\b|^\s*-?\s*Move\b|\bWrite the plan\b|\bWrite the file directly\b)/;

export function handWrites(content, kind) {
  const target =
    kind === "plan" ? /plans\/(archive\/)?issue-|plan file|the plan\b/i : /releases\/(archive\/)?[^\s`]*\.json|release (def|definition|file)\b/i;
  const out = [];
  content.split("\n").forEach((line, i) => {
    if (!target.test(line)) return;
    if (!HAND_WRITE_RE.test(line)) return;
    // Lines that FORBID the hand write are fine.
    if (/\b(never|do not|don't)\b/i.test(line)) return;
    out.push(`${i + 1}: ${line.trim().slice(0, 120)}`);
  });
  return out;
}

test("no command creates or moves a plan file by hand (#308)", () => {
  const failures = [];
  for (const file of allCommandFiles()) {
    for (const hit of handWrites(read(file), "plan")) failures.push(`${file}:${hit}`);
  }
  assert.deepEqual(failures, [], "use `plan.mjs write` / `plan.mjs archive` (or ship-finalize)");
});

test("plan.md saves the plan through plan.mjs write (#308)", () => {
  assert.match(read("plan.md"), /node\s+\S*plan\.mjs\s+write\s+\{number\}\s+--json\s+-/);
});

test("release.md and scaffold.md never Write or mv a release def; state.mjs release owns it (#312)", () => {
  const failures = [];
  for (const file of ["release.md", "scaffold.md"]) {
    for (const hit of handWrites(read(file), "release")) failures.push(`${file}:${hit}`);
  }
  assert.deepEqual(failures, [], "use `state.mjs release create|archive`");
  const release = read("release.md");
  assert.match(release, /node\s+\S*state\.mjs\s+release\s+create\s+\{version\}/);
  assert.match(release, /node\s+\S*state\.mjs\s+release\s+archive\s+\{version\}/);
  assert.match(read("scaffold.md"), /node\s+\S*state\.mjs\s+release\s+create\s+\{version\}/);
});

test("guard self-check: the hand-write detector catches the pre-#308/#312 prose", () => {
  assert.equal(handWrites("  <step>Write the plan to `.tiki/plans/issue-{number}.json`</step>", "plan").length, 1);
  assert.equal(
    handWrites("The plan file at `.tiki/plans/issue-{number}.json` is moved with mv plans/archive/", "plan").length,
    1
  );
  assert.equal(
    handWrites("    - **If it does not exist:** create a minimal release file scaffold via the `Write` tool.", "release").length,
    1
  );
  assert.equal(handWrites("   - Move `.tiki/releases/{version}.json` to archive", "release").length, 1);
  assert.equal(handWrites("Never create the plan file with the Write tool.", "plan").length, 0);
});

// --- #308: --parent-release is passed down the release cascade ---------------

test("release.md dispatches /tiki:yolo with --parent-release; yolo and get pass it to the GET step (#308)", () => {
  assert.match(read("release.md"), /\/tiki:yolo \{N\} --parent-release \{version\}/);
  for (const file of ["yolo.md", "get.md"]) {
    const content = read(file);
    assert.match(content, /^argument: <issue-number> \[--parent-release <version>\]/m, `${file} argument line`);
    assert.match(
      content,
      /node\s+\S*state\.mjs\s+step\s+issue:\{number\}\s+GET\s+--title "\{title\}"\s+--parent-release\s+\{version\}/,
      `${file} must pass --parent-release to the GET step call`
    );
  }
  assert.match(read("yolo.md"), /\/tiki:get \{number\} --parent-release \{version\}/);
});
