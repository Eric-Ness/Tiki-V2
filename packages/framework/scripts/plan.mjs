#!/usr/bin/env node
/**
 * Tiki plan-file mutation shim (#275 phase 2).
 *
 * Owns every write to `.tiki/plans/issue-<n>.json` that the framework commands
 * used to perform as raw "direct JSON write acknowledged" edits:
 *   - phase status/summary/timestamps/error  (was execute.md per-phase writes)
 *   - successCriteria[].verified/verifiedAt   (was execute.md verify write)
 *   - audited/auditedAt                       (folded from mark-audited.mjs)
 *
 * Mirrors mark-audited.mjs conventions: parseArgs, writeJsonAtomic,
 * `resolveTikiPath` + the VALID_* enum constants imported from state.mjs (single
 * enum source — NO second copy), Node built-ins only, die() exit codes.
 *
 * Plan create and archive are script-owned too (#308): commands never use the
 * Write tool or `mv` on plan files, because a release-wave worktree's relative
 * paths miss the main repo's .tiki. Every subcommand resolves the MAIN .tiki
 * via state.mjs resolveTikiPath.
 *
 * Usage:
 *   node plan.mjs write <issue> --json <file|-> [--tiki-path <path>] [--dry-run]
 *   node plan.mjs archive <issue> [--tiki-path <path>] [--dry-run]
 *   node plan.mjs phase <issue> --number N --status S
 *        [--summary "..."] [--completed-at ISO] [--started-at ISO] [--error "..."]
 *        [--tiki-path <path>] [--dry-run]
 *   node plan.mjs verify-criteria <issue> [--tiki-path <path>] [--dry-run]
 *   node plan.mjs audited <issue> [--tiki-path <path>] [--dry-run]
 *   node plan.mjs validate <issue> [--tiki-path <path>]
 *
 * Every write is checked against plan.schema.json first (#311). A write that
 * would ADD a schema error is refused (exit 1) and the file is left alone.
 * Errors the plan already had (legacy plans predate the schema) do not block
 * the write; `validate` lists them.
 *
 * Exit codes: 0 success · 1 bad args / missing plan / bad enum · 2 I/O error.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  resolveTikiPath,
  VALID_PHASE_STATUS,
  tmpPathFor,
  renameWithRetry,
  archivePlanFile,
} from "./state.mjs";

const VALID_PHASE_STATUS_SET = new Set(VALID_PHASE_STATUS);

function die(code, msg) {
  process.stderr.write(`plan.mjs: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Plan schema validation (#311).
//
// PLAN_SCHEMA is a copy of packages/shared/schemas/plan.schema.json, embedded
// because the installed copy of this script (.claude/tiki/scripts/) has no
// packages/shared next to it. plan-validation.test.mjs asserts the copy
// deep-equals the schema file, so it cannot drift.
//
// validatePlan() implements the JSON Schema keywords plan.schema.json uses:
// type, required, properties, additionalProperties, items, enum, const, $ref
// (local #/$defs only), minimum, minLength, minItems, pattern, and the
// date-time / uri formats. Node built-ins only.
// ---------------------------------------------------------------------------

export const PLAN_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://tiki.dev/schemas/plan.schema.json",
  "title": "Tiki Plan",
  "description": "Phase definitions and progress for a single GitHub issue",
  "type": "object",
  "required": [
    "schemaVersion",
    "issue",
    "createdAt",
    "phases"
  ],
  "additionalProperties": false,
  "properties": {
    "schemaVersion": {
      "type": "integer",
      "const": 1,
      "description": "Schema version for migrations"
    },
    "issue": {
      "type": "object",
      "description": "GitHub issue metadata",
      "required": [
        "number",
        "title"
      ],
      "additionalProperties": false,
      "properties": {
        "number": {
          "type": "integer",
          "minimum": 1,
          "description": "GitHub issue number"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "description": "Issue title"
        },
        "url": {
          "type": "string",
          "format": "uri",
          "description": "Full GitHub issue URL"
        },
        "labels": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Issue labels"
        },
        "milestone": {
          "type": "string",
          "description": "Associated milestone name"
        }
      }
    },
    "createdAt": {
      "type": "string",
      "format": "date-time",
      "description": "When this plan was created"
    },
    "updatedAt": {
      "type": "string",
      "format": "date-time",
      "description": "When this plan was last modified"
    },
    "audited": {
      "type": "boolean",
      "description": "True once AUDIT passed for this plan. This is the on-disk artifact that lets the state reconciler distinguish AUDIT from PLAN (audit emits no other durable signal). Written by /tiki:audit on PASS."
    },
    "auditedAt": {
      "type": "string",
      "format": "date-time",
      "description": "When AUDIT last passed for this plan"
    },
    "successCriteria": {
      "type": "array",
      "description": "What needs to be true for this issue to be considered complete",
      "items": {
        "$ref": "#/$defs/successCriterion"
      }
    },
    "phases": {
      "type": "array",
      "description": "Ordered list of execution phases",
      "minItems": 1,
      "items": {
        "$ref": "#/$defs/phase"
      }
    },
    "coverageMatrix": {
      "type": "object",
      "description": "Maps success criteria IDs to the phases that address them",
      "additionalProperties": {
        "type": "array",
        "items": {
          "type": "integer",
          "minimum": 1
        }
      }
    },
    "research": {
      "type": "array",
      "description": "Research documents referenced during planning",
      "items": {
        "type": "string",
        "description": "Path to research document"
      }
    },
    "notes": {
      "type": "string",
      "description": "Additional planning notes or context"
    }
  },
  "$defs": {
    "criteriaCategory": {
      "type": "string",
      "enum": [
        "functional",
        "testing",
        "performance",
        "security",
        "documentation",
        "other"
      ],
      "description": "Category of success criterion"
    },
    "phaseStatus": {
      "type": "string",
      "enum": [
        "pending",
        "executing",
        "completed",
        "failed",
        "skipped"
      ],
      "description": "Current status of a phase"
    },
    "successCriterion": {
      "type": "object",
      "description": "A single success criterion that must be met",
      "required": [
        "id",
        "description"
      ],
      "additionalProperties": false,
      "properties": {
        "id": {
          "type": "string",
          "pattern": "^SC\\d+$",
          "description": "Unique identifier (e.g., 'SC1', 'SC2')"
        },
        "category": {
          "$ref": "#/$defs/criteriaCategory"
        },
        "description": {
          "type": "string",
          "minLength": 1,
          "description": "What needs to be true"
        },
        "verified": {
          "type": "boolean",
          "description": "Whether this criterion has been verified as met"
        },
        "verifiedAt": {
          "type": "string",
          "format": "date-time",
          "description": "When this criterion was verified"
        }
      }
    },
    "phase": {
      "type": "object",
      "description": "A single execution phase",
      "required": [
        "number",
        "title",
        "status",
        "content"
      ],
      "additionalProperties": false,
      "properties": {
        "number": {
          "type": "integer",
          "minimum": 1,
          "description": "Phase number (1-indexed, matches execution order)"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "description": "Short title describing the phase"
        },
        "status": {
          "$ref": "#/$defs/phaseStatus"
        },
        "content": {
          "type": "string",
          "description": "Detailed instructions for this phase"
        },
        "verification": {
          "type": "array",
          "description": "How to verify this phase was completed correctly",
          "items": {
            "type": "string"
          }
        },
        "addressesCriteria": {
          "type": "array",
          "description": "Success criteria IDs this phase addresses",
          "items": {
            "type": "string",
            "pattern": "^SC\\d+$"
          }
        },
        "files": {
          "type": "array",
          "description": "Files expected to be created or modified",
          "items": {
            "type": "string"
          }
        },
        "dependencies": {
          "type": "array",
          "description": "Phase numbers that must complete before this one (for future parallel execution)",
          "items": {
            "type": "integer",
            "minimum": 1
          }
        },
        "startedAt": {
          "type": "string",
          "format": "date-time",
          "description": "When execution of this phase started"
        },
        "completedAt": {
          "type": "string",
          "format": "date-time",
          "description": "When this phase completed"
        },
        "summary": {
          "type": "string",
          "description": "Summary of what was accomplished (filled after completion)"
        },
        "error": {
          "type": "object",
          "description": "Error details if phase failed",
          "additionalProperties": false,
          "properties": {
            "message": {
              "type": "string"
            },
            "timestamp": {
              "type": "string",
              "format": "date-time"
            }
          }
        }
      }
    }
  }
};

function typeOk(type, v) {
  switch (type) {
    case "object":
      return v !== null && typeof v === "object" && !Array.isArray(v);
    case "array":
      return Array.isArray(v);
    case "string":
      return typeof v === "string";
    case "integer":
      return Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
    default:
      return true;
  }
}

function formatOk(format, v) {
  if (typeof v !== "string") return true;
  if (format === "date-time") {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(v) && !Number.isNaN(Date.parse(v));
  }
  if (format === "uri") {
    try {
      new URL(v);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

function resolveRef(root, ref) {
  if (!ref.startsWith("#/")) return null;
  let node = root;
  for (const part of ref.slice(2).split("/")) {
    node = node?.[part];
  }
  return node ?? null;
}

function validateNode(root, schema, value, at, errors) {
  if (!schema || typeof schema !== "object") return;
  if (schema.$ref) {
    const target = resolveRef(root, schema.$ref);
    if (!target) {
      errors.push(`${at || "/"}: unresolvable $ref ${schema.$ref}`);
      return;
    }
    validateNode(root, target, value, at, errors);
  }
  if (schema.type && !typeOk(schema.type, value)) {
    errors.push(`${at || "/"}: must be ${schema.type}`);
    return;
  }
  if ("const" in schema && value !== schema.const) {
    errors.push(`${at || "/"}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${at || "/"}: must be one of ${schema.enum.join(", ")}`);
  }
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) {
    errors.push(`${at || "/"}: must be >= ${schema.minimum}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${at || "/"}: must not be shorter than ${schema.minLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      errors.push(`${at || "/"}: must match ${schema.pattern}`);
    }
    if (schema.format && !formatOk(schema.format, value)) {
      errors.push(`${at || "/"}: must be a ${schema.format}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${at || "/"}: must have at least ${schema.minItems} item(s)`);
    }
    if (schema.items) {
      value.forEach((item, i) => validateNode(root, schema.items, item, `${at}/${i}`, errors));
    }
  }
  if (typeOk("object", value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${at || "/"}: missing required property '${key}'`);
    }
    const props = schema.properties ?? {};
    for (const [key, child] of Object.entries(value)) {
      if (key in props) {
        validateNode(root, props[key], child, `${at}/${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${at || "/"}: unknown property '${key}'`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(root, schema.additionalProperties, child, `${at}/${key}`, errors);
      }
    }
  }
}

/** Validate a plan object against PLAN_SCHEMA. Returns a list of error strings. */
export function validatePlan(plan, schema = PLAN_SCHEMA) {
  const errors = [];
  validateNode(schema, schema, plan, "", errors);
  return errors;
}

