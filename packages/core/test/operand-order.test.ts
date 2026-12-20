// Commutative operand order — the def-order re-spelling (structure.ts lowerDef) and its
// /mulfirst sibling (l3/mulfirst.ts). A commutative instruction's operand order is an allocator
// artifact; the compiler's EVALUATION order survives as the operands' def order in the
// instruction stream, and that order is what recompiles to the original bytes (verified against
// agbcc and IDO on the bg_area rows).
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { T } from '../src/ir/types';
import { verify } from '../src/ir/verify';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { mulFirstSums } from '../src/l3/mulfirst';
import { decompile } from '../src/pipeline';
import { globalsFromContext } from '../src/proto-context';
import { recoverTypes } from '../src/raise/recover';
import { structure } from '../src/structure/structure';
import type { StructureOptions } from '../src/structure/structure-options';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC, structureOptionsFor } from '../src/target';
import { emit, v } from './helpers';

test('a commutative mul whose machine operands are def-DESCENDING re-spells in def order', () => {
  // load w, load h, `mul h, w` (dst-first machine order) — the source was `w * h`.
  const src = emit(`fn deforder {
^bb0(%0: unk32):
  %1: s32 = load %0 {off=0, signed=false, width=2}
  %2: s32 = load %0 {off=2, signed=false, width=2}
  %3: s32 = mul %2, %1
  ret %3
}`);
  expect(src).toContain('*a0 * a0[1]');
});

test('a const operand is outside the rule: machine order is kept, whichever side it is', () => {
  const src = emit(`fn constside {
^bb0(%0: s32):
  %1: s32 = const {value=100}
  %2: s32 = mul %1, %0
  ret %2
}`);
  expect(src).toContain('100 * a0');
});

test('the bg_area shape end-to-end: loads re-spell w-first through the full pipeline', () => {
  const asm = [
    '\tlsl\tr1, r0, #0x3',
    '\tsub\tr1, r1, r0',
    '\tlsl\tr1, r1, #0x2',
    '\tmov\tr0, #0x80',
    '\tlsl\tr0, r0, #0x12',
    '\tadd\tr1, r1, r0',
    '\tldrh\tr2, [r1, #0x10]',
    '\tldrh\tr0, [r1, #0x12]',
    '\tmul\tr0, r0, r2',
    '\tldr\tr1, [r1]',
    '\tadd\tr0, r0, r1',
    '\tbx\tlr',
  ].join('\n');
  const src = decompile('bg_area', `bg_area:\n${asm}\n`, ARMV4T_AGBCC).source;
  expect(src).toMatch(/field_16 \* .*field_18/); // w * h, the evaluation order
  expect(src).not.toMatch(/field_18 \* .*field_16/);
});

// ---- /mulfirst (l3/mulfirst.ts) ----

const fnOf = (value: Expr): SFn => ({
  name: 'f',
  params: [
    { name: 'a', type: T.s(32) },
    { name: 'b', type: T.s(32) },
    { name: 'c', type: T.s(32) },
  ],
  locals: [],
  retType: T.s(32),
  body: [{ k: 'return', value } as Stmt],
});
const mul = (l: Expr, r: Expr): Expr => ({ k: 'bin', op: '*', l, r });
const add = (l: Expr, r: Expr): Expr => ({ k: 'bin', op: '+', l, r });

test('/mulfirst flips `c + a*b` to product-first and declines when already product-first', () => {
  const out = mulFirstSums(fnOf(add(v('c'), mul(v('a'), v('b')))));
  expect(out).not.toBeNull();
  expect(cBackend.emit(out!)).toContain('a * b + c');
  expect(mulFirstSums(fnOf(add(mul(v('a'), v('b')), v('c'))))).toBeNull();
});

test('/mulfirst declines a two-product sum (nothing anchors the flip)', () => {
  expect(mulFirstSums(fnOf(add(mul(v('a'), v('b')), mul(v('b'), v('c')))))).toBeNull();
});

test('/mulfirst never moves a side containing a call', () => {
  const call: Expr = { k: 'call', fn: 'g', args: [] };
  expect(mulFirstSums(fnOf(add(call, mul(v('a'), v('b')))))).toBeNull();
});

