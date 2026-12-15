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
 *   node plan.mjs verify-criteria <issue> [--run] [--only SC1,SC2] [--cwd <dir>] [--tiki-path <path>] [--dry-run]
 *   node plan.mjs audited <issue> [--tiki-path <path>] [--dry-run]
 *   node plan.mjs audit-check <issue> [--tiki-path <path>]
 *   node plan.mjs red-check <issue> [--cwd <dir>] [--tiki-path <path>] [--dry-run]
 *   node plan.mjs verify-manual <issue> <SC> --by <who> [--note "..."] [--tiki-path <path>]
 *   node plan.mjs unlock <issue> --file <path> --reason "..." [--tiki-path <path>]
 *   node plan.mjs abandon <issue> <SC> --reason "..." --by <who> [--clear] [--tiki-path <path>]
 *   node plan.mjs ship-check <issue> [--tiki-path <path>]
 *   node plan.mjs validate <issue> [--tiki-path <path>]
 *
 * Every write is checked against plan.schema.json first (#311). A write that
 * would ADD a schema error is refused (exit 1) and the file is left alone.
 * Errors the plan already had (legacy plans predate the schema) do not block
 * the write; `validate` lists them.
 *
 * Executable success criteria (#314): an `auto` criterion carries
 * check { command, expect }. red-check runs every check BEFORE implementation
 * and stores failing redEvidence; verify-criteria --run stores passing
 * evidence; `verified` is set ONLY from stored evidence (never from phase
 * completion). audit-check / audited refuse an auto criterion without a check;
 * ship-check (and state.mjs ship-finalize) refuse to ship without passing
 * evidence newer than the red evidence. Checks run plan-authored shell
 * commands; see runCheck.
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
  readPlanAnywhere,
  criterionKind,
  parseExpect,
  auditCriteriaProblems,
  readVerificationConfig,
  evidenceProves,
  shipGateProblems,
  isAbandoned,
} from "./state.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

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
    },
    "lockedFiles": {
      "type": "array",
      "description": "Repo-relative test files written by the test-first phase. While the issue is at EXECUTE the PreToolUse lock hook (lock-hook.mjs) blocks Edit/Write to them. Set by plan.mjs red-check; removed one at a time by plan.mjs unlock.",
      "items": {
        "type": "string",
        "minLength": 1
      }
    },
    "requirements": {
      "type": "array",
      "description": "Inventory of every independently required outcome in the issue (REVIEW). AUDIT checks each maps to success criteria or is explicitly out of scope, so a requirement dropped between the issue and the criteria is caught.",
      "items": {
        "$ref": "#/$defs/requirement"
      }
    },
    "unlocks": {
      "type": "array",
      "description": "Audit trail of locked files the user unlocked during EXECUTE (plan.mjs unlock)",
      "items": {
        "$ref": "#/$defs/unlockRecord"
      }
    },
    "tddWarnings": {
      "type": "array",
      "description": "Warnings from the last plan.mjs red-check run (e.g. a check that already passed before implementation under tdd: preferred)",
      "items": {
        "type": "string"
      }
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
        },
        "kind": {
          "$ref": "#/$defs/criterionKind"
        },
        "check": {
          "$ref": "#/$defs/criterionCheck"
        },
        "evidence": {
          "$ref": "#/$defs/criterionEvidence"
        },
        "redEvidence": {
          "$ref": "#/$defs/criterionEvidence"
        },
        "abandoned": {
          "$ref": "#/$defs/criterionAbandonment"
        }
      }
    },
    "requirement": {
      "type": "object",
      "description": "One required outcome from the issue, and how the plan covers it.",
      "required": [
        "id",
        "text"
      ],
      "additionalProperties": false,
      "properties": {
        "id": {
          "type": "string",
          "pattern": "^R\\d+$",
          "description": "R1, R2, ..."
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "description": "The requirement, paraphrased from the issue"
        },
        "criteria": {
          "type": "array",
          "description": "Success criteria that prove it",
          "items": {
            "type": "string",
            "pattern": "^SC\\d+$"
          }
        },
        "outOfScope": {
          "type": "string",
          "minLength": 1,
          "description": "Why this issue does not cover it (becomes a follow-up)"
        }
      }
    },
    "criterionAbandonment": {
      "type": "object",
      "description": "The user decided this criterion cannot be met in this issue (plan.mjs abandon). Never verified; SHIP reports it as a handoff instead of blocking on it.",
      "required": [
        "reason",
        "by",
        "at"
      ],
      "additionalProperties": false,
      "properties": {
        "reason": {
          "type": "string",
          "minLength": 1,
          "description": "Why it cannot be met here"
        },
        "by": {
          "type": "string",
          "minLength": 1,
          "description": "Who decided it"
        },
        "at": {
          "type": "string",
          "format": "date-time",
          "description": "When it was abandoned"
        }
      }
    },
    "criterionKind": {
      "type": "string",
      "enum": [
        "auto",
        "manual"
      ],
      "description": "auto = proven by running check; manual = needs a human mark (plan.mjs verify-manual). A criterion without kind predates #314 and is treated as manual."
    },
    "criterionCheck": {
      "type": "object",
      "description": "Executable check for an auto criterion. Passes when command exits 0 AND its combined stdout+stderr matches expect. Runs a plan-authored shell command.",
      "required": [
        "command",
        "expect"
      ],
      "additionalProperties": false,
      "properties": {
        "command": {
          "type": "string",
          "minLength": 1,
          "description": "Shell command, run from the repository root"
        },
        "expect": {
          "type": "string",
          "minLength": 1,
          "description": "A /regex/flags literal, or else a plain substring, matched against the combined output"
        },
        "timeoutSeconds": {
          "type": "integer",
          "minimum": 1,
          "description": "Per-check timeout (default workflow.verification.checkTimeoutSeconds, 120)"
        }
      }
    },
    "criterionEvidence": {
      "type": "object",
      "description": "Stored proof for a criterion: a check run (plan.mjs verify-criteria --run / red-check) or a manual mark (plan.mjs verify-manual)",
      "required": [
        "method",
        "passed",
        "ts"
      ],
      "additionalProperties": false,
      "properties": {
        "method": {
          "type": "string",
          "enum": [
            "check",
            "manual"
          ],
          "description": "check = a run of the criterion's check; manual = a human confirmation"
        },
        "passed": {
          "type": "boolean",
          "description": "check: exit 0 and expect matched; manual: confirmed"
        },
        "ts": {
          "type": "string",
          "format": "date-time",
          "description": "When the evidence was recorded"
        },
        "command": {
          "type": "string",
          "description": "The command that ran (evidence for a different command does not count)"
        },
        "exitCode": {
          "type": "integer",
          "description": "Exit code (-1 when the process was killed or did not start)"
        },
        "matched": {
          "type": "boolean",
          "description": "Whether expect matched the combined output"
        },
        "timedOut": {
          "type": "boolean",
          "description": "True when the check hit its timeout or output cap"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0,
          "description": "Wall-clock run time"
        },
        "outputHash": {
          "type": "string",
          "pattern": "^sha256:[0-9a-f]{64}$",
          "description": "sha256 of the combined output (ANSI codes stripped)"
        },
        "tail": {
          "type": "string",
          "description": "Last lines of the combined output (at most 2000 characters)"
        },
        "commit": {
          "type": "string",
          "description": "git HEAD when the check ran"
        },
        "by": {
          "type": "string",
          "description": "manual: who confirmed the criterion"
        },
        "note": {
          "type": "string",
          "description": "manual: what was checked"
        }
      }
    },
    "unlockRecord": {
      "type": "object",
      "description": "One explicit unlock of a locked test file",
      "required": [
        "file",
        "reason",
        "at"
      ],
      "additionalProperties": false,
      "properties": {
        "file": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "at": {
          "type": "string",
          "format": "date-time"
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
        "testFirst": {
          "type": "boolean",
          "description": "The 'phase 0' convention: this phase only writes the failing checks. Its files become lockedFiles when plan.mjs red-check passes."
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
  // #314: an auto criterion without a usable check fails AUDIT.
  const { errors } = auditCriteriaProblems(plan);
  if (errors.length > 0) {
    die(1, `refusing to mark issue ${number} audited: success criteria fail the audit:\n  ${errors.join("\n  ")}`);
  }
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

// ---------------------------------------------------------------------------
// Executable success criteria (#314): run checks, store evidence.
//
// The pure rules (criterionKind, parseExpect, auditCriteriaProblems,
// evidenceProves, shipGateProblems) live in state.mjs because state.mjs
// enforces them too (AUDIT ok, ship-finalize). This section only runs checks.
//
// SECURITY: a check's `command` is written by the model into the plan file and
// runs in a shell, as-is, from the repository root. Nothing else is ever
// interpolated into it. Each run has a timeout (check.timeoutSeconds, else
// workflow.verification.checkTimeoutSeconds, default 120 s) and an output cap
// (workflow.verification.maxOutputBytes, default 16 MiB); hitting either fails
// the check.
// ---------------------------------------------------------------------------

const TAIL_MAX_LINES = 20;
const TAIL_MAX_CHARS = 2000;
// CSI and OSC escape sequences (colors, cursor moves, hyperlinks).
const ANSI_RE = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function stripAnsi(text) {
  return text.replace(ANSI_RE, "");
}

/** The last TAIL_MAX_LINES non-trailing-blank lines, capped at TAIL_MAX_CHARS. */
export function outputTail(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  const tail = lines.slice(-TAIL_MAX_LINES).join("\n");
  return tail.length > TAIL_MAX_CHARS ? tail.slice(-TAIL_MAX_CHARS) : tail;
}

function gitOut(args, cwd) {
  try {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8", windowsHide: true, timeout: 10000 });
    return r.status === 0 && typeof r.stdout === "string" && r.stdout.trim() !== "" ? r.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Where checks run: --cwd, else the git toplevel of the cwd (a worktree's own root), else the cwd. */
function checkCwd(args) {
  if (typeof args.cwd === "string") return path.resolve(args.cwd);
  return gitOut(["rev-parse", "--show-toplevel"], process.cwd()) ?? process.cwd();
}

/**
 * The shell checks run in: workflow.verification.shell when set; on Windows,
 * Git Bash when found (Claude Code's Bash tool uses it, so plan-authored
 * commands are bash syntax); otherwise the platform default (`/bin/sh`, cmd).
 */
function checkShell(config) {
  if (config.shell) return config.shell;
  if (process.platform === "win32") {
    for (const candidate of [process.env.CLAUDE_CODE_GIT_BASH_PATH, "C:\\Program Files\\Git\\bin\\bash.exe"]) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
  }
  return true;
}

// The check runs inside a small Node supervisor (CHECK_RUNNER) so that a
// timeout or the output cap kills the WHOLE process tree while its root is
// still alive (taskkill /T on Windows, the process group elsewhere). A plain
// spawnSync timeout only kills the shell and leaves e.g. a hung test runner
// orphaned. The supervisor gets its input as JSON on stdin and prints one JSON
// result line: { code, timedOut, capped, error, output } (output = stdout and
// stderr interleaved in arrival order).
const CHECK_RUNNER = `
const { spawn, spawnSync } = require("node:child_process");
const o = JSON.parse(require("node:fs").readFileSync(0, "utf-8"));
let size = 0, timedOut = false, capped = false, error = null, done = false;
const chunks = [];
let child;
try {
  child = spawn(o.command, { cwd: o.cwd, shell: o.shell, windowsHide: true, env: o.env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  process.stdout.write(JSON.stringify({ code: -1, timedOut, capped, error: e.message, output: "" }));
  process.exit(0);
}
function killTree() {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-child.pid, "SIGKILL");
  } catch { try { child.kill("SIGKILL"); } catch {} }
}
const onData = (d) => {
  size += d.length;
  if (size > o.max) { if (!capped) { capped = true; killTree(); } return; }
  chunks.push(d);
};
child.stdout.on("data", onData);
child.stderr.on("data", onData);
const timer = setTimeout(() => { timedOut = true; killTree(); }, o.timeoutMs);
function finish(code) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  process.stdout.write(JSON.stringify({ code: typeof code === "number" ? code : -1, timedOut, capped, error, output: Buffer.concat(chunks).toString("utf-8") }));
}
child.on("error", (e) => { error = e.message; finish(-1); });
child.on("close", (code) => finish(code));
`;

/**
 * Run one check and return its evidence record (criterionEvidence, method
 * "check"). Passed = exit 0 AND expect matched AND no timeout/output cap.
 */
export function runCheck(check, { cwd, timeoutSeconds, maxOutputBytes, shell = true, commit }) {
  const perCheck = Number.isInteger(check.timeoutSeconds) && check.timeoutSeconds >= 1 ? check.timeoutSeconds : timeoutSeconds;
  const started = Date.now();
  const input = JSON.stringify({
    command: check.command,
    cwd,
    shell,
    timeoutMs: perCheck * 1000,
    max: maxOutputBytes,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  let result;
  const sup = spawnSync(process.execPath, ["-e", CHECK_RUNNER], {
    input,
    encoding: "utf-8",
    windowsHide: true,
    maxBuffer: maxOutputBytes * 2 + 1024 * 1024,
    // Safety net only: the supervisor enforces the real timeout itself.
    timeout: perCheck * 1000 + 60000,
  });
  try {
    result = JSON.parse(sup.stdout);
  } catch {
    result = { code: -1, timedOut: sup.error?.code === "ETIMEDOUT", capped: false, error: sup.error?.message ?? (sup.stderr || "check supervisor failed"), output: "" };
  }
  const timedOut = result.timedOut === true || result.capped === true;
  const output = stripAnsi(String(result.output ?? ""));
  const exitCode = timedOut ? -1 : typeof result.code === "number" ? result.code : -1;
  const parsed = parseExpect(check.expect);
  const matched = !parsed.error && parsed.test(output);
  let note = "";
  if (result.capped) note = `\n[tiki: check output exceeded ${maxOutputBytes} bytes; process tree killed]`;
  else if (result.timedOut) note = `\n[tiki: check timed out after ${perCheck}s; process tree killed]`;
  else if (result.error) note = `\n[tiki: check did not run: ${result.error}]`;
  const evidence = {
    method: "check",
    passed: exitCode === 0 && matched && !timedOut,
    ts: new Date().toISOString(),
    command: check.command,
    exitCode,
    matched,
    timedOut,
    durationMs: Math.max(0, Date.now() - started),
    outputHash: `sha256:${createHash("sha256").update(output).digest("hex")}`,
    tail: outputTail(output + note),
  };
  if (commit) evidence.commit = commit;
  return evidence;
}

function checkRunOptions(tikiPath, args) {
  const config = readVerificationConfig(tikiPath);
  const cwd = checkCwd(args);
  return {
    config,
    run: {
      cwd,
      timeoutSeconds: config.checkTimeoutSeconds,
      maxOutputBytes: config.maxOutputBytes,
      shell: checkShell(config),
      commit: gitOut(["rev-parse", "HEAD"], cwd),
    },
  };
}

/** Recompute verified/verifiedAt from stored evidence only (evidenceProves). */
function applyEvidenceVerification(plan) {
  for (const c of plan.successCriteria ?? []) {
    if (evidenceProves(c)) {
      c.verified = true;
      c.verifiedAt = c.evidence.ts;
    } else {
      c.verified = false;
      delete c.verifiedAt;
    }
  }
}

function normalizeRel(file) {
  return String(file).replace(/\\/g, "/").replace(/^\.\//, "");
}

function writeOrCheck(args, planFile, plan, original) {
  if (args["dry-run"] !== true) {
    writeJsonAtomic(planFile, plan, original);
  } else {
    assertPlanWritable(planFile, original, plan);
  }
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

/**
 * audit-check <issue>: the criteria half of AUDIT, as a script. Exit 1 when an
 * auto criterion has no usable check (the same rule `state.mjs step ... AUDIT
 * --outcome ok` and `plan.mjs audited` enforce). Read-only.
 */
function cmdAuditCheck(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { plan } = loadPlan(tikiPath, number);
  const { errors, warnings } = auditCriteriaProblems(plan);
  const criteria = plan.successCriteria ?? [];
  printJson({
    issue: number,
    ok: errors.length === 0,
    auto: criteria.filter((c) => criterionKind(c) === "auto").map((c) => c.id),
    manual: criteria.filter((c) => criterionKind(c) !== "auto").map((c) => c.id),
    errors,
    warnings,
  });
  if (errors.length > 0) {
    process.stderr.write(`plan.mjs: AUDIT FAIL for issue ${number}:\n  ${errors.join("\n  ")}\n`);
    process.exit(1);
  }
}

/**
 * red-check <issue> [--cwd <dir>]: run every auto check BEFORE implementation
 * and store each result as `redEvidence`. A check that already passes cannot
 * prove the change: under tdd "required" that is an error (exit 1), under
 * "preferred" (default) a warning recorded in `tddWarnings`; "off" skips the
 * run. Also locks the test-first phases' files (`lockedFiles`).
 */
function cmdRedCheck(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);
  const { config, run } = checkRunOptions(tikiPath, args);
  const tdd = config.tdd;
  if (tdd === "off") {
    printJson({ issue: number, tdd, skipped: true, reason: "workflow.verification.tdd is off" });
    return;
  }
  const audit = auditCriteriaProblems(plan);
  if (audit.errors.length > 0) {
    die(1, `red-check: the plan fails the criteria audit:\n  ${audit.errors.join("\n  ")}`);
  }

  const problems = [];
  const warnings = [];
  const flag = (msg) => (tdd === "required" ? problems : warnings).push(msg);
  const autos = (plan.successCriteria ?? []).filter((c) => criterionKind(c) === "auto" && !isAbandoned(c));
  if (autos.length === 0) flag("plan has no auto criteria: nothing proves the change test-first");

  const red = [];
  const alreadyPassing = [];
  for (const c of autos) {
    const ev = runCheck(c.check, run);
    c.redEvidence = ev;
    if (ev.passed) {
      alreadyPassing.push(c.id);
      flag(`${c.id}: check already passes before implementation, so it cannot prove the change (${c.check.command})`);
    } else {
      red.push(c.id);
    }
  }
  applyEvidenceVerification(plan);

  const locked = new Set((plan.lockedFiles ?? []).map(normalizeRel));
  for (const p of plan.phases ?? []) {
    if (p.testFirst === true) for (const f of p.files ?? []) locked.add(normalizeRel(f));
  }
  if (locked.size > 0) plan.lockedFiles = [...locked];
  if (warnings.length > 0) plan.tddWarnings = warnings;
  else delete plan.tddWarnings;

  writeOrCheck(args, planFile, plan, original);
  printJson({
    issue: number,
    tdd,
    ok: problems.length === 0,
    red,
    alreadyPassing,
    lockedFiles: plan.lockedFiles ?? [],
    warnings,
    problems,
  });
  if (problems.length > 0) {
    process.stderr.write(`plan.mjs: red-check FAILED (tdd: required):\n  ${problems.join("\n  ")}\n`);
    process.exit(1);
  }
  if (warnings.length > 0) {
    process.stderr.write(`plan.mjs: red-check warnings (tdd: preferred, recorded in tddWarnings):\n  ${warnings.join("\n  ")}\n`);
  }
}

/**
 * verify-criteria <issue> [--run] [--only SC1,SC2] [--cwd <dir>]
 *
 * `verified` comes from stored evidence only (evidenceProves): a passing check
 * run newer than the red evidence for auto criteria, a manual mark for manual
 * and legacy ones. Phase completion no longer verifies anything (#314).
 * With --run, every auto check (or the --only subset) runs first and its
 * evidence is stored; exit 1 when any of them failed (the evidence is still
 * written). Without --run it is a pure recompute.
 */
function cmdVerifyCriteria(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);

  const ran = [];
  if (args.run === true) {
    const only =
      typeof args.only === "string" ? new Set(args.only.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    const { run } = checkRunOptions(tikiPath, args);
    for (const c of plan.successCriteria ?? []) {
      if (criterionKind(c) !== "auto" || !c.check || typeof c.check.command !== "string") continue;
      if (only && !only.has(c.id)) continue;
      if (isAbandoned(c)) continue; // a handoff, not a failure
      c.evidence = runCheck(c.check, run);
      ran.push({ id: c.id, passed: c.evidence.passed, exitCode: c.evidence.exitCode, matched: c.evidence.matched });
    }
  }
  applyEvidenceVerification(plan);
  writeOrCheck(args, planFile, plan, original);

  const criteria = plan.successCriteria ?? [];
  const failed = ran.filter((r) => !r.passed).map((r) => r.id);
  printJson({
    issue: number,
    verified: criteria.filter((c) => c.verified).map((c) => c.id),
    total: criteria.length,
    ran,
    failed,
    abandoned: criteria.filter((c) => isAbandoned(c)).map((c) => c.id),
  });
  if (failed.length > 0) {
    for (const id of failed) {
      const c = criteria.find((x) => x.id === id);
      process.stderr.write(`plan.mjs: ${id} check failed: ${c.check.command}\n${c.evidence.tail}\n`);
    }
    process.exit(1);
  }
}

/**
 * verify-manual <issue> <SC> --by <who> [--note "..."]: record a human
 * confirmation of a manual (or legacy) criterion. Auto criteria are refused:
 * only a check run can prove them.
 */
function cmdVerifyManual(args) {
  const number = requireIssueNumber(args._[1]);
  const id = args._[2];
  if (typeof id !== "string" || !/^SC\d+$/.test(id)) die(1, `verify-manual requires a criterion id like SC2 (got '${id ?? ""}')`);
  const by = args.by;
  if (typeof by !== "string" || by.trim() === "") die(1, "verify-manual requires --by <who confirmed it>");
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);
  const c = (plan.successCriteria ?? []).find((x) => x.id === id);
  if (!c) die(1, `plan issue-${number} has no success criterion ${id}`);
  if (criterionKind(c) === "auto") {
    die(1, `${id} is an auto criterion: only a passing check proves it (plan.mjs verify-criteria ${number} --run)`);
  }
  c.evidence = { method: "manual", passed: true, ts: new Date().toISOString(), by: by.trim() };
  if (typeof args.note === "string" && args.note.trim() !== "") c.evidence.note = args.note.trim();
  applyEvidenceVerification(plan);
  writeOrCheck(args, planFile, plan, original);
  printJson({ issue: number, id, verified: c.verified, by: c.evidence.by, ts: c.evidence.ts });
}

/**
 * abandon <issue> <SC> --reason "..." --by <who> [--clear]: the honest way out
 * of a criterion that cannot be met in this issue (from the unlazy skill's
 * ABANDON). Only the user decides it; never use it to get past a failing
 * check. The criterion stays unverified, SHIP no longer blocks on it, and
 * ship-check lists it under "handoffs" for the ship report and the close
 * comment. A criterion already proven by evidence cannot be abandoned.
 * --clear removes the mark.
 */
function cmdAbandon(args) {
  const number = requireIssueNumber(args._[1]);
  const id = args._[2];
  if (typeof id !== "string" || !/^SC\d+$/.test(id)) die(1, `abandon requires a criterion id like SC2 (got '${id ?? ""}')`);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);
  const c = (plan.successCriteria ?? []).find((x) => x.id === id);
  if (!c) die(1, `plan issue-${number} has no success criterion ${id}`);
  if (args.clear === true) {
    delete c.abandoned;
  } else {
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    const by = typeof args.by === "string" ? args.by.trim() : "";
    if (!reason) die(1, 'abandon requires --reason "why it cannot be met in this issue"');
    if (!by) die(1, "abandon requires --by <who decided it> (the user, never the agent on its own)");
    if (evidenceProves(c)) die(1, `${id} is already proven by evidence: there is nothing to abandon`);
    c.abandoned = { reason, by, at: new Date().toISOString() };
  }
  applyEvidenceVerification(plan);
  writeOrCheck(args, planFile, plan, original);
  printJson({ issue: number, id, abandoned: c.abandoned ?? null, verified: c.verified === true });
}

/**
 * unlock <issue> --file <path> --reason "...": the escape hatch for a locked
 * test file that is itself wrong. Only the user should ask for it; the unlock
 * is recorded in `unlocks` on the plan.
 */
function cmdUnlock(args) {
  const number = requireIssueNumber(args._[1]);
  const file = args.file;
  const reason = args.reason;
  if (typeof file !== "string" || file.trim() === "") die(1, "unlock requires --file <path>");
  if (typeof reason !== "string" || reason.trim() === "") die(1, "unlock requires --reason \"...\"");
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const { planFile, plan, original } = loadPlan(tikiPath, number);
  const target = normalizeRel(file);
  const locked = (plan.lockedFiles ?? []).map(normalizeRel);
  if (!locked.includes(target)) die(1, `${target} is not locked for issue ${number} (locked: ${locked.join(", ") || "none"})`);
  plan.lockedFiles = locked.filter((f) => f !== target);
  plan.unlocks = [...(plan.unlocks ?? []), { file: target, reason: reason.trim(), at: new Date().toISOString() }];
  writeOrCheck(args, planFile, plan, original);
  printJson({ issue: number, unlocked: target, lockedFiles: plan.lockedFiles });
}

/**
 * ship-check <issue>: the SHIP gate as a read-only report (ship-finalize runs
 * the same rule). Exit 1 unless every auto criterion has passing evidence
 * newer than its red evidence (and, under tdd "required", red evidence).
 */
function cmdShipCheck(args) {
  const number = requireIssueNumber(args._[1]);
  const tikiPath = resolveTikiPath(args["tiki-path"]);
  const plan = readPlanAnywhere(tikiPath, number);
  if (!plan) die(1, `no plan for issue ${number} in ${path.join(tikiPath, "plans")} or its archive/`);
  const { tdd } = readVerificationConfig(tikiPath);
  const { problems, warnings, handoffs } = shipGateProblems(plan, { tdd });
  printJson({ issue: number, tdd, ok: problems.length === 0, problems, warnings, handoffs });
  if (problems.length > 0) {
    process.stderr.write(`plan.mjs: SHIP gate refused issue ${number}:\n  ${problems.join("\n  ")}\n`);
    process.exit(1);
  }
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
    case "audit-check":
      return cmdAuditCheck(args);
    case "red-check":
      return cmdRedCheck(args);
    case "verify-manual":
      return cmdVerifyManual(args);
    case "abandon":
      return cmdAbandon(args);
    case "unlock":
      return cmdUnlock(args);
    case "ship-check":
      return cmdShipCheck(args);
    case "validate":
      return cmdValidate(args);
    default:
      die(
        1,
        `unknown subcommand '${sub ?? ""}' (expected: write | archive | phase | verify-criteria | audited | audit-check | red-check | verify-manual | unlock | ship-check | validate)`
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