/**
 * Errors in `after` that `before` did not already have. A plan write may not
 * introduce new schema errors; pre-existing ones (legacy plans) are tolerated.
 */
export function newPlanErrors(before, after) {
  const had = new Set(before === undefined ? [] : validatePlan(before));
  return validatePlan(after).filter((e) => !had.has(e));
}

function assertPlanWritable(file, before, after) {
  const added = newPlanErrors(before, after);
  if (added.length > 0) {
    die(
      1,
      `refusing to write ${file}: the change breaks plan.schema.json:\n  ${added.join("\n  ")}`
    );
  }
}

function writeJsonAtomic(file, obj, before) {
  assertPlanWritable(file, before, obj);
  const tmp = tmpPathFor(file);
  const json = JSON.stringify(obj, null, 2);
  try {
    fs.writeFileSync(tmp, json, "utf-8");
    renameWithRetry(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    die(2, `failed to write ${file}: ${e.message}`);
  }
}

/** Resolve <issue> arg → integer issue number (>= 1) or die(1). */
function requireIssueNumber(raw) {
  const number = Number(raw);
  if (!Number.isInteger(number) || number < 1) {
    die(1, `missing/invalid <issue> (got '${raw}')`);
  }
  return number;
}

/** Locate + parse the plan file for an issue, or die. */
function loadPlan(tikiPath, number) {
  const planFile = path.join(tikiPath, "plans", `issue-${number}.json`);
  if (!fs.existsSync(planFile)) {
    die(1, `no plan file at ${planFile} — run /tiki:plan ${number} first`);
  }
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(planFile, "utf-8"));
  } catch (e) {
    die(2, `plan file is not valid JSON: ${e.message}`);
  }
  // Deep snapshot of what was on disk, so a write is judged against it.
  return { planFile, plan, original: structuredClone(plan) };
}

