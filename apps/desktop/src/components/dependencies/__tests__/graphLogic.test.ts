import { describe, expect, it } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import { findCriticalPath } from '../criticalPath';
import { parseDependencies } from '../parseDependencies';
import { computeNodeHeight } from '../useDependencyGraph';

const nodes = (...ids: string[]): Node[] => ids.map((id) => ({ id, position: { x: 0, y: 0 }, data: {} }));
const edges = (...pairs: string[]): Edge[] =>
  pairs.map((p) => ({ id: p, source: p.split('>')[0], target: p.split('>')[1] }));
const path = (n: Node[], e: Edge[]) => {
  const r = findCriticalPath(n, e);
  return r && { nodes: [...r.nodeIds].sort(), edges: [...r.edgeIds].sort() };
};

describe('findCriticalPath', () => {
  it('takes the longest chain, not the shortcut', () => {
    expect(path(nodes('1', '2', '3', '4'), edges('1>2', '2>3', '1>3', '4>3'))).toEqual({
      nodes: ['1', '2', '3'],
      edges: ['1>2', '2>3'],
    });
  });

  it('ignores a shorter separate chain', () => {
    expect(path(nodes('a', 'b', 'c', 'x', 'y'), edges('x>y', 'a>b', 'b>c'))?.nodes).toEqual(['a', 'b', 'c']);
  });

  it('is empty without edges and null for a cycle', () => {
    expect(path(nodes('1', '2'), [])).toEqual({ nodes: [], edges: [] });
    expect(path([], [])).toEqual({ nodes: [], edges: [] });
    expect(findCriticalPath(nodes('1', '2'), edges('1>2', '2>1'))).toBeNull();
  });
});

describe('parseDependencies', () => {
  const release = new Set([1, 2, 3, 4]);
  const parse = (body: string) => Object.fromEntries(parseDependencies(body, release).map((d) => [d.number, d.kind]));

  it('reads the blocking phrases as hard and the reference phrases as soft', () => {
    expect(parse('Depends on #1. BLOCKED BY #2, requires #3')).toEqual({ 1: 'hard', 2: 'hard', 3: 'hard' });
    expect(parse('after #1; related to #2, see also #3')).toEqual({ 1: 'hard', 2: 'soft', 3: 'soft' });
  });

  it('reads a Related section up to the next heading', () => {
    expect(parse('Intro #4\n## Related issues\n- #1 context\n- #2\n\n## Notes\n#3')).toEqual({ 1: 'soft', 2: 'soft' });
  });

  it('hard wins over soft in either order', () => {
    expect(parse('depends on #1\n## Related\n- #1')).toEqual({ 1: 'hard' });
    expect(parse('see also #1, depends on #1')).toEqual({ 1: 'hard' });
  });

  it('drops issues outside the release and bare mentions', () => {
    expect(parse('depends on #99 and mentions #1')).toEqual({});
  });
});

describe('computeNodeHeight', () => {
  it('grows with the phase count and stops growing', () => {
    expect([undefined, 1, 3, 6, 7, 20].map(computeNodeHeight)).toEqual([60, 50, 60, 75, 90, 90]);
  });
});
