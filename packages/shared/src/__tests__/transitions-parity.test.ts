/**
 * Three-way parity test for the state-machine transition table.
 *
 * The canonical table lives at `packages/shared/src/types/transitions.ts`
 * (`VALID_TRANSITIONS`). It has two mirrors:
 *
 *   - `apps/desktop/src-tauri/src/state_transition.rs` — the Rust IPC the
 *     desktop app uses for typed state mutations.
 *   - `packages/framework/scripts/state.mjs` — the bash-callable Node CLI
 *     shim that framework commands invoke.
 *
 * Both mirrors carry an inline comment that says "this table must be kept
 * in sync with the canonical TS table." This test enforces that sync
 * mechanically by parsing each mirror's source and comparing it pair-for-pair
 * to the canonical table.
 *
 * If this test fails, the mirrors have drifted from `transitions.ts` (or vice
 * versa) — fix whichever side is wrong, do NOT relax this test.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PipelineStep, WorkStatus } from '../types/state.js';
import { VALID_TRANSITIONS, REOPEN_FROM, STEP_STATUSES } from '../types/transitions.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');

const ALL_STATUSES: WorkStatus[] = [
  'pending',
  'reviewing',
  'planning',
  'executing',
  'paused',
  'shipping',
  'completed',
  'failed',
];

/**
 * Parse the LEGAL = { ... } object out of `state.mjs` and return it as a
 * status → Set<status> map.
 */
function parseJsShim(): Record<WorkStatus, Set<WorkStatus>> {
  const file = resolve(repoRoot, 'packages/framework/scripts/state.mjs');
  const src = readFileSync(file, 'utf-8');
  const blockMatch = src.match(/const LEGAL = \{([\s\S]*?)\n\};/);
  if (!blockMatch) {
    throw new Error('could not locate "const LEGAL = { ... };" block in state.mjs');
  }
  const body = blockMatch[1];

  const table: Record<WorkStatus, Set<WorkStatus>> = emptyTable();
  // Each line has the form: `  <status>: new Set([..items..]),`  or  `  completed: new Set(), // terminal`
  const lineRe = /(\w+):\s*new Set\((?:\[([^\]]*)\])?\)/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(body)) !== null) {
    const from = m[1] as WorkStatus;
    if (!ALL_STATUSES.includes(from)) {
      throw new Error(`state.mjs LEGAL has unknown from-status: '${from}'`);
    }
    const itemsRaw = m[2] ?? '';
    const items = itemsRaw
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean) as WorkStatus[];
    for (const to of items) {
      if (!ALL_STATUSES.includes(to)) {
        throw new Error(`state.mjs LEGAL[${from}] has unknown to-status: '${to}'`);
      }
      table[from].add(to);
    }
  }
  return table;
}

/**
 * Parse the `is_legal_transition` match arms out of `state_transition.rs`
 * and return them as a status → Set<status> map.
 *
 * Only arms whose right-hand side is literally `true` are collected; the
 * `(Completed, _) => false` and final `_ => false` arms are intentionally
 * skipped.
 */