// ---------------------------------------------------------------------------
// Shared audited logic — mark-audited.mjs delegates here so both produce an
// identical result (single source for the audit-artifact write).
// ---------------------------------------------------------------------------

/**
 * Set `audited: true` + a fresh `auditedAt` on the plan and (unless dryRun)
 * atomically write it back. Returns the result payload both CLIs print.
 */
export function applyAudited(tikiPath, number, { dryRun = false } = {}) {
  const { planFile, plan, original } = loadPlan(tikiPath, number);
  plan.audited = true;
  plan.auditedAt = new Date().toISOString();
  if (!dryRun) {
    writeJsonAtomic(planFile, plan, original);
  } else {
    assertPlanWritable(planFile, original, plan);
  }
  return { issue: number, audited: true, auditedAt: plan.auditedAt };
}

// ---------------------------------------------------------------------------
// verify-criteria: faithful port of @tiki/shared deriveCriteriaVerification.
// Pure rule: a criterion is verified iff its coverageMatrix entry is non-empty
// AND every covering phase (by number) has status 'completed'. Preserve an
// existing verifiedAt when already verified; strip verified/verifiedAt
// otherwise (set verified:false). plan.mjs cannot import @tiki/shared, so the
// rule is reimplemented with built-ins — kept byte-faithful to the source.
// ---------------------------------------------------------------------------

