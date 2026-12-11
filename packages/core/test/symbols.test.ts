// The address→symbol map seam (symbols.ts + the thumb numeric-pool promotion + the
// declaration-shape spellings) — research/symbol-map-plan-2026-07-22.md.
//
// Pins the plan's contracts: INERTNESS (no map ⇒ byte-identical output), the kind-aware
// two-probe promotion, the `(u32)Func` code spelling (dogfood defect G), the struct-interior
// `gSym.field` dot spelling from a layout, the bare `gSym[i]` array spelling, and the
// nothing-guesses rules (unmapped stays raw; width/field mismatches fall back loudly).
import { describe, expect, test } from 'vitest';

import { renderDeclarations } from '../src/declare';
import type { SymbolRef } from '../src/l3/symbol-refs';
import { decompile } from '../src/pipeline';
import { globalsFromContext, prototypesFromContext } from '../src/proto-context';
import { enumerateCandidates, rankBy } from '../src/rank';
import {
  type SymbolInfo,
  type SymbolMap,
  asIfUndecompiled,
  declaredPlainThroughout,
  lookupInterior,
  lookupSymbol,
  symbolsByName,
} from '../src/symbols';
import { ARMV4T_AGBCC, PPC_MWCC } from '../src/target';
import { hasVariation, joinVariations } from '../src/variation-tokens';

const asmOf = (sym: string, body: string) => `${sym}:\n${body}`;
const run = (sym: string, body: string, symbols?: SymbolMap) =>
  decompile(sym, asmOf(sym, body), ARMV4T_AGBCC, symbols ? { symbols } : {}).source;

const mapOf = (entries: [number, Parameters<typeof Object.assign>[1]][]): SymbolMap =>
  new Map(entries.map(([addr, info]) => [addr, [info]]));

// ldr rN, =0x03001234; load/store through it — the numeric-pool shape the promotion targets
const LOADW = '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';

// a u16 table indexed by a0*2: ldr r1,=tbl; lsls r0,#1; adds r0,r1,r0; ldrh r0,[r0]
const ARRAY_U16_BODY =
  '\tldr\tr1, .L1\n\tlsls\tr0, r0, #0x1\n\tadds\tr0, r1, r0\n\tldrh\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x08057B4C\n';

describe('inertness (the optionality contract)', () => {
  test('no map ⇒ byte-identical raw-literal output', () => {
    const base = run('f', LOADW);
    expect(base).toContain('50336308'); // 0x03001234 rendered as a raw literal
    expect(run('f', LOADW, new Map())).toBe(base); // empty map ⇒ same bytes
  });
});

describe('the numeric-pool promotion (P1 names)', () => {
  test('an exact data hit renders the bare named global', () => {
    const src = run('f', LOADW, mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]));
    expect(src).toContain('return gCounter;');
    expect(src).not.toContain('50336308');
  });

  test('an unmapped address stays a raw literal — nothing guesses', () => {
    const src = run('f', LOADW, mapOf([[0x03009999, { name: 'gElsewhere', kind: 'data' }]]));
    expect(src).toContain('50336308');
    expect(src).not.toContain('gElsewhere');
  });

  test('a Thumb code pointer (odd pool word) resolves through the masked probe as (u32)Func', () => {
    // ldr r0, =Func|1 ... returned as a value: the map stores the bit-0-cleared address
    const body = '\tldr\tr0, .L1\n\tbx\tlr\n.L1:\n\t.word\t0x08012345\n';
    const src = run('f', body, mapOf([[0x08012344, { name: 'DoThing', kind: 'code' }]]));
    expect(src).toContain('(u32)DoThing');
    expect(src).not.toContain('&DoThing');
  });

  test('the masked probe finds the code alias behind a data marker ranked first at its address', () => {
    // pokeemerald 0x082ded70: gMysteryEventScriptCmdTableEnd (data, declared) is [0], the FUNC
    // GameCubeMultiBoot_Hash is the alias. An odd pool word there is the function's Thumb pointer.
    const map: SymbolMap = new Map([
      [
        0x08012344,
        [
          { name: 'gTableEnd', kind: 'data', declared: true },
          { name: 'DoThing', kind: 'code' },
        ],
      ],
    ]);
    expect(lookupSymbol(map, 0x08012345)?.name).toBe('DoThing');
    expect(lookupSymbol(map, 0x08012344)?.name).toBe('gTableEnd');
    const src = run('f', '\tldr\tr0, .L1\n\tbx\tlr\n.L1:\n\t.word\t0x08012345\n', map);
    expect(src).toContain('(u32)DoThing');
  });

  test('an exact odd DATA hit wins over a masked code hit', () => {
    const body = '\tldr\tr0, .L1\n\tbx\tlr\n.L1:\n\t.word\t0x03000001\n';
    const map: SymbolMap = new Map([
      [0x03000001, [{ name: 'gOddData', kind: 'data' }]],
      [0x03000000, [{ name: 'CodeAtEven', kind: 'code' }]],
    ]);
    expect(lookupSymbol(map, 0x03000001)?.name).toBe('gOddData');
    const src = run('f', body, map);
    expect(src).toContain('gOddData');
  });
});

