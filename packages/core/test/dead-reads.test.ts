// frontend/dead-reads.ts: a read the lifted function never uses was `volatile` in the source, so the
// lift stamps it `volatile` before the IR's dead-code pass can delete it.
//
// The objects are committed (`corpus/probe-dead-read.c`, `scripts/regen-dead-read-probes.ts`), one
// per compiler family, because the claim is the compilers': each of them deletes a plain read
// nobody uses, and keeps a qualified one — agbcc into a register the next statement overwrites,
// IDO into `$zero`, gcc 2.7.2 (KMC) into a register it then reloads, mwcc into `r0`. Without the
// stamp every one of these reads is gone from every candidate. The address plays no part: a
// literal, a pointer parameter and an extern symbol are all the same read.
//
// The gate table's refusals each have a test that ablates the gate and watches the read get
// stamped, so neither is a comment that nothing exercises.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { DEAD_READ_GATES, type Declarations, leftInDiscardRegister, pinDeadReads } from '../src/frontend/dead-reads';
import { type Block, type Op, mkOp, mkValue } from '../src/ir/core';
import { deadOps } from '../src/ir/discipline';
import { T } from '../src/ir/types';
import { tallying, without } from '../src/l3/gates';
import { dce } from '../src/pattern/engine';
import { decompile } from '../src/pipeline';
import { globalsFromContext } from '../src/proto-context';
import { enumerateCandidates } from '../src/rank';
import {
  ARMV4T_AGBCC,
  MIPS_GCC,
  MIPS_IDO,
  PPC_MWCC,
  type TargetDescription,
  keepsUnusedReadsAt,
  targetFor,
} from '../src/target';

const fixture = (f: string) => readFileSync(join(import.meta.dirname, 'corpus', f), 'utf8');

const TOOLCHAINS: readonly { fixture: string; target: TargetDescription; fns: readonly string[] }[] = [
  { fixture: 'agbcc-deadread.s', target: ARMV4T_AGBCC, fns: ['readback', 'dmaburst', 'lone', 'sym', 'param'] },
  // objdump without relocations: `sym`'s `lui`/`addiu` pair is an unrelocated placeholder, which
  // the MIPS frontend refuses on its own grounds
  { fixture: 'ido71-deadread.txt', target: MIPS_IDO, fns: ['readback', 'dmaburst', 'lone', 'param'] },
  { fixture: 'gcc272kmc-deadread.txt', target: MIPS_GCC, fns: ['readback', 'dmaburst', 'lone', 'param'] },
  // `dmaburst` builds its control word with `oris`, which the PPC frontend does not model
  { fixture: 'mwcc242-deadread.txt', target: PPC_MWCC, fns: ['readback', 'lone', 'sym', 'param'] },
];

/** each function's own read, the one whose value nothing uses */
const READ: Readonly<Record<string, RegExp>> = {
  readback: /^\s*(\*\(volatile s32 \*\)67109080|\(\(volatile s32 \*\)67108864\)\[54\]);$/m,
  dmaburst: /^\s*\(\(volatile s32 \*\)\w+\)\[(2|55)\];$/m,
  lone: /^\s*(\*\(volatile u16 \*\)67108868|\(\(volatile u16 \*\)67108864\)\[2\]);$/m,
  sym: /^\s*gR;$/m,
  param: /^\s*\*\(volatile s32 \*\)a0;$/m,
};

const lift = (name: string, asm: string, target: TargetDescription) =>
  decompile(name, asm, target, { prototypes: { [name]: { returnsVoid: true } } }).source;

describe.each(TOOLCHAINS)('$fixture', ({ fixture: f, target, fns }) => {
  test.each(fns)('%s keeps the read nothing uses, qualified', (name) => {
    expect(lift(name, fixture(f), target)).toMatch(READ[name]);
  });
});

// `long long pairhi(long long *p) { return *p; }`, lifted with no declaration: the second word of
// the return pair is unused only because the lift guessed a one-word return, so it is no
// `volatile` read of RAM. agbcc lifts the one word its ABI returns first; O32 refuses the v0:v1
// pair outright, before this rule is asked, and mwcc refuses the r4 load nothing reads as the other
// word of a 64-bit return (frontend/ppc.ts `computedPairHalf`).
// Plain reads a compiler KEEPS with nothing using them (probe-dead-read.c, compiled): agbcc's merged
// identical arms, O32's struct copy and long long stored to a frame slot the lift keeps as a
// variable, and KMC's `addu` of a long long's high word.
describe('plain reads a compiler keeps are no dead read', () => {
  test('samearms: agbcc keeps the read its merged arms tested, which a declaration says is plain', () => {
    const asm = fixture('agbcc-deadread.s');
    const declared = decompile('samearms', asm, ARMV4T_AGBCC, {
      contextGlobals: globalsFromContext('extern int gPlain;', 'c'),
    }).source;
    expect(declared).not.toMatch(/gPlain/);
    // RESIDUE: with no declaration in evidence it is the same instructions as `sym`'s `gR;`
    expect(decompile('samearms', asm, ARMV4T_AGBCC).source).toMatch(/^\s*gPlain;$/m);
  });
  test.each([
    ['spill', 'gcc272kmc-deadread.txt', MIPS_GCC],
    ['widesum', 'gcc272kmc-deadread.txt', MIPS_GCC],
    ['widesum', 'ido71-deadread.txt', MIPS_IDO],
  ] as const)('%s on %s', (name, f, target) => {
    expect(decompile(name, fixture(f), target).source).not.toMatch(/volatile/);
  });
});

describe("pairhi: the return pair's second word is no dead read", () => {
  const unproto = (f: string, target: TargetDescription) => () => decompile('pairhi', fixture(f), target).source;
  test('agbcc-deadread.s', () => {
    expect(unproto('agbcc-deadread.s', ARMV4T_AGBCC)()).not.toMatch(/volatile/);
  });
  test('mwcc242-deadread.txt declines', () => {
    expect(unproto('mwcc242-deadread.txt', PPC_MWCC)).toThrow(/the other word of a 64-bit return/);
  });
  test.each([
    ['ido71-deadread.txt', MIPS_IDO],
    ['gcc272kmc-deadread.txt', MIPS_GCC],
  ] as const)('%s declines', (f, target) => {
    expect(unproto(f, target)).toThrow(/v0:v1/);
  });
});

test('a qualified read of a hoisted base reads through the local the hoist named', () => {
  // `dmaRegs[2];` after the three stores through `dmaRegs`: inline, the qualified cast over the
  // literal makes agbcc load a second pool word with the offset folded in, where the source read
  // `[r4, #0x8]` off the base it already held (l3/basecse.ts `rewrite`).
  expect(lift('dmaburst', fixture('agbcc-deadread.s'), ARMV4T_AGBCC)).toMatch(/^\s*\(\(volatile s32 \*\)p0\)\[2\];$/m);
  expect(lift('dmaburst', fixture('ido71-deadread.txt'), MIPS_IDO)).toMatch(/^\s*\(\(volatile s32 \*\)p0\)\[2\];$/m);
});

