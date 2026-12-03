import type { SymbolMap } from '@asmlift/core/symbols';
import { ARMV4T_AGBCC, PPC_MWCC } from '@asmlift/core/target';
import { describe, expect, it } from 'vitest';

import { calleeNames, guessedArityCallees, guessedArityNote } from '../../src/callees';

// `LoadBGTilemapData` scored 578 without `--proto '{"thunk_HeapFree":{"params":1}}'` against a
// 547 baseline, and 24 of one session's 79 ranked runs of it were launched without the flag. The
// note exists so the guess is in the log instead of in a doc the runner has to remember.

const LBG = `
	thumb_func_start LoadBGTilemapData
LoadBGTilemapData: @ 0804B4B0
	push {r4, r5, r6, r7, lr}
	bl DecompressAlloc
	b _0804B604
_0804B604:
	bl thunk_HeapFree
	bl _0804B604
	pop {r0}
`;

describe('calleeNames', () => {
  it('takes the bl targets and drops the ones that are labels in the same asm', () => {
    // agbcc emits `bl` as an intra-function LONG BRANCH — one klonoa function is 28 KB of them,
    // so a bl target is not evidence of a callee unless nothing here defines it.
    expect(calleeNames(LBG, 'LoadBGTilemapData')).toEqual(['DecompressAlloc', 'thunk_HeapFree']);
  });

  it('drops the function itself, and reads objdump operands as well as bare symbols', () => {
    const mips = `
glabel func_80012340
/* 0000 */  jal   func_80012340
/* 0004 */  jal   osRecvMesg
    `;
    expect(calleeNames(mips, 'func_80012340')).toEqual(['osRecvMesg']);
    expect(calleeNames('  bl 8004b60 <thunk_HeapFree>\n', 'Fn')).toEqual(['thunk_HeapFree']);
    // `<name+0x12>` is an interior address, not a call to `name`
    expect(calleeNames('  bl 8004b60 <thunk_HeapFree+0x12>\n', 'Fn')).toEqual([]);
  });

  // `objdump -dr` of an O32 object: `jal 0` is unrelocated, so its `<name>` is whatever sits at
  // .text+0, and the relocation under it names the callee; the dump holds every function in the
  // object, and only the lifted one's calls are its callees
  it('reads a call through its relocation, and only in the lifted function of a whole-object dump', () => {
    const dump = [
      '00000000 <rt8>:',
      '   0:\t27bdfff8 \taddiu\tsp,sp,-8',
      '   4:\t03e00008 \tjr\tra',
      '00000054 <ct8>:',
      '  60:\t0c000000 \tjal\t0 <rt8>',
      '\t\t\t60: R_MIPS_26\ttm8',
      '  68:\t0c00000c \tjal\t30 <st>',
      '\t\t\t68: R_MIPS_26\t.text',
      '  70:\t0c000004 \tjal\t10 <rt8+0x10>',
      '\t\t\t70: R_MIPS_26\tother',
    ].join('\n');
    expect(calleeNames(dump, 'ct8')).toEqual(['tm8', 'st', 'other']);
    expect(calleeNames(dump, 'rt8')).toEqual([]);
    // the MIPS dump prints no relocation; the object's side table holds it
    const bare = ['Disassembly of section .text:', ...dump.split('\n').filter((l) => !l.includes('R_MIPS'))].join('\n');
    const relocs = [
      { section: '.text', offset: 0x60, type: 'R_MIPS_26', sym: 'tm8', addend: 0 },
      { section: '.text', offset: 0x68, type: 'R_MIPS_26', sym: '.text', addend: 0 },
    ];
    expect(calleeNames(bare, 'ct8', relocs)).toEqual(['tm8', 'st']);
    expect(calleeNames(bare, 'ct8')).toEqual(['rt8', 'st']);
  });

  it('ignores a register-indirect call and a mnemonic inside a comment', () => {
    expect(calleeNames('  jalr $t9\n  @ bl NotACall\n  # jal NotACall\n', 'Fn')).toEqual([]);
  });

  it('ignores a CTR-indirect PPC call, which names nothing to report an arity for', () => {
    expect(calleeNames('  bctrl\n', 'Fn')).toEqual([]);
    expect(calleeNames('  bcctrl 20, 0, 0\n', 'Fn')).toEqual([]);
    // and it is still not a call when a comment follows the mnemonic on the same line
    expect(calleeNames('  bctrl # call through r12\n', 'Fn')).toEqual([]);
    // THE case that separates this rule from listing `bctrl` among the call mnemonics: a token
    // after `bctrl` is not the callee — the branch goes to CTR whatever follows it — so a rule
    // that matched the mnemonic and read an operand would report a phantom name here.
    expect(calleeNames('  bctrl foo\n', 'Fn')).toEqual([]);
  });
});