describe('declaration shapes (P2)', () => {
  test('a struct global with a layout spells a constant-offset interior as gSym.field (dot)', () => {
    // pool word = base+4 interior; load word there
    const body = '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03002004\n';
    const map = mapOf([
      [
        0x03002000,
        {
          name: 'gState',
          kind: 'data',
          shape: 'struct',
          size: 24,
          layout: [
            { name: 'frames', offset: 0, size: 4 },
            { name: 'timer', offset: 4, size: 4 },
          ],
        },
      ],
    ]);
    const src = run('f', body, map);
    expect(src).toContain('return gState.timer;');
  });

  test('a load offset off a struct base composes into the field lookup', () => {
    // pool word = base; ldr r0,[r0,#4]
    const body = '\tldr\tr0, .L1\n\tldr\tr0, [r0, #0x4]\n\tbx\tlr\n.L1:\n\t.word\t0x03002000\n';
    const map = mapOf([
      [
        0x03002000,
        {
          name: 'gState',
          kind: 'data',
          shape: 'struct',
          size: 24,
          layout: [{ name: 'timer', offset: 4, size: 4 }],
        },
      ],
    ]);
    expect(run('f', body, map)).toContain('return gState.timer;');
  });

  test('a member past the immediate range, at a byte the code computed, is named too', () => {
    // agbcc -O2's code for `return gS.m;` with `u16 m` at byte 380: `mov #190; lsl #1; add` against
    // the bare pool word (the cast `*(u16 *)((u8 *)&gS + 380)` folds into `.word gS+380` instead)
    const body =
      '\tldr\tr0, .L1\n\tmov\tr1, #190\n\tlsl\tr1, r1, #1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n\tbx\tlr\n' +
      '.L1:\n\t.word\t0x03002000\n';
    const map = mapOf([
      [
        0x03002000,
        { name: 'gS', kind: 'data', shape: 'struct', size: 384, layout: [{ name: 'm', offset: 380, size: 2 }] },
      ],
    ]);
    expect(run('f', body, map)).toContain('return gS.m;');
  });

  test('a width-mismatched field falls back to the cast spelling, never a wrong field name', () => {
    // byte load at offset 4, but the layout field there is 4 bytes wide
    const body = '\tldr\tr0, .L1\n\tldrb\tr0, [r0, #0x4]\n\tbx\tlr\n.L1:\n\t.word\t0x03002000\n';
    const map = mapOf([
      [
        0x03002000,
        { name: 'gState', kind: 'data', shape: 'struct', size: 24, layout: [{ name: 'timer', offset: 4, size: 4 }] },
      ],
    ]);
    const src = run('f', body, map);
    expect(src).not.toContain('.timer');
    expect(src).toContain('gState'); // still named (interior/index spelling), just not a field
  });

  test('a signed narrow load of an unsigned member keeps the cast: the bare member would zero-extend', () => {
    // agbcc -O2's code for `return (s16)gS.m;` with `u16 m` at byte 4 (`mov r1,#4; ldrsh r0,[r0,r1]`):
    // `return gS.m;` compiles to `ldrh`, another value for every m past 0x7fff
    const body = '\tldr\tr0, .L1\n\tmov\tr1, #0x4\n\tldrsh\tr0, [r0, r1]\n\tbx\tlr\n.L1:\n\t.word\t0x03002000\n';
    const layout = (signed: boolean) => [{ name: 'm', offset: 4, size: 2, signed }];
    const map = (signed: boolean) =>
      mapOf([[0x03002000, { name: 'gS', kind: 'data', shape: 'struct', size: 8, layout: layout(signed) }]]);
    expect(run('f', body, map(false))).not.toContain('gS.m');
    expect(run('f', body, map(true))).toContain('return gS.m;');
  });

  test('an unsigned byte load sign-extended at a declared s8 member is the member', () => {
    // agbcc -O2 has no `ldrsb` with an immediate offset, so `return gS.c + a0;` with `s8 c` at
    // byte 5 is `ldrb [r1,#0x5]; lsl #24; asr #24` against the bare pool word `gS`. The cast
    // `(s8)((u8 *)&gS)[5]` folds into `.word gS+0x5`, so the member is the spelling that matches.
    // A zero-extended read of the same byte is not the member: `return gS.c;` would sign-extend.
    const sext = '\tldr\tr1, .L1\n\tldrb\tr1, [r1, #0x5]\n\tlsl\tr1, r1, #24\n\tasr\tr1, r1, #24\n';
    const tail = '\tbx\tlr\n.L1:\n\t.word\t0x03002000\n';
    const layout = (signed: boolean) => [
      { name: 'b', offset: 4, size: 1, signed: false },
      { name: 'c', offset: 5, size: 1, signed },
    ];
    const map = (signed: boolean) =>
      mapOf([[0x03002000, { name: 'gS', kind: 'data', shape: 'struct', size: 8, layout: layout(signed) }]]);
    expect(run('f', `${sext}\tadd\tr0, r1, r0\n${tail}`, map(true))).toContain('return gS.c + a0;');
    expect(run('f', `${sext}\tmov\tr0, r1\n${tail}`, map(true))).toContain('return gS.c;');
    // an unsigned member keeps the sign extension the code applies
    expect(run('f', `${sext}\tmov\tr0, r1\n${tail}`, map(false))).toContain('return (s8)gS.c;');
    // A zero-extended read of the same byte is the member under the load's cast: `(u8)gS.c` is the
    // same `ldrb [r1,#0x5]` against the bare `gS`, and stored to a byte it is the member's bits
    const zext = '\tldr\tr0, .L1\n\tldrb\tr0, [r0, #0x5]\n';
    expect(run('f', `${zext}${tail}`, map(true))).toContain('return (u8)gS.c;');
    // ...unless no use reads past the member's byte: stored back at its width, the extension is
    // immaterial and the bare member is the same program (agbcc builds `gS.c |= 0x80`'s constant
    // from the member's own type, `mov #0x80; neg`, so the `(u8)` view would build another)
    const rmw = '\tldr\tr1, .L1\n\tldrb\tr2, [r1, #0x5]\n\tadd\tr2, r2, #0x3\n\tstrb\tr2, [r1, #0x5]\n';
    const rmwSrc = run('f', `${rmw}${tail}`, map(true));
    expect(rmwSrc).toMatch(/gS\.c = gS\.c \+ 3;|gS\.c \+= 3;/);
    expect(rmwSrc).not.toContain('(u8)');
    // a struct global declared volatile reads through its member as well: `(s8)(u8)gS.c`, never the
    // byte's cast, which agbcc folds into `.word gS+0x5`
    const vmap = mapOf([
      [0x03002000, { name: 'gS', kind: 'data', shape: 'struct', size: 8, layout: layout(true), volatile: true }],
    ]);
    const vsrc = run('f', `${sext}\tadd\tr0, r1, r0\n${tail}`, vmap);
    expect(vsrc).toContain('gS.c');
    expect(vsrc).not.toContain('&gS');
  });

  // ── ARRAY RANK ────────────────────────────────────────────────────────────────────────────
  // `dims` is the rank the flat element count multiplies away. One subscript reaches an element
  // only on a rank-1 array; on `u16 g[4][0x400]`, `g[i]` is a ROW, so an element access has to
  // pin the leading dimensions. Skipping that is not merely unreadable — against the project's
  // own header it is a type error, or, where the row address flows into an integer context, a
  // warning and a silently different address.
  test('a MULTIDIMENSIONAL array global pins the leading dimensions — gSym[0][i]', () => {
    // exactly kleod's `extern u16 gBgTilemapBufs[4][0x400]` shape
    const map = mapOf([
      [
        0x03000900,
        { name: 'gBgTilemapBufs', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims: [4, 1024] },
      ],
    ]);
    const src = run('f', ARRAY_U16_BODY.replace('0x08057B4C', '0x03000900'), map);
    expect(src).toContain('gBgTilemapBufs[0][');
    expect(src).not.toMatch(/gBgTilemapBufs\[[^0]/); // never the one-subscript row access
    expect(src).not.toContain('&gBgTilemapBufs'); // still the bare form, not the cast fallback
  });

  // The bare spelling carries NO cast, so the declared element type is the only thing in the
  // emitted C that says whether a sub-word read sign- or zero-fills. Where the map's signedness
  // and the machine's access disagree, the map wins and the spelling falls back to the cast form,
  // which is byte-identical under any declaration.
  test('an element signedness the access contradicts falls back to the cast form', () => {
    const arrayU8 = ARRAY_U16_BODY.replace('\tlsls\tr0, r0, #0x1\n', '').replace('ldrh', 'ldrb');
    const asDeclared = mapOf([
      [0x08057b4c, { name: 'gTbl', kind: 'data', shape: 'array', elemSize: 1, elemSigned: false, dims: [64] }],
    ]);
    // control: agreeing signedness keeps the bare, named spelling
    expect(run('f', arrayU8, asDeclared)).toContain('gTbl[');
    const asSigned = mapOf([
      [0x08057b4c, { name: 'gTbl', kind: 'data', shape: 'array', elemSize: 1, elemSigned: true, dims: [64] }],
    ]);
    const src = run('f', arrayU8, asSigned);
    expect(src).toContain('((u8 *)&gTbl)['); // the machine's own access width and signedness
    expect(src).not.toMatch(/[^&]gTbl\[/);
  });

  test('a rank-3 array global pins BOTH leading dimensions', () => {
    const map = mapOf([
      [0x08057b4c, { name: 'gGrid', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims: [6, 9, 3] }],
    ]);
    expect(run('f', ARRAY_U16_BODY, map)).toContain('gGrid[0][0][');
  });

  // ── the DECLARED subscripts, recovered from the address arithmetic ──────────────────────
  // A row index the asm computed is a term at the declared ROW stride, added beside the element
  // term. Pinning the leading dimension at 0 and folding that term into the last subscript
  // reaches the same address, but it is not the spelling the source wrote and it does not compile
  // to the same instructions.
  //
  // `gRows` is a rank-2 u16 table (`u16 g[4][0x400]`, row stride 0x800 bytes) indexed by two
  // parameters: `a0 << 0xb` is the row, `a1 << 0x1` the element.
  //
  // AND THIS BODY IS THE CAST SPELLING'S OWN agbcc OUTPUT, instruction for instruction — compiling
  // `*(u16 *)((a << 11) + (b << 1) + (u32)&gRows)` gives exactly it, while `gRows[a][b]` loads the
  // pool word FIRST (`ldr r2, .L3` ahead of both shifts) and sums into a different register. So
  // the input below is evidence that a ROW was computed and is not evidence about which of the two
  // sources computed it, which is why the recovery is `/flat-rank`'s ON arm and not a default.
  const ROW_AND_ELEM =
    '\tlsl\tr0, r0, #0xb\n\tlsl\tr1, r1, #0x1\n\tadd\tr0, r0, r1\n' +
    '\tldr\tr1, .L1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03000900\n';
  const rows = (dims: (number | null)[]) =>
    mapOf([[0x03000900, { name: 'gRows', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims }]]);

  test('a term at the declared ROW stride is recovered as the leading subscript', () => {
    const src = run('f', ROW_AND_ELEM, rows([4, 1024]));
    expect(src).toContain('gRows[a0][a1]');
    expect(src).not.toContain('&gRows'); // not the cast fallback the flat residual used to take
  });

  // …AND THE SPELLING IT DISPLACES IS STILL IN THE FAN. The residual says a ROW was computed; it
  // does not say which of the two sources that both produce it was written. Compiled, the cast
  // form differs from `g[a][b]` only in where the pool load sits (agbcc, kmc, mwcc) and is
  // byte-identical under IDO — so a default here would delete a spelling nothing refutes, and the
  // recovery is enumerated as `/flat-rank`'s ON arm with the differ refereeing.
  test('the displaced flat spelling is enumerated as the `/flat-rank` arm', () => {
    const cands = enumerateCandidates('f', asmOf('f', ROW_AND_ELEM), ARMV4T_AGBCC, { symbols: rows([4, 1024]) });
    const flat = cands.filter((c) => hasVariation(c.variations, 'flat-rank'));
    expect(flat.length).toBeGreaterThan(0);
    for (const c of flat) {
      expect(c.source).toContain('*(u16 *)((a0 << 11) + (a1 << 1) + (u32)&gRows)');
      expect(c.source).not.toContain('gRows[a0][a1]');
    }
    // …and the recovered spelling is still the one the unsuffixed candidates carry
    const plain = cands.filter(
      (c) => !hasVariation(c.variations, 'flat-rank') && !hasVariation(c.variations, 'raw-globals'),
    );
    expect(plain.length).toBeGreaterThan(0);
    for (const c of plain) {
      expect(c.source).toContain('gRows[a0][a1]');
    }
  });

  test('the variation is INERT where the recovery never fires — no alternative, no fan', () => {
    // The gate is a superset (it asks whether the FUNCTION names a multidimensional array, not
    // whether any residual carries a row term), so the flat spelling's own codegen still admits
    // the variation — and both arms then structure the identical tree, which the tree dedup collapses.
    // Pinned because a variation that doubled the fan for nothing would be a price with no question.
    const flat =
      '\tlsl\tr0, r0, #0xa\n\tadd\tr0, r0, r1\n\tlsl\tr0, r0, #0x1\n' +
      '\tldr\tr1, .L1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03000900\n';
    const cands = enumerateCandidates('f', asmOf('f', flat), ARMV4T_AGBCC, { symbols: rows([4, 1024]) });
    expect(cands.filter((c) => hasVariation(c.variations, 'flat-rank'))).toHaveLength(0);
  });

  test('the recovery is INERT without the rank — a rank-1 declaration keeps the flat spelling', () => {
    // The row term is only a row against a declared row stride. With no second dimension there is
    // no such stride, and the residual is byte arithmetic on a flat array.
    expect(run('f', ROW_AND_ELEM, rows([4096]))).toContain('*(u16 *)((a0 << 11) + (a1 << 1) + (u32)&gRows)');
  });

  test('an unknown OUTERMOST extent is accepted — nothing in the address arithmetic depends on it', () => {
    // Only the INNER extents enter a stride, and declare.ts leaves the outermost dimension unsized
    // in the emitted declaration either way, so `[null, 0x400]` and `[4, 0x400]` produce the same
    // access against the same declaration. Pinned because the ACCEPT is the surprising half: the
    // sibling tests below all refuse, and an unstated outermost extent looks like one of them.
    expect(run('f', ROW_AND_ELEM, rows([null, 1024]))).toContain('gRows[a0][a1]');
  });

  test('an inner extent of 1 refuses — two positions at one stride cannot be told apart', () => {
    // On `u16 g[4][1]` a row IS an element, so `g[i][0]` and `g[0][i]` are the same address and
    // the arithmetic cannot say which the source wrote.
    expect(run('f', ROW_AND_ELEM, rows([4, 1]))).toContain('&gRows');
  });

  test('an inner extent the map does not state refuses — no subscript is invented', () => {
    const src = run('f', ROW_AND_ELEM, rows([4, null]));
    expect(src).toContain('&gRows'); // the honest cast form
    expect(src).not.toMatch(/[^&]gRows\[/);
  });

  // `gPick` is a rank-2 byte table (`u8 g[4][4]`, row stride 4 bytes). Its elements are BYTES, so
  // the byte residual the recovery reads and an element count are the same number — which is why
  // this case says nothing either way about an index already divided by a wider element, the
  // shape the element path refuses below.
  const pick = mapOf([
    [0x08116600, { name: 'gPick', kind: 'data', shape: 'array', elemSize: 1, elemSigned: false, dims: [4, 4] }],
  ]);

  test('a rank-2 array of BYTES recovers the row from its byte residual', () => {
    const body =
      '\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r1\n\tldr\tr1, .L1\n\tadd\tr0, r0, r1\n' +
      '\tldrb\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x08116600\n';
    expect(run('f', body, pick)).toContain('gPick[a0][a1]');
  });

  test('a CONSTANT row is left where it was — nothing referees that rewrite', () => {
    // `&g + 4 + a0` is `g[1][a0]` and `g[0][a0 + 4]` at the same address AND the same
    // instructions, so the recovery declines and today's spelling stands.
    const constRow =
      '\tadd\tr0, r0, #0x4\n\tldr\tr1, .L1\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0]\n\tbx\tlr\n' +
      '.L1:\n\t.word\t0x08116600\n';
    expect(run('f', constRow, pick)).toContain('gPick[0][a0 + 4]');
  });

  // THE REFUSAL THAT KEEPS THE RULE FROM BEING READ BACKWARDS. `((u16 *)&g)[(a0 << 10) + a1]`
  // scales ONCE, at the end: `lsl #0xa; add; lsl #0x1`. That is a different program from
  // `g[a0][a1]` (`lsl #0xb` and `lsl #0x1`, separate) — measured, and pinned by
  // packages/cli/test/matching/array-rank-variation.test.ts. asmlift lifts the single scale to an
  // index already in ELEMENTS, where the row term sits at the row's stride in elements and looks
  // exactly like the two-subscript source's — so recovering subscripts there would emit a source
  // that does not reproduce the input asm, on the strength of evidence that says the opposite.
  test('the FLAT spelling`s own codegen keeps the flat spelling — one scale is not a row term', () => {
    const flat =
      '\tlsl\tr0, r0, #0xa\n\tadd\tr0, r0, r1\n\tlsl\tr0, r0, #0x1\n' +
      '\tldr\tr1, .L1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03000900\n';
    const src = run('f', flat, rows([4, 1024]));
    expect(src).toContain('(a0 << 10) + a1'); // the sum the asm computed, left whole
    expect(src).not.toContain('gRows[a0][a1]');
  });

  // …and the same input against a rank-1 declaration, to show the line above is about the ASM
  // shape and not about the map: the flat sum survives either way.
  test('the flat sum survives a rank-1 declaration identically', () => {
    const flat =
      '\tlsl\tr0, r0, #0xa\n\tadd\tr0, r0, r1\n\tlsl\tr0, r0, #0x1\n' +
      '\tldr\tr1, .L1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03000900\n';
    expect(run('f', flat, rows([4096]))).toContain('(a0 << 10) + a1');
  });

  test('a rank-1 `dims` is the same bare spelling as no dims at all', () => {
    const map = mapOf([
      [0x08057b4c, { name: 'gTbl', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims: [64] }],
    ]);
    const src = run('f', ARRAY_U16_BODY, map);
    expect(src).toContain('gTbl[');
    expect(src).not.toContain('gTbl[0]['); // rank 1 takes exactly one subscript
  });

  test('a stated rank with an UNKNOWN inner extent declines the bare form, never guesses rank 1', () => {
    // `dims: [2, null]` cannot be spelled as either `g[i]` or `g[0][i]`: the fallback cast form is
    // the only reading that is byte-identical under whatever the header actually declares.
    const map = mapOf([
      [0x08057b4c, { name: 'gRagged', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims: [2, null] }],
    ]);
    const src = run('f', ARRAY_U16_BODY, map);
    expect(src).toContain('&gRagged'); // the honest cast form
    expect(src).not.toMatch(/[^&]gRagged\[/); // no bare subscript of any arity
  });

  test('an array global spells the BARE gSym[i], uncast', () => {
    const body = ARRAY_U16_BODY;
    const map = mapOf([
      [0x08057b4c, { name: 'gBlendModeTable', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false }],
    ]);
    const src = run('f', body, map);
    expect(src).toContain('gBlendModeTable[');
    expect(src).not.toContain('&gBlendModeTable'); // the cast-aggregate form is exactly what this replaces
  });

  test('interior attribution requires a size — an unsized symbol never attributes', () => {
    expect(lookupInterior(mapOf([[0x03002000, { name: 'gU', kind: 'data' }]]), 0x03002004)).toBeNull();
    expect(lookupInterior(mapOf([[0x03002000, { name: 'gS', kind: 'data', size: 8 }]]), 0x03002004)?.offset).toBe(4);
    // strictly inside only: the end is exclusive, the base is not interior
    expect(lookupInterior(mapOf([[0x03002000, { name: 'gS', kind: 'data', size: 8 }]]), 0x03002008)).toBeNull();
    expect(lookupInterior(mapOf([[0x03002000, { name: 'gS', kind: 'data', size: 8 }]]), 0x03002000)).toBeNull();
  });

  test('interior attribution looks past an unsized data marker ranked first at the base', () => {
    // sa3 0x08358528: the unsized label gUnknown_08358528 (data/empty_unknown_data.s) is [0], the
    // sized object Map_zone_1_act_hub_fg0 (540 bytes) its alias. A word inside is still the object's.
    const map: SymbolMap = new Map([
      [
        0x08058528,
        [
          { name: 'gMarker', kind: 'data' },
          { name: 'gMap', kind: 'data', size: 540 },
        ],
      ],
    ]);
    expect(lookupInterior(map, 0x08058530)).toEqual({ info: { name: 'gMap', kind: 'data', size: 540 }, offset: 8 });
    const src = run('f', '\tldr\tr0, .L1\n\tbx\tlr\n.L1:\n\t.word\t0x08058530\n', map);
    expect(src).toContain('gMap');
    expect(src).not.toMatch(/0x8058530/i);
  });

  test('interior attribution never reads a sized data alias behind CODE ranked first', () => {
    // marioparty3/snowboardkids2: `func_X.NON_MATCHING` is a sized data label over the function's
    // code. An address inside a function is not an object's interior.
    const map: SymbolMap = new Map([
      [
        0x80001000,
        [
          { name: 'func_80001000', kind: 'code' },
          { name: 'func_80001000.NON_MATCHING', kind: 'data', size: 64 },
        ],
      ],
    ]);
    expect(lookupInterior(map, 0x80001008)).toBeNull();
  });

  test('an exact hit and an interior hit name the same object at one address', () => {
    // sa3 0x08358528 again. Two names for one object in one function let agbcc forward the first
    // store past the second (distinct symbols do not alias): this body returns 7, and the two-name
    // C compiles to `mov r0, #5`.
    const map: SymbolMap = new Map([
      [
        0x08058528,
        [
          { name: 'gMarker', kind: 'data' },
          { name: 'gMap', kind: 'data', size: 540 },
        ],
      ],
    ]);
    expect(lookupSymbol(map, 0x08058528)?.name).toBe('gMap');
    const body =
      '\tldr\tr1, .L1\n\tldr\tr2, .L2\n\tmovs\tr0, #5\n\tstr\tr0, [r2]\n\tmovs\tr0, #7\n\tstr\tr0, [r1, #8]\n' +
      '\tldr\tr0, [r2]\n\tbx\tlr\n.L1:\n\t.word\t0x08058528\n.L2:\n\t.word\t0x08058530\n';
    const src = run('f', body, map);
    expect(src).toContain('gMap');
    expect(src).not.toContain('gMarker');
  });

  test('an unsized data marker over CODE keeps its rank, and nothing inside the function attributes', () => {
    // marioparty3/af/snowboardkids2: splat ranks the unsized `gcc2_compiled.` label first at a
    // function's address, ahead of the function and its sized `func_X.NON_MATCHING` label.
    const map: SymbolMap = new Map([
      [
        0x80001000,
        [
          { name: 'gcc2_compiled.', kind: 'data' },
          { name: 'func_80001000', kind: 'code' },
          { name: 'func_80001000.NON_MATCHING', kind: 'data', size: 64 },
        ],
      ],
      [
        0x80002000,
        [
          { name: 'D_80002000', kind: 'data' },
          { name: 'D_80002000.NON_MATCHING', kind: 'data', size: 16 },
        ],
      ],
    ]);
    expect(lookupSymbol(map, 0x80001000)?.name).toBe('gcc2_compiled.');
    expect(lookupInterior(map, 0x80001008)).toBeNull();
    // a sized label C cannot spell is not the object either
    expect(lookupSymbol(map, 0x80002000)?.name).toBe('D_80002000');
    expect(lookupInterior(map, 0x80002004)).toBeNull();
  });
});

describe('value-context escapes intify — a named address never declines what raw C compiled', () => {
  // The S1 decline family (kleod StreamCmd_SetBGScroll): promotion puts `&gSym` into arithmetic
  // the fold rules cannot consume — a struct-array stride (`&gSym + i*28`, access width 2) or an
  // interior address escaping as a VALUE. Emitting bare `&gSym + K` would element-scale by the
  // project's sizeof (byte-inexact ⇒ assertDerefsTyped declined the function); the additive
  // lowering now spells integer math on the address, `(u32)&gSym + K` — byte-exact, legal C.
  test('an ESCAPING struct-array stride base spells (u32)&gSym math, not a decline', () => {
    // r1 = &gBgInfo + a0*28; strh r2,[r1,#8]; return r1 — the escaping element pointer fails the
    // struct-array raise's clean gate (exactly the kleod shape, where it escaped as a call arg),
    // the 28-byte stride never divides the 2-byte access width so globalOf declines the
    // whole-global spelling, and the `&gBgInfo + i*28` tree reaches both a deref base and a
    // value context. Both must render as integer math on the address.
    const body =
      '\tldr\tr1, .L1\n\tlsls\tr2, r0, #0x3\n\tsubs\tr2, r2, r0\n\tlsls\tr2, r2, #0x2\n' +
      '\tadds\tr1, r1, r2\n\tmovs\tr2, #0x1\n\tstrh\tr2, [r1, #0x8]\n\tadds\tr0, r1, #0x0\n' +
      '\tbx\tlr\n.L1:\n\t.word\t0x03003430\n';
    const map = mapOf([[0x03003430, { name: 'gBgInfo', kind: 'data', shape: 'array', elemSize: 28, size: 112 }]]);
    const src = run('f', body, map); // strict mode: an interior-pointer contract hit would THROW
    expect(src).toContain('(u32)&gBgInfo');
    expect(src).not.toMatch(/[^)]&gBgInfo/); // no bare, element-scaling &gBgInfo anywhere
  });

  test('an interior-attributed address escaping as a VALUE spells (u32)&gSym + K', () => {
    // pool word strictly inside gState (base+4), returned — a value context with no deref to fold
    const body = '\tldr\tr0, .L1\n\tbx\tlr\n.L1:\n\t.word\t0x03002004\n';
    const map = mapOf([[0x03002000, { name: 'gState', kind: 'data', shape: 'struct', size: 24 }]]);
    const src = run('f', body, map);
    expect(src).toContain('(u32)&gState + 4');
  });

  test('a NARROWED address ((u8)&gSym) never folds back to the named global', () => {
    // lsls#24/lsrs#24 truncates the promoted address to its low byte BEFORE the deref: the asm
    // reads address 0x30, not gBgInfo. addrIn must fold ONLY the value-preserving 32-bit cast —
    // folding the narrowing cast would spell `*(u8 *)&gBgInfo` (or worse, a named field) and
    // silently read the wrong address (the adversarial reviewer's wrong-address probe family).
    const body =
      '\tldr\tr0, .L1\n\tlsls\tr0, r0, #0x18\n\tlsrs\tr0, r0, #0x18\n\tldrb\tr0, [r0]\n' +
      '\tbx\tlr\n.L1:\n\t.word\t0x03003430\n';
    const map = mapOf([[0x03003430, { name: 'gBgInfo', kind: 'data', shape: 'array', elemSize: 28, size: 112 }]]);
    const src = run('f', body, map);
    expect(src).toContain('(u8)&gBgInfo'); // the truncation survives…
    expect(src).not.toContain('*(u8 *)&gBgInfo'); // …and never becomes an untruncated named read
    expect(src).not.toContain('gBgInfo['); // nor a named element at the wrong address
  });
});

describe('comparison operands intify SIGNEDNESS-AWARE — a compare never sees a bare &gSym', () => {
  // The cmp-path hole the adversarial reviewer of the additive intify flagged: a bare `&gSym`
  // reaching a COMPARISON is unspelled the same way (its C type is the project's declaration),
  // and worse — the compare's SIGNEDNESS lives in the operand types (icmp_ult and icmp_slt both
  // spell '<'), so the project's declaration would pick the emitted compare, silently
  // byte-inexact when it disagrees with the asm. The cast must AGREE with the opcode:
  // unsigned compares (and sign-agnostic ==/!=) spell (u32)&gSym, signed compares (s32)&gSym.
  // The assertDerefsTyped comparison rule makes any regression here a loud decline.
  const CMP_POOL = (cond: string) =>
    `\tldr\tr1, .L9\n\tcmp\tr1, r0\n\t${cond}\t.L2\n\tmovs\tr0, #0x0\n\tbx\tlr\n` +
    `.L2:\n\tmovs\tr0, #0x1\n\tbx\tlr\n.L9:\n\t.word\t0x03001234\n`;
  const CMP_IMM = (cond: string) =>
    `\tldr\tr1, .L9\n\tcmp\tr1, #0x50\n\t${cond}\t.L2\n\tmovs\tr0, #0x0\n\tbx\tlr\n` +
    `.L2:\n\tmovs\tr0, #0x1\n\tbx\tlr\n.L9:\n\t.word\t0x03001234\n`;
  const NAMED = mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]);

  test('an UNSIGNED compare of a promoted address spells (u32)&gSym — vs a value and vs a constant', () => {
    for (const body of [CMP_POOL('bhi'), CMP_IMM('bhi')]) {
      const src = run('f', body, NAMED); // strict mode: a bare-addr contract hit would THROW
      expect(src).toContain('(u32)&gCounter');
      expect(src).not.toMatch(/[^)]&gCounter/); // no bare, declaration-typed &gCounter anywhere
    }
  });

  test('a SIGNED compare of a promoted address spells (s32)&gSym — vs a value and vs a constant', () => {
    for (const body of [CMP_POOL('blt'), CMP_IMM('blt')]) {
      const src = run('f', body, NAMED);
      expect(src).toContain('(s32)&gCounter'); // (u32) here would flip the compare to unsigned
      expect(src).not.toMatch(/[^)]&gCounter/);
    }
  });

  test('the symbol-carrying pool path (.word gSym, no map) has the same spelling', () => {
    // The pre-existing non-map path: the pool word IS the symbol, lowered as `gaddr` — the same
    // `addr` node reaches the compare, so the same hole and the same signedness-aware fix.
    const body =
      `\tldr\tr1, .L9\n\tcmp\tr1, r0\n\tbhi\t.L2\n\tmovs\tr0, #0x0\n\tbx\tlr\n` +
      `.L2:\n\tmovs\tr0, #0x1\n\tbx\tlr\n.L9:\n\t.word\tgCounter\n`;
    const src = run('f', body); // NO map — the symbol arrives from the pool itself
    expect(src).toContain('(u32)&gCounter');
    expect(src).not.toMatch(/[^)]&gCounter/);
  });
});

