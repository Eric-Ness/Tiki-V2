/**
 * AUDIT lints executable checks for oracles that cannot fail (from the
 * unlazy skill's gate-lint): a criterion's check must be able to fail.
 *
 *   errors (block AUDIT): fixed-output commands, `|| true` / `; exit 0`,
 *     a pipe into tail/head/... that drops the exit code, an expect that
 *     matches empty output;
 *   warnings: an expect that also matches typical FAILING test output.
 *
 * Enforced through the shared auditCriteriaProblems rule, so audit-check,
 * `plan.mjs audited` and `state.mjs step AUDIT --outcome ok` all refuse.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lintCheck, auditCriteriaProblems } from "../scripts/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAN = path.join(__dirname, "..", "scripts", "plan.mjs");
const STATE = path.join(__dirname, "..", "scripts", "state.mjs");

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

const errorsOf = (command, expect) => lintCheck({ command, expect }).errors;
const warningsOf = (command, expect) => lintCheck({ command, expect }).warnings;

test("commands that ignore the outcome are errors", () => {
  for (const cmd of ["echo ok", "printf done", "true", "exit 0", `node -e "console.log('ok')"`]) {
    assert.match(errorsOf(cmd, "ok").join(), /fixed output/, cmd);
  }
  for (const cmd of ["pnpm test || true", "pnpm test || exit 0", "cargo test || :", "pnpm test; exit 0", "pnpm test || echo failed"]) {
    assert.match(errorsOf(cmd, "/Tests\\s+\\d+ passed/").join(), /masks its own failure/, cmd);
  }
  for (const cmd of ["pnpm test | tail -5", "node --test x.mjs 2>&1 | head -40", "cargo test | tee out.txt"]) {
    assert.match(errorsOf(cmd, "/# fail 0/").join(), /exit code replaces the real one/, cmd);
  }
});

test("expect that matches anything is an error", () => {
  for (const e of ["/.*/", "/^/", "/(?:)/", "/x*/"]) assert.match(errorsOf("node --test x.mjs", e).join(), /matches anything/, e);
});

test("expect that also matches failing runner output is a warning, not an error", () => {
  for (const e of ["/pass/", "passed", "/\\d+ passed/", "ok"]) {
    assert.deepEqual(errorsOf("node --test x.mjs", e), [], e);
    assert.match(warningsOf("node --test x.mjs", e).join(), /also matches failing|too generic/, e);
  }
});

test("good checks are clean (no false alarms on real-world checks)", () => {
  const good = [
    ["node --test packages/framework/__tests__/x.test.mjs", "/# pass [1-9]\\d*[\\s\\S]*# fail 0/"],
    ["cargo test --manifest-path a/Cargo.toml watcher", "/test result: ok\\. [1-9]\\d* passed/"],
    ["pnpm -C apps/desktop exec vitest run src/a.test.ts", "/Tests\\s+\\d+ passed/"],
    ["set -o pipefail; pnpm test | tail -5", "/# fail 0/"],
    ["git grep -n foo -- src | grep -c bar", "/^0$/m"],
    ["node scripts/check.mjs || node scripts/fallback.mjs", "ALL CHECKS PASSED"],
  ];
  for (const [command, expect] of good) {
    assert.deepEqual(lintCheck({ command, expect }), { errors: [], warnings: [] }, command);
  }
});

test("every auto check in this repo's plans and fixtures passes the lint", () => {
  const repo = path.resolve(__dirname, "..", "..", "..");
  const files = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^issue-\d+\.json$/.test(e.name)) files.push(p);
    }
  };
  for (const d of [".tiki/plans", "packages/shared/fixtures", "packages/framework/__tests__/fixtures"]) walk(path.join(repo, d));
  assert.ok(files.length > 10);
  const bad = files.flatMap((f) =>
    auditCriteriaProblems(JSON.parse(fs.readFileSync(f, "utf-8"))).errors.filter((e) => e.includes("cannot fail")).map((e) => `${f}: ${e}`)
  );
  assert.deepEqual(bad, []);
});

test("audit-check, plan.mjs audited and step AUDIT --outcome ok all refuse a check that cannot fail", () => {
  const tiki = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tiki-lint-")), ".tiki");
  temps.push(path.dirname(tiki));
  const tp = ["--tiki-path", tiki];
  const plan = {
    schemaVersion: 1,
    issue: { number: 9, title: "Lint" },
    createdAt: new Date().toISOString(),
    successCriteria: [
      { id: "SC1", category: "testing", description: "Tests pass", kind: "auto", check: { command: "pnpm test | tail -3", expect: "/passed/" } },
    ],
    phases: [{ number: 1, title: "Do", status: "pending", content: "x", addressesCriteria: ["SC1"] }],
    coverageMatrix: { SC1: [1] },
  };
  const w = spawnSync(process.execPath, [PLAN, "write", "9", "--json", "-", ...tp], { input: JSON.stringify(plan), encoding: "utf-8" });
  assert.equal(w.status, 0, w.stderr);

  const ac = spawnSync(process.execPath, [PLAN, "audit-check", "9", ...tp], { encoding: "utf-8" });
  assert.equal(ac.status, 1);
  assert.match(ac.stderr, /SC1: check cannot fail: command pipes into 'tail'/);
  assert.match(ac.stdout, /also matches failing/, "the loose expect is reported as a warning");

  assert.equal(spawnSync(process.execPath, [PLAN, "audited", "9", ...tp], { encoding: "utf-8" }).status, 1);

  spawnSync(process.execPath, [STATE, "step", "issue:9", "GET", ...tp]);
  spawnSync(process.execPath, [STATE, "step", "issue:9", "AUDIT", ...tp]);
  const step = spawnSync(process.execPath, [STATE, "step", "issue:9", "AUDIT", "--outcome", "ok", ...tp], { encoding: "utf-8" });
  assert.equal(step.status, 1);
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(tiki, "plans", "issue-9.json"), "utf-8")).audited, true);
});
