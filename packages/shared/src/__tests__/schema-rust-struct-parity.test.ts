/**
 * Schema-vs-Rust STRUCT FIELD parity (#311).
 *
 * schema-rust-parity.test.ts only compares enum values. The structs in
 * apps/desktop/src-tauri/src/state.rs dropped whole fields the framework
 * writes (error, release phase/parallelExecution, release.currentIssues /
 * completedBranches, phase.healAttempts), and every desktop write stripped
 * them. This test compares each struct's serialized field names with the
 * properties of the schema object it mirrors, and checks that every object
 * in state.schema.json that declares properties has a struct mapped to it.
 *
 * Rules for the Rust parser:
 *  - fields are `pub name: Type,` lines inside `pub struct Name { ... }`;
 *  - every mapped struct uses `#[serde(rename_all = "camelCase")]`, so
 *    snake_case field names become camelCase;
 *  - the `#[serde(flatten)] extra` catch-all is not a schema property.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSchema, at, compareSets, repoRoot } from './_schema-enums.js';

const stateRs = readFileSync(resolve(repoRoot, 'apps/desktop/src-tauri/src/state.rs'), 'utf-8').replace(
  /\r\n/g,
  '\n'
);
const schema = loadSchema('state') as Record<string, unknown>;

function structBody(src: string, name: string): { body: string; attrs: string } {
  const re = new RegExp(`((?:#\\[[^\\n]*\\]\\n)*)pub struct ${name}\\s*\\{`);
  const m = re.exec(src);
  if (!m) throw new Error(`pub struct ${name} not found in state.rs`);
  const open = src.indexOf('{', m.index + m[1].length);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return { body: src.slice(open + 1, i), attrs: m[1] };
  }
  throw new Error(`unbalanced braces in pub struct ${name}`);
}

const camel = (snake: string) => snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Serialized field names of a struct, minus the flatten catch-all. */
function rustFields(name: string): string[] {
  const { body, attrs } = structBody(stateRs, name);
  if (!attrs.includes('rename_all = "camelCase"')) {
    throw new Error(`${name} must use #[serde(rename_all = "camelCase")] for this parser`);
  }
  const out: string[] = [];
  let flattenNext = false;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#[serde(flatten')) {
      flattenNext = true;
      continue;
    }
    const m = /^pub\s+([a-z_][a-z0-9_]*)\s*:/.exec(line);
    if (!m) continue;
    if (!flattenNext) out.push(camel(m[1]));
    flattenNext = false;
  }
  return out;
}

/** Follow a local $ref (one hop is all state.schema.json needs). */
function deref(node: unknown): Record<string, unknown> {
  const n = node as Record<string, unknown>;
  if (typeof n?.$ref === 'string') {
    return at(schema, (n.$ref as string).replace(/^#\//, '').replace(/\//g, '.')) as Record<string, unknown>;
  }
  return n;
}

function schemaProps(path: string, omit: string[] = []): string[] {
  const node = deref(path === '' ? schema : at(schema, path));
  const props = node?.properties as Record<string, unknown> | undefined;
  if (!props) throw new Error(`schema path ${path || '<root>'} has no properties`);
  return Object.keys(props).filter((k) => !omit.includes(k));
}

/** Rust struct → schema object it mirrors. `type` is the WorkContext enum tag. */
const MAPPING: Array<{ struct: string; path: string; omit?: string[] }> = [
  { struct: 'TikiState', path: '' },
  { struct: 'History', path: 'properties.history' },
  { struct: 'IssueContext', path: '$defs.issueWork', omit: ['type'] },
  { struct: 'IssueRef', path: '$defs.issueWork.properties.issue' },
  { struct: 'IssueError', path: '$defs.issueWork.properties.error' },
  { struct: 'ReleaseContext', path: '$defs.releaseWork', omit: ['type'] },
  { struct: 'ReleaseRef', path: '$defs.releaseWork.properties.release' },
  { struct: 'ReleaseError', path: '$defs.releaseWork.properties.error' },
  { struct: 'PhaseProgress', path: '$defs.phaseProgress' },
  { struct: 'HealAttempt', path: '$defs.healAttempt' },
  { struct: 'ParallelExecution', path: '$defs.parallelExecution' },
  { struct: 'PipelineStepRecord', path: '$defs.pipelineStepRecord' },
  { struct: 'CompletedIssue', path: '$defs.completedIssueRecord' },
  { struct: 'CompletedReleaseRecord', path: '$defs.completedReleaseRecord' },
  { struct: 'RemovedRecord', path: '$defs.removedRecord' },
  { struct: 'GitHubLabelInfo', path: '$defs.gitHubLabelInfo' },
];

describe('state.rs struct fields match state.schema.json properties', () => {
  it.each(MAPPING.map((m) => [m.struct, m] as const))('%s', (_name, m) => {
    const rust = rustFields(m.struct);
    const sch = schemaProps(m.path, m.omit);
    const cmp = compareSets(rust, sch);
    expect(
      [...rust].sort(),
      `${m.struct} drifted from ${m.path || '<root>'}.\n` +
        `  only in Rust:   ${JSON.stringify(cmp.onlyInA)}\n` +
        `  only in schema: ${JSON.stringify(cmp.onlyInB)}`
    ).toEqual([...sch].sort());
  });

  it('every schema object with properties is mapped to a struct', () => {
    // Walk the schema for object nodes that declare properties (not via $ref).
    const found: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== 'object') return;
      const n = node as Record<string, unknown>;
      if (n.properties && typeof n.properties === 'object') found.push(path);
      for (const [k, v] of Object.entries(n)) {
        if (k === 'enum' || k === 'required') continue;
        walk(v, path ? `${path}.${k}` : k);
      }
    };
    walk(schema, '');
    const mapped = new Set(MAPPING.map((m) => m.path));
    expect(found.filter((p) => !mapped.has(p))).toEqual([]);
  });

  it('flatten catch-all keeps unknown fields on the structs a desktop write passes through', () => {
    for (const s of ['TikiState', 'History', 'IssueContext', 'IssueRef', 'ReleaseContext', 'ReleaseRef', 'PhaseProgress']) {
      expect(structBody(stateRs, s).body, `${s} needs #[serde(flatten)] extra`).toMatch(
        /#\[serde\(flatten\)\]\s*\n\s*pub extra: Extra/
      );
    }
  });

  it('parser catches drift (a bogus field on a copy is reported)', () => {
    const rust = [...rustFields('ReleaseRef'), 'bogusField'];
    const cmp = compareSets(rust, schemaProps('$defs.releaseWork.properties.release'));
    expect(cmp.equal).toBe(false);
    expect(cmp.onlyInA).toEqual(['bogusField']);
  });
});