test('a symbol read nothing uses is declared volatile where no map declares it', () => {
  // The structurer spells the read by the bare name, whose declaration owns its qualifiers, so the
  // synthesized declaration is what keeps it: `gR;` under a plain `extern u32 gR;` compiles to no
  // read at all.
  const [c] = enumerateCandidates('sym', fixture('agbcc-deadread.s'), ARMV4T_AGBCC, {
    prototypes: { sym: { returnsVoid: true } },
  });
  expect(c.symbolRefs?.find((r) => r.name === 'gR')?.info.volatile).toBe(true);
});

test('…and where the declaration context qualifies it, the declaration synthesized beside it says so too', () => {
  // The context places the read `declared`, not by a cast; a plain synthesized `extern u32 gR;`
  // would still make `gR;` compile to no read (rank-declare.ts `bareGlobalSymbols`).
  const [c] = enumerateCandidates('sym', fixture('agbcc-deadread.s'), ARMV4T_AGBCC, {
    prototypes: { sym: { returnsVoid: true } },
    contextGlobals: globalsFromContext('extern volatile int gR;', 'c'),
  });
  expect(c.source).toMatch(/^\s*gR;$/m);
  expect(c.symbolRefs?.find((r) => r.name === 'gR')?.info.volatile).toBe(true);
});

test('a read only a compare no branch reads consumes is no dead read', () => {
  // mwcc 2.3.3 at -O4,s keeps `lwz; cmpwi` for `extern int g; void f(void){ if (g) { (g != 0); } }`:
  // the compare is fused into a branch that never comes, so the lift has no op for it.
  const asm = '00000000 <f>:\n   0:\tlwz     r0,0(0)\n\t\t\t2: R_PPC_EMB_SDA21\tg\n   4:\tcmpwi   r0,0\n   8:\tblr\n';
  // the read would be spelled `g;`, kept by a synthesized `extern volatile u32 g;`
  expect(decompile('f', asm, PPC_MWCC).source).not.toMatch(/^\s*g;$/m);
});

