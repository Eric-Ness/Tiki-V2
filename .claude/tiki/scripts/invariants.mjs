#!/usr/bin/env node

/**
 * Framework invariants: rules every project's `.tiki/` must satisfy after any
 * turn, checked read-only against a snapshot of its files. The answer key of
 * the eval suite (docs/SELF-IMPROVEMENT.md, Loop B, B1/B2): the suite drives
 * fixtures through the real scripts and asserts these hold; on a live project
 * this script reports what is wrong instead of silently healing it.
 *
 * Each invariant observes artifacts directly and returns violations
 * `{ invariant, workId?, file?, message }`. None writes anything. Every
 * invariant must have at least one eval case that makes it fire (meta-test in
 * __tests__/evals.test.mjs), so none can pass vacuously.
 *
 * Usage (read-only unless --record):
 *   node .claude/tiki/scripts/invariants.mjs [--tiki-path P] [--json] [--record] [--only id,id]
 *
 * Prints `TIKI-INVARIANTS: ok N checked` or `TIKI-INVARIANTS: N violation(s)`
 * and one line per violation. Exit 0 when none, 1 when any, 2 on bad usage.
 * --record appends each violation to .tiki/insights/findings.ndjson as kind
 * "invariant-violation" (shown by `state.mjs findings` / `/tiki:version`).
 *
 * Node built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STEP_ORDER = Object.freeze({ GET: 0, REVIEW: 1, PLAN: 2, AUDIT: 3, EXECUTE: 4, SHIP: 5 });

// Journal events that are not "a step ran" (mirrors NON_STEP_EVENTS in state.mjs).
const NON_STEP_EVENTS = new Set(["invoked", "rejected", "abort", "noop"]);

const FINISHED_RELEASE_STATUSES = new Set(["shipped", "completed"]);

// ---------------------------------------------------------------------------
// Snapshot loading (tolerant: a missing or broken file is recorded, not thrown)
// ---------------------------------------------------------------------------

function readJson(file, problems) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e) {
    if (e.code !== "ENOENT") problems.push({ file, message: `unreadable JSON: ${e.message}` });
    return null;
  }
}

function listJson(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

function issueNumberFromPlanFile(name) {
  const m = /^issue-(\d+)\.json$/.exec(name);
  return m ? Number(m[1]) : null;
}

/** Read everything the invariants look at. Never throws for content problems. */
export function loadSnapshot(tikiPath) {
  const problems = [];
  const state = readJson(path.join(tikiPath, "state.json"), problems) || { activeWork: {}, history: {} };
  state.activeWork = state.activeWork && typeof state.activeWork === "object" ? state.activeWork : {};
  state.history = state.history && typeof state.history === "object" ? state.history : {};

  const plans = { active: new Map(), archive: new Map() };
  for (const [where, dir] of [
    ["active", path.join(tikiPath, "plans")],
    ["archive", path.join(tikiPath, "plans", "archive")],
  ]) {
    for (const f of listJson(dir)) {
      const n = issueNumberFromPlanFile(f);
      if (n === null) continue;
      const plan = readJson(path.join(dir, f), problems);
      if (plan) plans[where].set(n, { plan, file: path.join(dir, f) });
    }
  }

  const releases = { active: new Map(), archive: new Map(), changelogs: [] };
  const relDir = path.join(tikiPath, "releases");
  for (const [where, dir] of [
    ["active", relDir],
    ["archive", path.join(relDir, "archive")],
  ]) {
    for (const f of listJson(dir)) {
      const def = readJson(path.join(dir, f), problems);
      if (!def) continue;
      const version = typeof def.version === "string" ? def.version : f.slice(0, -5);
      releases[where].set(version, { def, file: path.join(dir, f) });
    }
  }
  for (const dir of [relDir, path.join(relDir, "archive")]) {
    try {
      for (const f of fs.readdirSync(dir)) {
        const m = /^(.+)-changelog\.md$/.exec(f);
        if (m) releases.changelogs.push({ version: m[1], file: path.join(dir, f) });
      }
    } catch {
      /* no dir */
    }
  }

  const journal = [];
  try {
    for (const line of fs.readFileSync(path.join(tikiPath, "journal.ndjson"), "utf-8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === "object" && !NON_STEP_EVENTS.has(e.event)) journal.push(e);
      } catch {
        /* torn line */
      }
    }
  } catch {
    /* no journal */
  }

  return { tikiPath, state, plans, releases, journal, problems };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ms = (v) => {
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

function issueEntries(snap) {
  return Object.entries(snap.state.activeWork).filter(
    ([id, w]) => w && typeof w === "object" && (w.type === "issue" || id.startsWith("issue:"))
  );
}

function issueNumberOf(id, w) {
  const n = w?.issue?.number ?? Number(String(id).split(":")[1]);
  return Number.isInteger(n) ? n : null;
}

function isFinished(w) {
  return w.status === "completed";
}

function abandonedReason(c) {
  const r = c?.abandoned?.reason;
  return typeof r === "string" && r.trim() !== "" ? r : null;
}

function releaseIssueNumbers(def) {
  return (Array.isArray(def?.issues) ? def.issues : [])
    .map((i) => (typeof i === "number" ? i : i?.number))
    .filter((n) => Number.isInteger(n));
}

// ---------------------------------------------------------------------------
// The invariants
// ---------------------------------------------------------------------------

export const INVARIANTS = [
  {
    id: "active-step-has-plan",
    description: "An unfinished issue at AUDIT, EXECUTE or SHIP has a plan in the active location.",
    check(snap) {
      const out = [];
      for (const [id, w] of issueEntries(snap)) {
        if (isFinished(w) || !["AUDIT", "EXECUTE", "SHIP"].includes(w.pipelineStep)) continue;
        const n = issueNumberOf(id, w);
        if (!snap.plans.active.has(n)) {
          out.push({ workId: id, message: `${id} is at ${w.pipelineStep} but plans/issue-${n}.json does not exist` });
        }
      }
      return out;
    },
  },
  {
    id: "execute-needs-audit",
    description: "An unfinished issue at EXECUTE or SHIP has an audited plan.",
    check(snap) {
      const out = [];
      for (const [id, w] of issueEntries(snap)) {
        if (isFinished(w) || !["EXECUTE", "SHIP"].includes(w.pipelineStep)) continue;
        const p = snap.plans.active.get(issueNumberOf(id, w));
        if (p && p.plan.audited !== true) {
          out.push({ workId: id, file: p.file, message: `${id} is at ${w.pipelineStep} but its plan is not audited` });
        }
      }
      return out;
    },
  },
  {
    id: "phase-total-matches-plan",
    description: "An entry's phase total equals the number of phases in its active plan.",
    check(snap) {
      const out = [];
      for (const [id, w] of issueEntries(snap)) {
        const total = w.phase?.total;
        const p = snap.plans.active.get(issueNumberOf(id, w));
        if (!Number.isInteger(total) || !p || !Array.isArray(p.plan.phases)) continue;
        if (total !== p.plan.phases.length) {
          out.push({ workId: id, message: `${id} says ${total} phases, its plan has ${p.plan.phases.length}` });
        }
      }
      return out;
    },
  },
  {
    id: "journal-floor",
    description:
      "No entry is behind the highest step journaled for it since it was created (a dropped transition, or a step the reconciler will push it back to).",
    check(snap) {
      const out = [];
      for (const [id, w] of Object.entries(snap.state.activeWork)) {
        if (!w || isFinished(w) || STEP_ORDER[w.pipelineStep] === undefined) continue;
        const since = ms(w.createdAt) ?? -Infinity;
        let best = null;
        for (const e of snap.journal) {
          if (e.workId !== id || STEP_ORDER[e.step] === undefined) continue;
          if ((ms(e.ts) ?? Infinity) < since) continue;
          if (best === null || STEP_ORDER[e.step] > STEP_ORDER[best]) best = e.step;
        }
        if (best && STEP_ORDER[best] > STEP_ORDER[w.pipelineStep]) {
          out.push({ workId: id, message: `${id} is at ${w.pipelineStep} but the journal reached ${best}` });
        }
      }
      return out;
    },
  },
  {
    id: "completed-entry-is-release-child",
    description: "A completed issue stays in activeWork only as a child of a release that is still active.",
    check(snap) {
      const out = [];
      for (const [id, w] of issueEntries(snap)) {
        if (!isFinished(w)) continue;
        const parent = w.parentRelease;
        if (!parent || !snap.state.activeWork[`release:${parent}`]) {
          out.push({
            workId: id,
            message: parent
              ? `${id} is completed with parentRelease ${parent}, but release:${parent} is not active`
              : `${id} is completed but still in activeWork (ship-finalize should have removed it)`,
          });
        }
      }
      return out;
    },
  },
  {
    id: "parent-release-lists-child",
    description: "An issue with a parentRelease is listed by that release's definition.",
    check(snap) {
      const out = [];
      for (const [id, w] of issueEntries(snap)) {
        if (!w.parentRelease) continue;
        const v = w.parentRelease;
        const d = snap.releases.active.get(v) || snap.releases.archive.get(v);
        const n = issueNumberOf(id, w);
        if (!d) out.push({ workId: id, message: `${id} names parentRelease ${v} but no release def ${v} exists` });
        else if (!releaseIssueNumbers(d.def).includes(n)) {
          out.push({ workId: id, file: d.file, message: `release ${v} does not list #${n}` });
        }
      }
      return out;
    },
  },
  {
    id: "stale-active-plan",
    description: "No plan stays in the active location after its issue shipped (not in activeWork, shipped after the plan was last written).",
    check(snap) {
      const out = [];
      const inFlight = new Set(issueEntries(snap).map(([id, w]) => issueNumberOf(id, w)));
      const shipped = new Map();
      for (const r of snap.state.history.recentIssues || []) {
        if (r && Number.isInteger(r.number)) shipped.set(r.number, Math.max(shipped.get(r.number) ?? -Infinity, ms(r.completedAt) ?? -Infinity));
      }
      for (const [n, p] of snap.plans.active) {
        if (inFlight.has(n) || !shipped.has(n)) continue;
        const planMs = ms(p.plan.updatedAt) ?? ms(p.plan.createdAt) ?? -Infinity;
        if (shipped.get(n) >= planMs) {
          out.push({ file: p.file, message: `issue #${n} shipped but plans/issue-${n}.json is still in the active location` });
        }
      }
      return out;
    },
  },
  {
    id: "release-def-location",
    description: "A release definition in the active location does not say it is finished (location is truth).",
    check(snap) {
      const out = [];
      for (const [v, d] of snap.releases.active) {
        if (FINISHED_RELEASE_STATUSES.has(d.def.status) || d.def.shipped === true) {
          out.push({ file: d.file, message: `release ${v} is ${d.def.status || "shipped"} but its def is still in releases/, not releases/archive/` });
        }
      }
      return out;
    },
  },
  {
    id: "changelog-has-def",
    description: "Every release changelog has a release definition (no ghost releases).",
    check(snap) {
      const out = [];
      for (const c of snap.releases.changelogs) {
        if (!snap.releases.active.has(c.version) && !snap.releases.archive.has(c.version)) {
          out.push({ file: c.file, message: `changelog for ${c.version} has no release def in releases/ or releases/archive/` });
        }
      }
      return out;
    },
  },
  {
    id: "archived-release-in-history",
    description: "An archived release that falls inside the history window is recorded in history.recentReleases.",
    check(snap) {
      const out = [];
      const recent = (snap.state.history.recentReleases || []).filter(Boolean);
      if (recent.length === 0) return out; // no history window to compare against
      const oldest = Math.min(...recent.map((r) => ms(r.completedAt) ?? Infinity));
      const versions = new Set(recent.map((r) => r.version));
      for (const [v, d] of snap.releases.archive) {
        const done = ms(d.def.completedAt);
        if (done === null || done < oldest) continue;
        if (!versions.has(v)) out.push({ file: d.file, message: `release ${v} is archived but not in history.recentReleases` });
      }
      return out;
    },
  },
  {
    id: "history-unique",
    description: "History records each issue number and each release version once.",
    check(snap) {
      const out = [];
      for (const [list, key] of [
        ["recentIssues", "number"],
        ["recentReleases", "version"],
      ]) {
        const seen = new Set();
        for (const r of snap.state.history[list] || []) {
          if (!r) continue;
          if (seen.has(r[key])) out.push({ message: `history.${list} has ${r[key]} more than once` });
          seen.add(r[key]);
        }
      }
      return out;
    },
  },
  {
    id: "verified-has-evidence",
    description:
      "An auto criterion is verified only with passing evidence; a shipped (archived) plan has every auto criterion verified.",
    check(snap) {
      const out = [];
      for (const where of ["active", "archive"]) {
        for (const [n, p] of snap.plans[where]) {
          for (const c of p.plan.successCriteria || []) {
            if (c?.kind !== "auto") continue;
            const proved = c.evidence?.passed === true;
            if (c.verified === true && !proved) {
              out.push({ file: p.file, message: `#${n} ${c.id} is verified without passing evidence` });
            } else if (where === "archive" && !proved && !abandonedReason(c)) {
              out.push({ file: p.file, message: `#${n} ${c.id} shipped without passing evidence` });
            }
          }
        }
      }
      return out;
    },
  },
  {
    id: "requirements-covered",
    description:
      "An audited plan's requirements inventory maps every requirement to existing success criteria or says why it is out of scope.",
    check(snap) {
      const out = [];
      for (const [n, p] of snap.plans.active) {
        if (p.plan.audited !== true || !Array.isArray(p.plan.requirements)) continue;
        const ids = new Set((p.plan.successCriteria || []).map((c) => c?.id));
        for (const r of p.plan.requirements) {
          const mapped = Array.isArray(r?.criteria) ? r.criteria : [];
          const outOfScope = typeof r?.outOfScope === "string" && r.outOfScope.trim() !== "";
          const missing = mapped.filter((sc) => !ids.has(sc));
          if (missing.length) out.push({ file: p.file, message: `#${n} ${r?.id}: maps to missing criteria ${missing.join(", ")}` });
          else if (mapped.length === 0 && !outOfScope) {
            out.push({ file: p.file, message: `#${n} ${r?.id} ("${r?.text ?? ""}") is covered by no criterion and not marked out of scope` });
          }
        }
      }
      return out;
    },
  },
  {
    id: "abandoned-not-verified",
    description: "A criterion the user abandoned (plan.mjs abandon) is never marked verified: it is a handoff, not a pass.",
    check(snap) {
      const out = [];
      for (const where of ["active", "archive"]) {
        for (const [n, p] of snap.plans[where]) {
          for (const c of p.plan.successCriteria || []) {
            if (abandonedReason(c) && c.verified === true) {
              out.push({ file: p.file, message: `#${n} ${c.id} is abandoned but marked verified` });
            }
          }
        }
      }
      return out;
    },
  },
  {
    id: "red-before-green",
    description: "A criterion's red (failing) run is older than its passing evidence.",
    check(snap) {
      const out = [];
      for (const where of ["active", "archive"]) {
        for (const [n, p] of snap.plans[where]) {
          for (const c of p.plan.successCriteria || []) {
            const red = ms(c?.redEvidence?.ts);
            const green = c?.evidence?.passed === true ? ms(c.evidence.ts) : null;
            if (red !== null && green !== null && red >= green) {
              out.push({ file: p.file, message: `#${n} ${c.id}: passing evidence is not newer than its red run` });
            }
          }
        }
      }
      return out;
    },
  },
];

/** Run every invariant (or `only` ids). Returns { violations, checked, problems }. */
export function checkInvariants(snapOrPath, { only } = {}) {
  const snap = typeof snapOrPath === "string" ? loadSnapshot(snapOrPath) : snapOrPath;
  const selected = only ? INVARIANTS.filter((i) => only.includes(i.id)) : INVARIANTS;
  const violations = [];
  for (const inv of selected) {
    for (const v of inv.check(snap)) violations.push({ invariant: inv.id, ...v });
  }
  return { violations, checked: selected.map((i) => i.id), problems: snap.problems };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function resolveTiki(arg) {
  if (arg) return path.resolve(arg);
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, ".tiki"))) return path.join(dir, ".tiki");
    const up = path.dirname(dir);
    if (up === dir) return path.join(process.cwd(), ".tiki");
    dir = up;
  }
}