describe('register-offset addressing lowers exactly (never a silent index drop)', () => {
  // parseAddr used to silently read `[rB]`, dropping the index register — a silent miscompile
  // (ldrsh exists ONLY in this form in Thumb-1). Now it lowers as `rB + rX` then the access.
  test('ldrh rD, [rB, rX] reads base + index', () => {
    const body = '\tldr\tr1, .L1\n\tldrh\tr0, [r1, r0]\n\tbx\tlr\n.L1:\n\t.word\t0x08057B4C\n';
    const src = decompile('f', asmOf('f', body), ARMV4T_AGBCC, {}).source;
    // the index register participates (never dropped); the const is ELEMENT-scaled because the
    // recovered operand is u16* — 134576972 bytes = 67288486 u16 elements: byte-exact C
    expect(src).toContain('return *(67288486 + a0);');
  });

  test('ldrh rD, [rB, rX] off an array-mapped global spells gSym[…]', () => {
    const body = '\tldr\tr1, .L1\n\tlsls\tr0, r0, #0x1\n\tldrh\tr0, [r1, r0]\n\tbx\tlr\n.L1:\n\t.word\t0x08057B4C\n';
    const map = mapOf([
      [0x08057b4c, { name: 'gBlendModeTable', kind: 'data', shape: 'array', elemSize: 2, elemSigned: false }],
    ]);
    expect(run('f', body, map)).toContain('gBlendModeTable[a0]');
  });

  test('strh rS, [rB, rX] stores through base + index', () => {
    const body = '\tldr\tr1, .L1\n\tstrh\tr0, [r1, r2]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';
    const src = decompile('f', asmOf('f', body), ARMV4T_AGBCC, {}).source;
    expect(src).toContain('a1'); // the index register (r2 = a2? — at minimum both regs participate)
  });
});

describe('a POINTER-shaped global under arithmetic is spelled CAST-THEN-ADD', () => {
  // A pointer global's declaration is the PROJECT's, and the map deliberately does not model the
  // pointee (declare.ts spells every pointer global `void *` — "load/store/compare of the 4-byte
  // cell are identical for any object-pointer type"). True of the CELL; false of arithmetic on
  // the loaded VALUE: C scales `gPtr + K` by sizeof(*gPtr), which is 1 under the synthesized
  // `void *` and 0x5C under (say) the project's real struct pointer. Add-then-cast
  // `(u8 *)(gPtr + a0)` is therefore byte-correct in exactly ONE world — a silent wrongness that
  // scores as a match here and reads the wrong address in the user's tree. The honest spelling
  // makes the stride explicit: `(u8 *)gPtr + a0` — the same address in EVERY world.
  // (snowboardkids2:func_80037FE0_38BE0 flipped nonmatch → match on exactly this.)
  const PTR_MAP = mapOf([[0x03001234, { name: 'gPtr', kind: 'data', shape: 'pointer' }]]);
  // r1 = gPtr (the cell's value); r1 += a0; read at +16
  const derefAt = (ld: string) =>
    `\tldr\tr1, .L1\n\tldr\tr1, [r1]\n\tadds\tr1, r1, r0\n\t${ld}\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n`;

  test('byte access: the pointer is cast BEFORE the add, and the offset stays in the index', () => {
    const src = run('f', derefAt('ldrb\tr0, [r1, #0x10]'), PTR_MAP);
    expect(src).toContain('((u8 *)gPtr + a0)[16]');
    expect(src).not.toContain('(u8 *)(gPtr'); // add-then-cast: right only under `void *`
    expect(src).not.toContain('((u8 *)gPtr)[a0'); // folding into the index re-scales by the width
  });

  test('a WIDER access keeps the byte add and casts the whole base to the access type', () => {
    // the add is bytes either way; only the deref changes stride, so the byte-pointer add stays
    // inside and the access-width cast wraps it — address gPtr + a0 + 16 in every world
    const src = run('f', derefAt('ldr\tr0, [r1, #0x10]'), PTR_MAP);
    expect(src).toContain('((s32 *)((u8 *)gPtr + a0))[4]'); // 16 bytes / 4-byte stride
    expect(src).not.toMatch(/\*\)\(gPtr \+/); // never the add-then-cast shape at any width
  });

  test('the /raw-globals candidate keeps the byte arithmetic the map declared', () => {
    // g(gPtr + 18), the pointer's only use: nothing in the IR types its load a pointer, so the map is
    // the whole evidence, and the candidate that spells the name raw adds bytes all the same
    const body =
      '\tpush\t{lr}\n\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tadds\tr0, #18\n\tbl\tg\n\tpop\t{r0}\n\tbx\tr0\n' +
      '.L1:\n\t.word\tgPtr\n';
    const cands = enumerateCandidates('f', asmOf('f', body), ARMV4T_AGBCC, { symbols: PTR_MAP });
    expect(cands.length).toBeGreaterThan(0);
    for (const c of cands) {
      expect(c.source).toContain('g((u8 *)gPtr + 18)');
    }
  });

  test('the /raw-globals candidate adds a map pointer in the asm order, which the map candidate cannot', () => {
    // `add r0, r0, r1` with the pointer second: gcc puts a pointer first in `a0 + (u8 *)gPtr`, so
    // only the integer sum `a0 + (u32)gPtr` reproduces the order. The map candidate keeps the
    // pointer for its field spellings; the raw one has no pointee to fold, so it spells the order
    const body =
      '\tldr\tr1, .L1\n\tldr\tr1, [r1]\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\tgPtr\n';
    const cands = enumerateCandidates('f', asmOf('f', body), ARMV4T_AGBCC, { symbols: PTR_MAP });
    const raw = cands.filter((c) => c.variations.includes('raw-globals'));
    expect(raw.length).toBeGreaterThan(0);
    for (const c of raw) {
      expect(c.source).toContain('*(u8 *)(a0 + (u32)gPtr)');
    }
    for (const c of cands.filter((c) => !c.variations.includes('raw-globals'))) {
      expect(c.source).toContain('*(a0 + (u8 *)gPtr)');
    }
  });

  test('under an operator C rejects for pointers, the cell spells integer math', () => {
    // `gPtr & 0xFF` is not C at all; the asm did 32-bit integer math on the address value
    const body =
      '\tldr\tr1, .L1\n\tldr\tr1, [r1]\n\tmovs\tr0, #0xFF\n\tands\tr0, r1\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';
    const src = run('f', body, PTR_MAP);
    expect(src).toContain('(u32)gPtr');
  });
});

