import { describe, it, expect } from 'vitest';
import type { PhaseStatus } from '../types/state.js';
import type {
  TikiPlan,
  Phase,
  SuccessCriterion,
  CriterionId,
  CriterionEvidence,
} from '../types/plan.js';
import {
  deriveCriteriaVerification,
  criteriaProgress,
  criterionKind,
  evidenceProves,
} from '../types/plan.js';

function mkPhase(number: number, status: PhaseStatus): Phase {
  return {
    number,
    title: `Phase ${number}`,
    status,
    content: '',
  };
}

function mkCriterion(num: number, description = `criterion ${num}`): SuccessCriterion {
  return {
    id: `SC${num}` as CriterionId,
    description,
  };
}

function mkPlan(overrides: Partial<TikiPlan> = {}): TikiPlan {
  return {
    schemaVersion: 1,
    issue: { number: 1, title: 'X' },
    createdAt: '2026-05-20T00:00:00Z',
    successCriteria: [],
    phases: [],
    coverageMatrix: {},
    ...overrides,
  };
}

const CHECK = { command: 'pnpm vitest run widget', expect: 'passed' };
const checkEv = (passed: boolean, ts: string, command = CHECK.command): CriterionEvidence => ({
  method: 'check',
  passed,
  ts,
  command,
});
const manualEv = (ts: string): CriterionEvidence => ({ method: 'manual', passed: true, ts, by: 'user' });

describe('criterionKind', () => {
  it('maps a missing kind to legacy', () => {
    expect(criterionKind(mkCriterion(1))).toBe('legacy');
    expect(criterionKind({ ...mkCriterion(1), kind: 'auto' })).toBe('auto');
    expect(criterionKind({ ...mkCriterion(1), kind: 'manual' })).toBe('manual');
  });
});

describe('evidenceProves (#314)', () => {
  const auto = (extra: Partial<SuccessCriterion>): SuccessCriterion => ({
    ...mkCriterion(1),
    kind: 'auto',
    check: CHECK,
    ...extra,
  });

  it('auto: passing check evidence for the current command proves it', () => {
    expect(evidenceProves(auto({ evidence: checkEv(true, '2026-12-02T00:00:00Z') }))).toBe(true);
  });

  it('auto: failing evidence, a manual mark or evidence for another command does not', () => {
    expect(evidenceProves(auto({ evidence: checkEv(false, '2026-12-02T00:00:00Z') }))).toBe(false);
    expect(evidenceProves(auto({ evidence: manualEv('2026-12-02T00:00:00Z') }))).toBe(false);
    expect(evidenceProves(auto({ evidence: checkEv(true, '2026-12-02T00:00:00Z', 'true') }))).toBe(false);
    expect(evidenceProves(auto({}))).toBe(false);
  });

  it('auto: evidence must be newer than the red evidence', () => {
    const red = checkEv(false, '2026-12-02T00:00:00Z');
    expect(evidenceProves(auto({ redEvidence: red, evidence: checkEv(true, '2026-12-03T00:00:00Z') }))).toBe(true);
    expect(evidenceProves(auto({ redEvidence: red, evidence: checkEv(true, '2026-12-02T00:00:00Z') }))).toBe(false);
    expect(evidenceProves(auto({ redEvidence: red, evidence: checkEv(true, '2026-12-01T00:00:00Z') }))).toBe(false);
  });

  it('manual and legacy: only a manual mark proves them', () => {
    for (const kind of ['manual', undefined] as const) {
      const c: SuccessCriterion = { ...mkCriterion(1), ...(kind ? { kind } : {}) };
      expect(evidenceProves({ ...c, evidence: manualEv('2026-12-02T00:00:00Z') })).toBe(true);
      expect(evidenceProves({ ...c, evidence: checkEv(true, '2026-12-02T00:00:00Z') })).toBe(false);
      expect(evidenceProves(c)).toBe(false);
    }
  });
});