function parseRustImpl(): Record<WorkStatus, Set<WorkStatus>> {
  const file = resolve(repoRoot, 'apps/desktop/src-tauri/src/state_transition.rs');
  const src = readFileSync(file, 'utf-8');

  // Slice from `match (from, to) {` to the closing `}` of the function.
  const idx = src.indexOf('match (from, to) {');
  if (idx < 0) {
    throw new Error('could not locate "match (from, to) {" in state_transition.rs');
  }
  // Stop at the end of is_legal_transition so later functions (requires_reopen,
  // step_allows_status) and the test module are not parsed as table arms.
  const rest = src.slice(idx);
  const fnEnd = rest.search(/\r?\n\}\r?\n/);
  const body = fnEnd >= 0 ? rest.slice(0, fnEnd) : rest;

  const table: Record<WorkStatus, Set<WorkStatus>> = emptyTable();
  // Each true-arm: `( From , To ) | ( From , To ) | ... => true,`
  // Patterns can span multiple lines; we accept whitespace and pipe between pairs.
  const armRe = /((?:\(\s*\w+\s*,\s*\w+\s*\)\s*\|?\s*)+)=>\s*true/g;
  let m: RegExpExecArray | null;
  while ((m = armRe.exec(body)) !== null) {
    const pattern = m[1];
    const pairRe = /\(\s*(\w+)\s*,\s*(\w+)\s*\)/g;
    let p: RegExpExecArray | null;
    while ((p = pairRe.exec(pattern)) !== null) {
      const from = p[1].toLowerCase() as WorkStatus;
      const to = p[2].toLowerCase() as WorkStatus;
      // Skip wildcard patterns or unknown variants.
      if (!ALL_STATUSES.includes(from) || !ALL_STATUSES.includes(to)) {
        throw new Error(
          `state_transition.rs match arm has unknown variant pair: (${p[1]}, ${p[2]})`
        );
      }
      table[from].add(to);
    }
  }
  return table;
}

function emptyTable(): Record<WorkStatus, Set<WorkStatus>> {
  return {
    pending: new Set(),
    reviewing: new Set(),
    planning: new Set(),
    executing: new Set(),
    shipping: new Set(),
    paused: new Set(),
    failed: new Set(),
    completed: new Set(),
  };
}

function sortedArray(s: Set<WorkStatus>): WorkStatus[] {
  return [...s].sort() as WorkStatus[];
}

describe('three-way transition table parity', () => {
  const js = parseJsShim();
  const rust = parseRustImpl();

  describe.each(ALL_STATUSES.map((s) => [s] as const))('from %s', (from) => {
    const expected = sortedArray(VALID_TRANSITIONS[from] as Set<WorkStatus>);

    it('JS shim (state.mjs) matches canonical table', () => {
      expect(sortedArray(js[from])).toEqual(expected);
    });

    it('Rust impl (state_transition.rs) matches canonical table', () => {
      expect(sortedArray(rust[from])).toEqual(expected);
    });
  });

  it('parser sanity — JS shim has at least one entry for every status', () => {
    for (const from of ALL_STATUSES) {
      expect(js[from].size, `js[${from}].size`).toBeGreaterThan(0);
    }
  });

  it('parser sanity — Rust impl has at least one entry for every status', () => {
    for (const from of ALL_STATUSES) {
      expect(rust[from].size, `rust[${from}].size`).toBeGreaterThan(0);
    }
  });

  // #305: the new edges must be present in all three implementations.
  const NEW_EDGES_305: Array<[WorkStatus, WorkStatus]> = [
    ['shipping', 'paused'],
    ['failed', 'shipping'],
    ['failed', 'completed'],
    ['executing', 'planning'],
    ['executing', 'reviewing'],
    ['executing', 'pending'], // desktop Reset (user decision)
    ['planning', 'reviewing'],
    ['completed', 'pending'],
  ];
  it('shipping -> pending stays refused in all three implementations', () => {
    expect(VALID_TRANSITIONS.shipping.has('pending')).toBe(false);
    expect(js.shipping.has('pending')).toBe(false);
    expect(rust.shipping.has('pending')).toBe(false);
  });
  it.each(NEW_EDGES_305)('#305 edge %s -> %s exists in TS, JS shim and Rust', (from, to) => {
    expect(VALID_TRANSITIONS[from].has(to)).toBe(true);
    expect(js[from].has(to)).toBe(true);
    expect(rust[from].has(to)).toBe(true);
  });
});

/**
 * #305 reopen gate: the set of statuses whose outgoing edges need an explicit
 * reopen flag must match in all three implementations.
 */