describe('a global the IR uses as a pointer, with no declared shape, is spelled CAST-THEN-ADD', () => {
  // The project still declares the global, as `static struct UsePokeblockMenu *sMenu` in
  // pokeemerald's use_pokeblock.c, even when no declaration reaches the lift: the map holds the name
  // with no shape (symtab-only, or several file statics of that name that disagree), lacks it, or
  // there is no map. Spelled `*(u8 *)(sMenu + 32691)`, C scales 32691 by sizeof(struct
  // UsePokeblockMenu) = 32876 inside that file, and agbcc's pool word is 0x400f5f84 where the asm
  // has 0x7fb3. `(u8 *)sMenu + 32691` is the same address under any object-pointer declaration
  // and under any integer one.
  // r1 = gPtr (the cell's value); r1 += 0x7fb3, a pool constant, so the add is an op; byte read
  const bigOffset = (word: string) =>
    `\tldr\tr1, .L1\n\tldr\tr1, [r1]\n\tldr\tr2, .L2\n\tadds\tr1, r1, r2\n\tldrb\tr0, [r1]\n\tbx\tlr\n` +
    `.L1:\n\t.word\t${word}\n.L2:\n\t.word\t0x7fb3\n`;
  const CAST_THEN_ADD = 'return *((u8 *)gPtr + 32691);';

  test('with no map, the pool names the global and its value is cast before the add', () => {
    const src = run('f', bigOffset('gPtr'));
    expect(src).toContain(CAST_THEN_ADD);
    expect(src).not.toContain('(gPtr +');
  });

  test('a map entry with no shape (a symtab-only name) is spelled the same way', () => {
    expect(run('f', bigOffset('0x03001234'), mapOf([[0x03001234, { name: 'gPtr', kind: 'data' }]]))).toContain(
      CAST_THEN_ADD,
    );
  });

  test('two map entries that disagree leave the bare name, and it is spelled the same way', () => {
    // symbolsByName drops a name whose entries disagree to the name alone, so the pointer entry's
    // shape is gone by the time the structurer asks
    const conflicted: SymbolMap = new Map([
      [0x03001234, [{ name: 'gPtr', kind: 'data', shape: 'pointer' }]],
      [0x03005678, [{ name: 'gPtr', kind: 'data', shape: 'scalar', size: 4 }]],
    ]);
    expect(run('f', bigOffset('0x03001234'), conflicted)).toContain(CAST_THEN_ADD);
  });

  test('a global the map lacks, named by the pool, is spelled the same way', () => {
    expect(run('f', bigOffset('gPtr'), mapOf([[0x03009999, { name: 'gOther', kind: 'data' }]]))).toContain(
      CAST_THEN_ADD,
    );
  });

  test('a call argument takes the cast too, once the function uses the value as a pointer', () => {
    // g(gPtr + 0x7c58); return gPtr[4]. The argument's own load is typed an integer (nothing
    // dereferences that load), but the second load of the same cell is a pointer, and the
    // callee receives the same scaled address a deref would read.
    const body =
      '\tpush\t{r4, lr}\n\tldr\tr4, .L1\n\tldr\tr0, [r4]\n\tldr\tr1, .L2\n\tadds\tr0, r0, r1\n\tbl\tg\n' +
      '\tldr\tr0, [r4]\n\tldrb\tr0, [r0, #4]\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n' +
      '.L1:\n\t.word\tgPtr\n.L2:\n\t.word\t0x7c58\n';
    expect(run('f', body)).toContain('g((u8 *)gPtr + 31832');
  });

  test('a map shape:scalar is a declaration, and its integer add stays as it is', () => {
    const scalar = mapOf([[0x03001234, { name: 'gPtr', kind: 'data', shape: 'scalar', size: 4, signed: false }]]);
    expect(run('f', bigOffset('0x03001234'), scalar)).toContain('*(u8 *)(gPtr + 32691)');
  });

  test('an integer counter is not cast', () => {
    // gCount = gCount + 1: no load of the cell is used as an address
    const body = '\tldr\tr1, .L1\n\tldr\tr0, [r1]\n\tadds\tr0, #1\n\tstr\tr0, [r1]\n\tbx\tlr\n.L1:\n\t.word\tgCount\n';
    const src = run('f', body);
    expect(src).toContain('gCount = v0 + 1;');
    expect(src).not.toContain('(u8 *)');
  });

  test('of an index and a pointer, only the side the IR uses as a pointer is cast', () => {
    // *(u8 *)(gIdx + gItems) with gItems the base of a byte read elsewhere: casting the u8 index
    // instead gives `(u8 *)gIdx + gItems`, a pointer plus a pointer, which agbcc rejects
    const body =
      '\tldr\tr0, .L1\n\tldrb\tr0, [r0]\n\tldr\tr2, .L2\n\tldr\tr1, [r2]\n\tadds\tr0, r0, r1\n\tldrb\tr0, [r0]\n' +
      '\tldr\tr1, [r2]\n\tldrb\tr1, [r1, #1]\n\tadds\tr0, r0, r1\n\tbx\tlr\n' +
      '.L1:\n\t.word\tgIdx\n.L2:\n\t.word\tgItems\n';
    const src = run('f', body);
    expect(src).toContain('*(u8 *)(gIdx + (u32)gItems)');
    expect(src).not.toContain('(u8 *)gIdx');
  });

  test('added after an integer, the value is added as an integer, in the order the asm adds', () => {
    // agbcc -O2 of `extern u32 gOff; u8 m1(s32 x) { return *(u8 *)(x + gOff); }`: `add r0, r0, r1`.
    // `a0 + (u8 *)gOff` is pointer arithmetic, which agbcc compiles `add r1, r1, r0`. The function
    // never loads through gOff, so a float declaration is possible, and `(u32)gOff` would convert it.
    const body =
      '\tldr\tr1, .L3\n\tldr\tr1, [r1]\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0]\n\tbx\tlr\n.L3:\n\t.word\tgOff\n';
    expect(run('f', body)).toContain('*(u8 *)(a0 + (u32)(u8 *)gOff)');
  });

  test('a byte sum added after an integer is added as an integer too', () => {
    // agbcc -O2 of `extern struct Big *gBig; u8 f3(s32 *p, s32 i) { sink(gBig->pad[3]); return
    // *(u8 *)((u32)p + ((u32)gBig + i)); }`
    const body =
      '\tpush\t{r4, r5, r6, lr}\n\tadd\tr4, r0, #0\n\tadd\tr6, r1, #0\n\tldr\tr5, .L9\n\tldr\tr0, [r5]\n\tldrb\tr0, [r0, #0x3]\n\tbl\tsink\n' +
      '\tldr\tr0, [r5]\n\tadd\tr0, r0, r6\n\tadd\tr4, r4, r0\n\tldrb\tr0, [r4]\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n.L9:\n\t.word\tgBig\n';
    expect(run('f', body)).toContain('*(u8 *)(a0 + ((u32)gBig + a1))');
  });

  test('a pointer plus a byte sum casts the left pointer, not the sum alone', () => {
    // agbcc -O2 of `extern struct Big *gBig; extern s32 *gArr; u32 e2(s32 x) { s32 *q = gArr;
    // sink(q[1]); sink(q[2]); sink(gBig->pad[3]); return *(u8 *)((u32)q + ((u32)gBig + x)); }`.
    // `v0 + (s32)((u8 *)gBig + a0)` scales the sum by sizeof(s32).
    const body =
      '\tpush\t{r4, r5, r6, lr}\n\tadd\tr6, r0, #0\n\tldr\tr0, .L6\n\tldr\tr4, [r0]\n\tldr\tr0, [r4, #0x4]\n\tbl\tsink\n' +
      '\tldr\tr0, [r4, #0x8]\n\tbl\tsink\n\tldr\tr5, .L6+0x4\n\tldr\tr0, [r5]\n\tldrb\tr0, [r0, #0x3]\n\tbl\tsink\n' +
      '\tldr\tr0, [r5]\n\tadd\tr0, r0, r6\n\tadd\tr4, r4, r0\n\tldrb\tr0, [r4]\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n' +
      '.L6:\n\t.word\tgArr\n\t.word\tgBig\n';
    const src = run('f', body);
    expect(src).toContain('(u8 *)v0 + ((u32)gBig + a0)');
  });

  test('added to another global no declaration types, the partner is added as an integer', () => {
    // agbcc -O2 of `extern struct S *gPtr; extern u32 gK; u8 b2(void) { return *((u8 *)gPtr + gK +
    // 16); }`. Bare, `gPtr + gK` scales gK by sizeof(struct S) in the project's file. Under a
    // `float gK`, `(u32)gK` converts the value where `(u32)(u8 *)gK` does not compile.
    const body =
      '\tldr\tr0, .L6\n\tldr\tr0, [r0]\n\tldr\tr1, .L6+0x4\n\tldr\tr1, [r1]\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0, #0x10]\n' +
      '\tbx\tlr\n.L6:\n\t.word\tgPtr\n\t.word\tgK\n';
    expect(run('f', body)).toContain('((u8 *)((u32)(u8 *)gPtr + (u32)(u8 *)gK))[16]');
  });

  test('a global left of the integer sum is added as an integer, through a byte pointer', () => {
    // agbcc -O2 of `extern struct S *gPtr; extern u16 *gOther; u8 x1(void) { return *(u8 *)((u32)gOther +
    // (u32)gPtr); }`. Bare, `gOther + (u32)gPtr` scales gPtr's value by sizeof(u16) in the project's
    // file, and `(u32)gOther` converts a `float gOther`.
    const body =
      '\tldr\tr0, .L3\n\tldr\tr0, [r0]\n\tldr\tr1, .L3+0x4\n\tldr\tr1, [r1]\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0]\n' +
      '\tldr\tr1, .L3+0x4\n\tldr\tr1, [r1]\n\tldrb\tr1, [r1]\n\tadd\tr0, r0, r1\n\tbx\tlr\n.L3:\n\t.word\tgOther\n\t.word\tgPtr\n';
    expect(run('f', body)).toContain('*(u8 *)((u32)(u8 *)gOther + (u32)gPtr)');
  });

  test('added to a value loaded through an address, the value is the base', () => {
    // agbcc -O2 of `extern struct S *gPtr; extern u16 gTbl[]; u8 b1(s32 i) { return *((u8 *)gPtr +
    // gTbl[i] + 16); }`. The `&gTbl` sits under the load: the side is a u16, not an address.
    const body =
      '\tldr\tr1, .L3\n\tlsl\tr0, r0, #0x1\n\tadd\tr0, r0, r1\n\tldrh\tr1, [r0]\n\tldr\tr0, .L3+0x4\n\tldr\tr0, [r0]\n' +
      '\tadd\tr0, r0, r1\n\tldrb\tr0, [r0, #0x10]\n\tbx\tlr\n.L3:\n\t.word\tgTbl\n\t.word\tgPtr\n';
    const named = mapOf([[0x03001000, { name: 'gTbl', kind: 'data' }]]);
    expect(run('f', body, named)).toContain('((u8 *)((u32)(u8 *)gPtr + ((u16 *)&gTbl)[a0]))[16]');
  });

  test('assigned to a temp, the value is cast to the temp type', () => {
    // v0 = gPtr held across a call. The project's `struct S *` is not `u8 *`, and assigning one
    // to the other is the incompatible-pointer warning a -Werror build stops on.
    const body =
      '\tpush\t{r4, lr}\n\tldr\tr0, .L1\n\tldr\tr4, [r0]\n\tbl\tg\n\tldr\tr1, .L2\n\tadds\tr0, r4, r1\n\tldrb\tr0, [r0]\n' +
      '\tldrb\tr1, [r4, #8]\n\tadds\tr0, r0, r1\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n' +
      '.L1:\n\t.word\tgPtr\n.L2:\n\t.word\t0x7fb3\n';
    expect(run('f', body)).toContain('v0 = (u8 *)gPtr;');
  });

  test('a cast-then-add sum assigned to a wider pointer temp is cast to the temp type', () => {
    // each arm leaves gPtr + K in one register and the join stores a halfword through it: the
    // temp is `u16 *`, and the arms' `(u8 *)gPtr + K` is a `u8 *` chosen for the address alone
    const body =
      '\tldr\tr3, .L1\n\tldr\tr1, [r3]\n\tldrb\tr0, [r1, #1]\n\tcmp\tr0, #0\n\tbeq\t.La\n\tldr\tr2, .L2\n\tadds\tr1, r1, r2\n' +
      '\tb\t.Lj\n.La:\n\tldr\tr2, .L3\n\tadds\tr1, r1, r2\n.Lj:\n\tstrh\tr0, [r1]\n\tbx\tlr\n' +
      '.L1:\n\t.word\tgPtr\n.L2:\n\t.word\t0xdd8\n.L3:\n\t.word\t0xdda\n';
    const src = run('f', body);
    expect(src).toContain('v1 = (u16 *)((u8 *)gPtr + 3544);');
    expect(src).toContain('v1 = (u16 *)((u8 *)gPtr + 3546);');
  });

  test('a runtime index added to the value is cast-then-add when the IR types the sum a pointer', () => {
    // agbcc -O2 of `extern struct Big *gPtr; u8 b1(s32 x) { return *((u8 *)gPtr + x + 0x10); }`.
    // Neither load is typed a pointer, but the sum is, and with `x` an integer the integer sum is
    // the asm's address whichever operand the source held as the pointer.
    const body =
      '\tldr\tr1, .L3\n\tldr\tr1, [r1]\n\tadd\tr1, r1, r0\n\tldrb\tr0, [r1, #0x10]\n\tbx\tlr\n.L3:\n\t.word\tgPtr\n';
    expect(run('f', body)).toContain('((u8 *)((u32)(u8 *)gPtr + a0))[16]');
  });

  test('a global inside the runtime offset is added as an integer too', () => {
    // agbcc -O2 of `extern struct S *gPtr; extern u16 *gW; u8 n1(int a) { sink(gPtr->a); return
    // *(u8 *)((u32)gPtr + (a + (u32)gW)); }`. `(u32)gPtr + (a0 + gW)` is pointer arithmetic on gW
    // in the project's file, and scales a0 by sizeof(u16).
    const body =
      '\tpush\t{r4, r5, lr}\n\tadd\tr4, r0, #0\n\tldr\tr5, .L3\n\tldr\tr0, [r5]\n\tldr\tr0, [r0]\n\tbl\tsink\n' +
      '\tldr\tr1, [r5]\n\tldr\tr0, .L3+0x4\n\tldr\tr0, [r0]\n\tadd\tr4, r4, r0\n\tadd\tr1, r1, r4\n\tldrb\tr0, [r1]\n' +
      '\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L3:\n\t.word\tgPtr\n\t.word\tgW\n';
    expect(run('f', body)).toContain('*(u8 *)((u32)gPtr + (a0 + (u32)(u8 *)gW))');
  });

  test('a runtime offset right of the value is added as an integer, in the order the asm adds', () => {
    // mwcc_242_81 -O4 of `extern struct S *gPtr; extern u32 gU; u8 i3(void) { sink(gPtr->a); return
    // *(u8 *)((u32)gPtr + gU); }`: `lbzx r3, r3, r0` adds gPtr first. CodeWarrior compiles
    // `(u8 *)gPtr + gU` index first, under every declaration of gPtr.
    const i3 =
      '00000000 <i3>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n' +
      '   c:\tlwz     r3,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\tgPtr\n  10:\tlwz     r3,0(r3)\n' +
      '  14:\tbl      14 <i3+0x14>\n\t\t\t14: R_PPC_REL24\tsink\n  18:\tlwz     r3,0(0)\n\t\t\t18: R_PPC_EMB_SDA21\tgPtr\n' +
      '  1c:\tlwz     r0,0(0)\n\t\t\t1c: R_PPC_EMB_SDA21\tgU\n  20:\tlbzx    r3,r3,r0\n  24:\tlwz     r0,20(r1)\n' +
      '  28:\tmtlr    r0\n  2c:\taddi    r1,r1,16\n  30:\tblr\n';
    const src = decompile('i3', i3, PPC_MWCC).source;
    expect(src).toContain('*(u8 *)((u32)gPtr + (u32)(u8 *)gU)');
    expect(src).not.toContain('*((u8 *)gPtr +');
  });

  test('the /reread-globals candidate adds a runtime offset as an integer too', () => {
    // mwcc_242_81 -O4 of `extern u8 *gBase; extern enum E gE; u32 a4(int n) { u32 s = *(gBase + gE);
    // gE = (enum E)n; gC = gB2; return s + *(gBase + gE); }`: both `lbzx` add gBase first.
    const a4 =
      '00000000 <a4>:\n   0:\tlwz     r5,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tgBase\n   4:\tlwz     r4,0(0)\n' +
      '\t\t\t4: R_PPC_EMB_SDA21\tgE\n   8:\tlwz     r0,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\tgB2\n   c:\tlbzx    r4,r5,r4\n' +
      '  10:\tstw     r3,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgE\n  14:\tstw     r0,0(0)\n\t\t\t14: R_PPC_EMB_SDA21\tgC\n' +
      '  18:\tlbzx    r0,r5,r3\n  1c:\tadd     r3,r4,r0\n  20:\tblr\n';
    const reread = enumerateCandidates('a4', a4, PPC_MWCC).filter((c) => hasVariation(c.variations, 'reread-globals'));
    expect(reread.length).toBeGreaterThan(0);
    for (const c of reread) {
      expect(c.source).toContain('*(u8 *)((u32)(u8 *)gBase + a0)');
      expect(c.source).not.toContain('*((u8 *)gBase +');
    }
  });

  test('a global the byte sum subtracts stays the pointer difference when an integer takes the sum', () => {
    // mwcc_242_81 -O4 of `extern u8 *gBase, *gB2; s32 d1(u32 x) { u32 v = *gBase;
    // return (gBase + x) - gB2 + v; }`. A word, `gB2` declared `u32 gB2[4]` would subtract its address.
    const d1 =
      '00000000 <d1>:\n   0:\tlwz     r5,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tgBase\n   4:\tlwz     r4,0(0)\n' +
      '\t\t\t4: R_PPC_EMB_SDA21\tgB2\n   8:\tadd     r0,r5,r3\n   c:\tlbz     r3,0(r5)\n  10:\tsubf    r0,r4,r0\n' +
      '  14:\tadd     r3,r3,r0\n  18:\tblr\n';
    expect(decompile('d1', d1, PPC_MWCC).source).toContain('(u32)((u8 *)((u32)gBase + a0) - gB2)');
  });

  test('a difference of globals the byte sum subtracts goes words', () => {
    // mwcc_242_81 -O4 of `extern u8 *gBase; extern u16 *gB2, *gB3; s32 k1(u32 x, u32 y) {
    // u32 v = *gBase; return (s32)(y * 3 + ((u32)(gBase + x) - ((u32)gB2 - (u32)gB3))) + v; }`.
    // Bare, `gB2 - gB3` is an element count under the `u16 *` declarations.
    const k1 =
      '00000000 <k1>:\n   0:\tlwz     r7,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tgBase\n   4:\tmulli   r6,r4,3\n' +
      '   8:\tlwz     r5,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\tgB3\n   c:\tlwz     r4,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\tgB2\n' +
      '  10:\tadd     r0,r7,r3\n  14:\tlbz     r7,0(r7)\n  18:\tsubf    r3,r5,r4\n  1c:\tsubf    r0,r3,r0\n' +
      '  20:\tadd     r3,r0,r7\n  24:\tadd     r3,r6,r3\n  28:\tblr\n';
    expect(decompile('k1', k1, PPC_MWCC).source).toContain('((u32)(u8 *)gB2 - (u32)(u8 *)gB3)');
    // The same difference less a byte pointer, with no integer taking the sum.
    const k3 =
      '00000000 <k3>:\n   0:\tlwz     r0,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\tgBase\n   4:\tlwz     r4,0(0)\n' +
      '\t\t\t4: R_PPC_EMB_SDA21\tgB3\n   8:\tlwz     r5,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\tgB2\n   c:\tlbz     r6,0(r0)\n' +
      '  10:\tadd     r0,r0,r3\n  14:\tsubf    r4,r4,r5\n  18:\tsubf    r3,r4,r0\n  1c:\tadd     r3,r3,r6\n  20:\tblr\n';
    expect(decompile('k3', k3, PPC_MWCC).source).toContain(
      '(u8 *)((u32)gBase + a0) - ((u32)(u8 *)gB2 - (u32)(u8 *)gB3)',
    );
  });

  test('a global a byte sum is taken from goes a word when the sum goes an integer', () => {
    // mwcc_242_81 -O4 of `extern u8 *gBase, *gB2; s32 e4(u32 x) { u32 v = *gBase;
    // return (s32)((u32)gB2 - (u32)(gBase + x) + v); }`. Bare, `gB2` less an integer is pointer
    // arithmetic under a pointer declaration.
    const e4 =
      '0000007c <e4>:\n  7c:\tlwz     r4,0(0)\n\t\t\t7c: R_PPC_EMB_SDA21\tgBase\n  80:\tlwz     r0,0(0)\n' +
      '\t\t\t80: R_PPC_EMB_SDA21\tgB2\n  84:\tadd     r3,r4,r3\n  88:\tlbz     r4,0(r4)\n  8c:\tsubf    r0,r3,r0\n' +
      '  90:\tadd     r3,r4,r0\n  94:\tblr\n';
    expect(decompile('e4', e4, PPC_MWCC).source).toContain('((u32)(u8 *)gB2 - ((u32)gBase + a0))');
  });

  test('a byte global added to a runtime integer is the index, and is not cast', () => {
    // agbcc -O2 of `extern u8 gIdx; u8 bi(u8 *p) { return p[gIdx + 0x10]; }`. A pointer is a word, so
    // `(u8 *)gIdx` would be the cast from a narrower integer agbcc warns about
    const body =
      '\tldr\tr1, .L3\n\tldrb\tr1, [r1]\n\tadd\tr1, r1, r0\n\tldrb\tr0, [r1, #0x10]\n\tbx\tlr\n.L3:\n\t.word\tgIdx\n';
    expect(run('f', body)).toContain('((u8 *)(gIdx + a0))[16]');
  });

  test('a global added to an address is the index, and is not cast', () => {
    // agbcc -O2 of `extern u8 gIdx; extern u8 gArr[]; u8 ix(void) { return gArr[gIdx]; }`. The sum
    // is a pointer, but `&gArr` is its base: `[(u8 *)gIdx]` is a pointer subscript agbcc rejects.
    const body =
      '\tldr\tr1, .L3\n\tldr\tr0, .L3+0x4\n\tldrb\tr0, [r0]\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0]\n\tbx\tlr\n' +
      '.L3:\n\t.word\tgArr\n\t.word\tgIdx\n';
    const src = run('f', body);
    expect(src).toContain('[gIdx]');
    expect(src).not.toContain('(u8 *)gIdx');
  });

  test('added to a pointer temp, the value is added as an integer', () => {
    // agbcc -O2 of `extern u8 *gA; extern u16 *gArr; void sink(u32); s32 pp(void) { u8 x = *gA;
    // u16 *q = gArr; sink(q[1]); sink(q[2]); return *(u8 *)((u32)q + (u32)gA) + x; }`: a second
    // `(u8 *)` would make the sum a pointer plus a pointer
    const body =
      '\tpush\t{r4, r5, r6, lr}\n\tldr\tr5, .L3\n\tldr\tr0, [r5]\n\tldrb\tr6, [r0]\n\tldr\tr0, .L3+0x4\n\tldr\tr4, [r0]\n' +
      '\tldrh\tr0, [r4, #0x2]\n\tbl\tsink\n\tldrh\tr0, [r4, #0x4]\n\tbl\tsink\n\tldr\tr0, [r5]\n\tadd\tr4, r4, r0\n' +
      '\tldrb\tr0, [r4]\n\tadd\tr0, r0, r6\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n.L3:\n\t.word\tgA\n\t.word\tgArr\n';
    const src = run('f', body);
    expect(src).toContain('(u8 *)v1 + (u32)gA');
    expect(src).not.toContain('(u8 *)gA)');
  });

  test('stored back into its own cell, the sum is assigned through void *', () => {
    // agbcc -O2 of `extern struct S *gPtr; u8 st(void) { u8 r = *(u8 *)gPtr; gPtr = (struct S *)((u8
    // *)gPtr + 4); return r; }`
    const body =
      '\tldr\tr1, .L3\n\tldr\tr2, [r1]\n\tldrb\tr0, [r2]\n\tadd\tr2, r2, #0x4\n\tstr\tr2, [r1]\n\tbx\tlr\n' +
      '.L3:\n\t.word\tgPtr\n';
    expect(run('f', body)).toContain('gPtr = (void *)((u8 *)gPtr + 4);');
  });

  test('returned as an integer, the cast-then-add sum is cast to the return type', () => {
    // agbcc -O2 of `extern struct S *gPtr; s32 rt(void) { sink(*(u8 *)gPtr); return (u32)gPtr + 16; }`:
    // CodeWarrior rejects a `u8 *` returned as an `int`, and the cast keeps the sum's bytes
    const body =
      '\tpush\t{r4, lr}\n\tldr\tr4, .L3\n\tldr\tr0, [r4]\n\tldrb\tr0, [r0]\n\tbl\tsink\n\tldr\tr0, [r4]\n\tadd\tr0, #0x10\n' +
      '\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n.L3:\n\t.word\tgPtr\n';
    expect(run('f', body)).toContain('return (s32)((u8 *)gPtr + 16);');
  });

  test('compared with an integer, the cast-then-add sum is compared as a u32', () => {
    // agbcc -O2 of `extern struct S *gP; void e3(u32 a0) { gP->a = 1; ext(); if ((u32)gP + 16 ==
    // a0) ext(); }`: IDO 7.1 rejects `a0 == (u8 *)gP + 16` ("Unacceptable operand of == or !=")
    const body =
      '\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tldr\tr4, .L4\n\tldr\tr1, [r4]\n\tmov\tr0, #0x1\n\tstr\tr0, [r1]\n' +
      '\tbl\text\n\tldr\tr0, [r4]\n\tadd\tr0, r0, #0x10\n\tcmp\tr0, r5\n\tbne\t.L3\n\tbl\text\n.L3:\n' +
      '\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.word\tgP\n';
    const prototypes = prototypesFromContext('void ext(void); void e3(unsigned int a0);', 'c');
    const src = decompile('e3', asmOf('e3', body), ARMV4T_AGBCC, { prototypes }).source;
    expect(src).toContain('if ((u32)((u8 *)gP + 16) == a0)');
  });

  test('under a non-additive or unary operator, the value is an integer', () => {
    // agbcc -O2 of `u32 an(void) { u8 r = *(u8 *)gPtr; return r + ((u32)gPtr & 3); }` and of
    // `s32 ng(void) { sink(*(u8 *)gPtr); return -(s32)gPtr; }`, over `extern struct S *gPtr`
    const and =
      '\tldr\tr0, .L3\n\tldr\tr1, [r0]\n\tmov\tr0, #0x3\n\tand\tr0, r0, r1\n\tldrb\tr1, [r1]\n\tadd\tr0, r0, r1\n' +
      '\tbx\tlr\n.L3:\n\t.word\tgPtr\n';
    expect(run('f', and)).toContain('3 & (u32)gPtr');
    const neg =
      '\tpush\t{r4, lr}\n\tldr\tr4, .L3\n\tldr\tr0, [r4]\n\tldrb\tr0, [r0]\n\tbl\tsink\n\tldr\tr0, [r4]\n' +
      '\tneg\tr0, r0\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n.L3:\n\t.word\tgPtr\n';
    expect(run('f', neg)).toContain('-(s32)gPtr');
  });

  test('under a signed compare, the cast-then-add sum is compared as an s32', () => {
    // agbcc -O2 of `extern struct Big *gBig; s32 cmpS(s32 x) { u8 a = gBig->pad[0]; if
    // ((s32)&gBig->pad[0x200] < x) return a; return 0; }`: the asm branches `blt`, and the bare
    // `(u8 *)gBig + 512` against an `int` compiles `bcs`
    const body =
      '\tpush\t{lr}\n\tldr\tr1, .L5\n\tldr\tr1, [r1]\n\tldrb\tr2, [r1]\n\tmov\tr3, #0x80\n\tlsl\tr3, r3, #0x2\n' +
      '\tadd\tr1, r1, r3\n\tcmp\tr1, r0\n\tblt\t.L3\n\tmov\tr0, #0x0\n\tb\t.L4\n.L5:\n\t.word\tgBig\n' +
      '.L3:\n\tadd\tr0, r2, #0\n.L4:\n\tpop\t{r1}\n\tbx\tr1\n';
    expect(run('f', body)).toContain('(s32)((u8 *)gBig + (128 << 2))');
  });
});