test('a var naming a MATERIALIZED load does not swap: its evaluation is not at this site', () => {
  // The store forces the first load into a local (memWriteBetween); the add's operands are then
  // (inline load, var). Re-ordering the var reference re-orders no evaluation - machine order
  // stays, even though the VAR's def is the earlier load.
  const src = emit(`fn matvar {
^bb0(%0: unk32, %1: s32):
  %2: s32 = load %0 {off=4, signed=false, width=4}
  store %0, %1 {off=4, width=4}
  %3: s32 = load %0 {off=0, signed=false, width=4}
  %4: s32 = add %3, %2
  ret %4
}`);
  expect(src).toContain('v0 = a0[1];');
  expect(src).toContain('return *a0 + v0;');
});

// ONE NAMED LOAD. agbcc folds a signed narrow local's load into its sign extension at the local's
// first use, however often it is read, and emits it there in operand order (sa3 sa2__sub_808399C:
// `v0 * a1[3]` loads v0 first, `a1[3] * v0` loads a1[3] first), so on a compiler that declares
// `namedLoadOperandInDefOrder` the def order is the source order for that product too.
const NAMED_AT_USE = `fn namedfirst {
^bb0(%0: unk32, %1: unk32):
  %2: s32 = load %1 {off=0, signed=false, width=4}
  %3: s32 = load %0 {off=4, signed=false, width=4}
  %4: s32 = mul %3, %2
  store %0, %4 {off=8, width=4}
  %5: s32 = load %0 {off=0, signed=false, width=4}
  %6: s32 = mul %5, %2
  ret %6
}`;
const emitWith = (ir: string, opts: StructureOptions): string => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return cBackend.emit(structure(fn, opts));
};

test('agbcc: a product of one named load and an inline load re-spells in def order', () => {
  const agbcc = emitWith(NAMED_AT_USE, structureOptionsFor(ARMV4T_AGBCC, false));
  expect(agbcc).toContain('v0 = *a1;');
  expect(agbcc).toContain('a0[2] = v0 * a0[1];');
  // the store pins the second product's named operand where it was loaded: machine order
  expect(agbcc).toContain('return *a0 * v0;');
});

