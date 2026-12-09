// A load through a runtime index into a frame array is read by the outgoing-argument analysis as an
// `indexed-read` event (frontend/stackargs.ts), based where the index is added. Where the source
// indexes the array it names, that base is the array's start or inside it; a pointer formed below
// the array (`a - 1`) bases it beneath, where a staged argument may sit, so the area's bound is
// lowered only where every store it would clear reaches the read first (`loadedWordBound`). Both
// rest on a committed agbcc probe (`scripts/regen-outgoing-area-probes.ts`, `corpus/agbcc-indexed.s`)
// showing where agbcc puts the constant of `a[i - 1]`, of an array above [sp,#0], and of `a - 1`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import { ARMV4T_AGBCC } from '../src/target';

const asm = readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-indexed.s'), 'utf8');

const source = (fn: string): string => asm.slice(asm.indexOf(`${fn}:`), asm.indexOf('.Lfe', asm.indexOf(`${fn}:`)));
const lines = (fn: string): string[] =>
  source(fn)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const words = (n: number) => Array.from({ length: n }, () => 's32');
const FIVE = { five: { params: words(5), returnsVoid: true } };
const SIX = { six: { params: words(6), returnsVoid: true } };
const lift = (fn: string, prototypes = {}) => decompile(fn, source(fn), ARMV4T_AGBCC, { prototypes }).source;

describe('agbcc bases a read that indexes its own array at the array', () => {
  test('im1, six3: the constant of `a[i - 1]` stays in the index, and the array’s offset follows it', () => {
    const im1 = lines('im1');
    expect(im1.slice(im1.indexOf('sub\tr0, r0, #0x1'), im1.indexOf('ldr\tr3, [r0]') + 1)).toEqual([
      'sub\tr0, r0, #0x1',
      'lsl\tr0, r0, #0x2',
      'add\tr0, r0, sp',
      'add\tr0, r0, #0x4',
      'ldr\tr3, [r0]',
    ]);
    const six3 = lines('six3');
    expect(six3).toContain('sub\tr1, r1, #0x1');
    expect(six3.filter((l) => l === 'add\tr0, r0, #0x8')).toHaveLength(2);
  });

  test('six1: [sp,#0] is staged BETWEEN two reads, each based at the array above it', () => {
    const six1 = lines('six1');
    const staged = six1.indexOf('str\tr2, [sp]');
    expect(six1.slice(staged - 3, staged)).toEqual(['add\tr0, r0, sp', 'add\tr0, r0, #0x8', 'ldr\tr0, [r0]']);
    expect(six1.slice(staged + 1, staged + 5)).toEqual([
      'lsl\tr1, r1, #0x2',
      'add\tr1, r1, sp',
      'add\tr1, r1, #0x8',
      'ldr\tr1, [r1]',
    ]);
  });

  test('bytes, members: a byte array and a struct member add their offset after the index too', () => {
    expect(lines('bytes')).toEqual(expect.arrayContaining(['mov\tr1, sp', 'add\tr1, r1, r0', 'add\tr1, r1, #0x4']));
    // `p[i].y`: based at the member, inside the array at [sp,#4]
    expect(lines('members')).toEqual(expect.arrayContaining(['add\tr1, sp, #0x8', 'add\tr1, r1, r0']));
  });
});

