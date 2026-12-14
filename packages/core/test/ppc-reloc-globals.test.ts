// PowerPC global recovery from relocations, and the symbol-naming policy that decides which
// recovered names may be written down at all. The sibling capability is frontend/mips.ts's
// `%hi`/`%lo` fold (test/mips-reloc-globals.test.ts); the listings here are hand-authored in the
// exact shape mwcc's objdump prints, relocation lines and all.
import { expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import { PPC_MWCC } from '../src/target';

const dis = (sym: string, lines: string) => decompile(sym, `0 <${sym}>:\n${lines}`, PPC_MWCC).source;

// Each refusing kind of the naming policy, seen through a real lift. The symbol spellings are
// corpus spellings; the point of each case is that the refusal SAYS WHICH KIND it saw, so a reader
// of the artifact learns why the row is a dead end rather than a capability gap.
test('an anonymous constant pool entry is refused by name', () => {
  const asm = '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t@193\n   4:\tblr\n';
  expect(() => dis('pool', asm)).toThrow(/anonymous constant pool entry \('@193'\)/);
});

test('a section-relative label is refused by name', () => {
  const asm = '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t...bss.0\n   4:\tblr\n';
  expect(() => dis('sect', asm)).toThrow(/section-relative label \('\.\.\.bss\.0'\)/);
});

test("a function-scope static's mangled name is refused by name", () => {
  const asm = '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\tsprHideTbl$797\n   4:\tblr\n';
  expect(() => dis('stat', asm)).toThrow(/function-scope static \('sprHideTbl\$797'\)/);
});

test('a C++ vtable is refused although declaring it would compile', () => {
  // `extern u32 __vt__6System;` is valid C — nothing downstream would object. Only the policy
  // catches it, and this is the `unksp0` failure mode the policy exists to prevent.
  const asm = '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t__vt__6System\n   4:\tblr\n';
  expect(() => dis('vt', asm)).toThrow(/C\+\+ virtual table \('__vt__6System'\)/);
});

test('a spellable symbol is never refused BY NAME — its decline is structural', () => {
  // The two refusals must stay distinguishable. `g_fdinfo` is an ordinary extern, so nothing about
  // the NAME stops it; this listing declines because the `@ha` half has no `@l` completing it.
  // r4, not r3: the `lis` defines its destination, so an `@ha` left in the RETURN register is read
  // by the `ret` and stops at the read guard instead — also loud, but a different sentence.
  const asm = '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tg_fdinfo\n   4:\tblr\n';
  expect(() => dis('plain', asm)).toThrow(/no modelled instruction consumes its '@l' half/);
  expect(() => dis('plain', asm)).not.toThrow(/no C source|cannot enter|nothing to declare/);
});

// ── the small-data (SDA) memory operand ────────────────────────────────────────────────────────
// `R_PPC_EMB_SDA21` is the simpler half of the same capability: one relocation, one instruction,
// nothing to pair. The printed `0(0)` says nothing — the linker substitutes r13/r2 for the base
// register and a section-relative displacement for the offset — so the address is exactly the
// relocation's symbol plus its addend.

test('an SDA load recovers the named global rather than a read through a fabricated base', () => {
  // marioparty4:HuSysVWaitGet, verbatim, whose reference source is `return (s16) minimumVcount;`.
  const asm = '   0:\tlwz     r0,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tminimumVcount\n   4:\textsh   r3,r0\n   8:\tblr\n';
  expect(dis('HuSysVWaitGet', asm)).toContain('minimumVcount');
});

test('an SDA store writes the named global', () => {
  const asm = '   0:\tstw     r3,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tboardRandSeed\n   4:\tblr\n';
  expect(dis('setseed', asm)).toContain('boardRandSeed = ');
});

test("the relocation's addend picks the word — SYM and SYM+0x4 are different accesses", () => {
  // marioparty4:SLSerialNoCheck's shape. Without the addend both relocations read as the same name
  // and the second load silently reads the wrong word.
  const asm =
    '   0:\tlwz     r3,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tSLSerialNo\n' +
    '   4:\tlwz     r4,0(0)\n\t\t\t4: R_PPC_EMB_SDA21\tSLSerialNo+0x4\n' +
    '   8:\tadd     r3,r3,r4\n   c:\tblr\n';
  const src = dis('serial', asm);
  expect(src).toContain('&SLSerialNo'); // the symbol is recovered…
  expect(src).toContain('p0[1]'); // …and the +4 access is the NEXT word
  // Rendering-independent: the same listing with BOTH relocations at +0 must differ, which is the
  // whole content of "the addend is part of the address".
  expect(src).not.toBe(dis('serial', asm.replace('SLSerialNo+0x4', 'SLSerialNo')));
});

test('`li rD,0` under the same relocation is the ADDRESS of the global', () => {
  // SDA21 address formation encodes rA=0, so objdump prints `li rD,0`; the linker rewrites it to
  // `addi rD,r13,SYM@sdarx`. Same relocation, same recovery — a different operand field.
  const asm = '   0:\tli      r3,0\n\t\t\t0: R_PPC_EMB_SDA21\tgSda\n   4:\tblr\n';
  expect(dis('addrof', asm)).toContain('&gSda');
});

test('an SDA relocation whose printed operand is not the placeholder refuses, naming what it saw', () => {
  // The recovery DISCARDS the printed operand, so it must first prove the operand says nothing.
  // A linked listing prints a real base and displacement; lifting that as `&SYM + 0` would be wrong.
  const asm = '   0:\tlwz     r3,-32752(r2)\n\t\t\t0: R_PPC_EMB_SDA21\tgSda\n   4:\tblr\n';
  expect(() => dis('linked', asm)).toThrow(/not the expected '0\(0\)' placeholder/);
});

test('a `0(0)` base with NO relocation still refuses loudly', () => {
  // The recovery is driven by the relocation, never by the printed placeholder: with no symbol
  // there is nothing to name, and the pre-existing refusal for `0(0)` must still fire.
  expect(() => dis('noreloc', '   0:\tstw     r3,0(0)\n   4:\tblr\n')).toThrow(
    /SDA\/global-relative access not supported/,
  );
});

test('an SDA relocation naming an unspellable symbol refuses by kind and recovers nothing', () => {
  // The naming policy runs BEFORE the recovery, so `@6` never reaches the declaration minter.
  const asm = '   0:\tlwz     r3,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@6\n   4:\tblr\n';
  expect(() => dis('pool', asm)).toThrow(/anonymous constant pool entry \('@6'\)/);
});

// ── the `@ha`/`@l` pair: the immediate half of the same capability ─────────────────────────────
// `lis rD,SYM@ha` + `addi rD,rD,SYM@l` materialises an absolute address across TWO instructions,
// and in a relocatable object both printed immediates are 0 — the address lives entirely in the
// pair of relocation records. The high half is never written; the `gaddr` is emitted where the low
// half lands, exactly as frontend/mips.ts folds `lui %hi` into its `%lo` consumer.

test('an adjacent `@ha`/`@l` pair recovers the named global', () => {
  // ac-decomp:bite_check's opening, verbatim: `(GYOEI_ACTOR *)aGYO_ctrlActor`.
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\taGYO_ctrlActor\n' +
    '   4:\taddi    r4,r4,0\n\t\t\t6: R_PPC_ADDR16_LO\taGYO_ctrlActor\n' +
    '   8:\tlwz     r3,0(r4)\n   c:\tblr\n';
  expect(dis('bite_check', asm)).toContain('aGYO_ctrlActor');
});

test('a pair eleven instructions apart folds — the pairing never looks at adjacency', () => {
  // pikmin:searchKanjiCode__FUs's shape: the `lis` is hoisted to the top of the prologue and its
  // `addi` lands after six unrelated instructions. 26% of the corpus's pairs are not adjacent.
  const filler = [2, 3, 4, 5, 6, 7].map((k) => `  ${k}0:\tli      r${k + 3},${k}\n`).join('');
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tkanji_convert_table\n' +
    filler +
    '  80:\taddi    r11,r4,0\n\t\t\t82: R_PPC_ADDR16_LO\tkanji_convert_table\n' +
    '  84:\tlbz     r3,0(r11)\n  88:\tblr\n';
  expect(dis('searchKanji', asm)).toContain('kanji_convert_table');
});

test('a register REUSED between the two halves refuses rather than pairing across the overwrite', () => {
  // `mr r4,r3` redefines the register between the halves, so the `addi` is completing something
  // else entirely. Pairing by symbol and order alone would fold it and emit a wrong address.
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgSym\n' +
    '   4:\tmr      r4,r3\n' +
    '   8:\taddi    r5,r4,0\n\t\t\ta: R_PPC_ADDR16_LO\tgSym\n' +
    '   c:\tblr\n';
  expect(() => dis('reuse', asm)).toThrow(/r4 holds no high half|never completed/);
});

test('the high half read as a VALUE refuses, naming the symbol it belongs to', () => {
  // The `lis` defines r4 as a placeholder on purpose: a read of r4 must not hand back a number
  // standing for an address. That is the silent-wrong-address case this design exists to prevent.
  const asm = '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgSym\n' + '   4:\tadd     r3,r4,r5\n   8:\tblr\n';
  expect(() => dis('halfval', asm)).toThrow(/r4 holds the high half of 'gSym'/);
});

test('a redefinition on a SIBLING path does not unpoison the register on this one', () => {
  // The high half is live into the `add` at 0x18, and the only definition of r4 in between is on
  // the arm that block never reaches. A register-keyed record of the pending half is erased by
  // that write and the read then falls through to whatever def reached before the `lis` — here the
  // entry parameter, which compiles and reads as ordinary C. SSA is what makes the read honest.
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgVal\n' +
    '   4:\taddi    r5,r4,0\n\t\t\t6: R_PPC_ADDR16_LO\tgVal\n' +
    '   8:\tcmpwi   r3,0\n' +
    '   c:\tbeq     18 <sibling+0x18>\n' +
    '  10:\tli      r4,5\n' +
    '  14:\tb       1c <sibling+0x1c>\n' +
    '  18:\tadd     r3,r4,r5\n' +
    '  1c:\tblr\n';
  expect(() => dis('sibling', asm)).toThrow(/r4 holds the high half of 'gVal'/);
});

test('a high half that reaches a MERGE refuses — the read there lands on the block parameter', () => {
  // The read at 0x18 does not see the high half itself: it sees the parameter merging it with the
  // `li r4,5` arm, so the read guard has nothing to refuse and the half leaves the frontend as a
  // block argument. The finished function is checked for exactly that.
  const asm =
    '   0:\tcmpwi   r3,0\n' +
    '   4:\tbeq     14 <merge+0x14>\n' +
    '   8:\tlis     r4,0\n\t\t\ta: R_PPC_ADDR16_HA\tgVal\n' +
    '   c:\taddi    r5,r4,0\n\t\t\te: R_PPC_ADDR16_LO\tgVal\n' +
    '  10:\tb       18 <merge+0x18>\n' +
    '  14:\tli      r4,5\n' +
    '  18:\tadd     r3,r4,r4\n' +
    '  1c:\tblr\n';
  expect(() => dis('merge', asm)).toThrow(/high half of 'gVal'.*reaches a merge/s);
});

test('a pair SPLIT ACROSS BLOCKS folds when the `lis` reaches the `@l` on every path', () => {
  // Nothing about a block boundary makes the pairing unsound: what must hold is that the value
  // r4 holds AT THE `@l` is the one the `lis` defined, which is what SSA answers. The same shape
  // with a second definition of r4 on another incoming path lands on a block parameter and refuses
  // (the merge test above).
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgVal\n' +
    '   4:\tcmpwi   r3,0\n' +
    '   8:\tbeq     14 <split+0x14>\n' +
    '   c:\taddi    r3,r4,0\n\t\t\te: R_PPC_ADDR16_LO\tgVal\n' +
    '  10:\tb       18 <split+0x18>\n' +
    '  14:\tli      r3,0\n' +
    '  18:\tblr\n';
  expect(dis('split', asm)).toContain('&gVal');
});

test('a pending high half does not count as a call ARGUMENT', () => {
  // pikmin:searchKanjiCode__FUs's shape: the `lis` is hoisted into the prologue and its `@l` lands
  // after the `bl`, so r4 carries the half across the call. A high half is a definition but not a
  // value; counted by the prototype-less arity heuristic it turns `strlen(s)` into a two-argument
  // call whose second argument is the half — which then refuses at the read, hiding the real
  // decline behind a guard the row never actually hit.
  // Framed with the link-register save a function that calls needs (`linkRegisterProof`).
  const PRO = '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n';
  const EPI = '  18:\tlwz     r0,20(r1)\n  1c:\tmtlr    r0\n  20:\taddi    r1,r1,16\n  24:\tblr\n';
  const asm =
    PRO +
    '   8:\tlis     r4,0\n\t\t\ta: R_PPC_ADDR16_HA\tkanji_convert_table\n' +
    '   c:\tstw     r0,20(r1)\n' +
    '  10:\taddi    r3,r4,0\n\t\t\t12: R_PPC_ADDR16_LO\tkanji_convert_table\n' +
    '  14:\tbl      14 <argc+0x14>\n\t\t\t14: R_PPC_REL24\tstrlen\n' +
    EPI;
  expect(dis('argc', asm)).toContain('strlen(&kanji_convert_table)');
  const hoisted =
    PRO +
    '   8:\tlis     r4,0\n\t\t\ta: R_PPC_ADDR16_HA\tkanji_convert_table\n' +
    '   c:\tstw     r0,20(r1)\n' +
    '  10:\tbl      10 <argc2+0x10>\n\t\t\t10: R_PPC_REL24\tstrlen\n' +
    '  14:\taddi    r3,r4,0\n\t\t\t16: R_PPC_ADDR16_LO\tkanji_convert_table\n' +
    EPI;
  expect(dis('argc2', hoisted)).toContain('strlen()');
});

test('an `@ha` whose `@l` never arrives refuses — the `lis` is not silently dropped', () => {
  const asm = '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgSym\n   4:\tli      r3,0\n   8:\tblr\n';
  expect(() => dis('dangling', asm)).toThrow(/no modelled instruction consumes its '@l' half/);
});

test('the `@l` consumers this frontend does not model still refuse — none of them completes quietly', () => {
  // `addi` and the displacement of a load or store are modelled, because both have inhabitants. An
  // `ori` over a PENDING half is refused by the read of its base, which names the half and the
  // `lis` that made it. A lone `@l` on an `ori`, with no pending half to read, reaches the choke
  // point instead. What matters is that no route silently completes the address.
  const ori =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgVal\n' +
    '   4:\tori     r4,r4,0\n\t\t\t6: R_PPC_ADDR16_LO\tgVal\n' +
    '   8:\tblr\n';
  expect(() => dis('ori', ori)).toThrow(/r4 holds the high half of 'gVal' \(the 'lis' at 0x0\)/);
  const lone = '   0:\tori     r4,r3,0\n\t\t\t2: R_PPC_ADDR16_LO\tgVal\n   4:\tblr\n';
  expect(() => dis('lone', lone)).toThrow(/'ori' at 0x0 carries a data relocation \('gVal'\)/);
});

// ── the `@l` half in a load or store's DISPLACEMENT ─────────────────────────────────────────────
// `lis rHi,SYM@ha; lwz rD,SYM@l(rHi)` reads `SYM` with no `addi` between: mwcc's scalar global
// read wherever small data is off (`-sdata 0`), and its float constants too. The pair is proven as
// the `addi` fold proves it, and the printed displacement is the placeholder the low half fills.
const HA = (at: number, sym: string) => `\t\t\t${(at + 2).toString(16)}: R_PPC_ADDR16_HA\t${sym}\n`;
const LO = (at: number, sym: string) => `\t\t\t${(at + 2).toString(16)}: R_PPC_ADDR16_LO\t${sym}\n`;

test('an `@l` displacement completes its `@ha` for a load and a store', () => {
  // mGcgba_IsTypes (ac-decomp, mwcc 2.4.2) reads its global this way.
  const ld = '   0:\tlis     r4,0\n' + HA(0, 'gVal') + '   4:\tlwz     r3,0(r4)\n' + LO(4, 'gVal') + '   8:\tblr\n';
  expect(dis('ld', ld)).toMatch(/return gVal;/);
  const st = '   0:\tlis     r4,0\n' + HA(0, 'gVal') + '   4:\tstw     r3,0(r4)\n' + LO(4, 'gVal') + '   8:\tblr\n';
  expect(dis('st', st)).toMatch(/gVal = a0;/);
  // one half, two consumers: each completes the same address
  const two =
    '   0:\tlis     r4,0\n' +
    HA(0, 'gVal') +
    '   4:\tlwz     r3,0(r4)\n' +
    LO(4, 'gVal') +
    '   8:\tstw     r5,0(r4)\n' +
    LO(8, 'gVal') +
    '   c:\tblr\n';
  expect(dis('two', two)).toMatch(/gVal = a2;/);
});

test("the relocation's addend is the access's offset from the symbol", () => {
  const asm =
    '   0:\tlis     r4,0\n' + HA(0, 'gArr+0x8') + '   4:\tlhz     r3,0(r4)\n' + LO(4, 'gArr+0x8') + '   8:\tblr\n';
  expect(dis('addend', asm)).toMatch(/\(\(u16 \*\)&gArr\)\[4\]/);
});

test('a float load or store through an `@l` displacement moves the float of the global it names', () => {
  const stf = '   0:\tlis     r4,0\n' + HA(0, 'gF') + '   4:\tstfs    f1,0(r4)\n' + LO(4, 'gF') + '   8:\tblr\n';
  const src = decompile('stf', `0 <stf>:\n${stf}`, PPC_MWCC, { prototypes: { stf: { returnsVoid: true } } }).source;
  expect(src).toBe('void stf(float a0) {\n    *(float *)&gF = a0;\n}\n');
});

test('an `@l` displacement refuses where the pair or its placeholder is not what the fold proves', () => {
  // a different addend: two pairs into one array at different offsets are different addresses
  const addend =
    '   0:\tlis     r4,0\n' + HA(0, 'gVal+0x4') + '   4:\tlwz     r3,0(r4)\n' + LO(4, 'gVal') + '   8:\tblr\n';
  expect(() => dis('addend', addend)).toThrow(/r4 holds the high half of 'gVal' — this frontend will not guess/);
  // a printed displacement that is not the 0 the relocation fills
  const disp = '   0:\tlis     r4,0\n' + HA(0, 'gVal') + '   4:\tlwz     r3,8(r4)\n' + LO(4, 'gVal') + '   8:\tblr\n';
  expect(() => dis('disp', disp)).toThrow(/its displacement is '8\(r4\)', not the expected 0 placeholder/);
  // the base register redefined between the halves
  const redef =
    '   0:\tlis     r4,0\n' +
    HA(0, 'gVal') +
    '   4:\tmr      r4,r5\n   8:\tlwz     r3,0(r4)\n' +
    LO(8, 'gVal') +
    '   c:\tblr\n';
  expect(() => dis('redef', redef)).toThrow(/r4 holds no high half here/);
  // a base of r0 is the literal 0 in this field
  const r0 = '   0:\tlwz     r3,0(r0)\n' + LO(0, 'gVal') + '   4:\tblr\n';
  expect(() => dis('r0', r0)).toThrow(/its base is '0\(r0\)', which holds no high half/);
});

test('an `@l` whose symbol differs from the pending `@ha` refuses', () => {
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tgOne\n' +
    '   4:\taddi    r5,r4,0\n\t\t\t6: R_PPC_ADDR16_LO\tgTwo\n' +
    '   8:\tblr\n';
  expect(() => dis('mixed', asm)).toThrow(/r4 holds the high half of 'gOne'/);
});

test('an `@l` with no `@ha` at all refuses', () => {
  const asm = '   0:\taddi    r5,r4,0\n\t\t\t2: R_PPC_ADDR16_LO\tgSym\n   4:\tblr\n';
  expect(() => dis('loonly', asm)).toThrow(/r4 holds no high half/);
});

test('an unspellable `@ha` symbol is refused by kind before anything is paired', () => {
  const asm =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\t@1135\n' +
    '   4:\taddi    r4,r4,0\n\t\t\t6: R_PPC_ADDR16_LO\t@1135\n' +
    '   8:\tblr\n';
  expect(() => dis('poolpair', asm)).toThrow(/anonymous constant pool entry \('@1135'\)/);
});

// THE CHOKE POINT. The decode asks once, of whatever it did not take, whether an instruction still
// carries a relocation — so an instruction with no guard of its own cannot drop one silently.
test('a relocation on a modelled instruction no case consumes refuses, rather than being dropped', () => {
  // `andi. r3,r3,0` under a small-data relocation lifted to `a0 & 0` — the printed 0 read as the
  // mask, and the global it really names gone.
  const asm = '   0:\tandi.   r3,r3,0\n\t\t\t2: R_PPC_EMB_SDA21\tgMask\n   4:\tblr\n';
  expect(() => dis('mask', asm)).toThrow(/'andi\.' at 0x0 carries a data relocation \('gMask'\)/);
  const mul = '   0:\tmulli   r3,r3,0\n\t\t\t2: R_PPC_ADDR16_LO\tgVal\n   4:\tblr\n';
  expect(() => dis('mul', mul)).toThrow(/'mulli' at 0x0 carries a data relocation \('gVal'\)/);
});

test('…and an UNMODELLED one still refuses earlier, for its own better reason', () => {
  // The float gap is the next guard after this capability, and an unmodelled float load names it
  // (a paired-single `psq_l`; `lfs`/`lfd` are decoded now). Asking the relocation question first
  // would have re-labelled 105 float sites as relocation gaps.
  const sda = '   0:\tpsq_l   f1,0(0),0,0\n\t\t\t2: R_PPC_EMB_SDA21\tgF\n   4:\tblr\n';
  expect(() => dis('flt', sda)).toThrow(/unmodelled floating-point instruction 'psq_l'/);
});

// The residual the fold's proof leaves behind, pinned so the refusal keeps naming it. `readVar`
// answers from what SSA has sealed, so a read at a JOIN gets the block parameter standing for the
// merge rather than the half itself — even when every incoming path carries the same half. A
// hoisted loop-invariant address is the commonest shape of it. 0 inhabitants over a
// 29,850-function sweep, which is why it is a documented refusal and not a build.
test('an `@ha` that reaches its `@l` only through a JOIN refuses, and the refusal says why', () => {
  const loop =
    '   0:\tlis     r5,0\n\t\t\t2: R_PPC_ADDR16_HA\tg_tbl\n' +
    '   4:\tli      r3,0\n' +
    '   8:\taddi    r3,r3,1\n' +
    '   c:\taddi    r4,r5,0\n\t\t\te: R_PPC_ADDR16_LO\tg_tbl\n' +
    '  10:\tstw     r3,0(r4)\n' +
    '  14:\tcmpwi   r3,10\n' +
    '  18:\tblt     8 <join+0x8>\n' +
    '  1c:\tblr\n';
  expect(() => dis('join', loop)).toThrow(/through a merge or a loop header/);
  // The same is true of a diamond both of whose paths carry the half, so the refusal must name the
  // merge as one of the things it could be, not blame a reused register.
  const diamond =
    '   0:\tlis     r5,0\n\t\t\t2: R_PPC_ADDR16_HA\tg_tbl\n' +
    '   4:\tcmpwi   r3,0\n' +
    '   8:\tbeq     10 <dia+0x10>\n' +
    '   c:\tli      r6,1\n' +
    '  10:\taddi    r4,r5,0\n\t\t\t12: R_PPC_ADDR16_LO\tg_tbl\n' +
    '  14:\tlwz     r3,0(r4)\n' +
    '  18:\tblr\n';
  expect(() => dis('dia', diamond)).toThrow(/through a merge or a loop header/);
});

// A STATED VOID RETURN READS NO r3 (frontend/ppc.ts `returnOperands`). mwcc leaves a loop's
// `lis r3,gA@ha` live in r3 into the epilogue, and a `ret` reading r3 would take that half in
// through the join, which frontend/high-half.ts `assertNoneEscaped` refuses: under a declaration
// that returns nothing, the `ret` reads nothing. Anything else reading the join still refuses.
const voidMergeAsm = (tail: string) =>
  '   0:\tmr      r5,r3\n' +
  '   4:\tb       18 <vm+0x18>\n' +
  '   8:\tlis     r3,0\n\t\t\ta: R_PPC_ADDR16_HA\tgVal\n' +
  '   c:\taddi    r7,r3,0\n\t\t\te: R_PPC_ADDR16_LO\tgVal\n' +
  '  10:\tstw     r5,0(r7)\n' +
  '  14:\taddi    r5,r5,1\n' +
  '  18:\tcmpw    r5,r4\n' +
  '  1c:\tblt     8 <vm+0x8>\n' +
  tail;
const vm = (tail: string, returnsVoid: boolean) =>
  decompile('vm', `0 <vm>:\n${voidMergeAsm(tail)}`, PPC_MWCC, {
    prototypes: { vm: { params: 4, ...(returnsVoid ? { returnsVoid: true } : { returns: 's32' }) } },
  }).source;

test('a high half only a stated void return would read leaves the return reading nothing', () => {
  const src = vm('  20:\tblr\n', true);
  expect(src).toMatch(/void vm\(/);
  expect(src).toContain('gVal');
  expect(src).not.toMatch(/return [^;]/);
});

test('the same half refuses where the return carries a value', () => {
  expect(() => vm('  20:\tblr\n', false)).toThrow(/high half of 'gVal'.*reaches a merge/s);
});

test('the same half refuses under a void return when another op reads the join', () => {
  expect(() => vm('  20:\tstw     r3,0(r6)\n  24:\tblr\n', true)).toThrow(/high half of 'gVal'.*reaches a merge/s);
});
