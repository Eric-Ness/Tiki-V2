/**
 * The all-fields state fixture (#311).
 *
 * packages/shared/fixtures/state-all-fields.json sets every property that
 * state.schema.json declares. The desktop round-trip test in commands.rs
 * (`every_field_survives_a_desktop_pause`) writes it through the desktop's
 * Pause path and asserts nothing is lost. This file keeps the fixture honest:
 * it must be schema-valid, and it must cover every schema property, so a field
 * added to the schema later is either added to the fixture (and so to the
 * round-trip check) or this test fails.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { loadSchema, repoRoot } from './_schema-enums.js';

const schema = loadSchema('state') as Record<string, unknown>;
const fixture = JSON.parse(
  readFileSync(resolve(repoRoot, 'packages/shared/fixtures/state-all-fields.json'), 'utf-8')
) as Record<string, unknown>;

type Node = Record<string, unknown>;

function deref(node: Node): Node {
  const ref = node.$ref;
  if (typeof ref !== 'string') return node;
  let cur: unknown = schema;
  for (const seg of ref.replace(/^#\//, '').split('/')) cur = (cur as Node)[seg];
  return { ...(cur as Node), ...Object.fromEntries(Object.entries(node).filter(([k]) => k !== '$ref')) };
}

/** Every property path the schema declares, e.g. `activeWork.issue.phase.healAttempts[].nextStep`. */
function schemaPaths(node: Node, prefix: string, out: Set<string>, seen: string[] = []): void {
  const n = deref(node);
  if (typeof node.$ref === 'string') {
    if (seen.includes(node.$ref)) return;
    seen = [...seen, node.$ref];
  }
  if (n.properties) {
    for (const [k, v] of Object.entries(n.properties as Node)) {
      const p = prefix ? `${prefix}.${k}` : k;
      out.add(p);
      schemaPaths(v as Node, p, out, seen);
    }
  }
  if (n.patternProperties) {
    for (const [pattern, v] of Object.entries(n.patternProperties as Node)) {
      const kind = pattern.startsWith('^issue') ? 'issue' : 'release';
      schemaPaths(v as Node, `${prefix}.${kind}`, out, seen);
    }
  }
  if (n.items) schemaPaths(n.items as Node, `${prefix}[]`, out, seen);
}

/** Every property path present in a JSON value, with activeWork keys collapsed to their kind. */
function valuePaths(v: unknown, prefix: string, out: Set<string>): void {
  if (Array.isArray(v)) {
    for (const item of v) valuePaths(item, `${prefix}[]`, out);
    return;
  }
  if (!v || typeof v !== 'object') return;
  for (const [k, child] of Object.entries(v as Node)) {
    const key = prefix === 'activeWork' ? k.split(':')[0] : k;
    const p = prefix ? `${prefix}.${key}` : key;
    if (prefix !== 'activeWork') out.add(p);
    valuePaths(child, p, out);
  }
}

describe('state-all-fields fixture', () => {
  it('validates against state.schema.json', () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const ok = validate(fixture);
    expect(validate.errors ?? [], JSON.stringify(validate.errors, null, 2)).toEqual([]);
    expect(ok).toBe(true);
  });

  it('sets every property the schema declares', () => {
    const declared = new Set<string>();
    schemaPaths(schema, '', declared);
    const present = new Set<string>();
    valuePaths(fixture, '', present);
    const missing = [...declared].filter((p) => !present.has(p)).sort();
    expect(missing, 'add these to state-all-fields.json').toEqual([]);
    // Sanity: the walk found the fields #311 is about.
    for (const p of [
      'activeWork.issue.error.message',
      'activeWork.issue.phase.healAttempts[].nextStep',
      'activeWork.release.phase.status',
      'activeWork.release.parallelExecution.startedAt',
      'activeWork.release.release.currentIssues',
      'activeWork.release.release.completedBranches',
      'activeWork.release.error.issue',
      'history.removed[].removedAt',
    ]) {
      expect(declared.has(p), p).toBe(true);
    }
  });
});
