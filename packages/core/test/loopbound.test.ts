// `/bound-local` (l3/regspell.ts `stageLoopBounds`): a loop's constant bound held in a local assigned before the loop,
// for a strict compare a literal would have been canonicalized out of (sa3 GetSaveSectorChecksum).
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { stageLoopBounds } from '../src/l3/regspell';
import { recoverTypes } from '../src/raise/recover';
import { structure } from '../src/structure/structure';

const structured = (ir: string) => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return structure(fn);
};

const loopUntil = (cmp: string, k: number) => `fn f {
^bb0(%0: u32):
  %1: s32 = const {value=0}
  br ^bb1(%1, %1)
^bb1(%2: s32, %3: u32):
  %4: u32 = add %0, %3
  %5: s32 = load %4 {off=0, width=4, signed=1}
  %6: s32 = add %2, %5
  %7: u32 = const {value=4}
  %8: u32 = add %3, %7
  %9: u32 = const {value=${k}}
  %10: u32 = ${cmp} %8, %9
  cond_br %10, ^bb1(%6, %8), ^bb2(%6)
^bb2(%11: s32):
  ret %11
}
`;

test('a strict unsigned loop bound moves into an unsigned local assigned before the loop', () => {
  const sfn = structured(loopUntil('icmp_ult', 872));
  expect(cBackend.emit(sfn)).toContain('< 872');
  const staged = stageLoopBounds(sfn);
  expect(staged).not.toBeNull();
  const c = cBackend.emit(staged!);
  expect(c).toContain('u32 w0;');
  expect(c).toMatch(/w0 = 872;\n\s*do \{/);
  expect(c).toMatch(/\} while \(\w+ < w0\);/);
  expect(c).not.toContain('872)');
});

test('a non-strict bound, the shape a literal compiles to, is left alone', () => {
  expect(stageLoopBounds(structured(loopUntil('icmp_ule', 871)))).toBeNull();
});

test('a bound of 1 or less is left alone', () => {
  expect(stageLoopBounds(structured(loopUntil('icmp_ult', 1)))).toBeNull();
});

test('the minted local takes no name a callee or a global already has', () => {
  const sfn = structured(loopUntil('icmp_ult', 872));
  // a call to `w0` and a read of a global `w1` ahead of the loop
  const named = {
    ...sfn,
    body: [
      { k: 'exprstmt', value: { k: 'call', fn: 'w0', args: [] } },
      { k: 'exprstmt', value: { k: 'var', name: 'w1' } },
      ...sfn.body,
    ],
  } as typeof sfn;
  const staged = stageLoopBounds(named);
  expect(staged).not.toBeNull();
  expect(staged!.locals.map((l) => l.name)).toContain('w2');
  expect(staged!.locals.map((l) => l.name)).not.toContain('w0');
  expect(staged!.locals.map((l) => l.name)).not.toContain('w1');
});
