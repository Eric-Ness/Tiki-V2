/// <reference types="node" />
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * One-derivation guard (#310, after #222).
 *
 * Every surface must show a work item's status through deriveDisplayStatus
 * (via utils/workDisplay.ts). The sidebar and the issue list once read raw
 * `work.status` / `work.phase` directly and drifted from the board. This test
 * fails if any component, or App.tsx, reads a work object's `.status`, or the
 * `phase.current` / `phase.total` pointer, outside utils/.
 *
 * ALLOWED lists the non-display reads, each with its reason. Adding to it
 * needs a reason a reviewer can check.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__ -> utils -> src
const srcDir = path.resolve(here, '..', '..');

const ALLOWED: Record<string, string> = {
  // Board membership helper (#219/#304): decides which numbers count as in
  // flight. Its output is pinned to the selector by
  // sidebarKanbanAgreement.test.ts, and it renders nothing itself.
  'components/kanban/completedColumn.ts': 'board membership, pinned by the agreement test',
};

/** `work.status`, `workItem?.status`, `activeWork[k].status`, `status: work.status`, ... */
const RAW_STATUS_RE = /\b\w*[wW]ork\w*\??\.status\b|activeWork\[[^\]]+\]\??\.status/;
/** The live phase pointer, which the plan file outranks for display (#246). */
const RAW_PHASE_RE = /\.phase\??\.(current|total)\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__') continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Strip comments so prose that mentions `work.status` does not trip the guard. */
function codeLines(source: string): { line: string; n: number }[] {
  const out: { line: string; n: number }[] = [];
  let inBlock = false;
  source.split('\n').forEach((raw, i) => {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) return;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, '');
    const start = line.indexOf('/*');
    if (start !== -1) {
      inBlock = true;
      line = line.slice(0, start);
    }
    const slash = line.search(/(^|[^:])\/\//);
    if (slash !== -1) line = line.slice(0, slash + 1);
    out.push({ line, n: i + 1 });
  });
  return out;
}

export function findRawStatusReads(source: string): number[] {
  return codeLines(source)
    .filter(({ line }) => RAW_STATUS_RE.test(line) || RAW_PHASE_RE.test(line))
    .map(({ n }) => n);
}

const files = [...walk(path.join(srcDir, 'components')), path.join(srcDir, 'App.tsx')];

describe('one derivation everywhere (#310)', () => {
  it('the detector catches the patterns the sidebar used to have', () => {
    expect(findRawStatusReads('<span className={`x ${work.status}`}>{work.status}</span>')).toEqual([1]);
    expect(findRawStatusReads("const s = activeWork[key]?.status;")).toEqual([1]);
    expect(findRawStatusReads('if (workItem?.status === "failed") {}')).toEqual([1]);
    expect(findRawStatusReads('Phase {work.phase.current}/{phase?.total}')).toEqual([1]);
    expect(findRawStatusReads('// work.status in a comment\nconst ok = view.statusText;')).toEqual([]);
    expect(findRawStatusReads('const p = planPhase.status;')).toEqual([]);
  });

  it('no component outside utils/ reads work.status (or the phase pointer) for display', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(srcDir, file).split(path.sep).join('/');
      if (ALLOWED[rel]) continue;
      for (const n of findRawStatusReads(readFileSync(file, 'utf-8'))) {
        violations.push(`${rel}:${n}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('every allowlisted file still exists and still needs its exemption', () => {
    for (const rel of Object.keys(ALLOWED)) {
      const source = readFileSync(path.join(srcDir, rel), 'utf-8');
      expect(findRawStatusReads(source).length, `${rel} no longer needs ALLOWED`).toBeGreaterThan(0);
    }
  });

  it('the sidebar, issue list, board and detail all derive through utils/workDisplay', () => {
    for (const rel of [
      'components/sidebar/StateSection.tsx',
      'components/sidebar/IssuesSection.tsx',
      'components/kanban/KanbanBoard.tsx',
      'components/detail/IssueDetail.tsx',
    ]) {
      const source = readFileSync(path.join(srcDir, rel), 'utf-8');
      expect(source, rel).toMatch(/from ["']\.\.\/\.\.\/utils\/workDisplay["']/);
    }
  });
});

describe('IssueDetail reloads the plan on the plan nonce (#310)', () => {
  const source = readFileSync(path.join(srcDir, 'components/detail/IssueDetail.tsx'), 'utf-8');

  it('selects the per-issue plan nonce from the store', () => {
    expect(source).toMatch(/useTikiStateStore\(\(state\) => state\.planNonces\[issue\.number\] \?\? 0\)/);
  });

  it('the get_plan effect is keyed on planNonce, not on the work object', () => {
    const call = source.indexOf('invoke<TikiPlan | null>("get_plan"');
    expect(call).toBeGreaterThan(-1);
    const deps = /\}, \[([^\]]*)\]\);/.exec(source.slice(call));
    expect(deps).not.toBeNull();
    const list = deps![1].split(',').map((d) => d.trim());
    expect(list).toContain('planNonce');
    expect(list).toContain('issue.number');
    expect(list).not.toContain('work');
  });
});
