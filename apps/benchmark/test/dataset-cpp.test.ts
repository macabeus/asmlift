// Pin tests for the C++ synthetic specs — the contract that keeps them measurable: CodeWarrior only
// (the one adapter with a C++ build path), and a measured symbol the candidate, compiled as plain
// C, can be named by: either an `extern "C"` wrapper, or the MANGLED symbol of a member whose own
// declaration the row's `cppContext` states (core proto-context.ts `cppOwnPrototypes`).
import { describe, expect, test } from 'vitest';

import { SYNTHETIC_CPP } from '../dataset/synthetic';
import { cppOwnForM2c, syntheticCases } from '../src/cases/synthetic';

describe('SYNTHETIC_CPP (pinned)', () => {
  test('every spec is c++ on CodeWarrior, and names its symbol by C linkage or by its own declaration', () => {
    expect(SYNTHETIC_CPP.length).toBeGreaterThan(0);
    for (const spec of SYNTHETIC_CPP) {
      expect(spec.lang, spec.sym).toBe('c++');
      expect(
        spec.toolchains.every((t) => t.startsWith('mwcc_')),
        spec.sym,
      ).toBe(true);
      if (spec.cppContext === undefined) {
        expect(spec.toolchains, spec.sym).toEqual(['mwcc_242_81']);
        expect(spec.src, spec.sym).toContain(`extern "C"`);
        expect(spec.src, spec.sym).toContain(spec.sym);
      } else {
        expect(spec.sym, spec.sym).toMatch(/__\d|__Q\d/);
      }
    }
  });

  test('the c++ specs become cases (the silent-absence regression guard)', () => {
    const ids = syntheticCases().map((c) => c.id);
    for (const spec of SYNTHETIC_CPP) {
      for (const tc of spec.toolchains) {
        expect(ids).toContain(`synthetic:${spec.sym}:${tc}`);
      }
    }
  });

  // the member rows: asmlift's own entry rides in `proto` under the context mark, and m2c is handed
  // the same entry as C in its `ctx`
  test("a member row's own entry reaches both decompilers", () => {
    const cases = syntheticCases({ only: 'put__3Cvt' });
    const ints = cases.find((c) => c.id === 'synthetic:put__3CvtFRiRf:mwcc_233_163n');
    expect(ints?.proto?.put__3CvtFRiRf).toEqual({
      returnsVoid: true,
      params: ['int &', 'float &'],
      wordParams: [0, 1],
      memberThis: true,
      fromContext: true,
    });
    expect(ints?.ctx).toBe('void put__3CvtFRiRf(void *, int *, float *);');
    const half = syntheticCases({ only: 'half__3Mth' }).find((c) => c.id === 'synthetic:half__3MthFRfRf:mwcc_242_81');
    expect(half?.ctx).toBe('void half__3MthFRfRf(float *, float *);');
  });

  test('an own declaration m2c cannot be handed as C is refused', () => {
    expect(() => cppOwnForM2c('f__1KFR3Vec', { returnsVoid: true, params: ['Vec &'], memberThis: true })).toThrow(
      /cannot be handed as C/,
    );
    expect(cppOwnForM2c('f__1KCFv', { returns: 'float', params: [], memberThis: true })).toBe(
      'float f__1KCFv(void *);',
    );
  });
});