describe('reopen gate parity (#305)', () => {
  it('state.mjs REOPEN_FROM matches transitions.ts', () => {
    const src = readFileSync(resolve(repoRoot, 'packages/framework/scripts/state.mjs'), 'utf-8');
    const m = src.match(/const REOPEN_FROM = new Set\(\[([^\]]*)\]\)/);
    expect(m, 'REOPEN_FROM block in state.mjs').toBeTruthy();
    const items = m![1].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    expect(items.sort()).toEqual([...REOPEN_FROM].sort());
  });

  it('state_transition.rs requires_reopen gates exactly REOPEN_FROM', () => {
    const src = readFileSync(resolve(repoRoot, 'apps/desktop/src-tauri/src/state_transition.rs'), 'utf-8');
    const body = src.slice(src.indexOf('pub fn requires_reopen'));
    const m = body.match(/matches!\(from,\s*([^)]*)\)/);
    expect(m, 'requires_reopen matches!(from, ...)').toBeTruthy();
    const variants = m![1]
      .split('|')
      .map((v) => v.trim().replace(/^WorkStatus::/, '').toLowerCase())
      .filter(Boolean);
    expect(variants.sort()).toEqual([...REOPEN_FROM].sort());
  });
});

/**
 * #305 step/status validation parity: STEP_STATUSES (transitions.ts) vs the
 * STEP_STATUSES block in state.mjs vs `step_allows_status` in Rust.
 */
const ALL_STEPS: PipelineStep[] = ['GET', 'REVIEW', 'PLAN', 'AUDIT', 'EXECUTE', 'SHIP'];

function parseJsStepStatuses(): Record<string, Set<string>> {
  const src = readFileSync(resolve(repoRoot, 'packages/framework/scripts/state.mjs'), 'utf-8');
  const block = src.match(/const STEP_STATUSES = \{([\s\S]*?)\n\};/);
  if (!block) throw new Error('could not locate "const STEP_STATUSES = { ... };" in state.mjs');
  const out: Record<string, Set<string>> = {};
  const re = /(\w+):\s*new Set\(\[([^\]]*)\]\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block[1])) !== null) {
    out[m[1]] = new Set(
      m[2].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean),
    );
  }
  return out;
}

function parseRustStepStatuses(): Record<string, Set<string>> {
  const src = readFileSync(resolve(repoRoot, 'apps/desktop/src-tauri/src/state_transition.rs'), 'utf-8');
  const start = src.indexOf('pub fn step_allows_status');
  if (start < 0) throw new Error('could not locate step_allows_status in state_transition.rs');
  const rest = src.slice(start);
  const fnEnd = rest.search(/\r?\n\}\r?\n/);
  const fnBody = fnEnd >= 0 ? rest.slice(0, fnEnd) : rest;
  const out: Record<string, Set<string>> = {};
  for (const step of ALL_STEPS) out[step] = new Set();
  const armRe = /((?:\(\s*[\w:]+\s*,\s*\w+\s*\)\s*\|?\s*)+)=>\s*true/g;
  let m: RegExpExecArray | null;
  while ((m = armRe.exec(fnBody)) !== null) {
    const pairRe = /\(\s*([\w:]+)\s*,\s*(\w+)\s*\)/g;
    let p: RegExpExecArray | null;
    while ((p = pairRe.exec(m[1])) !== null) {
      const status = p[2].toLowerCase();
      const stepRaw = p[1].replace(/^S::/, '');
      const steps = stepRaw === '_' ? ALL_STEPS : [stepRaw.toUpperCase() as PipelineStep];
      for (const st of steps) {
        if (!out[st]) throw new Error(`step_allows_status has unknown step '${p[1]}'`);
        out[st].add(status);
      }
    }
  }
  return out;
}

describe('step/status validation parity (#305)', () => {
  const js = parseJsStepStatuses();
  const rust = parseRustStepStatuses();
  it.each(ALL_STEPS.map((s) => [s] as const))('%s: JS shim and Rust match transitions.ts', (step) => {
    const expected = [...STEP_STATUSES[step]].sort();
    expect([...(js[step] ?? [])].sort()).toEqual(expected);
    expect([...(rust[step] ?? [])].sort()).toEqual(expected);
  });
});