test('a read the guessed arity leaves in an argument register is no dead read', () => {
  // agbcc of `extern void g(); void f(int a, int *p, int c){ g(a, c ? p[1] : p[2]); }`: r0 holds
  // the incoming `a`, so a guess that stopped at r0 would pass nothing, and the r1 loads would be
  // unused by the LIFT only. r1 holding a value past an r0 nothing set is a gap the guess refuses
  // (frontend/call-arity.ts `fallbackArgc`), so no reading of the loads is published at all…
  const asm =
    'f:\n\tpush\t{lr}\n\tcmp\tr2, #0\n\tbeq\t.L3\n\tldr\tr1, [r1, #0x4]\n\tb\t.L4\n.L3:\n' +
    '\tldr\tr1, [r1, #0x8]\n.L4:\n\tbl\tg\n\tpop\t{r0}\n\tbx\tr0\n';
  expect(() => decompile('f', asm, ARMV4T_AGBCC)).toThrow(/r1 holds a value and r0 holds none/);
  // …and a declaration that passes the argument reads it
  expect(
    decompile('f', asm, ARMV4T_AGBCC, { prototypes: { g: { params: ['s32', 's32'], returnsVoid: true } } }).source,
  ).toMatch(/g\(a0, /);
});

test('dce deletes exactly what deadOps calls dead — the one definition the pin reads', () => {
  const base = constAt(0x02000100);
  const raw = mkValue(T.unk(32));
  const load = mkOp('load', { operands: [base.results[0]], results: [raw], attrs: { off: 0, width: 2 } });
  const ext = mkOp('zext', { operands: [raw], results: [mkValue(T.unk(32))], attrs: { width: 16 } });
  const live = constAt(7);
  const fn = {
    name: 'f',
    blocks: [{ params: [], ops: [base, load, ext, live, mkOp('ret', { operands: live.results })] }],
  };
  expect(new Set(deadOps(fn.blocks))).toEqual(new Set([base, load, ext]));
  dce(fn as unknown as Parameters<typeof dce>[0]);
  expect(fn.blocks[0].ops.map((op) => op.opcode)).toEqual(['const', 'ret']);
});

/** One block reading `width` bytes at `base` into a value nothing uses, then returning. */
const deadLoad = (base: Op, attrs: Op['attrs']): { blocks: Block[]; load: Op } => {
  const v = mkValue(T.unk(32));
  const load = mkOp('load', { operands: [base.results[0]], results: [v], attrs });
  return { blocks: [{ params: [], ops: [base, load, mkOp('ret')] }], load };
};
const constAt = (addr: number) => mkOp('const', { results: [mkValue(T.unk(32))], attrs: { value: addr } });

describe('the gates', () => {
  test('a read of a literal nothing uses is stamped', () => {
    const { blocks, load } = deadLoad(constAt(0x02000100), { off: 0, width: 4, signed: false });
    pinDeadReads(blocks, ARMV4T_AGBCC);
    expect(load.attrs.volatile).toBe(true);
  });

  test('a read something uses is not', () => {
    const v = mkValue(T.unk(32));
    const base = constAt(0x02000100);
    const load = mkOp('load', {
      operands: [base.results[0]],
      results: [v],
      attrs: { off: 0, width: 4, signed: false },
    });
    pinDeadReads([{ params: [], ops: [base, load, mkOp('ret', { operands: [v] })] }], ARMV4T_AGBCC);
    expect(load.attrs.volatile).toBeUndefined();
  });

  test('a read only a dead extension uses is as dead as the read', () => {
    const base = constAt(0x02000100);
    const raw = mkValue(T.unk(32));
    const load = mkOp('load', {
      operands: [base.results[0]],
      results: [raw],
      attrs: { off: 0, width: 2, signed: false },
    });
    const ext = mkOp('sext', { operands: [raw], results: [mkValue(T.unk(32))], attrs: { width: 16 } });
    pinDeadReads([{ params: [], ops: [base, load, ext, mkOp('ret')] }], ARMV4T_AGBCC);
    expect(load.attrs.volatile).toBe(true);
  });

  test('frame-object: a dead read of a frame object stays deletable', () => {
    const object = () =>
      mkOp('laddr', { results: [mkValue(T.unk(32))], attrs: { off: 0, width: 4, signed: false, count: 1 } });
    const kept = deadLoad(object(), { off: 0, width: 4, signed: false });
    pinDeadReads(kept.blocks, ARMV4T_AGBCC);
    expect(kept.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(object(), { off: 0, width: 4, signed: false });
    pinDeadReads(ablated.blocks, ARMV4T_AGBCC, {}, without(DEAD_READ_GATES, 'frame-object'));
    expect(ablated.load.attrs.volatile).toBe(true);
  });

  test('unmodelled-instruction: a read an unmodelled instruction may consume stays plain', () => {
    // mwcc's bit insert: `lbz r0, 76(r3)` + `rlwimi r0, r4, 7, 24, 24` + `stb r0, 76(r3)`. The
    // `rlwimi` reads the byte it inserts into, and the opaque that stands for it does not say so.
    const withOpaque = (gates?: Parameters<typeof pinDeadReads>[3]) => {
      const { blocks, load } = deadLoad(constAt(0x02000100), { off: 76, width: 1, signed: false });
      const insert = mkOp('opaque', {
        results: [mkValue(T.unk(32))],
        attrs: { reason: "unmodelled instruction 'rlwimi'" },
      });
      blocks[0].ops.splice(2, 0, insert);
      pinDeadReads(blocks, PPC_MWCC, {}, gates);
      return load;
    };
    expect(withOpaque().attrs.volatile).toBeUndefined();
    expect(withOpaque(without(DEAD_READ_GATES, 'unmodelled-instruction')).attrs.volatile).toBe(true);
  });

  test('not-a-volatile-read: a dead sign-extending narrow read stays plain on agbcc', () => {
    // agbcc reads a qualified `s16` with `ldrh` and extends in a register (target.ts
    // `volatileReadsExtendInRegister`), so an `ldsh` was a plain read in the source.
    const kept = deadLoad(constAt(0x04000004), { off: 0, width: 2, signed: true });
    pinDeadReads(kept.blocks, ARMV4T_AGBCC);
    expect(kept.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(constAt(0x04000004), { off: 0, width: 2, signed: true });
    pinDeadReads(ablated.blocks, ARMV4T_AGBCC, {}, without(DEAD_READ_GATES, 'not-a-volatile-read'));
    expect(ablated.load.attrs.volatile).toBe(true);
    // …where a compiler that extends in the load itself was given no such rule
    const ido = deadLoad(constAt(0x04000004), { off: 0, width: 2, signed: true });
    pinDeadReads(ido.blocks, MIPS_IDO);
    expect(ido.load.attrs.volatile).toBe(true);
  });

  test('held-at-word-return: a leaf 64-bit return from memory keeps no volatile high word', () => {
    // The value in the return pair's second register at a return the lift guessed one word wide.
    const held = deadLoad(constAt(0x02000100), { off: 4, width: 4, signed: false });
    pinDeadReads(held.blocks, ARMV4T_AGBCC, { atWordReturn: new Set(held.load.results) });
    expect(held.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(constAt(0x02000100), { off: 4, width: 4, signed: false });
    pinDeadReads(
      ablated.blocks,
      ARMV4T_AGBCC,
      { atWordReturn: new Set(ablated.load.results) },
      without(DEAD_READ_GATES, 'held-at-word-return'),
    );
    expect(ablated.load.attrs.volatile).toBe(true);
    // …and an extension of the read the pair holds is the read held
    const base = constAt(0x02000100);
    const raw = mkValue(T.unk(32));
    const load = mkOp('load', {
      operands: [base.results[0]],
      results: [raw],
      attrs: { off: 4, width: 2, signed: false },
    });
    const ext = mkOp('zext', { operands: [raw], results: [mkValue(T.unk(32))], attrs: { width: 16 } });
    pinDeadReads([{ params: [], ops: [base, load, ext, mkOp('ret')] }], ARMV4T_AGBCC, {
      atWordReturn: new Set(ext.results),
    });
    expect(load.attrs.volatile).toBeUndefined();
  });

  test('keeps-unused-reads: mwcc -O0 keeps a dead assignment plain', () => {
    // mwcc at -O0 keeps `x = p[5]; x = 0;`'s `lwz r31, 20(r3)` in a register nothing reads
    const o0 = targetFor('mwcc_242_81', ['-O0']).target;
    const kept = deadLoad(constAt(0x80001000), { off: 20, width: 4, signed: false });
    pinDeadReads(kept.blocks, o0);
    expect(kept.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(constAt(0x80001000), { off: 20, width: 4, signed: false });
    pinDeadReads(ablated.blocks, o0, {}, without(DEAD_READ_GATES, 'keeps-unused-reads'));
    expect(ablated.load.attrs.volatile).toBe(true);
    // …and at the level the bench's mwcc rows build, the read is stamped
    const o4 = deadLoad(constAt(0x80001000), { off: 20, width: 4, signed: false });
    pinDeadReads(o4.blocks, targetFor('mwcc_242_81', ['-O4,p']).target);
    expect(o4.load.attrs.volatile).toBe(true);
  });

  // Compiled at the keeping levels, one statement per line: a volatile `*p;` is the load into the
  // register the compiler discards it into (target.ts `discardsUnusedReadsInto`), the plain
  // `int x; x = p[5]; x = 0; *q = x;` takes a home, and `register int x;` the same.
  const objdump = (body: string) => `00000000 <f>:\n${body}`;
  const voidF = (params: string[]) => ({ prototypes: { f: { params, returnsVoid: true } } });
  test('keeps-unused-reads: mwcc -O0,p discards a volatile read into r0, and a dead local takes a home', () => {
    const o0 = targetFor('mwcc_242_81', ['-O0,p']).target;
    const vol = objdump('   0:\tlwz     r0,0(r3)\n   4:\tblr\n');
    expect(decompile('f', vol, o0, voidF(['volatile s32 *'])).source).toMatch(/^\s*\*\(volatile s32 \*\)a0;$/m);
    const home = objdump(
      '   0:\tstwu    r1,-16(r1)\n   4:\tstw     r31,12(r1)\n   8:\tlwz     r31,20(r3)\n   c:\tli      r31,0\n' +
        '  10:\tstw     r31,0(r4)\n  14:\tlwz     r31,12(r1)\n  18:\taddi    r1,r1,16\n  1c:\tblr\n',
    );
    expect(decompile('f', home, o0, voidF(['s32 *', 's32 *'])).source).not.toMatch(/volatile/);
  });
  test('keeps-unused-reads: IDO -O1 and -O0 discard a volatile read into $zero, and a dead local takes a home', () => {
    const header = 'f.o:     file format elf32-tradbigmips\n\n\nDisassembly of section .text:\n\n';
    const vol = header + objdump('   0:\tjr\tra\n   4:\tlw\tzero,0(a0)\n');
    for (const level of ['-O1', '-O0']) {
      const t = targetFor('ido7.1', ['-mips2', level, '-32', '-non_shared', '-G', '0']).target;
      expect(decompile('f', vol, t, voidF(['volatile s32 *'])).source).toMatch(/^\s*\*\(volatile s32 \*\)a0;$/m);
    }
    const o1 = targetFor('ido7.1', ['-mips2', '-O1', '-32', '-non_shared', '-G', '0']).target;
    // `register int x;`: the load is in a2, which the next instruction overwrites
    const reg = objdump(
      '   0:\tlw\ta2,20(a0)\n   4:\taddiu\tsp,sp,-8\n   8:\tmove\ta2,zero\n   c:\tsw\ta2,0(a1)\n' +
        '  10:\tjr\tra\n  14:\taddiu\tsp,sp,8\n',
    );
    expect(decompile('f', header + reg, o1, voidF(['s32 *', 's32 *'])).source).not.toMatch(/volatile/);
    // `int x;`: the load is in t6 and stored to the frame
    const home = objdump(
      '   0:\tlw\tt6,20(a0)\n   4:\taddiu\tsp,sp,-8\n   8:\tsw\tt6,4(sp)\n   c:\tsw\tzero,4(sp)\n' +
        '  10:\tsw\tzero,0(a1)\n  14:\tjr\tra\n  18:\taddiu\tsp,sp,8\n',
    );
    expect(decompile('f', header + home, o1, voidF(['s32 *', 's32 *'])).source).not.toMatch(/volatile/);
  });
  test('keeps-unused-reads: the discard register is what admits a read, not the level', () => {
    // at mwcc -O0 the same read is stamped when it is handed in as discarded, and left plain when not
    const o0 = targetFor('mwcc_242_81', ['-O0']).target;
    const r0 = deadLoad(constAt(0x80001000), { off: 0, width: 4, signed: false });
    pinDeadReads(r0.blocks, o0, { discarded: new Set(r0.load.results) });
    expect(r0.load.attrs.volatile).toBe(true);
    const r31 = deadLoad(constAt(0x80001000), { off: 0, width: 4, signed: false });
    pinDeadReads(r31.blocks, o0, { discarded: new Set() });
    expect(r31.load.attrs.volatile).toBeUndefined();
  });

  test('undecided-at-keeping-level: a keeping level on a compiler with no discard register refuses a read no evidence claims', () => {
    // agbcc -O0 of `void f(volatile int *p) { *p; }`: `ldr r0, [r1]` nothing reads, the same code as
    // `register int x; x = p[5]; x = 0;` — dropped or stamped, one of the two is wrong C
    const o0 = targetFor('agbcc', ['-mthumb-interwork', '-O0', '-fhex-asm', '-fprologue-bugfix']).target;
    const vol =
      'f:\n\tpush\t{r7, lr}\n\tadd\tsp, sp, #-0x4\n\tmov\tr7, sp\n\tstr\tr0, [r7]\n\tldr\tr1, [r7]\n' +
      '\tldr\tr0, [r1]\n\tadd\tsp, sp, #0x4\n\tpop\t{r7}\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(() => decompile('f', vol, o0, voidF(['volatile s32 *'])).source).toThrow(
      /a read nothing uses at a level that keeps plain ones/,
    );
    // `int x; x = p[5]; x = 0; *q = x;`: the read is stored to the frame, and lifts
    const home =
      'f:\n\tpush\t{r7, lr}\n\tadd\tsp, sp, #-0xc\n\tmov\tr7, sp\n\tstr\tr0, [r7]\n\tstr\tr1, [r7, #0x4]\n' +
      '\tldr\tr1, [r7]\n\tadd\tr0, r1, #0\n\tadd\tr0, r0, #0x14\n\tldr\tr1, [r0]\n\tstr\tr1, [r7, #0x8]\n' +
      '\tmov\tr0, #0x0\n\tstr\tr0, [r7, #0x8]\n\tldr\tr0, [r7, #0x4]\n\tldr\tr1, [r7, #0x8]\n\tstr\tr1, [r0]\n' +
      '\tadd\tsp, sp, #0xc\n\tpop\t{r7}\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(decompile('f', home, o0, voidF(['s32 *', 's32 *'])).source).not.toMatch(/volatile/);
    // …and the IR-level pin: a read a gate claims is left plain, one none claims refuses
    const spilled = deadLoad(constAt(0x02000000), { off: 0, width: 4, signed: false });
    pinDeadReads(spilled.blocks, o0, { spilled: new Set(spilled.load.results) });
    expect(spilled.load.attrs.volatile).toBeUndefined();
    const bare = deadLoad(constAt(0x02000000), { off: 0, width: 4, signed: false });
    expect(() => pinDeadReads(bare.blocks, o0, { name: 'f' })).toThrow(/cannot lift 'f': a read nothing uses/);
    // at -O2 the same read is stamped
    pinDeadReads(bare.blocks, ARMV4T_AGBCC);
    expect(bare.load.attrs.volatile).toBe(true);
    // ablated, the read no gate claims is stamped at -O0 too
    const ablated = deadLoad(constAt(0x02000000), { off: 0, width: 4, signed: false });
    pinDeadReads(ablated.blocks, o0, { name: 'f' }, without(DEAD_READ_GATES, 'undecided-at-keeping-level'));
    expect(ablated.load.attrs.volatile).toBe(true);
    // a compare or a computation is no evidence at a keeping level: agbcc -O0's `if (*vp) {}` is
    // the same `ldr; cmp; beq` as `if (p[0]) {}`, and a volatile bitfield's `ldr; lsl; lsr` reads
    // as arithmetic. Both refuse: `compared` and `computed` come after the refusal.
    const compared = deadLoad(constAt(0x02000000), { off: 0, width: 4, signed: false });
    expect(() => pinDeadReads(compared.blocks, o0, { name: 'f', compared: new Set(compared.load.results) })).toThrow(
      /cannot lift 'f'/,
    );
    pinDeadReads(
      compared.blocks,
      o0,
      { name: 'f', compared: new Set(compared.load.results) },
      without(DEAD_READ_GATES, 'undecided-at-keeping-level'),
    );
    expect(compared.load.attrs.volatile).toBeUndefined();
    const ifEmpty =
      'f:\n\tpush\t{r7, lr}\n\tadd\tsp, sp, #-0x4\n\tmov\tr7, sp\n\tstr\tr0, [r7]\n\tldr\tr0, [r7]\n' +
      '\tldr\tr1, [r0]\n\tcmp\tr1, #0\n\tbeq\t.L3\n.L3:\n\tadd\tsp, sp, #0x4\n\tpop\t{r7}\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(() => decompile('f', ifEmpty, o0, voidF(['volatile s32 *'])).source).toThrow(
      /a read nothing uses at a level that keeps plain ones/,
    );
    // `if (*vp) {} else {}` and `*vp ? 1 : 2;` are `beq .L4; b .L4`: the two edges meet only
    // through the forwarder the `b` sits in, and the branch chooses nothing all the same
    const forwarded =
      'f:\n\tpush\t{r7, lr}\n\tadd\tsp, sp, #-0x4\n\tmov\tr7, sp\n\tstr\tr0, [r7]\n\tldr\tr0, [r7]\n' +
      '\tldr\tr1, [r0]\n\tcmp\tr1, #0\n\tbeq\t.L4\n\tb\t.L4\n.L3:\n.L4:\n.L2:\n\tadd\tsp, sp, #0x4\n\tpop\t{r7}\n' +
      '\tpop\t{r0}\n\tbx\tr0\n';
    expect(() => decompile('f', forwarded, o0, voidF(['volatile s32 *'])).source).toThrow(
      /a read nothing uses at a level that keeps plain ones/,
    );
    const bitfield =
      'f:\n\tpush\t{r7, lr}\n\tadd\tsp, sp, #-0x4\n\tmov\tr7, sp\n\tstr\tr0, [r7]\n\tldr\tr0, [r7]\n' +
      '\tldr\tr1, [r0]\n\tlsl\tr2, r1, #0x18\n\tlsr\tr0, r2, #0x1b\n\tadd\tsp, sp, #0x4\n\tpop\t{r7}\n' +
      '\tpop\t{r0}\n\tbx\tr0\n';
    expect(() => decompile('f', bitfield, o0, voidF(['s32 *'])).source).toThrow(
      /a read nothing uses at a level that keeps plain ones/,
    );
  });

  test('keeps-unused-reads: mwcc -O0,p moves a narrowing assignment out of r0 into a home, which is no discard', () => {
    // `signed char x; x = p[5]; x = 0;` is `lwz r0` + `extsb r31,r0`: a home, plain or volatile alike
    const o0 = targetFor('mwcc_242_81', ['-O0,p']).target;
    const home = objdump(
      '   0:\tstwu    r1,-16(r1)\n   4:\tstw     r31,12(r1)\n   8:\tlwz     r0,20(r3)\n   c:\textsb   r31,r0\n' +
        '  10:\tli      r31,0\n  14:\tlwz     r31,12(r1)\n  18:\taddi    r1,r1,16\n  1c:\tblr\n',
    );
    expect(decompile('f', home, o0, voidF(['s32 *'])).source).not.toMatch(/volatile/);
    const param = objdump('   0:\tlwz     r0,20(r3)\n   4:\textsb   r4,r0\n   8:\tblr\n');
    expect(decompile('f', param, o0, voidF(['s32 *', 's8'])).source).not.toMatch(/volatile/);
    const moved = objdump('   0:\tlwz     r0,20(r3)\n   4:\tmr      r4,r0\n   8:\tblr\n');
    expect(decompile('f', moved, o0, voidF(['s32 *', 's32'])).source).not.toMatch(/volatile/);
    // an extension that stays in r0 is still the discard: `(short)*vp;`
    const cast = objdump('   0:\tlwz     r0,0(r3)\n   4:\textsh   r0,r0\n   8:\tblr\n');
    expect(decompile('f', cast, o0, voidF(['volatile s32 *'])).source).toMatch(/volatile s32/);
  });

  test("keeps-unused-reads: any write of a discarded load's value to another register homes it, whatever the op", () => {
    // `unsigned char x; x = p[5]; x = 0;` is `lwz r0` + `clrlwi r31,r0,24`, lowered to an `and`:
    // the write to r31 homes the load, whether the op is lowered to an `and` or a `zext`
    const load = (): { op: Op; v: ReturnType<typeof mkValue> } => {
      const v = mkValue(T.unk(32));
      return { op: mkOp('load', { operands: [mkValue(T.unk(32))], results: [v], attrs: { off: 20, width: 4 } }), v };
    };
    const derived = (opcode: 'and' | 'zext' | 'sext', from: ReturnType<typeof mkValue>) => {
      const v = mkValue(T.unk(32));
      return { op: mkOp(opcode, { operands: [from], results: [v], attrs: { width: 8 } }), v };
    };
    const homedU8 = load();
    const masked = derived('and', homedU8.v);
    const viaR0 = load();
    const extR0 = derived('zext', viaR0.v);
    const outOfR0 = derived('sext', extR0.v);
    const kept = load();
    const keptExt = derived('sext', kept.v);
    const blocks: Block[] = [
      {
        params: [],
        ops: [homedU8.op, masked.op, viaR0.op, extR0.op, outOfR0.op, kept.op, keptExt.op, mkOp('ret')],
      },
    ];
    const left = leftInDiscardRegister(blocks, new Set([homedU8.v, viaR0.v, kept.v]), [masked.v, outOfR0.v]);
    // an op's write to r31, and one out of r0 of what r0 computed from the load, home it; a load
    // whose extension the discard register keeps (`(char)*vp;`) stays discarded
    expect([...left]).toEqual([kept.v]);
  });

  test('keeps-unused-reads: IDO discards a volatile doubleword into the pair zero:at', () => {
    const header = 'f.o:     file format elf32-tradbigmips\n\n\nDisassembly of section .text:\n\n';
    const o1 = targetFor('ido7.1', ['-mips2', '-O1', '-32', '-non_shared', '-G', '0']).target;
    const pair = header + objdump('   0:\tlw\tzero,0(a0)\n   4:\tjr\tra\n   8:\tlw\tat,4(a0)\n   c:\tnop\n');
    const both = decompile('f', pair, o1, voidF(['volatile s32 *'])).source;
    expect(both).toMatch(/^\s*\*\(volatile s32 \*\)a0;$/m);
    expect(both).toMatch(/^\s*\(\(volatile s32 \*\)a0\)\[1\];$/m);
    // an `at` word that is not the one above the discarded word is not its pair
    const apart = header + objdump('   0:\tlw\tzero,0(a0)\n   4:\tjr\tra\n   8:\tlw\tat,8(a0)\n   c:\tnop\n');
    expect(decompile('f', apart, o1, voidF(['volatile s32 *'])).source).not.toMatch(/\[2\]/);
  });

  test('keeps-unused-reads: the IDO pair zero:at survives what -O1 schedules between its halves', () => {
    const header = 'f.o:     file format elf32-tradbigmips\n\n\nDisassembly of section .text:\n\n';
    const o1 = targetFor('ido7.1', ['-mips2', '-O1', '-32', '-non_shared', '-G', '0']).target;
    const stamped = (body: string, params: string[]) =>
      (
        decompile('f', header + objdump(body), o1, voidF(params)).source.match(/\(volatile s32 \*\)a\d\)?(\[1\])?;/g) ??
        []
      ).length;
    // `struct S { volatile long long a; int b; }; s->a; s->b = x;` reordered as -O1 does: a store
    // through the pair's own base between the halves
    const store = '   0:\tlw\tzero,0(a0)\n   4:\tsw\ta1,8(a0)\n   8:\tjr\tra\n   c:\tlw\tat,4(a0)\n';
    expect(stamped(store, ['s32 *', 's32'])).toBe(2);
    // a load into another register between, and two pairs interleaved
    const loads =
      '   0:\tlw\tzero,0(a0)\n   4:\tlw\tzero,0(a1)\n   8:\tlw\tt6,0(a2)\n   c:\tlw\tat,4(a0)\n' +
      '  10:\tsw\tt6,0(a3)\n  14:\tjr\tra\n  18:\tlw\tat,4(a1)\n';
    expect(stamped(loads, ['s32 *', 's32 *', 's32 *', 's32 *'])).toBe(4);
    // a write to the base register moves the address the `at` word reads: no longer the pair half
    const moved = '   0:\tlw\tzero,0(a0)\n   4:\taddiu\ta0,a0,8\n   8:\tjr\tra\n   c:\tlw\tat,4(a0)\n';
    expect(stamped(moved, ['s32 *'])).toBe(1);
  });

  test('keeps-unused-reads is a fact of the level, per family', () => {
    expect(['0', '0,p', '1', '4,p', '4,s'].map((l) => keepsUnusedReadsAt('mwcc', l))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(['0', '1', '2', '3'].map((l) => keepsUnusedReadsAt('ido', l))).toEqual([true, true, false, false]);
    expect(['0', '1', '2'].map((l) => keepsUnusedReadsAt('agbcc', l))).toEqual([true, false, false]);
    expect(['0', '1', '2'].map((l) => keepsUnusedReadsAt('gcc', l))).toEqual([true, false, false]);
    expect(targetFor('ido7.1', ['-O2']).target.compilerBehaviors.keepsUnusedReads).toBeUndefined();
    expect(targetFor('ido7.1', []).target.compilerBehaviors.keepsUnusedReads).toBe(true); // IDO's default is -O1
  });

  test('the register a keeping level discards an unused read into is a fact of the compiler', () => {
    // compiled at -O0,p (mwcc) and -O1/-O0 (IDO): a volatile `*p;` is `lwz r0` / `lw zero`; agbcc,
    // gcc 2.7.2 and KMC at -O0 load it into a register a `register` local takes as well
    const into = (id: Parameters<typeof targetFor>[0], flags: string[]) =>
      targetFor(id, flags).target.compilerBehaviors.discardsUnusedReadsInto;
    for (const id of ['mwcc_242_81', 'mwcc_247_107', 'mwcc_233_163n'] as const) {
      expect(into(id, ['-O0,p'])).toBe('r0');
    }
    expect(into('ido7.1', ['-O1'])).toBe('zero');
    expect(into('ido7.1', ['-O0'])).toBe('zero');
    for (const id of ['agbcc', 'gcc2.7.2kmc', 'gcc2.7.2'] as const) {
      expect(into(id, ['-O0'])).toBeUndefined();
    }
  });

  test("keeps-unused-reads: a level no flag names keeps, as every family's unflagged compile was measured to", () => {
    // mwcc 2.4.2 with no level, with `-opt off` and with `-opt level=0` keeps `x = p[5]; x = 0;`'s
    // `lwz r31, 20(r3)`; KMC gcc 2.7.2 with no -O emits -O0's object byte for byte
    for (const f of ['mwcc', 'gcc', 'agbcc', 'ido'] as const) {
      expect(keepsUnusedReadsAt(f, undefined)).toBe(true);
    }
    const keeps = (id: Parameters<typeof targetFor>[0], flags: string[]) =>
      targetFor(id, flags).target.compilerBehaviors.keepsUnusedReads;
    expect(keeps('mwcc_242_81', [])).toBe(true);
    expect(keeps('mwcc_242_81', ['-opt', 'off'])).toBe(true);
    expect(keeps('mwcc_242_81', ['-opt', 'level=0'])).toBe(true);
    // an `-opt` word the table cannot read leaves the level unknown even beside a `-O` word
    expect(keeps('mwcc_242_81', ['-O4,p', '-opt', 'off'])).toBe(true);
    expect(keeps('mwcc_242_81', ['-O4,p'])).toBeUndefined();
    expect(keeps('gcc2.7.2kmc', [])).toBe(true);
    expect(keeps('gcc2.7.2kmc', ['-O2'])).toBeUndefined();
  });

  test('held-at-undeclared-call: a read the guessed arity leaves out stays plain', () => {
    const held = deadLoad(constAt(0x02000100), { off: 4, width: 4, signed: false });
    pinDeadReads(held.blocks, ARMV4T_AGBCC, { atUndeclaredCall: new Set(held.load.results) });
    expect(held.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(constAt(0x02000100), { off: 4, width: 4, signed: false });
    pinDeadReads(
      ablated.blocks,
      ARMV4T_AGBCC,
      { atUndeclaredCall: new Set(ablated.load.results) },
      without(DEAD_READ_GATES, 'held-at-undeclared-call'),
    );
    expect(ablated.load.attrs.volatile).toBe(true);
  });

  test('compared: a read only a dead compare consumes stays plain', () => {
    const held = deadLoad(constAt(0x02000100), { off: 0, width: 4, signed: false });
    pinDeadReads(held.blocks, PPC_MWCC, { compared: new Set(held.load.results) });
    expect(held.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(constAt(0x02000100), { off: 0, width: 4, signed: false });
    pinDeadReads(
      ablated.blocks,
      PPC_MWCC,
      { compared: new Set(ablated.load.results) },
      without(DEAD_READ_GATES, 'compared'),
    );
    expect(ablated.load.attrs.volatile).toBe(true);
  });

  test('spilled: a read whose value was stored to the frame stays plain', () => {
    // KMC `struct S s = *p; return s.a;`: `lw v1, 4(a0); sw v1, 4(sp)`, a slot nothing reloads
    const held = deadLoad(constAt(0x80001000), { off: 4, width: 4, signed: false });
    pinDeadReads(held.blocks, MIPS_GCC, { spilled: new Set(held.load.results) });
    expect(held.load.attrs.volatile).toBeUndefined();
    const ablated = deadLoad(constAt(0x80001000), { off: 4, width: 4, signed: false });
    pinDeadReads(
      ablated.blocks,
      MIPS_GCC,
      { spilled: new Set(ablated.load.results) },
      without(DEAD_READ_GATES, 'spilled'),
    );
    expect(ablated.load.attrs.volatile).toBe(true);
  });

  test('computed: a read a dead add consumes stays plain', () => {
    // KMC `v += 3` on a long long it truncates: `lw a2, 0(a0)` feeds an `addu` nothing reads
    const run = (gates?: Parameters<typeof pinDeadReads>[3]) => {
      const base = constAt(0x80001000);
      const raw = mkValue(T.unk(32));
      const load = mkOp('load', { operands: [base.results[0]], results: [raw], attrs: { off: 0, width: 4 } });
      const carry = mkValue(T.unk(32));
      const sum = mkOp('add', { operands: [raw, carry], results: [mkValue(T.unk(32))] });
      pinDeadReads([{ params: [carry], ops: [base, load, sum, mkOp('ret')] }], MIPS_GCC, {}, gates);
      return load.attrs.volatile;
    };
    expect(run()).toBeUndefined();
    expect(run(without(DEAD_READ_GATES, 'computed'))).toBe(true);
  });

  test('addresses-plain-read: a read that is the address of a read the pin left plain is that read’s use', () => {
    // the outer read sign-extends on agbcc, so `not-a-volatile-read` leaves it plain, and the
    // pointer it read through was the compiler's to compute — at -O0 as at -O2, where it is
    // evidence the refusal does not override
    const o0 = targetFor('agbcc', ['-mthumb-interwork', '-O0']).target;
    const run = (target: typeof o0, gates?: Parameters<typeof pinDeadReads>[3]) => {
      const pp = mkValue(T.unk(32));
      const inner = mkOp('load', { operands: [pp], results: [mkValue(T.unk(32))], attrs: { off: 0, width: 4 } });
      const outer = mkOp('load', {
        operands: [inner.results[0]],
        results: [mkValue(T.unk(32))],
        attrs: { off: 0, width: 2, signed: true },
      });
      pinDeadReads([{ params: [pp], ops: [inner, outer, mkOp('ret')] }], target, { name: 'f' }, gates);
      expect(outer.attrs.volatile).toBeUndefined();
      return inner.attrs.volatile;
    };
    expect(run(ARMV4T_AGBCC)).toBeUndefined();
    expect(run(o0)).toBeUndefined();
    expect(run(ARMV4T_AGBCC, without(DEAD_READ_GATES, 'addresses-plain-read'))).toBe(true);
    expect(() => run(o0, without(DEAD_READ_GATES, 'addresses-plain-read'))).toThrow(/cannot lift 'f'/);
  });

  test('declared-plain: a dead read of a global declared plain stays deletable', () => {
    const run = (declarations: Declarations, off = 0, gates?: Parameters<typeof pinDeadReads>[3]) => {
      const { blocks, load } = deadLoad(mkOp('gaddr', { results: [mkValue(T.unk(32))], attrs: { sym: 'gS' } }), {
        off,
        width: 4,
        signed: false,
      });
      pinDeadReads(blocks, ARMV4T_AGBCC, { declarations }, gates);
      return load.attrs.volatile;
    };
    const ctx = (src: string) => ({ context: globalsFromContext(src, 'c') });
    // agbcc merges `if (gS) *q = 1; else *q = 1;`'s arms after flow, and keeps the plain `ldr`
    expect(run(ctx('extern int gS;'))).toBeUndefined();
    expect(run(ctx('extern int gS;'), 0, without(DEAD_READ_GATES, 'declared-plain'))).toBe(true);
    expect(run(ctx('extern volatile int gS;'))).toBe(true);
    expect(run({})).toBe(true); // nothing declares it: no evidence either way
    // a map that lays the object out answers by byte
    const layout = (volatileAt4: boolean): Declarations => ({
      symbols: new Map([
        [
          0x03000000,
          [
            {
              name: 'gS',
              kind: 'data',
              declared: true,
              shape: 'struct',
              layout: [
                { name: 'a', offset: 0, size: 4 },
                { name: 'b', offset: 4, size: 4, volatile: volatileAt4 },
              ],
            },
          ],
        ],
      ]),
    });
    expect(run(layout(true), 0)).toBeUndefined();
    expect(run(layout(true), 4)).toBe(true);
    expect(run(layout(false), 4)).toBeUndefined();
    // an array's map entry carries its element chain's qualifiers and no element layout: only a
    // base-type element (`elemSigned` stated) makes that qualifier the whole answer — klonoa's
    // `gEntityAnimationInfo[]` is an array of structs whose `frame` member is `volatile u8`
    const array = (elem: { elemSigned?: boolean }): Declarations => ({
      symbols: new Map([
        [0x03000000, [{ name: 'gS', kind: 'data', declared: true, shape: 'array', elemSize: 4, ...elem }]],
      ]),
    });
    expect(run(array({ elemSigned: false }), 2)).toBeUndefined();
    expect(run(array({}), 2)).toBe(true);
  });

  // `gV[0] = gN; *(vu8 *)((u8 *)gV + 1); gV[0] = 7;` under `extern u32 gV[];`: every compiler
  // measured keeps the byte read and both stores, and dropping the read drops the first store with
  // it on recompile (agbcc 300 of 300 runs; ido 7.1, gcc 2.7.2 and KMC keep one `sw` of two).
  test('declared-plain: a dead read of bytes a store earlier in its block wrote is stamped', () => {
    const run = (storeOff: number, between?: Op) => {
      const gv = mkOp('gaddr', { results: [mkValue(T.unk(32))], attrs: { sym: 'gV' } });
      const value = mkValue(T.unk(32));
      const store = mkOp('store', { operands: [gv.results[0], value], attrs: { off: storeOff, width: 4 } });
      const load = mkOp('load', {
        operands: [gv.results[0]],
        results: [mkValue(T.unk(32))],
        attrs: { off: 1, width: 1, signed: false },
      });
      const ops = [gv, store, ...(between === undefined ? [] : [between]), load, mkOp('ret')];
      pinDeadReads([{ params: [value], ops }], ARMV4T_AGBCC, {
        declarations: { context: globalsFromContext('extern u32 gV[];', 'c') },
      });
      return load.attrs.volatile;
    };
    expect(run(0)).toBe(true);
    // a store to other bytes leaves the merged-arms reading
    expect(run(4)).toBeUndefined();
    // a call between ends the block's evidence
    expect(run(0, mkOp('call', { results: [mkValue(T.unk(32))], attrs: { callee: 'g' } }))).toBeUndefined();
  });

  // `u32 *q = gQ; *q = gN; *(vu8 *)gA; *q = 7;` under `extern u32 gA[];`: agbcc keeps the byte read
  // and both stores, as the read may alias `*q`; dropped, the recompile deletes the first store
  // (300 of 300 runs). A store whose address names no global may be what the read reads.
  test('declared-plain: a dead read a store through an unnamed address before it may have written is stamped', () => {
    const run = (target = ARMV4T_AGBCC) => {
      const q = mkValue(T.unk(32));
      const value = mkValue(T.unk(32));
      const ga = mkOp('gaddr', { results: [mkValue(T.unk(32))], attrs: { sym: 'gA' } });
      const store = mkOp('store', { operands: [q, value], attrs: { off: 0, width: 4 } });
      const load = mkOp('load', {
        operands: [ga.results[0]],
        results: [mkValue(T.unk(32))],
        attrs: { off: 0, width: 1, signed: false },
      });
      pinDeadReads([{ params: [q, value], ops: [ga, store, load, mkOp('ret')] }], target, {
        declarations: { context: globalsFromContext('extern u32 gA[];', 'c') },
      });
      return load.attrs.volatile;
    };
    expect(run()).toBe(true);
    // at a level that keeps a plain read nothing uses, the plain read keeps the store itself
    expect(run(targetFor('agbcc', ['-mthumb-interwork', '-O0']).target)).toBeUndefined();
  });

  // `gV[0] = gN; if (gS[0]) *(vu8 *)gK; gV[0] = 7;` under plain declarations: agbcc keeps the branch
  // and the byte read in its arm; dropped, the arm is empty, the branch goes, and the two stores
  // fall in one block, where the recompile deletes the first (300 of 300 runs).
  test('declared-plain: a dead read that alone makes a conditional arm is stamped', () => {
    const run = (extra: Op[] = []) => {
      const c = mkValue(T.unk(32));
      const gk = mkOp('gaddr', { results: [mkValue(T.unk(32))], attrs: { sym: 'gK' } });
      const load = mkOp('load', {
        operands: [gk.results[0]],
        results: [mkValue(T.unk(32))],
        attrs: { off: 0, width: 1, signed: false },
      });
      const join: Block = { params: [], ops: [mkOp('ret')] };
      const arm: Block = {
        params: [],
        ops: [gk, load, ...extra, mkOp('br', { successors: [{ block: join, args: [] }] })],
      };
      const entry: Block = {
        params: [c],
        ops: [
          mkOp('cond_br', {
            operands: [c],
            successors: [
              { block: arm, args: [] },
              { block: join, args: [] },
            ],
          }),
        ],
      };
      pinDeadReads([entry, arm, join], ARMV4T_AGBCC, {
        declarations: { context: globalsFromContext('extern u8 gK[];', 'c') },
      });
      return load.attrs.volatile;
    };
    expect(run()).toBe(true);
    // an arm with a call in it is no arm the read alone makes, and the read is left to its declaration
    expect(run([mkOp('call', { results: [mkValue(T.unk(32))], attrs: { callee: 'g' } })])).toBeUndefined();
  });

  test('a read that computes another dead read’s address is decided after it, and is then live', () => {
    // `*(volatile int *)*pp;`: the read of `pp` is the address of the kept read, not a read of its own
    const pp = mkValue(T.unk(32));
    const inner = mkOp('load', { operands: [pp], results: [mkValue(T.unk(32))], attrs: { off: 0, width: 4 } });
    const outer = mkOp('load', {
      operands: [inner.results[0]],
      results: [mkValue(T.unk(32))],
      attrs: { off: 0, width: 4 },
    });
    pinDeadReads([{ params: [pp], ops: [inner, outer, mkOp('ret')] }], ARMV4T_AGBCC);
    expect(outer.attrs.volatile).toBe(true);
    expect(inner.attrs.volatile).toBeUndefined();
  });

  test('a declared void return’s operand is no use: the read it carries is stamped', () => {
    const run = (own?: { returnsVoid: true }) => {
      const base = constAt(0x040000dc);
      const v = mkValue(T.unk(32));
      const load = mkOp('load', { operands: [base.results[0]], results: [v], attrs: { off: 0, width: 4 } });
      pinDeadReads([{ params: [], ops: [base, load, mkOp('ret', { operands: [v] })] }], ARMV4T_AGBCC, { own });
      return load.attrs.volatile;
    };
    expect(run({ returnsVoid: true })).toBe(true);
    expect(run()).toBeUndefined();
  });

  // agbcc of `extern unsigned char gCount; void f(int d) { if (d) { gCount = 1; *(volatile unsigned
  // short *)0x4000006; } else { gCount = 2; } }`: the read is in r0 on one path to the `bx lr` and a
  // constant on the other, so the `ret` reads the join of the two.
  describe('a read carried to a declared void return through a join', () => {
    const joined = (also: (carried: ReturnType<typeof mkValue>) => Op[]) => {
      const base = constAt(0x04000006);
      const v = mkValue(T.unk(32));
      const two = mkOp('const', { results: [mkValue(T.unk(32))], attrs: { value: 2 } });
      const carried = mkValue(T.unk(32));
      const load = mkOp('load', { operands: [base.results[0]], results: [v], attrs: { off: 0, width: 2 } });
      const exit: Block = { params: [carried], ops: [...also(carried), mkOp('ret', { operands: [carried] })] };
      const arm: Block = { params: [], ops: [base, load, mkOp('br', { successors: [{ block: exit, args: [v] }] })] };
      const other: Block = { params: [], ops: [two, mkOp('br', { successors: [{ block: exit, args: two.results }] })] };
      const entry: Block = {
        params: [],
        ops: [
          mkOp('cond_br', {
            operands: [mkValue(T.unk(32))],
            successors: [
              { block: arm, args: [] },
              { block: other, args: [] },
            ],
          }),
        ],
      };
      return { blocks: [entry, arm, other, exit], load };
    };

    test('the join is no use, and the read is stamped', () => {
      const run = (own?: { returnsVoid: true }) => {
        const { blocks, load } = joined(() => []);
        pinDeadReads(blocks, ARMV4T_AGBCC, { own });
        return load.attrs.volatile;
      };
      expect(run({ returnsVoid: true })).toBe(true);
      expect(run()).toBeUndefined();
    });

    test('a join an effect reads too is a use', () => {
      const { blocks, load } = joined((carried) => [
        mkOp('store', { operands: [mkValue(T.unk(32)), carried], attrs: { off: 0, width: 4 } }),
      ]);
      pinDeadReads(blocks, ARMV4T_AGBCC, { own: { returnsVoid: true } });
      expect(load.attrs.volatile).toBeUndefined();
    });

    test('what a gate asks of the join is asked of the read: one the machine computed with stays plain', () => {
      const { blocks, load } = joined((carried) => [
        mkOp('add', { operands: [carried, carried], results: [mkValue(T.unk(32))] }),
      ]);
      pinDeadReads(blocks, ARMV4T_AGBCC, { own: { returnsVoid: true } });
      expect(load.attrs.volatile).toBeUndefined();
    });

    test('a join a compare consumed leaves the read plain', () => {
      const { blocks, load } = joined(() => []);
      const carried = blocks[3].params[0];
      pinDeadReads(blocks, ARMV4T_AGBCC, { own: { returnsVoid: true }, compared: new Set([carried]) });
      expect(load.attrs.volatile).toBeUndefined();
    });

    test('compiled: the read is spelled on its own path', () => {
      const asm = [
        '\t.code\t16',
        '\t.thumb_func',
        'e4:',
        '\tcmp\tr0, #0',
        '\tbeq\t.L3',
        '\tldr\tr1, .L5',
        '\tmov\tr0, #0x1',
        '\tstrb\tr0, [r1]',
        '\tldr\tr0, .L5+0x4',
        '\tldrh\tr0, [r0]',
        '\tb\t.L4',
        '\t.align\t2, 0',
        '.L5:',
        '\t.word\tgCount',
        '\t.word\t0x4000006',
        '.L3:',
        '\tldr\tr1, .L7',
        '\tmov\tr0, #0x2',
        '\tstrb\tr0, [r1]',
        '.L4:',
        '\tbx\tlr',
        '\t.align\t2, 0',
        '.L7:',
        '\t.word\tgCount',
      ].join('\n');
      const source = decompile('e4', asm, ARMV4T_AGBCC, {
        prototypes: { e4: { params: ['s32'], returnsVoid: true } },
      }).source;
      expect(source).toMatch(/gCount = 1;\n\s*\*\(volatile u16 \*\)(0x4000006|67108870);\n\s*} else {/);
    });
  });

  test('the refusals are REPORTED: a tallied table counts each one by its gate', () => {
    const t = tallying(DEAD_READ_GATES);
    const frame = mkOp('laddr', {
      results: [mkValue(T.unk(32))],
      attrs: { off: 0, width: 4, signed: false, count: 1 },
    });
    pinDeadReads(deadLoad(frame, { off: 0, width: 4, signed: false }).blocks, ARMV4T_AGBCC, {}, t.gates);
    pinDeadReads(deadLoad(constAt(0x04000004), { off: 0, width: 2, signed: true }).blocks, ARMV4T_AGBCC, {}, t.gates);
    expect(t.refusals()).toEqual([
      ['frame-object', 1],
      ['not-a-volatile-read', 1],
    ]);
  });
});