describe('a POINTER global with a known POINTEE spells the interior as gPtr->member', () => {
  // One indirection past the block above: the map now carries what the pointer points AT (its
  // struct name, size and layout — @gba-kit/debug-info's `variableShape().pointee`), so an access
  // at a known offset is a NAMED member of that struct rather than byte arithmetic on the cell.
  // The address is identical either way — `->member` adds the member's own DWARF offset, and an
  // index into an array member scales by the element size the rule REQUIRES to equal the access
  // width — so this changes readability, never bytes.
  // (snowboardkids2:func_80037FE0_38BE0 is the shape: `EepromSaveData->save_slot_status[arg0]`.)
  const pointee = (layout: unknown[]) => ({
    name: 'gPtr',
    kind: 'data',
    shape: 'pointer',
    pointee: { structName: 'Save', size: 92, layout },
  });
  const SLOTS = [
    { name: 'checksum', offset: 8, size: 4, signed: false },
    { name: 'slots', offset: 16, size: 16, elemSize: 1, elemSigned: false, length: 16 },
    { name: 'flag', offset: 78, size: 1, signed: false },
  ];
  // r1 = gPtr (the cell's value); optional index add; read at a constant offset
  const derefAt = (ld: string, pre = '') =>
    `\tldr\tr1, .L1\n\tldr\tr1, [r1]\n${pre}\t${ld}\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n`;
  const INDEXED = '\tadds\tr1, r1, r0\n';

  test('a constant offset matching a member exactly spells the ARROW field', () => {
    const src = run('f', derefAt('ldrb\tr0, [r1, #0x4E]'), mapOf([[0x03001234, pointee(SLOTS)]]));
    expect(src).toContain('return gPtr->flag;');
    expect(src).not.toContain('(u8 *)gPtr'); // the byte-cast spelling is exactly what this replaces
  });

  // A VARIABLE index never takes a member's name, at any offset and any width. `gPtr->arr[i]` and
  // `((u8 *)gPtr + i)[K]` were MEASURED against agbcc and are not the same bytes: at every nonzero
  // K the arrow form materialises `base + K` instead of folding it into the load (+2 code bytes at
  // width 1, +4 at widths 2 and 4), and even at K = 0 the two differ for widths 2 and 4 by which
  // register the commutative `adds` targets. The one case that did measure identical — width 1 at
  // K = 0 — holds only for a bare index in a function with a single such access, so no rule
  // deciding one expression at a time can rely on it.
  const AT_ZERO = [
    { name: 'slots', offset: 0, size: 16, elemSize: 1, elemSigned: false, length: 16 },
    { name: 'flag', offset: 78, size: 1, signed: false },
  ];

  // …and the SAME member with the rank stated. `dims` is the fact that was missing: it says how
  // many subscripts reach an element, which is what makes the emitted spelling type-check against
  // the project's own header rather than against a declaration asmlift wrote for itself.
  const ranked = (dims: (number | null)[], extra: object = {}) => [
    { name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48, dims, ...extra },
  ];
  test('an indexed ARRAY member is named only where the member BASE was materialised', () => {
    // `gPtr->arr[i]` and `((u8 *)gPtr + i)[K]` were MEASURED against agbcc and are NOT the same
    // bytes: at every nonzero K the arrow form materialises `base + K` instead of folding it into
    // the load (+2 code bytes at width 1, +4 at widths 2 and 4). The asm therefore SAYS which
    // source it came from — the constant reaches the rule either through the base tree or through
    // the instruction's own displacement — so this is a decided per-site default, not a guess.
    const atZero = run('f', derefAt('ldrb\tr0, [r1]', INDEXED), mapOf([[0x03001234, pointee(ranked([16, 3]))]]));
    expect(atZero).toContain('gPtr->grid[0][a0]');

    // The displacement channel: the constant stayed in the load, so the cast form is what compiled
    // and the member is not named. (`SLOTS`' `slots` sits at offset 16 with no rank stated, which
    // is a second reason — the offset-16 case below states one and still declines.)
    const atSixteen = run('f', derefAt('ldrb\tr0, [r1, #0x10]', INDEXED), mapOf([[0x03001234, pointee(SLOTS)]]));
    expect(atSixteen).not.toContain('->slots');
    expect(atSixteen).toContain('((u8 *)gPtr + a0)[16]');

    const rankedAtSixteen = run(
      'f',
      derefAt('ldrb\tr0, [r1, #0x10]', INDEXED),
      mapOf([
        [
          0x03001234,
          pointee([
            { name: 'pre', offset: 0, size: 16, elemSize: 1, elemSigned: false, length: 16, dims: [16] },
            ...ranked([48]).map((f) => ({ ...f, offset: 16 })),
          ]),
        ],
      ]),
    );
    expect(rankedAtSixteen).not.toContain('->grid');
    expect(rankedAtSixteen).toContain('((u8 *)gPtr + a0)[16]');
  });

  test('a member with NO stated rank declines — absence is not read as rank 1', () => {
    // Every vendored map predates the provider reading a member's rank, and each one flattens a
    // member its project's header declares multidimensional. Reading absence as rank 1 spells
    // `->grid[k]` against a `u8 grid[6][8]` header, which agbcc compiles as a ROW: it strides the
    // row a second time and truncates the resulting pointer to u8 — a different program that
    // happens to compile, which is exactly the class no gate downstream can catch.
    const atZero = run('f', derefAt('ldrb\tr0, [r1]', INDEXED), mapOf([[0x03001234, pointee(AT_ZERO)]]));
    expect(atZero).not.toContain('->slots');
    expect(atZero).toContain('(u8 *)gPtr'); // the arithmetic spelling the bytes were matched against
  });

  test('a stated RANK-2 member spells BOTH subscripts, splitting them out of one residual', () => {
    // agbcc computes a rank-2 member's index as one value before adding it to the base
    // (`lsl r2,#3; add r0,r0,r2; add r1,r1,r0` — synthetic:pmarr2's own target). The row stride is
    // the declaration's, so the term riding it is the ROW and what is left is the column.
    const twoTerms = '\tlsls\tr2, r2, #0x3\n\tadds\tr0, r0, r2\n\tadds\tr1, r1, r0\n';
    const src = run('f', derefAt('ldrb\tr0, [r1]', twoTerms), mapOf([[0x03001234, pointee(ranked([6, 8]))]]));
    expect(src).toContain('gPtr->grid[a2][a0]');

    // …and the SAME asm against a map stating rank 1 spells the one subscript that declaration
    // has. The rank is not decoration: these are two different declarations of one object, and
    // each spelling type-checks against exactly one of them.
    const flat = run('f', derefAt('ldrb\tr0, [r1]', twoTerms), mapOf([[0x03001234, pointee(ranked([48]))]]));
    expect(flat).toContain('gPtr->grid[a0 + (a2 << 3)]');
  });

  // A struct-array element (raise/struct-arrays.ts) one ROW wide, at a constant past the pointer's
  // value: agbcc's own code for `u32 m(u32 i) { return gP->grid[i][7] + gP->grid[i + 1][0]; }`
  // against `struct { u8 a[8]; u8 grid[6][8]; } *gP`, which materialises each row's base (`add #0xf`,
  // `add #0x8`) before it adds the scaled index. The cast spelling, `((struct E0 *)((u8 *)gP +
  // 15))[i].f`, compiles to a load displacement instead (`ldrb r0, [r1, #0xf]`), which keeps it.
  const rowAt8 = [{ name: 'grid', offset: 8, size: 48, elemSize: 1, elemSigned: false, length: 48, dims: [6, 8] }];
  const ROWS =
    '\tldr\tr1, .L1\n\tldr\tr2, [r1]\n\tlsl\tr3, r0, #0x3\n\tadd\tr1, r2, #0\n\tadd\tr1, r1, #0xf\n' +
    '\tadd\tr1, r1, r3\n\tldrb\tr1, [r1]\n\tadd\tr0, r0, #0x1\n\tlsl\tr0, r0, #0x3\n\tadd\tr2, r2, #0x8\n' +
    '\tadd\tr2, r2, r0\n\tldrb\tr0, [r2]\n\tadd\tr1, r1, r0\n\tadd\tr0, r1, #0\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';
  const DISPLACED =
    '\tadd\tr1, r0, #0\n\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tlsl\tr1, r1, #0x3\n\tadd\tr1, r1, r0\n' +
    '\tldrb\tr0, [r1, #0xf]\n\tldrb\tr1, [r1, #0x10]\n\tadd\tr0, r0, r1\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';

  test('a struct-array element one row of a rank-2 member is that row, at the column the constant names', () => {
    const src = run('f', ROWS, mapOf([[0x03001234, pointee(rowAt8)]]));
    expect(src).toContain('gPtr->grid[a0][7]');
    expect(src).toContain('gPtr->grid[a0 + 1][0]');
    expect(src).not.toContain('struct Elem');
  });

  // agbcc's code for `gP->grid[i + 1][7] + gP->grid[i][15]`: the second is `add #0x17` then
  // `+ (i << 3)`, a column past the row, which the one member split (subscriptsFromExtents) keeps a
  // column. Carrying it into the row, `[i + 1][7]`, names the first access's object again.
  const PAST_ROW =
    '\tadd\tr3, r0, #0\n\tldr\tr0, .L1\n\tldr\tr2, [r0]\n\tadd\tr1, r3, #0x1\n\tlsl\tr1, r1, #0x3\n' +
    '\tadd\tr0, r2, #0\n\tadd\tr0, r0, #0xf\n\tadd\tr0, r0, r1\n\tldrb\tr0, [r0]\n\tlsl\tr3, r3, #0x3\n' +
    '\tadd\tr2, r2, #0x17\n\tadd\tr2, r2, r3\n\tldrb\tr1, [r2]\n\tadd\tr0, r0, r1\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';

  test('a row element whose constant passes the first row keeps that constant a column', () => {
    const src = run('f', PAST_ROW, mapOf([[0x03001234, pointee(rowAt8)]]));
    expect(src).toContain('gPtr->grid[a0 + 1][7]');
    expect(src).toContain('gPtr->grid[a0][15]');
  });

  // agbcc -O2's code for `gP->m[i][1][3]` and `gP->m[i][2][3]` against `struct { u8 a; u8 m[2][3][4];
  // } *gP` (m at byte 1): `add #0x8` and `add #0xc`, then `+ i * 12`. A constant row inside the
  // element is the same address folded into the same add, and is spelled in its extent, not
  // folded into the column past it (`[i][0][7]`).
  const rank3At1 = [{ name: 'm', offset: 1, size: 24, elemSize: 1, elemSigned: false, length: 24, dims: [2, 3, 4] }];
  const RANK3 = (k: number) =>
    '\tldr\tr1, .L1\n\tldr\tr2, [r1]\n\tlsl\tr1, r0, #0x1\n\tadd\tr1, r1, r0\n\tlsl\tr1, r1, #0x2\n' +
    `\tadd\tr2, r2, #0x${k.toString(16)}\n\tadd\tr2, r2, r1\n\tldrb\tr0, [r2]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n`;

  test('a rank-3 row element spells its constant row inside the extent, not past the column', () => {
    expect(run('f', RANK3(8), mapOf([[0x03001234, pointee(rank3At1)]]))).toContain('gPtr->m[a0][1][3]');
    expect(run('f', RANK3(12), mapOf([[0x03001234, pointee(rank3At1)]]))).toContain('gPtr->m[a0][2][3]');
  });

  test('a row element whose constant rides the load displacement, or another stride, keeps the cast', () => {
    expect(run('f', DISPLACED, mapOf([[0x03001234, pointee(rowAt8)]]))).not.toContain('->grid');
    // rows of 4 are not the 8-byte element the asm strides by
    const rows4 = [{ ...rowAt8[0], dims: [12, 4] }];
    expect(run('f', ROWS, mapOf([[0x03001234, pointee(rows4)]]))).not.toContain('->grid');
    // a member the map states no rank for is not split into rows
    const flat = [{ ...rowAt8[0], dims: undefined }];
    expect(run('f', ROWS, mapOf([[0x03001234, pointee(flat)]]))).not.toContain('->grid');
  });

  test('a rank the residual cannot be split along still spells every subscript, never a row', () => {
    // One flat counter walking the whole member: no term rides the declared row stride, so the row
    // subscript comes out the literal 0. `->grid[0][i]` is the SAME address the byte arithmetic
    // reached, and it is the only spelling that type-checks — a rank-2 member has no flat form to
    // fall back to.
    const src = run('f', derefAt('ldrb\tr0, [r1]', INDEXED), mapOf([[0x03001234, pointee(ranked([6, 8]))]]));
    expect(src).toContain('gPtr->grid[0][a0]');
    // An UNSPELLABLE rank (an unknown inner extent) declines instead — no subscript can be split
    // along a stride nothing states.
    const ragged = run('f', derefAt('ldrb\tr0, [r1]', INDEXED), mapOf([[0x03001234, pointee(ranked([6, null]))]]));
    expect(ragged).not.toContain('->grid');
  });

  test('the rank-aware member spelling honours every gate the constant-offset one does', () => {
    // element SIGNEDNESS: an s8 read is ldrb+lsl+asr where u8 is ldrb alone
    const signedRead = run(
      'f',
      derefAt('ldrsb\tr0, [r1, r2]', '\tmovs\tr2, #0x0\n\tadds\tr1, r1, r0\n'),
      mapOf([[0x03001234, pointee(ranked([48]))]]),
    );
    expect(signedRead).not.toContain('->grid');
    // VOLATILE: the named access would be observable where the cast form it replaces is plain
    const vol = run(
      'f',
      derefAt('ldrb\tr0, [r1]', INDEXED),
      mapOf([[0x03001234, pointee(ranked([48], { volatile: true }))]]),
    );
    expect(vol).not.toContain('->grid');
    // WIDTH: a member of a different element size is not this access's member
    const wide = run(
      'f',
      derefAt('ldrh\tr0, [r1]', '\tlsls\tr0, r0, #0x1\n' + INDEXED),
      mapOf([[0x03001234, pointee(ranked([48]))]]),
    );
    expect(wide).not.toContain('->grid');
  });

  test('a WIDER indexed member is not named either — the width-2/4 case differs even at offset 0', () => {
    const layout = [{ name: 'words', offset: 0, size: 32, elemSize: 2, elemSigned: false, length: 16 }];
    const body = derefAt('ldrh\tr0, [r1]', '\tlsls\tr0, r0, #0x1\n' + INDEXED);
    expect(run('f', body, mapOf([[0x03001234, pointee(layout)]]))).not.toContain('->words');
  });

  test('a WIDTH mismatch falls back to the cast spelling, never a wrong member', () => {
    // a HALFWORD read at offset 8, where the layout declares a 4-byte member
    const src = run('f', derefAt('ldrh\tr0, [r1, #0x8]'), mapOf([[0x03001234, pointee(SLOTS)]]));
    expect(src).not.toContain('->checksum');
    expect(src).toContain('gPtr'); // still the named cell, just not a member of it
  });

  test('a WORD member is spelled only when declared SIGNED — the type the cast form rendered', () => {
    // A 4-byte access renders `(s32 *)` whatever the load said (one word load in the ISA), so
    // naming a u32-declared member in its place would change the operand TYPE, and with it what
    // every downstream operator compiles to. The s32 member keeps the type and is named.
    const u32 = [{ name: 'checksum', offset: 8, size: 4, signed: false }];
    const s32 = [{ name: 'count', offset: 8, size: 4, signed: true }];
    expect(run('f', derefAt('ldr\tr0, [r1, #0x8]'), mapOf([[0x03001234, pointee(u32)]]))).not.toContain('->checksum');
    expect(run('f', derefAt('ldr\tr0, [r1, #0x8]'), mapOf([[0x03001234, pointee(s32)]]))).toContain(
      'return gPtr->count;',
    );
  });

  test('a SIGNEDNESS mismatch falls back — an s8 read is not the u8 member', () => {
    // ldrsb sign-extends; spelling the u8-declared member would compile to ldrb (wrong bytes)
    const src = run('f', derefAt('ldrsb\tr0, [r1, r2]', '\tmovs\tr2, #0x4E\n'), mapOf([[0x03001234, pointee(SLOTS)]]));
    expect(src).not.toContain('->flag');
  });

  test('an offset naming NO member falls back — nothing is guessed', () => {
    const src = run('f', derefAt('ldrb\tr0, [r1, #0x4D]'), mapOf([[0x03001234, pointee(SLOTS)]]));
    expect(src).not.toContain('->');
    expect(src).toContain('((u8 *)gPtr)[77]');
  });

  test('a ONE-ELEMENT array member is never spelled as a scalar field', () => {
    // `u8 x[1]` matches a byte access by (offset, size) alone — but `gPtr->x` is not an lvalue of
    // that width, so the array facts must exclude it from the exact-match rule
    const layout = [{ name: 'x', offset: 16, size: 1, elemSize: 1, elemSigned: false, length: 1 }];
    const src = run('f', derefAt('ldrb\tr0, [r1, #0x10]'), mapOf([[0x03001234, pointee(layout)]]));
    expect(src).not.toContain('->x;');
  });

  test('NO layout ⇒ the pre-pointee spelling, byte-identical', () => {
    // a pointee the DWARF named but has no layout for, and a bare pointer shape, must both emit
    // exactly what the map emitted before pointees existed
    const bare = mapOf([[0x03001234, { name: 'gPtr', kind: 'data', shape: 'pointer' }]]);
    const named = mapOf([
      [0x03001234, { name: 'gPtr', kind: 'data', shape: 'pointer', pointee: { structName: 'Save', size: 92 } }],
    ]);
    const body = derefAt('ldrb\tr0, [r1, #0x10]', INDEXED);
    expect(run('f', body, named)).toBe(run('f', body, bare));
    expect(run('f', body, bare)).toContain('((u8 *)gPtr + a0)[16]');
  });

  test('INERTNESS: no map ⇒ unchanged output', () => {
    const body = derefAt('ldrb\tr0, [r1, #0x10]', INDEXED);
    expect(run('f', body, new Map())).toBe(run('f', body));
  });

  // ── the spelling rules and the declaration synthesis are ONE decision ────────────────────────
  // A member core NAMES must be a member declare.ts DECLARES: naming one it does not is C that
  // does not compile. Both consult the same predicate (symbols.ts declaredFields /
  // pointeeStructType), so each case below asserts the PAIR — what core spells AND what the
  // self-declared world declares for the same map.
  const declOf = (info: Record<string, unknown>) =>
    renderDeclarations([{ name: 'gPtr', info: { name: 'gPtr', ...info } } as SymbolRef]);
  const BYTE_AT_78 = derefAt('ldrb\tr0, [r1, #0x4E]');

  test('an UNSIZABLE pointee member declines the arrow AND leaves the extern void* — as a pair', () => {
    // declare.ts cannot seat the members after an unsizable one, so it declines the whole struct
    // and falls back to `void *`. Core must therefore name nothing through it, including the
    // members BEFORE the unsizable one, which on their own look perfectly spellable.
    const info = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 92,
        layout: [
          { name: 'flag', offset: 78, size: 1, signed: false },
          { name: 'rest', offset: 80, size: null },
        ],
      },
    };
    expect(run('f', BYTE_AT_78, mapOf([[0x03001234, { name: 'gPtr', ...info }]]))).not.toContain('->flag');
    expect(declOf(info)).toBe('extern void *gPtr;\n');
  });

  test('a union ALIAS is never named — the declaration carries only the first view at that offset', () => {
    // `struct { u32 word; u16 half; }` both at offset 78: the padded synthesis declares `word` and
    // drops `half`, so a halfword read at 78 may NOT be spelled `->half` — that name does not
    // exist in the declaration the candidate compiles against.
    const info = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 92,
        layout: [
          { name: 'word', offset: 78, size: 4, signed: true },
          { name: 'half', offset: 78, size: 2, signed: false },
        ],
      },
    };
    const src = run('f', derefAt('ldrh\tr0, [r1, #0x4E]'), mapOf([[0x03001234, { name: 'gPtr', ...info }]]));
    expect(src).not.toContain('->half');
    expect(declOf(info)).toContain('struct Save { u8 asmlift_pad_0[78]; s32 word;');
    expect(declOf(info)).not.toContain('half');
  });

  test('an UNNAMED or UNSIZED pointee declines the arrow AND the typed extern — as a pair', () => {
    // No tag ⇒ synthesis has nothing to declare the struct under; no size ⇒ the struct type is
    // incomplete. Either way the extern stays `void *`, so no member may be named.
    const layout = [{ name: 'flag', offset: 78, size: 1, signed: false }];
    for (const pointee of [
      { size: 92, layout },
      { structName: 'Save', layout },
    ]) {
      const info = { kind: 'data', shape: 'pointer', pointee };
      expect(run('f', BYTE_AT_78, mapOf([[0x03001234, { name: 'gPtr', ...info }]]))).not.toContain('->flag');
      expect(declOf(info)).toBe('extern void *gPtr;\n');
    }
  });

  test('a member `dims` DECLARES the rank — `u8 x[6][8]`, not the flat `u8 x[48]`', () => {
    // `length` is the PRODUCT of the extents, so it cannot say how many subscripts reach an
    // element. The declaration side has to spell the rank the map states, or an access spelled
    // `->grid[i][j]` names something the very declaration beside it does not have.
    const withDims = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 48,
        layout: [{ name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48, dims: [6, 8] }],
      },
    };
    expect(declOf(withDims)).toContain('struct Save { u8 grid[6][8]; };');

    // …and an ABSENT `dims` keeps the flat member, which is what every map written before the
    // provider read a member's rank says. No corpus row moves on this commit.
    const flat = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 48,
        layout: [{ name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48 }],
      },
    };
    expect(declOf(flat)).toContain('struct Save { u8 grid[48]; };');
  });

  test('an UNSPELLABLE or CONTRADICTORY member rank falls back — never a guessed extent', () => {
    // `dims: [2, null]` states a rank whose inner extent no declaration can spell; the flat member
    // is the honest fallback, exactly as `SymbolInfo.dims`' null answer is for a global.
    const ragged = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 48,
        layout: [{ name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48, dims: [null, null] }],
      },
    };
    expect(declOf(ragged)).toContain('struct Save { u8 grid[48]; };');

    // A rank whose product contradicts `length` is three facts that cannot all be trusted, so the
    // whole layout declines the way any other malformed member does — `void *`, not a guess.
    const contradictory = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 48,
        layout: [{ name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48, dims: [6, 9] }],
      },
    };
    expect(declOf(contradictory)).toBe('extern void *gPtr;\n');
    // …and a rank on a member that is not an array at all is malformed for the same reason.
    const notAnArray = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 4,
        layout: [{ name: 'n', offset: 0, size: 4, signed: true, dims: [2, 2] }],
      },
    };
    expect(declOf(notAnArray)).toBe('extern void *gPtr;\n');
  });

  test('a PARTLY-null rank is held to the same product test — no fractional extent is printed', () => {
    // The contradiction test above only ran when EVERY extent was numeric, so a rank stating only
    // its inner extents escaped it: `[null, 5]` says the elements come in rows of five, which a
    // `length` of 48 contradicts as plainly as `[6, 9]` does. Unchecked, the declaration recovered
    // the outer extent as `48 / 5` and printed `u8 grid[9.6][5];` — not C, and the ACCESS beside it
    // spelled `->grid[0][i]` against it. Malformed layouts decline whole, so both answers agree.
    const fractional = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 48,
        layout: [{ name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48, dims: [null, 5] }],
      },
    };
    expect(declOf(fractional)).toBe('extern void *gPtr;\n');

    // …and a partly-null rank whose inner extents DO divide the length is spellable: the outermost
    // is the quotient, which is arithmetic on the map's own two facts rather than a guessed bound.
    const recovered = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 48,
        layout: [{ name: 'grid', offset: 0, size: 48, elemSize: 1, elemSigned: false, length: 48, dims: [null, 8] }],
      },
    };
    expect(declOf(recovered)).toContain('struct Save { u8 grid[6][8]; };');
  });

  test('a rank with NO `length` DECLARES flat, so the access may not subscript it — as a pair', () => {
    // `dims` and `length` are INDEPENDENT map facts. A member whose OUTERMOST subrange is
    // unbounded — `u8 data[][8]`, legal C — is reported with a rank and no bound at all
    // (@gba-kit/debug-info's `DwarfMember.length`: "Absent when no dimension bounds it"). The
    // declaration side needs the bound and spells the flat byte array without it, so a rank read
    // straight off `dims` at the access site emitted `gPtr->grid[0][a0];` against
    // `struct Save { u8 grid[48]; };` — clang and gcc both refuse it, "subscripted value is not an
    // array, pointer, or vector". The access asks the DECLARATION for its rank now, so the pair
    // agrees whichever fact is missing.
    const noLength = ranked([6, 8]).map(({ length: _bound, ...rest }) => rest);
    const info = { kind: 'data', shape: 'pointer', pointee: { structName: 'Save', size: 48, layout: noLength } };
    expect(declOf(info)).toContain('struct Save { u8 grid[48]; };');
    const src = run('f', derefAt('ldrb\tr0, [r1]', INDEXED), mapOf([[0x03001234, { name: 'gPtr', ...info }]]));
    expect(src).not.toContain('->grid');
    expect(src).toContain('(u8 *)gPtr'); // the honest cast form, which that declaration DOES accept
  });

  test('a VOLATILE member is never named — the cast form it replaces carries no qualifier', () => {
    // `gPtr->vreg` is a volatile access; `((u8 *)gPtr)[78]` is a plain one. Same address, DIFFERENT
    // instruction sequence, so the member is not nameable and the arithmetic spelling stands.
    const info = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Io',
        size: 92,
        layout: [{ name: 'vreg', offset: 78, size: 1, signed: false, volatile: true }],
      },
    };
    const src = run('f', BYTE_AT_78, mapOf([[0x03001234, { name: 'gPtr', ...info }]]));
    expect(src).not.toContain('->vreg');
    expect(src).toContain('((u8 *)gPtr)[78]');
    expect(declOf(info)).toContain('volatile u8 vreg;'); // still DECLARED faithfully
  });

  test('a VOLATILE POINTEE declines every arrow spelling, and synthesis reproduces the qualifier', () => {
    const info = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Io',
        size: 92,
        volatile: true,
        layout: [{ name: 'flag', offset: 78, size: 1, signed: false }],
      },
    };
    expect(run('f', BYTE_AT_78, mapOf([[0x03001234, { name: 'gPtr', ...info }]]))).not.toContain('->flag');
    expect(declOf(info)).toContain('extern volatile struct Io *gPtr;');
  });

  test('a CONST pointee reads through the member name but never STORES through it', () => {
    // A store through a const-qualified pointee is a hard error where the cast form only cast the
    // qualifier away — so the load names the member and the store does not.
    const info = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Rom',
        size: 92,
        const: true,
        layout: [{ name: 'flag', offset: 78, size: 1, signed: false }],
      },
    };
    const map = mapOf([[0x03001234, { name: 'gPtr', ...info }]]);
    expect(run('f', BYTE_AT_78, map)).toContain('->flag');
    const store = `\tldr\tr1, .L1\n\tldr\tr1, [r1]\n\tmovs\tr0, #0x1\n\tstrb\tr0, [r1, #0x4E]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n`;
    expect(run('f', store, map)).not.toContain('->flag');
    expect(declOf(info)).toContain('extern const struct Rom *gPtr;');
  });

  test('a CONST MEMBER is never a store target either', () => {
    const info = {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 92,
        layout: [{ name: 'flag', offset: 78, size: 1, signed: false, const: true }],
      },
    };
    const store = `\tldr\tr1, .L1\n\tldr\tr1, [r1]\n\tmovs\tr0, #0x1\n\tstrb\tr0, [r1, #0x4E]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n`;
    expect(run('f', store, mapOf([[0x03001234, { name: 'gPtr', ...info }]]))).not.toContain('->flag');
  });

  test('an UNSCALED byte residual keeps the honest byte-arithmetic spelling', () => {
    // The member strides 2 bytes but the asm added an unscaled residual, so consecutive `i`
    // address OVERLAPPING halfwords — an address relationship no member spelling could express
    // even if the indexed form were allowed. What the map may never do is round it to something
    // expressible: the arithmetic that describes the real address stands.
    const layout = [{ name: 'words', offset: 0, size: 32, elemSize: 2, elemSigned: false, length: 16 }];
    const body = derefAt('ldrh\tr0, [r1]', INDEXED);
    const src = run('f', body, mapOf([[0x03001234, pointee(layout)]]));
    expect(src).not.toContain('->words');
    expect(src).toContain('(u16 *)((u8 *)gPtr + a0)');
  });

  test('TWO variable terms re-associate in VISIT ORDER — a rank-2 index is two of them', () => {
    // A rank-2 member's own index IS two terms (`->x[i][j]` computes `j + i*8`), so the base
    // recognizer re-associates them into one residual rather than refusing — in the `+` tree's
    // own left-to-right order and never sorted, because `j + (i * 8)` and `(i * 8) + j` are
    // different agbcc objects and the order is part of the answer.
    const body = derefAt('ldrb\tr0, [r1]', '\tadds\tr1, r1, r0\n\tadds\tr1, r1, r2\n');
    const layout = [{ name: 'slots', offset: 0, size: 16, elemSize: 1, elemSigned: false, length: 16, dims: [16] }];
    expect(run('f', body, mapOf([[0x03001234, pointee(layout)]]))).toContain('gPtr->slots[a0 + a2]');
    // …and a member the map states no rank for still declines, on the rank gate rather than on
    // the base decomposition: the consumer decides a residual it cannot explain, not the
    // recognizer on its behalf.
    const noRank = [{ name: 'slots', offset: 0, size: 16, elemSize: 1, elemSigned: false, length: 16 }];
    expect(run('f', body, mapOf([[0x03001234, pointee(noRank)]]))).not.toContain('->slots');
  });

  test('a MALFORMED layout is declined, never a crash (SymbolMap is public API)', () => {
    // the webapp accepts a caller-supplied map, so a layout that is not a list of members — or a
    // list holding a non-member — must degrade to the unshaped spelling rather than throw.
    // The MULTI-entry cases matter on their own: sorting a layout by offset only invokes the
    // comparator when there are two of them, so a one-element probe cannot reach a `.offset` read
    // on a malformed entry — which is exactly where the crash would be.
    for (const layout of [
      42,
      'nope',
      null,
      [null],
      [{ name: 'x' }],
      [{ name: 1, offset: 0, size: 1 }],
      [null, null],
      [{ name: 'a', offset: 0, size: 1 }, null],
      [null, { name: 'a', offset: 0, size: 1 }],
      [{}, {}],
    ]) {
      const info = { kind: 'data', shape: 'pointer', pointee: { structName: 'Save', size: 92, layout } };
      expect(() => run('f', BYTE_AT_78, mapOf([[0x03001234, { name: 'gPtr', ...info }]]))).not.toThrow();
      expect(() => declOf(info)).not.toThrow();
      expect(declOf(info)).toBe('extern void *gPtr;\n');
    }
    // …and the same for a STRUCT global's own layout
    const bad = { name: 'gS', kind: 'data', shape: 'struct', structName: 'S', size: 4, layout: 42 };
    expect(() => run('f', LOADW, mapOf([[0x03001234, bad]]))).not.toThrow();
  });
});