function deriveCriteriaVerification(plan) {
  const criteria = plan.successCriteria ?? [];
  const coverage = plan.coverageMatrix ?? {};
  const now = new Date().toISOString();

  const statusByNumber = new Map();
  for (const phase of plan.phases ?? []) {
    statusByNumber.set(phase.number, phase.status);
  }

  return criteria.map((criterion) => {
    const coveringPhases = coverage[criterion.id] ?? [];
    const verified =
      coveringPhases.length > 0 &&
      coveringPhases.every(
        (phaseNumber) => statusByNumber.get(phaseNumber) === "completed"
      );

    if (verified) {
      return {
        ...criterion,
        verified: true,
        verifiedAt: criterion.verifiedAt ?? now,
      };
    }

    const { verified: _verified, verifiedAt: _verifiedAt, ...rest } = criterion;
    return { ...rest, verified: false };
  });
}

// ---------------------------------------------------------------------------
// Subcommand handlers.
// ---------------------------------------------------------------------------

function cmdPhase(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);

  const phaseNumRaw = args.number;
  const phaseNum = Number(phaseNumRaw);
  if (phaseNumRaw === undefined || phaseNumRaw === true || !Number.isInteger(phaseNum)) {
    die(1, `phase requires --number <int> (got '${phaseNumRaw}')`);
  }

  const status = args.status;
  if (status === undefined || status === true) {
    die(1, "phase requires --status <status>");
  }
  if (!VALID_PHASE_STATUS_SET.has(status)) {
    die(
      1,
      `invalid --status '${status}' (expected one of ${VALID_PHASE_STATUS.join(", ")})`
    );
  }

  const phase = (plan.phases ?? []).find((p) => p.number === phaseNum);
  if (!phase) {
    die(1, `plan issue-${number} has no phase number ${phaseNum}`);
  }

  phase.status = status;

  if (typeof args.summary === "string") {
    phase.summary = args.summary;
  }
  if (typeof args["completed-at"] === "string") {
    phase.completedAt = args["completed-at"];
  }
  if (typeof args["started-at"] === "string") {
    phase.startedAt = args["started-at"];
  }
  if (typeof args.error === "string") {
    // Plan schema PhaseError = { message, timestamp }.
    phase.error = { message: args.error, timestamp: new Date().toISOString() };
  }

  if (args["dry-run"] !== true) {
    writeJsonAtomic(planFile, plan, original);
  } else {
    assertPlanWritable(planFile, original, plan);
  }

  process.stdout.write(
    JSON.stringify(
      { issue: number, phase: phaseNum, status, summary: phase.summary },
      null,
      2
    ) + "\n"
  );
}

function cmdVerifyCriteria(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);

  const derived = deriveCriteriaVerification(plan);
  plan.successCriteria = derived;

  if (args["dry-run"] !== true) {
    writeJsonAtomic(planFile, plan, original);
  } else {
    assertPlanWritable(planFile, original, plan);
  }

  const verifiedIds = derived.filter((c) => c.verified).map((c) => c.id);
  process.stdout.write(
    JSON.stringify(
      { issue: number, verified: verifiedIds, total: derived.length },
      null,
      2
    ) + "\n"
  );
}