describe('so a word staged beneath an indexed read is still an argument, and the read is a local', () => {
  test('ix: an array read only on some trips of a loop, then a call, lifts', () => {
    const out = lift('ix', {
      use: { params: ['u32', 's32'], returnsVoid: true },
      rng: { params: [], returnsVoid: true },
    });
    expect(out).toContain('use(((s32 *)sp0)[v0], v0)');
    expect(out).toContain('rng();');
  });

  test('declared, every staged word reaches its call', () => {
    expect(lift('im1', FIVE)).toContain('five(1, 2, 3, p0[a0 - 1], gC);');
    expect(lift('six1', SIX)).toContain('six(p0[a0], 2, 3, 4, v0, p0[a1]);');
    expect(lift('six2', SIX)).toContain('six(gI, 2, 3, 4, p0[a1], v0 + p0[a0]);');
    expect(lift('six3', SIX)).toContain('six(gI, p0[a0 + 1], 3, p0[a1 - 1], v1, v0);');
    expect(lift('bytes', FIVE)).toContain('five(1, 2, 3, p0[a0], p0[a0 + 2]);');
  });

  test('undeclared, the staged word is no local the read proves, and the lift declines', () => {
    for (const fn of ['im1', 'six1', 'six2', 'six3', 'bytes']) {
      expect(() => lift(fn)).toThrow(/the store to \[sp,#0\]/);
    }
  });

  // `p[0].x` at [sp,#4] lies below the read's base (`p[i].y`, [sp,#8]) and nothing reads it by its
  // offset: a dead member and a sixth argument are the same code there. agbcc spells `p[i].y` as the
  // member's address plus the index (`add r1, sp, #8 / add r1, r1, r0`), a pointer's spelling, so
  // the read clears nothing at all and every word above [sp,#0] is asked.
  test('members: a word below the read’s base is still asked', () => {
    expect(() => lift('members', FIVE)).toThrow(/\[sp,#4\], [^]*also reaches the call unread/);
  });
});

// A pointer the source forms BELOW its array — `u32 *p = a - 1` or `&a[-1]`, the 1-based table
// idiom — bases its read beneath the array, at [sp,#0], where a K&R call's stack argument is
// staged. The read then proves nothing about [sp,#0], and a call nothing sizes keeps the decline.
describe('a read based below its array is no proof of a local', () => {
  test('agbcc bases `(a - 1)[i]` at sp, with the array at [sp,#4]', () => {
    const below1 = lines('below1');
    expect(below1).toEqual(expect.arrayContaining(['mov\tr2, sp', 'str\tr1, [sp, #0x4]', 'add\tr0, r0, r2']));
  });

  test('and computes every argument before it stages the last stack word', () => {
    // below3: `p[i]` is argument 4, loaded before argument 5 is staged; below4 the same under `?:`
    for (const fn of ['below3', 'below4']) {
      const l = lines(fn);
      expect(l.indexOf('str\tr0, [sp]')).toBeGreaterThan(l.indexOf('ldr\tr3, [r0]'));
    }
    // below5: argument 5 is staged, then argument 6 is read and staged after it
    const below5 = lines('below5');
    expect(below5.indexOf('str\tr0, [sp, #0x4]')).toBeGreaterThan(below5.indexOf('str\tr1, [sp]'));
  });

  test('a call nothing sizes keeps its stack arguments', () => {
    for (const fn of ['below1', 'below2', 'below3', 'below4', 'below5', 'below6']) {
      expect(() => lift(fn)).toThrow(/the store to \[sp,#[04]\]/);
    }
  });
});

// A by-value struct's register words are loaded AFTER the call's stack words are stored (agbcc
// calls.c `move_block_to_reg`, and the stack part of a struct split between r3 and the stack), so a
// read through a pointer formed below its array can run between a staged word's store and its call.
// With a call nothing sizes ahead of it, the read clears nothing, whatever is stored on the way
// (`thumb.ts` `indexedReadBelow`).
describe('a read after a call’s last staged word clears nothing', () => {
  test('agbcc stages the stack words, then loads the struct’s register words through the index', () => {
    for (const [fn, staged] of [
      ['blk1', 'str\tr0, [sp]'],
      ['blk2', 'str\tr0, [sp, #0x4]'],
      ['blk3', 'str\tr0, [sp]'],
    ] as const) {
      const l = lines(fn);
      const last = l.lastIndexOf(staged);
      expect(last).toBeGreaterThan(0);
      expect(l.slice(last + 1).filter((x) => /^ldr\tr[0-3], \[r[0-3](, #0x[48])?\]$/.test(x)).length).toBeGreaterThan(
        1,
      );
      expect(l.slice(last + 1).some((x) => x.startsWith('str'))).toBe(false);
    }
  });

  // Reload's spill of an indirect call's address (`prepare_call_address`, under register pressure):
  // agbcc DOES store a frame word after the call's last staged word and after the struct's reads,
  // and loads it straight back into the register the call goes through. A word loaded back is a
  // local's, so that store raises no read's ceiling.
  test('fpspill: agbcc stores and reloads a frame word between the last staged word and the call', () => {
    const l = lines('fpspill');
    const call = l.indexOf('bl\t_call_via_r4');
    const staged = l.lastIndexOf('str\tr0, [sp]');
    const window = l.slice(staged + 1, call);
    expect(window.slice(0, 2)).toEqual(['ldr\tr2, [r1]', 'ldr\tr3, [r1, #0x4]']);
    expect(window).toContain('str\tr0, [sp, #0x48]');
    expect(window.at(-1)).toBe('ldr\tr4, [sp, #0x48]');
    expect(() => lift('fpspill')).toThrow(/stack pointer used as data|address-taken stack local/);
  });

  test('and a call nothing sizes keeps its stack arguments', () => {
    for (const fn of ['blk1', 'blk2', 'blk3']) {
      expect(() => lift(fn)).toThrow(/the store to \[sp,#0\]/);
    }
  });
});

// Both readings of an indexed read rest on agbcc's staging order, a field of its own
// (`target.ts` `stagedStackWordReachesOnlyItsCall`), not on the escape premise beside it.
describe('the staging order is a declared premise', () => {
  const NO_ORDER = {
    ...ARMV4T_AGBCC,
    compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, stagedStackWordReachesOnlyItsCall: undefined },
  };
  const USE = { use: { params: ['u32', 's32'], returnsVoid: true }, rng: { params: [], returnsVoid: true } };

  test('without it, an array read only through an index is unread by offset, and the lift declines', () => {
    expect(() => decompile('ix', source('ix'), NO_ORDER, { prototypes: USE })).toThrow(/stack pointer used as data/);
  });

  // A local's word stored after the read and loaded back is no staged word, so it raises no
  // ceiling: the read clears nothing, and [sp,#0] keeps the refusal. At any width, through a
  // capture, after the call, or on every trip of a loop, the store is a local's.
  test('blk1 with a local stored after the read and loaded back declines', () => {
    const m3 = '\tmov\tr3, #0x3\n';
    const spilled = (src: string, at: string, text: string): string => {
      expect(src).toContain(at);
      return src.replace(at, at + text);
    };
    for (const text of [
      '\tstr\tr3, [sp, #0x14]\n\tldr\tr3, [sp, #0x14]\n',
      '\tstr\tr3, [sp, #0x18]\n\tldr\tr3, [sp, #0x18]\n',
      '\tstr\tr3, [sp, #0x14]\n\tldrh\tr3, [sp, #0x16]\n',
      '\tstr\tr3, [sp, #0x14]\n\tadd\tr3, sp, #0x14\n\tldr\tr3, [r3]\n',
      '\tmov\tr12, r3\n.LX:\n\tstr\tr3, [sp, #0x14]\n\tldr\tr3, [sp, #0x14]\n\tsub\tr3, r3, #0x1\n\tcmp\tr3, #0\n\tbne\t.LX\n\tmov\tr3, r12\n',
    ]) {
      const src = spilled(source('blk1'), m3, text);
      expect(() => decompile('blk1', src, ARMV4T_AGBCC, { prototypes: {} })).toThrow(/stack pointer used as data/);
    }
    const afterRead = spilled(source('blk1'), '\tldr\tr0, [r2]\n', '\tstr\tr0, [sp, #0x14]\n\tldr\tr0, [sp, #0x14]\n');
    expect(() => decompile('blk1', afterRead, ARMV4T_AGBCC, { prototypes: {} })).toThrow(/the store to \[sp,#0\]/);
    const reloadedPastCall = spilled(
      spilled(source('blk1'), m3, '\tstr\tr3, [sp, #0x14]\n'),
      '\tbl\tkr\n',
      '\tldr\tr1, [sp, #0x14]\n\tadd\tr0, r0, r1\n',
    );
    expect(() => decompile('blk1', reloadedPastCall, ARMV4T_AGBCC, { prototypes: {} })).toThrow(
      /the store to \[sp,#0\]/,
    );
    const blk2 = spilled(source('blk2'), m3, '\tstr\tr3, [sp, #0x18]\n\tldr\tr3, [sp, #0x18]\n');
    expect(() => decompile('blk2', blk2, ARMV4T_AGBCC, { prototypes: {} })).toThrow(/the store to \[sp,#0\]/);
  });

  // A store after the read raises no ceiling, however its word is or is not read back: through a
  // capture in another block, an `ldm` writeback, a register offset, after the call, or never.
  test('blk1 with any store after the read declines, its word read back or not', () => {
    const at = (src: string, after: string, text: string): string => {
      expect(src).toContain(after);
      return src.replace(after, after + text);
    };
    const m3 = '\tmov\tr3, #0x3\n';
    const bl = '\tbl\tkr\n';
    const st = '\tstr\tr3, [sp, #0x14]\n';
    const blk1 = source('blk1');
    const shapes: Record<string, string> = {
      storeOnly: at(blk1, m3, st),
      r4AfterCall: at(at(blk1, m3, st), bl, '\tldr\tr1, [r4, #0x14]\n\tadd\tr0, r0, r1\n'),
      r4CrossBlock: at(blk1, m3, st + '\tb\t.LY\n.LY:\n\tldr\tr3, [r4, #0x14]\n'),
      capCrossBlock: at(blk1, m3, st + '\tadd\tr3, sp, #0x14\n\tb\t.LY\n.LY:\n\tldr\tr3, [r3]\n'),
      regOffConst: at(blk1, m3, st + '\tmov\tr3, #0x14\n\tldr\tr3, [r4, r3]\n'),
      regOffConstSp: at(
        blk1,
        m3,
        st + '\tmov\tr3, sp\n\tmov\tr12, r3\n\tmov\tr3, #0x14\n\tadd\tr3, r12\n\tldr\tr3, [r3]\n',
      ),
      subCapture: at(blk1, m3, st + '\tadd\tr3, sp, #0x18\n\tsub\tr3, #0x4\n\tldr\tr3, [r3]\n'),
      subCapture3: at(blk1, m3, st + '\tadd\tr3, sp, #0x18\n\tsub\tr3, r3, #0x4\n\tldr\tr3, [r3]\n'),
      ldmWb: at(blk1, m3, st + '\tadd\tr3, sp, #0x14\n\tldmia\tr3!, {r3}\n'),
      ldmWb2: at(
        blk1,
        m3,
        st + '\tmov\tr12, r0\n\tadd\tr0, sp, #0x10\n\tldmia\tr0!, {r3}\n\tldmia\tr0!, {r3}\n\tmov\tr0, r12\n',
      ),
      backEdgeLoadFirst: at(
        blk1,
        m3,
        '\tmov\tr12, r3\n.LX2:\n\tldr\tr3, [sp, #0x14]\n\tstr\tr3, [sp, #0x14]\n\tsub\tr3, r3, #0x1\n\tcmp\tr3, #0\n\tbne\t.LX2\n\tmov\tr3, r12\n',
      ),
      capOnly: at(blk1, m3, st + '\tadd\tr3, sp, #0x14\n\tmov\tr3, #0x3\n'),
      capPublished: at(blk1, m3, st + '\tadd\tr3, sp, #0x14\n\tstr\tr3, [r4, #0x18]\n\tmov\tr3, #0x3\n'),
      capCrossBlockLdrh: at(blk1, m3, st + '\tadd\tr3, sp, #0x14\n\tb\t.LY\n.LY:\n\tldrh\tr3, [r3]\n'),
      r4CapCross: at(blk1, m3, st + '\tmov\tr3, r4\n\tb\t.LY\n.LY:\n\tldr\tr3, [r3, #0x14]\n'),
      r4AfterCallCross: at(at(blk1, m3, st), bl, '\tb\t.LZ\n.LZ:\n\tldr\tr1, [r4, #0x14]\n\tadd\tr0, r0, r1\n'),
    };
    for (const [name, src] of Object.entries(shapes)) {
      expect(() => decompile('blk1', src, ARMV4T_AGBCC, { prototypes: {} }), name).toThrow(
        /stack pointer used as data|address-taken stack local/,
      );
    }
  });

  // A call a typed list declares bounds nothing, but it ends no path: kr, which nothing sizes,
  // still lies ahead, and gI at [sp,#0] may be staged for it.
  test('blk1 with a typed call between the read and kr declines', () => {
    const before = (src: string, at: string, text: string): string => {
      expect(src).toContain(at);
      return src.replace(at, text + at);
    };
    const bl = '\tbl\tkr\n';
    const save = '\tmov\tr8, r0\n\tmov\tr9, r1\n\tmov\tr10, r2\n\tmov\tr11, r3\n';
    const restore = '\tmov\tr0, r8\n\tmov\tr1, r9\n\tmov\tr2, r10\n\tmov\tr3, r11\n';
    const consts = '\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n\tmov\tr2, #0x3\n\tmov\tr3, #0x4\n';
    const v0 = { params: [], returnsVoid: true };
    const cases: [string, string, Record<string, object>][] = [
      ['typedFooBeforeKr', before(source('blk1'), bl, save + '\tbl\tfoo\n' + restore), { foo: v0 }],
      [
        'typedFooArgsBeforeKr',
        before(source('blk1'), bl, save + '\tbl\tfoo\n' + restore),
        { foo: { params: words(4), returnsVoid: true } },
      ],
      ['fooThenConstKr', before(source('blk1'), bl, '\tbl\tfoo\n' + consts), { foo: v0 }],
      ['twoTypedBeforeKr', before(source('blk1'), bl, save + '\tbl\tfoo\n\tbl\tbar\n' + restore), { foo: v0, bar: v0 }],
      [
        'typedThenCountKr',
        before(source('blk1'), bl, save + '\tbl\tfoo\n' + restore),
        { foo: v0, kr: { params: 5, returns: 'int' } },
      ],
    ];
    for (const [name, src, prototypes] of cases) {
      expect(() => decompile('blk1', src, ARMV4T_AGBCC, { prototypes }), name).toThrow(/stack pointer used as data/);
    }
  });

  // A typed list with fewer words than the asm stages: a plain call refuses it (the staged word is
  // never reloaded, or lies outside the declared block), and so does the same call after a read
  // through a pointer formed below its array, which clears nothing.
  test('a declaration that leaves a staged word unstated refuses, plainly or after a pointer read', () => {
    const typed = (n: number) => ({ kr: { params: words(n), returns: 'int' } });
    for (const [fn, n] of [
      ['blk1', 4],
      ['blk2', 4],
      ['blk3', 5],
    ] as const) {
      expect(() => decompile(fn, source(fn), ARMV4T_AGBCC, { prototypes: typed(n) }), `${fn} typed${n}`).toThrow(
        /stack pointer used as data/,
      );
    }
    const f = (body: string) =>
      `f:\n\tpush\t{r4, lr}\n\tadd\tsp, sp, #-0x8\n${body}\tadd\tsp, sp, #0x8\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n` +
      `\t.align\t2, 0\n.L9:\n\t.word\tgI\n\t.word\tgK\n`;
    const args = '\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n\tmov\tr2, #0x3\n\tmov\tr3, #0x4\n\tbl\tkr\n';
    const one = f('\tldr\tr0, .L9\n\tldr\tr0, [r0]\n\tstr\tr0, [sp]\n' + args);
    const two = f(
      '\tldr\tr0, .L9\n\tldr\tr0, [r0]\n\tstr\tr0, [sp]\n\tldr\tr0, .L9+4\n\tldr\tr0, [r0]\n\tstr\tr0, [sp, #0x4]\n' +
        args,
    );
    const lift1 = (src: string, n: number | null) =>
      decompile('f', src, ARMV4T_AGBCC, { prototypes: n === null ? {} : typed(n) }).source;
    for (const n of [null, 2, 4, 6]) {
      expect(() => lift1(one, n), `one word, typed${n}`).toThrow(/stack pointer used as data/);
    }
    expect(lift1(one, 5)).toContain('kr(1, 2, 3, 4, gI)');
    for (const n of [null, 2, 4, 5]) {
      expect(() => lift1(two, n), `two words, typed${n}`).toThrow(/stack pointer used as data/);
    }
    expect(lift1(two, 6)).toContain('kr(1, 2, 3, 4, gI, gK)');
  });

  test('below3 with its last stack word staged before the read declines: nothing is stored after the read', () => {
    const staged = '\tldr\tr0, .L36+0xc\n\tldr\tr0, [r0]\n\tstr\tr0, [sp]\n';
    const read = '\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r2\n\tldr\tr3, [r0]\n';
    const swapped = source('below3').replace(read + staged, staged.replaceAll('r0', 'r1') + read);
    expect(swapped).not.toBe(source('below3'));
    expect(() => decompile('below3', swapped, ARMV4T_AGBCC)).toThrow(/the store to \[sp,#0\]/);
  });
});

// agbcc strength-reduces a loop over a local array to a pointer captured BEFORE the loop and
// stepped by the load itself (`mov r5, sp` … `.L: ldmia r5!, {r0}` … `blt .L`), so the read is in
// another block than the capture. A must-hold across blocks (`thumb.ts` `steppedFrameReads`) reads
// it as an `indexed-read` from the capture's offset up, only where every call after it is stated
// exactly by a typed parameter list.
describe('a pointer stepped up from a capture before the loop', () => {
  const WALK = {
    use: { params: ['u32', 's32'], returnsVoid: true },
    rng: { params: [], returnsVoid: true },
    five: { params: words(5), returnsVoid: true },
  };

  test('agbcc captures before the loop and steps with the load', () => {
    for (const fn of ['walk4', 'walkcall', 'walkkr']) {
      const l = lines(fn);
      const head = l.findIndex((x) => /^\.L\d+:$/.test(x));
      expect(l.slice(0, head)).toEqual(
        expect.arrayContaining([expect.stringMatching(/^(mov\tr5, sp|add\tr5, sp, #0x4)$/)]),
      );
      expect(l[head + 1]).toBe('ldmia\tr5!, {r0}');
    }
    // `*++p` from `a - 1` steps with an add, from a capture at the frame base beneath the array
    const below = lines('walkbelow');
    expect(below).toEqual(expect.arrayContaining(['mov\tr5, sp', 'str\tr0, [sp, #0x4]', 'add\tr5, r5, #0x4']));
  });

  test('walk4, walkcall: the walk is a read of the array, and a typed call after it lifts', () => {
    expect(lift('walk4', WALK)).toMatch(/v0 = \(s32 \*\)sp0;\s+do \{\s+use\(\*v0, 0\);\s+v0 = v0 \+ 1;/);
    const walkcall = lift('walkcall', WALK);
    expect(walkcall).toContain('use(*v0, v1);');
    expect(walkcall).toContain('rng();');
  });

  test('a call nothing sizes, after the walk or before it, keeps its stack arguments', () => {
    for (const fn of ['walkkr', 'walkbefore']) {
      expect(() => lift(fn, WALK)).toThrow(/the store to \[sp,#0\] is never reloaded/);
    }
  });

  test('a pointer stepped down, or a stepped read below a typed call’s staged word, declines', () => {
    expect(() => lift('walkdn', WALK)).toThrow(/the store to \[sp,#0\] is never reloaded/);
    // the read is based at [sp,#0], where `five` stages its fifth word, so it bounds nothing, and the
    // array's stores reach `five` unread on the path that skips the loop
    expect(() => lift('walkbelow', WALK)).toThrow(/also reaches the call unread/);
  });

  test('the hold is a must: one path that writes the pointer otherwise, and the walk is no read', () => {
    const src = source('walkcall');
    const latch = '\tblt\t.L79\t@cond_branch\n';
    expect(src).toContain(latch);
    const clobbered = src.replace(latch, '\tmov\tr5, r6\n' + latch);
    expect(() => decompile('walkcall', clobbered, ARMV4T_AGBCC, { prototypes: WALK })).toThrow(
      /the store to \[sp,#0\]/,
    );
    // …and a call nothing sizes after it clears nothing
    const untyped = { ...WALK, rng: { returnsVoid: true } };
    expect(() => decompile('walkcall', src, ARMV4T_AGBCC, { prototypes: untyped })).toThrow(/the store to \[sp,#0\]/);
  });
});

// agbcc prints a constant move down as `sub` (thumb.md addsi3 prints `(plus rD (const_int -k))` as
// `sub %0, %0, #%n2`), so a pointer the source forms below an array at [sp,#0) is a frame address
// below sp: `mov r5, sp / sub r5, #0x4` for `a - 1`, and `(b - 3)[i]` an index sum moved down after
// the index is added. The Thumb frontend follows the `sub` as it follows an `add` (`thumb.ts`
// `frameAddressDefined`), and the frame audit folds it (`foldMovedCaptures`), so the base is a
// capture at [sp,#-4), where no word of this frame lies.
describe('a base agbcc forms below sp', () => {
  const PROTOS = {
    use: { params: ['u32', 's32'], returnsVoid: true },
    use1: { params: ['u32'], returnsVoid: true },
    usep: { params: ['u32 *'], returnsVoid: true },
    kr: { returns: 'int' },
  };
  const noRebase = {
    ...ARMV4T_AGBCC,
    compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, captureBelowLocalsRebases: undefined },
  };

  test('agbcc forms it with `sub`, moving a capture or an index sum down', () => {
    expect(lines('subhand')).toEqual(expect.arrayContaining(['mov\tr5, sp', 'sub\tr5, r5, #0x4', 'add\tr4, r4, r5']));
    expect(lines('subst')).toEqual(expect.arrayContaining(['mov\tr2, sp', 'sub\tr2, r2, #0x4', 'str\tr1, [r0]']));
    expect(lines('subbm3')).toEqual(
      expect.arrayContaining(['add\tr1, sp, #0x8', 'add\tr1, r0, r1', 'sub\tr1, r1, #0xc']),
    );
    expect(lines('subkr3')).toEqual(
      expect.arrayContaining(['add\tr0, r0, sp', 'add\tr0, r0, #0x4', 'sub\tr0, r0, #0xc', 'str\tr0, [sp]']),
    );
  });

  test('the frontend follows the `sub` to a capture below sp, which no per-object frame holds', () => {
    // subhand hands the base to `usep` before reading through it: the escape is the frame from
    // [sp,#0] up, so the outgoing-argument analysis takes neither stored word for an argument
    for (const fn of ['subhand', 'subprew', 'subbm3', 'subst']) {
      expect(() => decompile(fn, source(fn), noRebase, { prototypes: PROTOS })).toThrow(
        'the captured address at [sp,#-4) is below the reserved local area',
      );
    }
  });

  // Nothing of this frame lies below sp, so the base is the array's address moved down
  // (`captureBelowLocalsRebases`): the locals are kept as one object and the capture rebased onto it
  test('rebased onto the array above it, a read, a store, a walk and a hand-off through it lift', () => {
    const lifted = (fn: string) => decompile(fn, source(fn), ARMV4T_AGBCC, { prototypes: PROTOS }).source;
    const hand = lifted('subhand');
    expect(hand).toContain('usep((u32)sp0 + -4);');
    expect(hand).toContain('use1(((s32 *)((u32)sp0 + -4))[a0]);');
    expect(lifted('subst')).toContain('((s32 *)((u32)sp0 + -4))[a0] = gC;');
    expect(lifted('subbm3')).toContain('use(((s32 *)((u32)sp0 + -4))[a0], p0[a0]);');
    expect(lifted('subprew')).toMatch(/v1 = \(s32 \*\)\(\(u32\)sp0 \+ -4\);[^]*\*\(v1 \+ 1\) = v0 \+ v2;/);
  });

  // Past imm8 agbcc forms the base from a literal-pool constant, `ldr rK, =-k / add rD, rK, sp`, with
  // no `sub`: the shared rebase takes any capture below sp, however it was formed
  test('a base past imm8, formed from a literal-pool constant and no `sub`, rebases the same way', () => {
    expect(lines('subfar')).toEqual(expect.arrayContaining(['add\tr4, r4, sp', 'add\tr0, r4, r1', '.word\t-0x118']));
    expect(lines('subfarh')).toEqual(expect.arrayContaining(['add\tr0, r0, sp', '.word\t-0x118']));
    const FAR = { ...PROTOS, fill: { params: ['u32 *'], returnsVoid: true } };
    const lifted = (fn: string) => decompile(fn, source(fn), ARMV4T_AGBCC, { prototypes: FAR }).source;
    expect(lifted('subfar')).toContain('return ((s32 *)((u32)sp0 + -280))[a0];');
    expect(lifted('subfarh')).toContain('usep((u32)sp0 + -280);');
    expect(lifted('subfarst')).toContain('((s32 *)((u32)sp0 + -280))[a0] = gC;');
    for (const fn of ['subfar', 'subfarh', 'subfarst']) {
      expect(() => decompile(fn, source(fn), noRebase, { prototypes: FAR })).toThrow(
        'the captured address at [sp,#-280) is below the reserved local area',
      );
    }
  });

  // `p = a - 2` and `(a - 3)[i]` with `a` at [sp,#4], beneath which `kr`'s fifth word is staged at
  // [sp,#0]: the read is based below sp, which proves no local at [sp,#0], and `kr` sizes nothing
  test('beside a word staged for a K&R call, it declines', () => {
    for (const fn of ['subkr2', 'subkr3']) {
      expect(() => decompile(fn, source(fn), ARMV4T_AGBCC, { prototypes: PROTOS })).toThrow(
        /the store to \[sp,#0\] is never reloaded/,
      );
    }
  });

  // Handed out, a base below sp reaches the frame from [sp,#0] up only where no call takes a stack
  // word (`subhand`, above). `kr` sizes nothing, so [sp,#0] may be its staged fifth word, of which
  // the address names nothing: `subesc` (`kr(a - 2, 2, 3, 4, gC)`) stages one, and `subkrh` (`kr(a -
  // 1)`, which stages none) is the same bytes as far as the analysis reads them, so both decline
  test('handed to a K&R call that nothing sizes, it declines', () => {
    expect(lines('subesc')).toEqual(expect.arrayContaining(['mov\tr0, sp', 'sub\tr0, r0, #0x4', 'str\tr1, [sp]']));
    for (const fn of ['subesc', 'subkrh']) {
      expect(() => decompile(fn, source(fn), ARMV4T_AGBCC, { prototypes: PROTOS })).toThrow(
        /the store to \[sp,#0\] is never reloaded/,
      );
    }
  });
});