describe('deriveCriteriaVerification (evidence only, #314)', () => {
  it('does NOT verify a criterion because all its covering phases completed', () => {
    const plan = mkPlan({
      successCriteria: [mkCriterion(1), { ...mkCriterion(2), kind: 'auto', check: CHECK }],
      phases: [mkPhase(1, 'completed'), mkPhase(2, 'completed')],
      coverageMatrix: { SC1: [1, 2], SC2: [1] },
    });
    const derived = deriveCriteriaVerification(plan);
    expect(derived.map((c) => c.verified)).toEqual([false, false]);
    expect(derived.every((c) => c.verifiedAt === undefined)).toBe(true);
  });

  it('clears a stored verified:true that no evidence backs', () => {
    const plan = mkPlan({
      successCriteria: [{ ...mkCriterion(1), verified: true, verifiedAt: '2020-01-01T00:00:00.000Z' }],
      phases: [mkPhase(1, 'completed')],
      coverageMatrix: { SC1: [1] },
    });
    const derived = deriveCriteriaVerification(plan);
    expect(derived[0].verified).toBe(false);
    expect(derived[0].verifiedAt).toBeUndefined();
  });

  it('verifies from evidence regardless of phase state; verifiedAt is the evidence time', () => {
    const plan = mkPlan({
      successCriteria: [
        { ...mkCriterion(1), kind: 'auto', check: CHECK, evidence: checkEv(true, '2026-12-02T00:00:00.000Z') },
        { ...mkCriterion(2), kind: 'manual', evidence: manualEv('2026-12-03T00:00:00.000Z') },
        { ...mkCriterion(3), kind: 'auto', check: CHECK, evidence: checkEv(false, '2026-12-02T00:00:00.000Z') },
      ],
      phases: [mkPhase(1, 'pending')],
      coverageMatrix: { SC1: [1], SC2: [1], SC3: [1] },
    });
    const derived = deriveCriteriaVerification(plan);
    expect(derived.map((c) => c.verified)).toEqual([true, true, false]);
    expect(derived[0].verifiedAt).toBe('2026-12-02T00:00:00.000Z');
    expect(derived[1].verifiedAt).toBe('2026-12-03T00:00:00.000Z');
    expect(derived[2].verifiedAt).toBeUndefined();
  });

  it('returns an empty array for an empty plan (no criteria)', () => {
    expect(deriveCriteriaVerification(mkPlan())).toEqual([]);
  });

  it('treats missing successCriteria as empty', () => {
    const plan: TikiPlan = {
      schemaVersion: 1,
      issue: { number: 1, title: 'X' },
      createdAt: '2026-05-20T00:00:00Z',
      phases: [mkPhase(1, 'completed')],
    };
    expect(deriveCriteriaVerification(plan)).toEqual([]);
  });

  it('does not mutate the input plan', () => {
    const criterion: SuccessCriterion = { ...mkCriterion(1), evidence: manualEv('2026-12-02T00:00:00Z') };
    const plan = mkPlan({ successCriteria: [criterion], phases: [mkPhase(1, 'completed')], coverageMatrix: { SC1: [1] } });
    deriveCriteriaVerification(plan);
    expect(criterion.verified).toBeUndefined();
    expect(plan.successCriteria?.[0].verified).toBeUndefined();
  });
});

describe('criteriaProgress', () => {
  it('counts criteria verified by evidence', () => {
    const plan = mkPlan({
      successCriteria: [
        { ...mkCriterion(1), evidence: manualEv('2026-12-02T00:00:00Z') },
        { ...mkCriterion(2), kind: 'auto', check: CHECK, evidence: checkEv(true, '2026-12-02T00:00:00Z') },
        mkCriterion(3),
      ],
      phases: [mkPhase(1, 'completed'), mkPhase(2, 'completed'), mkPhase(3, 'completed')],
      coverageMatrix: { SC1: [1], SC2: [2], SC3: [3] },
    });
    expect(criteriaProgress(plan)).toEqual({ verified: 2, total: 3 });
  });

  it('reports 0 of 0 for an empty plan', () => {
    expect(criteriaProgress(mkPlan())).toEqual({ verified: 0, total: 0 });
  });
});