describe('guessedArityCallees', () => {
  it('is every callee when nothing declares one', () => {
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC)).toEqual(['DecompressAlloc', 'thunk_HeapFree']);
  });

  // The lowering reads a callee its project does not declare at the compiler's runtime table, then
  // at the C standard's signatures (`calleeDeclaration`), so neither is a guess; a project entry
  // stating no parameter list leaves it there, and one that states one is read instead.
  it('does not count a runtime helper or a C-standard function, whose signature the lowering reads', () => {
    const asm = 'f:\n\tbl\t__addsf3\n\tbl\t__divsi3\n\tbl\tmemcpy\n\tbl\tlogv\n';
    expect(guessedArityCallees(asm, 'f', ARMV4T_AGBCC)).toEqual(['logv']);
    expect(guessedArityCallees(asm, 'f', ARMV4T_AGBCC, { __divsi3: { returnsVoid: true } })).toEqual(['logv']);
    expect(guessedArityCallees(asm, 'f', ARMV4T_AGBCC, { __divsi3: { params: ['Unsized', 'Unsized'] } })).toEqual([
      '__divsi3',
      'logv',
    ]);
    // PowerPC's table names none of agbcc's helpers
    expect(guessedArityCallees(asm, 'f', PPC_MWCC)).toEqual(['__addsf3', '__divsi3', 'logv']);
  });

  it('counts a --proto entry, in both the count and the typed-list form', () => {
    expect(
      guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, {
        thunk_HeapFree: { params: 1 },
        DecompressAlloc: { params: ['void *', 'u32'] },
      }),
    ).toEqual([]);
  });

  it('does NOT count a params the frontend cannot read — the same reader decides both', () => {
    // `params: "1"` decompiles at a GUESSED arity (`declaredCallArgs` returns undefined), so a
    // note that called it declared would be the exact false reassurance this line exists to prevent.
    expect(
      guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, { thunk_HeapFree: { params: '1' } as never }),
    ).toEqual(['DecompressAlloc', 'thunk_HeapFree']);
  });

  // A `double` is two general argument words where the target passes it in them, and no layout
  // where it does not, so the note asks the frontend's question with the target's answer.
  it('counts a double parameter only on a target that passes it in general words', () => {
    const typed = { thunk_HeapFree: { params: ['double'] }, DecompressAlloc: { params: 2 } };
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, typed)).toEqual([]);
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', PPC_MWCC, typed)).toEqual(['thunk_HeapFree']);
  });

  it('counts a struct passed by value that the declaration lays out, where the target passes it in words', () => {
    const layout = { kind: 'struct' as const, members: [{ name: 'a', type: 'u32' }] };
    const typed = {
      thunk_HeapFree: { params: ['struct S'], byValueLayouts: { 0: layout } },
      DecompressAlloc: { params: 2 },
    };
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, typed)).toEqual([]);
  });

  // `byValueRefusal`: the frontend refuses such a call rather than guess its arity, so the note
  // neither calls it guessed nor advises a `params: N` that would read the struct as N words
  it('does not count a struct passed by value that no rule places, which the frontend refuses', () => {
    const layout = { kind: 'struct' as const, members: [{ name: 'a', type: 'u32' }] };
    const typed = {
      thunk_HeapFree: { params: ['struct S'], byValueLayouts: { 0: layout } },
      DecompressAlloc: { params: 2 },
    };
    // a target that passes no struct in words
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', PPC_MWCC, typed)).toEqual([]);
    // a declaration that does not lay the struct out
    const unlaid = { ...typed, thunk_HeapFree: { params: ['s32', 'struct S'] } };
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, unlaid)).toEqual([]);
    expect(guessedArityNote(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, unlaid)).toBe('');
  });

  it('counts a signature the project ELF declares', () => {
    const symbols: SymbolMap = new Map([
      [
        0x08000100,
        [
          {
            name: 'DecompressAlloc',
            addr: 0x08000100,
            kind: 'code' as const,
            signature: { returns: null, params: [] },
          },
        ],
      ],
    ]);
    expect(guessedArityCallees(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, undefined, symbols)).toEqual(['thunk_HeapFree']);
  });
});