function cmdAudited(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const result = applyAudited(tikiPath, number, { dryRun: args["dry-run"] === true });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

function cmdValidate(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan } = loadPlan(tikiPath, number);
  const errors = validatePlan(plan);
  process.stdout.write(
    JSON.stringify({ issue: number, file: planFile, valid: errors.length === 0, errors }, null, 2) + "\n"
  );
  if (errors.length > 0) process.exit(1);
}

/**
 * write <issue> --json <file|-> (#308): create or replace plans/issue-N.json in
 * the MAIN repo's .tiki. The plan must pass plan.schema.json in full (a new
 * plan has no legacy errors to grandfather) and its issue.number must match
 * <issue>. createdAt is filled in when absent; replacing an existing plan
 * keeps its createdAt and stamps updatedAt.
 */
function cmdWrite(args) {
  const number = requireIssueNumber(args._[1]);
  const source = args.json;
  if (source === undefined || source === true) {
    die(1, "write requires --json <file|-> (use '-' to read the plan JSON from stdin)");
  }
  let raw;
  if (source === "-") {
    try {
      raw = fs.readFileSync(0, "utf-8");
    } catch (e) {
      die(2, `failed to read the plan from stdin: ${e.message}`);
    }
  } else {
    const file = path.resolve(String(source));
    if (!fs.existsSync(file)) die(1, `--json file not found: ${file}`);
    raw = fs.readFileSync(file, "utf-8");
  }
  let plan;
  try {
    plan = JSON.parse(raw);
  } catch (e) {
    die(1, `--json input is not valid JSON: ${e.message}`);
  }
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    die(1, "--json input must be a plan object");
  }
  if (plan.issue?.number !== number) {
    die(1, `plan.issue.number (${JSON.stringify(plan.issue?.number)}) does not match <issue> ${number}`);
  }

  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const planFile = path.join(tikiPath, "plans", `issue-${number}.json`);
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(planFile, "utf-8"));
  } catch {
    previous = undefined;
  }
  const now = new Date().toISOString();
  if (plan.createdAt === undefined) plan.createdAt = previous?.createdAt ?? now;
  if (previous !== undefined) plan.updatedAt = now;

  const errors = validatePlan(plan);
  if (errors.length > 0) {
    die(1, `refusing to write ${planFile}: the plan breaks plan.schema.json:\n  ${errors.join("\n  ")}`);
  }

  if (args["dry-run"] !== true) {
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    writeJsonAtomic(planFile, plan, undefined);
  }
  process.stdout.write(
    JSON.stringify(
      { issue: number, file: planFile, phases: plan.phases.length, replaced: previous !== undefined },
      null,
      2
    ) + "\n"
  );
}

/**
 * archive <issue> (#308): move plans/issue-N.json into plans/archive/ in the
 * MAIN repo's .tiki. Idempotent: an already-archived plan exits 0. Uses the
 * same archivePlanFile as `state.mjs ship-finalize`.
 */
function cmdArchive(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  let res;
  try {
    res = archivePlanFile(tikiPath, number, { dryRun: args["dry-run"] === true });
  } catch (e) {
    die(2, `failed to archive plan issue-${number}: ${e.message}`);
  }
  if (res.status === "missing") {
    die(1, `no plan for issue ${number} in ${path.join(tikiPath, "plans")} or its archive/`);
  }
  process.stdout.write(JSON.stringify({ issue: number, ...res }, null, 2) + "\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sub = args._[0];
  switch (sub) {
    case "write":
      return cmdWrite(args);
    case "archive":
      return cmdArchive(args);
    case "phase":
      return cmdPhase(args);
    case "verify-criteria":
      return cmdVerifyCriteria(args);
    case "audited":
      return cmdAudited(args);
    case "validate":
      return cmdValidate(args);
    default:
      die(
        1,
        `unknown subcommand '${sub ?? ""}' (expected: write | archive | phase | verify-criteria | audited | validate)`
      );
  }
}

import { fileURLToPath } from "node:url";
const isCliEntry = (() => {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : null;
    return entryFile !== null && path.resolve(thisFile) === entryFile;
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  main();
}
