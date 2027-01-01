import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as shared from '../index.js';
import {
  assertValidPlan, assertValidState, compileConfigValidator, compilePlanValidator, compileStateValidator,
  formatValidationErrors, validateConfig, validatePlan, validateState,
} from '../validation/index.js';

const schema = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../schemas/${name}.schema.json`, import.meta.url), 'utf-8'));
const plan = () => {
  const p = shared.createEmptyPlan(7, 'Title');
  p.successCriteria = [shared.createCriterion(1, 'Works', 'functional')];
  p.phases = [
    { ...shared.createPhase(1, 'One', 'a'), status: 'completed', addressesCriteria: ['SC1'] },
    { ...shared.createPhase(2, 'Two', 'b'), status: 'skipped' },
    { ...shared.createPhase(3, 'Three', 'c'), addressesCriteria: ['SC1'] },
  ];
  return p;
};

describe('before a schema is compiled', () => {
  it('validating says what to call first', async () => {
    vi.resetModules();
    const fresh = await import('../validation/index.js');
    expect(() => fresh.validateState({})).toThrow(/compileStateValidator/);
    expect(() => fresh.validatePlan({})).toThrow(/compilePlanValidator/);
    expect(() => fresh.validateConfig({})).toThrow(/compileConfigValidator/);
  });
});

describe('state and plan validation', () => {
  beforeAll(() => {
    // The shared Ajv is draft-07; the schemas only use $schema to say 2020-12.
    const strip = ({ $schema: _s, ...rest }: Record<string, unknown>) => rest;
    compileStateValidator(strip(schema('state')));
    compilePlanValidator(strip(schema('plan')));
  });

  it('accepts what the create helpers build', () => {
    const state = shared.createEmptyState();
    state.activeWork[shared.issueWorkId(7)] = shared.createIssueWork(7, 'Title');
    state.activeWork[shared.releaseWorkId('v1.0.0')] = shared.createReleaseWork('v1.0.0', [7]);
    expect(validateState(state)).toEqual({ valid: true, data: state });
    expect(() => assertValidState(state)).not.toThrow();
    const p = plan();
    expect(validatePlan(p)).toEqual({ valid: true, data: p });
    expect(() => assertValidPlan(p)).not.toThrow();
  });

  it('reports where a bad document is wrong', () => {
    const bad = { ...plan(), phases: [{ number: 'one' }] };
    const result = validatePlan(bad);
    expect(result.valid).toBe(false);
    expect(formatValidationErrors(result.errors!)).toContain('/phases/0/number: must be integer');
    expect(() => assertValidPlan(bad)).toThrow(/Invalid plan:\n {2}\/phases/);
    expect(() => assertValidState({ schemaVersion: 1 })).toThrow(/Invalid state:[\s\S]*activeWork/);
  });
});

describe('work helpers', () => {
  it('builds and parses work ids', () => {
    expect(shared.parseWorkId(shared.issueWorkId(42))).toEqual({ type: 'issue', id: '42' });
    expect(shared.parseWorkId(shared.releaseWorkId('v1.2.0'))).toEqual({ type: 'release', id: 'v1.2.0' });
  });

  it('tells issues and releases apart', () => {
    const [i, r] = [shared.createIssueWork(1), shared.createReleaseWork('v1')];
    expect([shared.isIssueWork(i), shared.isIssueWork(r)]).toEqual([true, false]);
    expect([shared.isReleaseWork(i), shared.isReleaseWork(r)]).toEqual([false, true]);
  });
});

describe('plan helpers', () => {
  it('skipped phases count as done', () => {
    const p = plan();
    expect(shared.getIncompletePhases(p).map((x) => x.number)).toEqual([3]);
    expect(shared.getNextPhase(p)?.number).toBe(3);
    expect(shared.isPlanComplete(p)).toBe(false);
    p.phases[2].status = 'completed';
    expect(shared.isPlanComplete(p)).toBe(true);
    expect(shared.getNextPhase(p)).toBeUndefined();
  });

  it('maps criteria to the phases that address them', () => {
    expect(shared.buildCoverageMatrix(plan().phases)).toEqual({ SC1: [1, 3] });
    expect(shared.getUnverifiedCriteria(plan()).map((c) => c.id)).toEqual(['SC1']);
    expect(shared.getPlanPath(7)).toBe('.tiki/plans/issue-7.json');
  });
});

describe('config validation against unusual schemas', () => {
  const check = (schema: object, data: unknown) => {
    compileConfigValidator({ type: 'object', additionalProperties: false, ...schema });
    return validateConfig(data);
  };

  it('reports an error at the root and keeps unknown keys as warnings', () => {
    expect(check({}, 7)).toEqual({ valid: false, errors: ['/: must be object'], unknownKeys: [] });
    expect(check({}, { extra: 1 })).toEqual({ valid: true, errors: [], unknownKeys: [] });
    expect(check({ properties: { a: {} } }, { extra: 1 }).unknownKeys).toEqual(['extra']);
  });

  it('relaxes the schema of extra properties too, and allows them where declared', () => {
    const map = { type: 'object', properties: { n: { type: 'number' } }, additionalProperties: false };
    const schema = { properties: { known: { type: 'string' } }, additionalProperties: map };
    expect(check(schema, { other: { n: 1, odd: 2 } })).toEqual({ valid: true, errors: [], unknownKeys: [] });
    expect(check(schema, { other: { n: 'x' } }).errors).toEqual(['/other/n: must be number']);
  });

  it('looks for unknown keys only behind references it can follow', () => {
    const item = { type: 'object', properties: { a: {} }, additionalProperties: false };
    const behind = ($ref: string, $defs: object) =>
      check({ properties: { item: { $ref } }, $defs }, { item: { a: 1, odd: 2 } });
    expect(behind('#/$defs/item', { item }).unknownKeys).toEqual(['item.odd']);
    // Ajv decodes a pointer, the walk does not: nothing is reported, nothing fails.
    expect(behind('#/$defs/my%20item', { 'my item': item })).toEqual({ valid: true, errors: [], unknownKeys: [] });
    expect(behind('#', {})).toEqual({ valid: true, errors: [], unknownKeys: [] });
  });
});

describe('fallbacks', () => {
  it('formats an error that has no path or message', () => {
    expect(formatValidationErrors([{} as never])).toBe('  /: unknown error');
  });

  it('treats absent criteria as none', () => {
    const p = plan();
    delete p.successCriteria;
    expect(shared.getUnverifiedCriteria(p)).toEqual([]);
    expect(shared.buildCoverageMatrix([shared.createPhase(1, 'One', 'a')])).toEqual({});
  });

  it('allows nothing from an unknown status or at an unknown step', () => {
    expect(shared.canTransition('nope' as never, 'pending')).toBe(false);
    expect(shared.stepAllowsStatus('NOPE' as never, 'pending')).toBe(false);
  });
});