test('ido, gcc and mwcc read the mul`s own operand order: a named load keeps the machine order', () => {
  for (const target of [MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
    expect(target.compilerBehaviors.namedLoadOperandInDefOrder).toBeUndefined();
    const src = emitWith(NAMED_AT_USE, structureOptionsFor(target, false));
    expect(src).toContain('a0[2] = a0[1] * v0;');
    expect(src).toContain('return *a0 * v0;');
  }
});

test('agbcc: two named loads keep the machine order (the left operand is the one copied)', () => {
  const both = `fn twonamed {
^bb0(%0: unk32):
  %1: s32 = load %0 {off=0, signed=false, width=4}
  %2: s32 = load %0 {off=4, signed=false, width=4}
  %3: s32 = call {target="h"}
  %4: s32 = mul %2, %1
  %5: s32 = add %4, %1
  ret %5
}`;
  const src = emitWith(both, structureOptionsFor(ARMV4T_AGBCC, false));
  expect(src).toContain('v1 * v0');
});

test('agbcc: a named load an effect pins ahead of its product keeps the machine order', () => {
  // the store between the named load and the product: the load could not move to its use
  const pinned = `fn pinned {
^bb0(%0: unk32, %1: unk32, %2: s32):
  %3: s32 = load %1 {off=0, signed=false, width=4}
  store %1, %2 {off=0, width=4}
  %4: s32 = load %0 {off=4, signed=false, width=4}
  %5: s32 = mul %4, %3
  %6: s32 = add %5, %3
  ret %6
}`;
  const src = emitWith(pinned, structureOptionsFor(ARMV4T_AGBCC, false));
  expect(src).toContain('a0[1] * v0');
});

// A PRODUCT WITH A CONSTANT FACTOR. gcc 2.x's fold-const re-associates `(A * C) * B` into
// `A * (B * C)` and `A * (B * C)` into `(A * C) * B`, so the machine tree `mul(X * C, Y)` printed
// as it is recompiles to another object; it is printed as the spelling the folder maps onto it
// (pokeemerald CalculatePPWithBonus: `pp * 20 * M`). Which of the two the object reads per compiler
// (`reassociatesConstantOperand`): agbcc, the side evaluated first; gcc 2.7.2, the mult operand order.
const productWith = (first: 'y' | 'x', yLeft: boolean): string => {
  const y = '  %3: s32 = load %0 {off=1, signed=false, width=1}\n';
  const x = '  %4: s32 = and %1, %2\n  %5: s32 = const {value=20}\n  %6: s32 = mul %4, %5\n';
  return `fn cfactor {
^bb0(%0: unk32, %1: s32, %2: s32):
${first === 'y' ? y + x : x + y}  %7: s32 = mul ${yLeft ? '%3, %6' : '%6, %3'}
  ret %7
}`;
};

test('agbcc: a constant-factor product re-spells by the side evaluated first, whatever the mul order', () => {
  const agbcc = structureOptionsFor(ARMV4T_AGBCC, false);
  for (const yLeft of [true, false]) {
    expect(emitWith(productWith('y', yLeft), agbcc)).toContain('return a0[1] * 20 * (a1 & a2);');
    expect(emitWith(productWith('x', yLeft), agbcc)).toContain('return (a1 & a2) * (a0[1] * 20);');
  }
});

test('gcc 2.7.2: a constant-factor product re-spells by the mult operand order', () => {
  const gcc = structureOptionsFor(MIPS_GCC, false);
  for (const first of ['y', 'x'] as const) {
    expect(emitWith(productWith(first, true), gcc)).toContain('return a0[1] * 20 * (a1 & a2);');
    expect(emitWith(productWith(first, false), gcc)).toContain('return (a1 & a2) * (a0[1] * 20);');
  }
});

test('agbcc: a pointer global`s word as Y keeps its integer spelling inside the re-associated `Y * C`', () => {
  // `return (int)gPtr * 20 * ((a & b) >> 3);` under `extern unsigned char *gPtr;`: a bare
  // `gPtr * 20` is "invalid operands to binary *"
  const asm = `\t.text
\t.align\t2, 0
\t.globl\tgpm2
\t.type\t gpm2,function
\t.thumb_func
gpm2:
\tldr\tr2, .L3
\tand\tr0, r0, r1
\tasr\tr0, r0, #0x3
\tlsl\tr1, r0, #0x2
\tadd\tr1, r1, r0
\tlsl\tr1, r1, #0x2
\tldr\tr0, [r2]
\tmul\tr0, r0, r1
\tbx\tlr
.L4:
\t.align\t2, 0
.L3:
\t.word\tgPtr
.Lfe1:
\t.size\t gpm2,.Lfe1-gpm2
`;
  const contextGlobals = globalsFromContext('extern unsigned char *gPtr;\n', 'c');
  expect(decompile('gpm2', asm, ARMV4T_AGBCC, { contextGlobals }).source).toContain(
    'return (u32)gPtr * 20 * ((a0 & a1) >> 3);',
  );
});

test('a deep nested product renders each operand once, not twice per level', { timeout: 20000 }, () => {
  // `p[0] * p[1] * ... * p[21]`: every level is a mul of a mul, which constantOperandProduct tests
  // for a constant factor. Rendering the operand again for that test would double the work per
  // level (2^21 renders here); reading lowerDef's own renders takes milliseconds.
  const n = 22;
  const lines = [`fn chain {`, `^bb0(%0: unk32):`];
  for (let i = 0; i < n; i++) {
    lines.push(`  %${i + 1}: s32 = load %0 {off=${4 * i}, signed=false, width=4}`);
  }
  let acc = 1;
  for (let i = 1; i < n; i++) {
    lines.push(`  %${n + i}: s32 = mul %${acc}, %${i + 1}`);
    acc = n + i;
  }
  lines.push(`  ret %${acc}`, `}`);
  const t0 = performance.now();
  const src = emitWith(lines.join('\n'), structureOptionsFor(ARMV4T_AGBCC, false));
  expect(performance.now() - t0).toBeLessThan(5000);
  expect(src).toContain(`return *a0 * a0[1] * a0[2]`);
  expect(src).toContain(`a0[${n - 1}];`);
});

// The same fold-const `associate:` re-pairs `&`, `|` and `^` with a constant operand: the machine
// tree `or(X | C, Y)` printed as it is recompiles to another object on gcc 2.x.
const bitwiseWith = (op: 'and' | 'or' | 'xor', first: 'y' | 'x', yLeft: boolean, narrowX = false): string => {
  const y = '  %3: s32 = load %0 {off=1, signed=false, width=1}\n';
  const x = narrowX
    ? '  %4: s32 = load %0 {off=2, signed=false, width=1}\n  %5: s32 = const {value=48}\n  %6: s32 = ' +
      `${op} %4, %5\n`
    : `  %4: s32 = add %1, %2\n  %5: s32 = const {value=48}\n  %6: s32 = ${op} %4, %5\n`;
  return `fn cbit {
^bb0(%0: unk32, %1: s32, %2: s32):
${first === 'y' ? y + x : x + y}  %7: s32 = ${op} ${yLeft ? '%3, %6' : '%6, %3'}
  ret %7
}`;
};

test('agbcc and gcc 2.7.2: `&`, `|` and `^` with a constant operand re-spell as a product does', () => {
  const agbcc = structureOptionsFor(ARMV4T_AGBCC, false);
  const gcc = structureOptionsFor(MIPS_GCC, false);
  for (const [op, tok] of [
    ['and', '&'],
    ['or', '|'],
    ['xor', '^'],
  ] as const) {
    for (const yLeft of [true, false]) {
      expect(emitWith(bitwiseWith(op, 'y', yLeft), agbcc)).toContain(`return a0[1] ${tok} 48 ${tok} a1 + a2;`);
      expect(emitWith(bitwiseWith(op, 'x', yLeft), agbcc)).toContain(`return a1 + a2 ${tok} (a0[1] ${tok} 48);`);
    }
    expect(emitWith(bitwiseWith(op, 'y', true), gcc)).toContain(`return a0[1] ${tok} 48 ${tok} a1 + a2;`);
    expect(emitWith(bitwiseWith(op, 'y', false), gcc)).toContain(`return a1 + a2 ${tok} (a0[1] ${tok} 48);`);
  }
});

test('a bitwise op of a NARROW value and a constant keeps the machine tree: c-typeck shortens it', () => {
  // `(q[2] | 0x30) | p[1]` with u8 `q` is done in the narrow type, and the folder re-pairs nothing
  // (no `a0[1] | 48`). On agbcc the outer `|` then takes the order its operands were evaluated in,
  // `p[1]` first here (`evalOrderOperands`); COMPILED, `p[1] | (q[2] | 0x30)` and
  // `(q[2] | 0x30) | p[1]` build one object there.
  const narrow = bitwiseWith('or', 'y', false, true);
  expect(emitWith(narrow, structureOptionsFor(MIPS_GCC, false))).toContain('return a0[2] | 48 | a0[1];');
  expect(emitWith(narrow, structureOptionsFor(ARMV4T_AGBCC, false))).toContain('return a0[1] | (a0[2] | 48);');
});

test('an expression c-typeck shortens into a narrow type keeps the machine tree too', () => {
  // `((q[2] ^ q[3]) & 0x30) & p[1]` and `((q[2] / 3) & 0x30) & p[1]` with u8 `q`: the bitwise op
  // of narrow operands and the narrow quotient are done in the narrow type, so the folder re-pairs
  // nothing; `(q[2] + q[3])` is an int and re-pairs as a word does
  const withX = (x: string): string => `fn cshort {
^bb0(%0: unk32, %1: unk32):
  %2: s32 = load %0 {off=2, signed=false, width=1}
  %3: s32 = load %0 {off=3, signed=false, width=1}
  %9: s32 = const {value=3}
${x}  %5: s32 = const {value=48}
  %6: s32 = and %4, %5
  %7: s32 = load %1 {off=4, signed=false, width=4}
  %8: s32 = and %6, %7
  ret %8
}`;
  for (const target of [ARMV4T_AGBCC, MIPS_GCC]) {
    const opts = structureOptionsFor(target, false);
    expect(emitWith(withX('  %4: s32 = xor %2, %3\n'), opts)).toMatch(/return \(a0\[2\] \^ a0\[3\]\) & 48 & /);
    expect(emitWith(withX('  %4: s32 = udiv %2, %9\n'), opts)).toMatch(/return \(u32\)a0\[2\] \/ 3 & 48 & /);
    expect(emitWith(withX('  %4: s32 = add %2, %3\n'), opts)).not.toMatch(/return a0\[2\] \+ a0\[3\] & 48 & /);
  }
});

test('agbcc: a constant it stages (`248 << 1`) is a constant operand too', () => {
  // the machine tree `(a1 + a2 & 248 << 1) & a0[1]`, X evaluated first: `X & (Y & C)`
  const ir = `fn cstaged {
^bb0(%0: unk32, %1: s32, %2: s32):
  %3: s32 = add %1, %2
  %4: s32 = const {value=248}
  %5: s32 = const {value=1}
  %6: s32 = shl %4, %5
  %7: s32 = and %3, %6
  %8: s32 = load %0 {off=1, signed=false, width=1}
  %9: s32 = and %8, %7
  ret %9
}`;
  expect(emitWith(ir, structureOptionsFor(ARMV4T_AGBCC, false))).toContain('return a1 + a2 & (a0[1] & 248 << 1);');
});

test('ido and mwcc do not re-associate: the machine tree prints as it is', () => {
  for (const target of [MIPS_IDO, PPC_MWCC]) {
    expect(target.compilerBehaviors.reassociatesConstantOperand).toBeUndefined();
    const src = emitWith(productWith('y', false), structureOptionsFor(target, false));
    expect(src).toContain('return (a1 & a2) * 20 * a0[1];');
  }
});

test('ldmia-expanded loads do not swap: their stream order is LIST order, not evaluation order', () => {
  const asm = ['\tldmia\tr0!, {r1, r2}', '\tmov\tr3, r2', '\tmul\tr3, r3, r1', '\tmov\tr0, r3', '\tbx\tlr'].join('\n');
  const src = decompile('lm2', `lm2:\n${asm}\n`, ARMV4T_AGBCC).source;
  // machine order (r2-loaded-second first) is kept — the multi attr blocks the def-order swap
  expect(src).toContain('a0[1] * *a0');
});

test('a bare scalar-global pair swaps too: recovery spells the read as a var, but it IS this site', () => {
  const asm = [
    '\tldr\tr2, .L1',
    '\tldr\tr3, .L2',
    '\tldr\tr2, [r2]',
    '\tldr\tr3, [r3]',
    '\tmul\tr3, r3, r2',
    '\tmov\tr0, r3',
    '\tbx\tlr',
    '.L1:',
    '\t.word\tgA',
    '.L2:',
    '\t.word\tgB',
  ].join('\n');
  const src = decompile('sgpair', `sgpair:\n${asm}\n`, ARMV4T_AGBCC).source;
  expect(src).toContain('gA * gB');
});

test('LOOP-CARRIED operand pairs do not swap: they render as loop names, evaluated at their defs', () => {
  // A do-while region multiplying two back-edge args: both spell as loop variables here, so the
  // machine operand order is kept whichever way the defs sat in the loop body.
  const desc = emit(`fn loopcarry {
^bb0(%0: unk32, %1: s32):
  br ^bb1(%1, %1)
^bb1(%2: s32, %3: s32):
  %4: s32 = load %0 {off=0, signed=false, width=4}
  %5: s32 = load %0 {off=4, signed=false, width=4}
  %6: s32 = icmp_slt %4, %5
  cond_br %6, ^bb1(%5, %4), ^bb2(%5, %4)
^bb2(%7: s32, %8: s32):
  %9: s32 = mul %8, %7
  ret %9
}`);
  const asc = emit(`fn loopcarry {
^bb0(%0: unk32, %1: s32):
  br ^bb1(%1, %1)
^bb1(%2: s32, %3: s32):
  %4: s32 = load %0 {off=0, signed=false, width=4}
  %5: s32 = load %0 {off=4, signed=false, width=4}
  %6: s32 = icmp_slt %4, %5
  cond_br %6, ^bb1(%5, %4), ^bb2(%5, %4)
^bb2(%7: s32, %8: s32):
  %9: s32 = mul %7, %8
  ret %9
}`);
  // the two machine orders keep DISTINCT spellings (no collapse to one canonical order)
  expect(desc).not.toBe(asc);
});

// A READ AND A CALL IN ONE STATEMENT. Every compiler the corpus builds with evaluates the call
// first (analysis.ts, the barrier scan), so the asm's load-then-call order is one no single
// expression gives back: `int t = *p; return t + cb(p);` is `ldr; bl; add` on agbcc, and spelled
// `*a0 + cb(a0)` it recompiles `bl; ldr`. The read is named where it ran. The two one-fact edits
// keep it inline: the call first (the order the expression gives back), and the read as the call's
// own argument (evaluated before the call by every compiler).
const READ_THEN_CALL = `fn readfirst {
^bb0(%0: s32*):
  %1: s32 = load %0 {off=0, signed=true, width=4}
  %2: s32 = call %0 {target="cb"}
  %3: s32 = add %1, %2
  ret %3
}`;

test('a read ahead of a call it shares a statement with is named where it ran', () => {
  const src = emit(READ_THEN_CALL);
  expect(src).toContain('    v0 = *a0;\n    return v0 + cb(a0);\n');
});

test('a call ahead of the read is the order one expression gives back, and stays inline', () => {
  const callFirst = READ_THEN_CALL.replace(
    '  %1: s32 = load %0 {off=0, signed=true, width=4}\n  %2: s32 = call %0 {target="cb"}\n',
    '  %2: s32 = call %0 {target="cb"}\n  %1: s32 = load %0 {off=0, signed=true, width=4}\n',
  );
  expect(callFirst).not.toBe(READ_THEN_CALL);
  expect(emit(callFirst)).toContain('    return *a0 + cb(a0);\n');
});

test('a read that is the call`s own argument stays inline', () => {
  const argument = READ_THEN_CALL.replace('%2: s32 = call %0 {target="cb"}', '%2: s32 = call %1 {target="cb"}').replace(
    '  %3: s32 = add %1, %2\n  ret %3\n',
    '  ret %2\n',
  );
  expect(argument).not.toBe(READ_THEN_CALL);
  expect(emit(argument)).toContain('    return cb(*a0);\n');
});

// TWO CALLS IN ONE STATEMENT. Their order is the compiler's and no two compilers agree on it: agbcc
// calls `cg(k) - cb(p)` in operand order, mwcc in its own. So `bl cb; bl cg; sub` inlined as that
// expression comes back `bl cg; bl cb`, and the call that ran first is named where it ran. The
// one-fact edit keeps it inline: the first call's value as the second call's own argument, which
// every compiler evaluates before the call.
const CALL_THEN_CALL = `fn twocalls {
^bb0(%0: s32, %1: s32):
  %2: s32 = call %0 {target="cb"}
  %3: s32 = call %1 {target="cg"}
  %4: s32 = sub %3, %2
  ret %4
}`;

test('a call ahead of another call in one statement is named where it ran', () => {
  expect(emit(CALL_THEN_CALL)).toContain('    v0 = cb(a0);\n    return cg(a1) - v0;\n');
  const nested = CALL_THEN_CALL.replace('%3: s32 = call %1 {target="cg"}', '%3: s32 = call %2 {target="cg"}').replace(
    '  %4: s32 = sub %3, %2\n  ret %4\n',
    '  ret %3\n',
  );
  expect(nested).not.toBe(CALL_THEN_CALL);
  expect(emit(nested)).toContain('    return cg(cb(a0));\n');
});

// ---- commutative operands with an ARITHMETIC side (`evalOrderOperands`, agbcc) ----
// agbcc's own output for each source of a pair, the source in the comment. Each pair builds two
// objects, and the machine operand order is the allocator's: the checksum's `eor r2, r2, r1` puts
// the table read in the destination from either source, so only the order the two subtrees were
// evaluated in tells them apart.

const X0 = [
  'f:',
  '\tpush\t{r4, r5, r6, lr}',
  '\tadd\tr5, r0, #0',
  '\tadd\tr4, r1, #0',
  '\tmov\tr3, #0x0',
  '\tcmp\tr3, r4',
  '\tbcs\t.L4',
  '\tldr\tr6, .L8',
  '.L6:',
  '\tlsr\tr1, r2, #0x8',
  '\tadd\tr0, r5, r3',
  '\tldrb\tr0, [r0]',
  '\teor\tr2, r2, r0',
  '\tlsl\tr0, r2, #0x18',
  '\tlsr\tr0, r0, #0x17',
  '\tadd\tr0, r0, r6',
  '\tldrh\tr2, [r0]',
  '\teor\tr2, r2, r1',
  '\tadd\tr3, r3, #0x1',
  '\tcmp\tr3, r4',
  '\tbcc\t.L6',
  '.L4:',
  '\tadd\tr0, r2, #0',
  '\tpop\t{r4, r5, r6}',
  '\tpop\t{r1}',
  '\tbx\tr1',
  '\t.align\t2, 0',
  '.L8:',
  '\t.word\ttab',
].join('\n');

const X1 = [
  'f:',
  '\tpush\t{r4, r5, r6, lr}',
  '\tadd\tr5, r0, #0',
  '\tadd\tr4, r1, #0',
  '\tmov\tr3, #0x0',
  '\tcmp\tr3, r4',
  '\tbcs\t.L4',
  '\tldr\tr6, .L8',
  '.L6:',
  '\tadd\tr0, r5, r3',
  '\tldrb\tr1, [r0]',
  '\tadd\tr0, r2, #0',
  '\teor\tr0, r0, r1',
  '\tlsl\tr0, r0, #0x18',
  '\tlsr\tr0, r0, #0x17',
  '\tadd\tr0, r0, r6',
  '\tldrh\tr0, [r0]',
  '\tlsr\tr2, r2, #0x8',
  '\teor\tr2, r2, r0',
  '\tadd\tr3, r3, #0x1',
  '\tcmp\tr3, r4',
  '\tbcc\t.L6',
  '.L4:',
  '\tadd\tr0, r2, #0',
  '\tpop\t{r4, r5, r6}',
  '\tpop\t{r1}',
  '\tbx\tr1',
  '\t.align\t2, 0',
  '.L8:',
  '\t.word\ttab',
].join('\n');

const S0 = [
  'f:',
  '\tadd\tr3, r0, #0',
  '\tsub\tr0, r1, r2',
  '\tlsl\tr1, r1, #0x1',
  '\tadd\tr1, r1, r3',
  '\tldrh\tr1, [r1]',
  '\tand\tr0, r0, r1',
  '\tbx\tlr',
].join('\n');

const S1 = [
  'f:',
  '\tlsl\tr3, r1, #0x1',
  '\tadd\tr3, r3, r0',
  '\tldrh\tr0, [r3]',
  '\tsub\tr1, r1, r2',
  '\tand\tr0, r0, r1',
  '\tbx\tlr',
].join('\n');

const W0 = [
  'f:',
  '\tadd\tr2, r0, #0',
  '\tasr\tr0, r1, #0x3',
  '\tlsl\tr1, r1, #0x2',
  '\tadd\tr1, r1, r2',
  '\tldr\tr1, [r1]',
  '\tadd\tr0, r0, r1',
  '\tbx\tlr',
].join('\n');

const W1 = [
  'f:',
  '\tlsl\tr2, r1, #0x2',
  '\tadd\tr2, r2, r0',
  '\tasr\tr1, r1, #0x3',
  '\tldr\tr0, [r2]',
  '\tadd\tr0, r0, r1',
  '\tbx\tlr',
].join('\n');

const lift = (asm: string, target = ARMV4T_AGBCC): string => decompile('f', `${asm}\n`, target).source;

test('agbcc: a loop-carried checksum spells its shift and its table read in the order evaluated', () => {
  // c = (c >> 8) ^ tab[(u8)(c ^ d[i])]: the `lsr` heads the body
  expect(lift(X0)).toMatch(/v\d+ = \(u32\)v\d+ >> 8 \^ \(\(u16 \*\)&tab\)\[/);
  // c = tab[(u8)(c ^ d[i])] ^ (c >> 8): the `lsr` follows the `ldrh`
  expect(lift(X1)).toMatch(/v\d+ = \(\(u16 \*\)&tab\)\[.*\] \^ \(u32\)v\d+ >> 8;/);
});

test('agbcc: a difference and a narrow read keep the order they were evaluated in', () => {
  expect(lift(S0)).toContain('return a1 - a2 & a0[a1];');
  expect(lift(S1)).toContain('return a0[a1] & a1 - a2;');
});

test('agbcc: a word read is ordered by its address, the read itself waiting for its use', () => {
  expect(lift(W0)).toContain('return (a1 >> 3) + a0[a1];');
  // the `asr` sits between the address and the `ldr`: read by the address, the read came first
  expect(lift(W1)).toContain('return a0[a1] + (a1 >> 3);');
});

test('the arithmetic-operand order is read on agbcc alone', () => {
  // MEASURED: on KMC and mwcc the reading re-spells a pair the machine order already had right
  // (`(a - b) & p[a]`), and on gcc 2.7.2 and IDO it moves no probe pair at all
  expect(ARMV4T_AGBCC.compilerBehaviors.evalOrderOperands).toBe(true);
  for (const t of [MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
    expect(t.compilerBehaviors.evalOrderOperands).toBeUndefined();
  }
});