describe('guessedArityNote', () => {
  it('is empty when every arity is declared — a clean run says nothing', () => {
    expect(
      guessedArityNote(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, {
        DecompressAlloc: { params: 2 },
        thunk_HeapFree: { params: 1 },
      }),
    ).toBe('');
  });

  it('names the callees and shows the flag that fixes it', () => {
    const note = guessedArityNote(LBG, 'LoadBGTilemapData', ARMV4T_AGBCC, { DecompressAlloc: { params: 2 } });
    expect(note).toContain('asmlift: [proto] 1 callee(s)');
    expect(note).toContain('thunk_HeapFree');
    expect(note).toContain('--proto');
    expect(note.endsWith('\n')).toBe(true);
  });

  // a callee whose body outside the input bounds what it reads is still guessed, within that bound
  it('names a callee whose body in tools.asmlift.elf the lift asked on a line of its own', () => {
    const note = guessedArityNote(
      LBG,
      'LoadBGTilemapData',
      ARMV4T_AGBCC,
      undefined,
      undefined,
      undefined,
      new Map([['thunk_HeapFree', 1]]),
    );
    expect(note.split('\n')).toEqual([
      'asmlift: [proto] 1 callee(s) have no declared arity, guessed from the argument registers: DecompressAlloc — pass --proto \'{"DecompressAlloc":{"params":N}}\' if a guess is wrong',
      'asmlift: [proto] 1 callee(s) have no declared arity, guessed from the argument registers, each register the ' +
        'call left unset checked against what its body in tools.asmlift.elf reads: thunk_HeapFree (at most 1 argument word) — pass --proto \'{"thunk_HeapFree":{"params":N}}\' if a guess is wrong',
      '',
    ]);
  });

  // a body read off the project's assembly (cli splat-bodies.ts) is named by its file
  it('names a callee whose body in the project asm the lift asked by that file', () => {
    const note = guessedArityNote(
      LBG,
      'LoadBGTilemapData',
      ARMV4T_AGBCC,
      { DecompressAlloc: { params: 2 } },
      undefined,
      undefined,
      new Map([['thunk_HeapFree', 1]]),
      undefined,
      new Map([['thunk_HeapFree', 'asm/nonmatchings/m/thunk_HeapFree.s']]),
    );
    expect(note.split('\n')).toEqual([
      'asmlift: [proto] 1 callee(s) have no declared arity, guessed from the argument registers, each register the ' +
        "call left unset checked against what its body in the project's asm reads, where that file assembles to the " +
        'code in tools.asmlift.elf: thunk_HeapFree (asm/nonmatchings/m/thunk_HeapFree.s, at most 1 argument word) — ' +
        'pass --proto \'{"thunk_HeapFree":{"params":N}}\' if a guess is wrong',
      '',
    ]);
  });

  // a call the lift sized off its callee's stack loads (core `DecompileResult.calleeStackSized`) is no guess
  it('names a callee whose call its own body sized as that, not as a guess', () => {
    const note = guessedArityNote(
      LBG,
      'LoadBGTilemapData',
      ARMV4T_AGBCC,
      undefined,
      undefined,
      undefined,
      new Map([['thunk_HeapFree', 1]]),
      new Map([['thunk_HeapFree', 5]]),
    );
    expect(note.split('\n')).toEqual([
      'asmlift: [proto] 1 callee(s) have no declared arity, guessed from the argument registers: DecompressAlloc — pass --proto \'{"DecompressAlloc":{"params":N}}\' if a guess is wrong',
      'asmlift: [proto] 1 callee(s) have no declared arity, each call sized by the incoming stack words its own ' +
        'body loads, past every argument register: thunk_HeapFree (9 argument words) — pass --proto \'{"thunk_HeapFree":{"params":N}}\' to state it',
      '',
    ]);
  });

  // …and one whose call was passed stack words past the ones its body reads (core
  // `DecompileResult.calleeStackExact`) was not sized by its loads, and is named as passed them unread
  it('names a callee passed stack words its own body never reads as that, not as sized by its loads', () => {
    const note = guessedArityNote(
      LBG,
      'LoadBGTilemapData',
      ARMV4T_AGBCC,
      undefined,
      undefined,
      undefined,
      new Map([['thunk_HeapFree', 1]]),
      new Map([['thunk_HeapFree', 1]]),
      undefined,
      undefined,
      undefined,
      new Map([['thunk_HeapFree', 0]]),
    );
    expect(note.split('\n')).toEqual([
      'asmlift: [proto] 1 callee(s) have no declared arity, guessed from the argument registers: DecompressAlloc — pass --proto \'{"DecompressAlloc":{"params":N}}\' if a guess is wrong',
      'asmlift: [proto] 1 callee(s) have no declared arity, each call passed every stack word staged for it, past every ' +
        'argument register, though its own body reads none past the ones it loads: thunk_HeapFree (5 argument words, ' +
        '0 stack words read) — pass --proto \'{"thunk_HeapFree":{"params":N}}\' to state it',
      '',
    ]);
  });

  // a body that decided more of a call than its registers (core `DecompileResult.calleeBodyFacts`)
  // is named with what it decided and where it was read
  it('names a callee whose own body ruled out a struct return or was passed an earlier result', () => {
    const note = guessedArityNote(
      LBG,
      'LoadBGTilemapData',
      ARMV4T_AGBCC,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new Map([['thunk_HeapFree', 'asm/nonmatchings/m/thunk_HeapFree.s']]),
      new Map([
        ['thunk_HeapFree', ['noHiddenPointer', 'readsFirst'] as const],
        ['DecompressAlloc', ['readsFirst'] as const],
      ]),
    );
    expect(note.split('\n').slice(1)).toEqual([
      'asmlift: [proto] 2 callee(s) with no declaration had a call decided by their own body: thunk_HeapFree ' +
        '(asm/nonmatchings/m/thunk_HeapFree.s: returns no struct through a hidden pointer; reads its first argument ' +
        "register, so the call is passed the earlier call's result left there), DecompressAlloc (tools.asmlift.elf: " +
        "reads its first argument register, so the call is passed the earlier call's result left there) — pass " +
        '--proto \'{"thunk_HeapFree":{"params":N,"returns":"T"}}\' to state it',
      '',
    ]);
  });
});

// A `.s` declares its functions, and a `bl` to one is a callee whose arity is guessed, not a long
// branch, so the note names every callee whose body sits in the same file.
describe('a callee the same `.s` defines', () => {
  it('is named, and named in the note', () => {
    const s =
      '\t.globl\trnd\n\t.type\t rnd,function\n\t.thumb_func\nrnd:\n\tmov\tr0, #7\n\tbx\tlr\n' +
      '\t.thumb_func\nrd1:\n\tadd\tr0, r0, #1\n\tbx\tlr\n' +
      '\tthumb_func_start rd2\nrd2:\n\tadd\tr0, r0, r1\n\tbx\tlr\n' +
      '\t.thumb_func\nf:\n\tpush\t{lr}\n\tmov\tr0, #1\n\tmov\tr1, #2\n\tmov\tr2, #3\n\tbl\trnd\n\tbl\trd1\n' +
      '\tbl\trd2\n\tbl\t.L2\n.L2:\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(calleeNames(s, 'f')).toEqual(['rnd', 'rd1', 'rd2']);
    expect(guessedArityNote(s, 'f', ARMV4T_AGBCC)).toContain('guessed from the argument registers: rnd, rd1, rd2 —');
  });
});