function main() {
  const argv = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json" || a === "--record") args[a.slice(2)] = true;
    else if (a === "--tiki-path" || a === "--only") args[a.slice(2)] = argv[++i];
    else {
      process.stderr.write(`invariants.mjs: unknown argument ${a}\n`);
      process.exit(2);
    }
  }
  const tikiPath = resolveTiki(args["tiki-path"]);
  if (!fs.existsSync(tikiPath)) {
    process.stderr.write(`invariants.mjs: no .tiki at ${tikiPath}\n`);
    process.exit(2);
  }
  const only = typeof args.only === "string" ? args.only.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  if (only) {
    const unknown = only.filter((id) => !INVARIANTS.some((i) => i.id === id));
    if (unknown.length) {
      process.stderr.write(`invariants.mjs: unknown invariant(s): ${unknown.join(", ")}\n`);
      process.exit(2);
    }
  }
  const result = checkInvariants(tikiPath, { only });

  if (args.record && result.violations.length) {
    const dir = path.join(tikiPath, "insights");
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    const lines = result.violations.map((v) => JSON.stringify({ ts, kind: "invariant-violation", ...v })).join("\n");
    fs.appendFileSync(path.join(dir, "findings.ndjson"), lines + "\n");
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    const n = result.violations.length;
    process.stdout.write(
      n === 0
        ? `TIKI-INVARIANTS: ok ${result.checked.length} checked\n`
        : `TIKI-INVARIANTS: ${n} violation(s)\n`
    );
    for (const v of result.violations) process.stdout.write(`  ${v.invariant}: ${v.message}\n`);
    for (const p of result.problems) process.stdout.write(`  (unreadable) ${p.file}: ${p.message}\n`);
  }
  process.exit(result.violations.length ? 1 : 0);
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1] || "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) main();