describe('ranking prefers the named spelling when bytes are equal', () => {
  // The map spelling and its `/raw-globals` sibling often compile identically. Which one the
  // user is shown must not depend on enumeration order surviving a stable sort, so rankBy
  // breaks a score tie on enumeration order and enumerateCandidates puts the named one first.
  test('an exact tie is won by the candidate that names the global', () => {
    const body = '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';
    const symbols = mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]);
    const cands = enumerateCandidates('f', asmOf('f', body), ARMV4T_AGBCC, { symbols });
    expect(cands.map((c) => c.variations)).toEqual([['unsigned'], ['unsigned', 'raw-globals']]);
    const best = rankBy(cands, 'f', () => ({ score: 7 })).winner; // every candidate scores the same
    expect(joinVariations(best.variations)).toBe('unsigned');
    expect(best.source).toContain('return gCounter;');
  });

  test('a strictly better raw spelling still wins — the tie-break never overrides bytes', () => {
    const body = '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n';
    const symbols = mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]);
    const cands = enumerateCandidates('f', asmOf('f', body), ARMV4T_AGBCC, { symbols });
    const best = rankBy(cands, 'f', (_s, _sym, c) => ({
      score: hasVariation(c.variations, 'raw-globals') ? 1 : 2,
    })).winner;
    expect(joinVariations(best.variations)).toBe('unsigned/raw-globals');
  });
});

describe('the numeric-pool naming VETO (a name the source did not spell)', () => {
  // agbcc emits a pool word symbolically exactly when the source named a linker symbol. So a
  // numeric word sitting beside a symbolic one in the SAME function is numeric by the source's
  // choice, and adopting a map name for it spells something the source never wrote.
  const MIXED =
    '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tldr\tr1, .L1+4\n\tldr\tr1, [r1]\n\tadd\tr0, r0, r1\n' +
    '\tbx\tlr\n.L1:\n\t.word\t0x03001234\n\t.word\tgNamed\n';

  test('a numeric word is NOT named when the same pool names a symbol', () => {
    const symbols = mapOf([[0x03001234, { name: 'gVetoed', kind: 'data' }]]);
    const src = run('f', MIXED, symbols);
    expect(src).not.toContain('gVetoed'); // the veto fired
    expect(src).toContain('50336308'); // the raw literal the target actually says
    expect(src).toContain('gNamed'); // the SYMBOLIC word still names its global
  });

  test('the veto also refuses INTERIOR attribution into a sized symbol', () => {
    const symbols = mapOf([[0x03001230, { name: 'gStruct', kind: 'data', size: 32 }]]);
    expect(run('f', MIXED, symbols)).not.toContain('gStruct');
  });

  test('an all-numeric pool still promotes — no witness that this asm kept its symbols', () => {
    // A linked-ROM disassembly resolves every relocation to a number; reading "numeric" as
    // "the source did not name it" there would disable the map for the users who need it most.
    const src = run('f', LOADW, mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]));
    expect(src).toContain('return gCounter;');
  });

  test('a label defined in this same asm never witnesses — it is not an external symbol', () => {
    // The jump-table pointer word `.word .L2` and a pret-style local pool label survive
    // disassembly whether or not relocations did, so neither proves symbols were kept.
    const body =
      '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tbx\tlr\n.L1:\n\t.word\t0x03001234\n\t.word\t_08012358\n' +
      '_08012358:\n\t.word\t0x00000000\n';
    expect(run('f', body, mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]))).toContain('gCounter');
  });
});

describe('asIfUndecompiled — the map a user actually has', () => {
  test("strips the row's own DEFINITION-derived facts but keeps its symtab name", () => {
    const map: SymbolMap = new Map([
      [0x08001000, [{ name: 'TargetFn', kind: 'code', declared: true } as never]],
      [0x03001234, [{ name: 'gGlobal', kind: 'data', declared: true, shape: 'scalar', size: 2 } as never]],
    ]);
    const filtered = asIfUndecompiled(map, 'TargetFn');
    const own = filtered.get(0x08001000)![0];
    expect(own.name).toBe('TargetFn'); // an INCLUDE_ASM function still has a .symtab entry
    expect(own.declared).toBeUndefined(); // …but no DWARF DIE describes it
    expect(filtered.get(0x03001234)![0]).toEqual(map.get(0x03001234)![0]); // globals untouched
  });

  test('callees keep everything — those facts transfer', () => {
    const map: SymbolMap = new Map([[0x08002000, [{ name: 'Callee', kind: 'code', declared: true } as never]]]);
    expect(asIfUndecompiled(map, 'TargetFn').get(0x08002000)![0].declared).toBe(true);
  });

  test('a map with nothing to strip is returned unchanged (identity)', () => {
    const map = mapOf([[0x03001234, { name: 'gCounter', kind: 'data' }]]);
    expect(asIfUndecompiled(map, 'TargetFn')).toBe(map);
  });

  test('aliases keep their order — [0] stays the canonical pick', () => {
    const map: SymbolMap = new Map([
      [
        0x08001000,
        [
          { name: 'TargetFn', kind: 'code', declared: true },
          { name: 'TargetFnAlias', kind: 'code' },
        ] as never,
      ],
    ]);
    expect(
      asIfUndecompiled(map, 'TargetFn')
        .get(0x08001000)!
        .map((i) => i.name),
    ).toEqual(['TargetFn', 'TargetFnAlias']);
  });
});

describe('symbolsByName under a name collision', () => {
  const at = (addr: number, info: object): [number, SymbolInfo[]] => [addr, [info as SymbolInfo]];

  test('identical entries at many addresses collapse silently — no conflict', () => {
    // `InitSprite` sits at 16 sa3 addresses as 16 identical name-only entries.
    const map: SymbolMap = new Map([
      at(0x08001000, { name: 'InitSprite', kind: 'code' }),
      at(0x08002000, { name: 'InitSprite', kind: 'code' }),
    ]);
    expect(symbolsByName(map).get('InitSprite')).toEqual({ name: 'InitSprite', kind: 'code' });
  });

  test('DISAGREEING entries degrade to name-only — one address’s shape is never applied to another’s', () => {
    const map: SymbolMap = new Map([
      at(0x03001000, { name: 'sMenu', kind: 'data', shape: 'struct', structName: 'A', size: 8 }),
      at(0x03002000, { name: 'sMenu', kind: 'data', shape: 'struct', structName: 'B', size: 64 }),
    ]);
    expect(symbolsByName(map).get('sMenu')).toEqual({ name: 'sMenu', kind: 'data' });
  });

  test('the name SURVIVES the conflict — declaration synthesis still has something to declare', () => {
    const map: SymbolMap = new Map([
      at(0x03001000, { name: 'g', kind: 'data', shape: 'scalar', size: 2 }),
      at(0x03002000, { name: 'g', kind: 'data', shape: 'scalar', size: 4 }),
    ]);
    expect(symbolsByName(map).has('g')).toBe(true);
  });

  test('a conflict on one name leaves every other name untouched', () => {
    const map: SymbolMap = new Map([
      at(0x03001000, { name: 'g', kind: 'data', shape: 'scalar', size: 2 }),
      at(0x03002000, { name: 'g', kind: 'data', shape: 'scalar', size: 4 }),
      at(0x03003000, { name: 'gOther', kind: 'data', shape: 'scalar', size: 1 }),
    ]);
    expect(symbolsByName(map).get('gOther')).toMatchObject({ shape: 'scalar', size: 1 });
  });
});

describe('the numeric-pool veto exempts MACRO names — the veto is about relocation', () => {
  const MIXED =
    '\tldr\tr0, .L1\n\tldr\tr0, [r0]\n\tldr\tr1, .L1+4\n\tldr\tr1, [r1]\n\tadd\tr0, r0, r1\n' +
    '\tbx\tlr\n.L1:\n\t.word\t0x03001234\n\t.word\tgNamed\n';

  test('a MACRO name survives the veto — it expands to the same numeric word', () => {
    // An `extern` makes agbcc emit a RELOCATED pool word, contradicting the numeric one the
    // target shows; the macro expands to that literal, so it is compatible by construction.
    const symbols = mapOf([
      [
        0x03001234,
        {
          name: 'gMacroNamed',
          kind: 'data',
          shape: 'scalar',
          size: 4,
          signed: false,
          macroBody: '(*(u32 *)0x03001234)',
        },
      ],
    ]);
    expect(run('f', MIXED, symbols)).toContain('gMacroNamed');
  });

  test('an EXTERN name at the same address is still vetoed', () => {
    const symbols = mapOf([[0x03001234, { name: 'gExtern', kind: 'data', shape: 'scalar', size: 4, signed: false }]]);
    expect(run('f', MIXED, symbols)).not.toContain('gExtern');
  });
});

describe('shift-direction fidelity — `shr_u` must not recompile as `asr`', () => {
  // C spells the logical and the arithmetic right shift the SAME (`>>`) and chooses from the left
  // operand's type. engine.ts's zext fold fixes the byte/half case by folding the whole shift PAIR
  // to a cast, which it can only do for widths C can name; every other extract width — every
  // bitfield read — reached the backend as a raw `x << k >> k` over a signed-promoted operand.
  // That is `asr` where the target has `lsr`, and a different VALUE: a 2-bit field holding 2
  // evaluates to -1.
  const extract = (lo: number) =>
    // ldrb r0,[r1]; lsl r0,#lo; lsr r0,#lo  — the agbcc bitfield read
    `\tldr\tr1, .L1\n\tldrb\tr0, [r1]\n\tlsl\tr0, r0, #${lo}\n\tlsr\tr0, r0, #${lo}\n\tbx\tlr\n.L1:\n\t.word\t0x03005220\n`;

  test('a BITFIELD-width extract spells its operand unsigned', () => {
    const src = run('f', extract(30));
    expect(src).toMatch(/\(u32\)/);
    expect(src).toContain('>> 30');
    // the failure this pins: a bare `<< 30 >> 30` over an int-promoted u8 is the arithmetic shift
    expect(src).not.toMatch(/\)\s*<< 30 >> 30/);
  });

  test('a BYTE-width extract still folds to the cast — the fold owns that width, not this rule', () => {
    // width 8 (shift 24) is engine.ts's zext8: it must keep producing `(u8)x`, not grow a `(u32)`
    const src = run('f', extract(24));
    expect(src).toContain('(u8)');
    expect(src).not.toContain('>> 24');
  });

  test('an ARITHMETIC shift over a signed operand gains NO cast — the rule is not a blanket wrap', () => {
    // `asr r0,r0,#4` on a word-loaded (s32-rendered) value: `>>` is already the shift the asm did
    const src = run('f', '\tldr\tr1, .L1\n\tldr\tr0, [r1]\n\tasr\tr0, r0, #0x4\n\tbx\tlr\n.L1:\n\t.word\t0x03005220\n');
    expect(src).toContain('>> 4');
    expect(src).not.toContain('(s32)');
    expect(src).not.toContain('(u32)');
  });

  test('a narrow operand is NOT treated as unsigned just because it was loaded unsigned', () => {
    // `*(u8 *)p >> 4` — C promotes the u8 to `int`, so the bare `>>` is the ARITHMETIC shift and
    // the asm's `lsr` needs the operand spelled unsigned. Promotion is the whole reason this
    // cannot be read off the load width.
    const src = run(
      'f',
      '\tldr\tr1, .L1\n\tldrb\tr0, [r1]\n\tlsr\tr0, r0, #0x4\n\tbx\tlr\n.L1:\n\t.word\t0x03005220\n',
    );
    expect(src).toContain('(u32)');
    expect(src).toContain('>> 4');
  });
});

describe('a global the declarations qualify no read of or through (`declaredPlainThroughout`)', () => {
  const context = globalsFromContext(
    'typedef unsigned short u16; struct T { u16 n; }; extern struct T *gT; extern volatile struct T *gV; extern u16 gN;',
    'c',
  );
  const pointer = (pointee: object): SymbolInfo => ({ kind: 'data', shape: 'pointer', pointee }) as SymbolInfo;

  test('needs the context to declare it, with no volatile byte in it or in what it points at', () => {
    expect(declaredPlainThroughout('gT', undefined, context)).toBe(true);
    expect(declaredPlainThroughout('gN', undefined, context)).toBe(true);
    expect(declaredPlainThroughout('gV', undefined, context)).toBe(false);
    expect(declaredPlainThroughout('gOther', undefined, context)).toBe(false);
    // the map alone is not enough
    expect(declaredPlainThroughout('gT', { kind: 'data', declared: true } as SymbolInfo, undefined)).toBe(false);
  });

  test('a map that qualifies the object, its pointee or a member of either answers no', () => {
    const member = (volatile: boolean) => [{ name: 'n', offset: 0, size: 2, volatile }];
    expect(declaredPlainThroughout('gT', pointer({ structName: 'T', size: 2, layout: member(false) }), context)).toBe(
      true,
    );
    expect(declaredPlainThroughout('gT', pointer({ structName: 'T', size: 2, layout: member(true) }), context)).toBe(
      false,
    );
    expect(declaredPlainThroughout('gT', pointer({ structName: 'T', size: 2, volatile: true }), context)).toBe(false);
    expect(declaredPlainThroughout('gN', { kind: 'data', volatile: true } as SymbolInfo, context)).toBe(false);
  });

  test('a layout the map states and this cannot read answers no, and never throws', () => {
    for (const layout of [42, 'nope', null, [null], [{ name: 'x' }]]) {
      expect(declaredPlainThroughout('gT', pointer({ structName: 'T', size: 2, layout }), context)).toBe(false);
      expect(declaredPlainThroughout('gT', { kind: 'data', layout } as unknown as SymbolInfo, context)).toBe(false);
    }
  });
});
