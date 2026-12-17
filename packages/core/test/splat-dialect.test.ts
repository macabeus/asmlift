// Splat-dialect MIPS reader (frontend/splat.ts): the pmret/decomp.me `.s` flavour normalises into
// the same DisasmInstr[] the objdump path yields. These pin the dialect-specific behaviour —
// `glabel`/`endlabel` slicing, `/* rom vram bytes */` prefixes, `$`-register stripping, `.L`-label
// branch targets, constant-expression immediates, and `%hi`/`%lo` global recovery (the pair folds
// to a `gaddr`) — plus the loud declines (unpaired `%lo`, PIC relocs, in-code data, tail calls).
import { describe, expect, test } from 'vitest';

import { FrontendUnsupportedError } from '../src/frontend/errors';
import { classifyAsmText } from '../src/frontend/format';
import { isSplatMips, parseSplatMips, splatReadOnlyFloats } from '../src/frontend/splat';
import { decompile } from '../src/pipeline';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO } from '../src/target';

// A branch, a delay slot, a `.L` label target, and a fall-through join — the whole dialect at once.
const SPLAT_CLAMP = `nonmatching func_8000113C_1D3C, 0x24

glabel func_8000113C_1D3C
    /* 1D3C 8000113C 18800005 */  blez       $a0, .L80001154_1D54
    /* 1D40 80001140 00041200 */   sll       $v0, $a0, 8
    /* 1D44 80001144 344200FF */  ori        $v0, $v0, 0xFF
    /* 1D48 80001148 00021400 */  sll        $v0, $v0, 16
    /* 1D4C 8000114C 08000456 */  j          .L80001158_1D58
    /* 1D50 80001150 00021403 */   sra       $v0, $v0, 16
  .L80001154_1D54:
    /* 1D54 80001154 00001021 */  addu       $v0, $zero, $zero
  .L80001158_1D58:
    /* 1D58 80001158 03E00008 */  jr         $ra
    /* 1D5C 8000115C 00000000 */   nop
endlabel func_8000113C_1D3C
`;

// `lui;ori` of a constant-expression hi/lo split — the assembler's way of materialising 0x660104.
const SPLAT_CONST = `glabel func_80000EFC_1AFC
    /* 1AFC 80000EFC 3C020066 */  lui        $v0, (0x660104 >> 16)
    /* 1B00 80000F00 03E00008 */  jr         $ra
    /* 1B04 80000F04 34420104 */   ori       $v0, $v0, (0x660104 & 0xFFFF)
endlabel func_80000EFC_1AFC
`;

// Two functions in one listing — the slicer must select exactly the requested one.
const SPLAT_TWO = `glabel add1
    /* 100 80000100 03E00008 */  jr         $ra
    /* 104 80000104 24820001 */   addiu     $v0, $a0, 1
endlabel add1
glabel add2
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 24820002 */   addiu     $v0, $a0, 2
endlabel add2
`;

// A scalar global read via the `%hi`/`%lo` pair — recovers to the bare global name `D_800A2884`.
const SPLAT_GLOBAL = `glabel getGlobal
    /* 200 80000200 3C02800A */  lui        $v0, %hi(D_800A2884)
    /* 204 80000204 03E00008 */  jr         $ra
    /* 208 80000208 8C422884 */   lw        $v0, %lo(D_800A2884)($v0)
endlabel getGlobal
`;

// A `%hi`/`%lo` this reader cannot resolve to a symbol. `%lo(NUM)(reg)` matches the memory-operand
// shape, whose displacement is evaluated as arithmetic, so the address would silently become an
// index into the base register; the half must refuse instead.
const SPLAT_NUMERIC_HILO = `glabel f
    /* 200 80000200 3C02800A */  lui        $v0, %hi(0x800A1234)
    /* 204 80000204 03E00008 */  jr         $ra
    /* 208 80000208 8C422884 */   lw        $v0, %lo(0x800A1234)($v0)
endlabel f
`;

test('splat: a %hi/%lo half with no symbol refuses instead of lifting a null base', () => {
  expect(() => decompile('f', SPLAT_NUMERIC_HILO, MIPS_IDO)).toThrow(
    /relocation operand '%hi\(0x800A1234\)'.*only against a symbol/s,
  );
});

// `020` is 16 to the assembler and 20 to `parseInt(t, 10)`, and the difference reaches the emitted
// C as a different ELEMENT: the `%lo` addend lifted as `((s32 *)&gTab)[5]` where the assembler's
// addend gives `[4]`, and `%lo(gTab + 010)` as the index `2.5`. A wrong address compiles and
// scores, so every reader that turns a digit string into a value here refuses the radix it does
// not model — and there are three of them, which is why this is a table rather than one case. The
// assembler's own readings, measured with `mips-linux-gnu-as` 2.45: `.word 020` is 0x10, `.word
// 010` is 8, `lw $v0, 020($a0)` encodes the displacement 16 and `addiu $v0,$a0,020` the immediate
// 16. Each row's control is the same operand written without the leading zero.
describe('splat: a leading-zero magnitude is a radix this reader does not model', () => {
  const mk = (mid: string) => `glabel f
    /* 200 80000200 3C02800A */  ${mid}
    /* 204 80000204 03E00008 */  jr         $ra
    /* 208 80000208 00000000 */   nop
endlabel f
`;
  test.each([
    // the relocation addend — the pattern that feeds `evalConst`. Its halves travel in a pair, so
    // this row carries both: a lone `%hi` declines on the missing `%lo` whatever its radix.
    [
      'lui        $v0, %hi(gTab + 020)\n    /* 204 80000204 8C422884 */  lw         $v0, %lo(gTab + 020)($v0)',
      'lui        $v0, %hi(gTab + 16)\n    /* 204 80000204 8C422884 */  lw         $v0, %lo(gTab + 16)($v0)',
    ],
    // the memory displacement — `evalConst` again, one caller over
    ['lw         $v0, 020($a0)', 'lw         $v0, 16($a0)'],
    // a bare constant expression, where the zero is buried in an operand that parses
    ['lw         $v0, (0x8+010)($a0)', 'lw         $v0, (0x8+8)($a0)'],
    // and the operand that passes through UNREAD, whose reader is `addiu`'s re-sign
    ['addiu      $v0, $a0, 020', 'addiu      $v0, $a0, 16'],
  ])('%s refuses, and %s still reads', (bad, control) => {
    expect(() => decompile('f', mk(bad), MIPS_IDO)).toThrow(
      /has a leading-zero magnitude \('0\d+'\), which is octal to the assembler/,
    );
    expect(() => decompile('f', mk(control), MIPS_IDO)).not.toThrow();
  });

  // A lone `0` is not an octal marker and `0($sp)` is the commonest displacement there is, so the
  // rule must not reach it. `0x0` and `0x08` are the radix this reader DOES model, spelt with a
  // zero where the eye expects the trap.
  test.each(['lw         $v0, 0($a0)', 'lw         $v0, 0x08($a0)', 'addiu      $v0, $a0, 0'])(
    '%s is not a leading-zero magnitude',
    (good) => {
      expect(() => decompile('f', mk(good), MIPS_IDO)).not.toThrow();
    },
  );
});

test('splat: a non-numeric immediate refuses rather than becoming the literal 0', () => {
  // An assembler-macro name in an immediate slot reaches the frontend as operand text, where bare
  // `parseImm` answers NaN and `constVal` would render that as 0 — the relocation fold's own
  // failure one level down.
  const asm = `glabel f
    /* 200 80000200 24820001 */  addiu      $v0, $a0, MY_CONST
    /* 204 80000204 03E00008 */  jr         $ra
    /* 208 80000208 00000000 */   nop
endlabel f
`;
  expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/non-numeric immediate 'MY_CONST' where a number belongs/);
});

test('splat: detection is positive on glabel / instruction-comment prefixes, negative on objdump', () => {
  expect(isSplatMips(SPLAT_CLAMP)).toBe(true);
  expect(isSplatMips('00000000 <add1>:\n   0:\tjr\tra\n   4:\taddiu\tv0,a0,1\n')).toBe(false);
});

test('splat: a full function decompiles — branch, delay slot, .L target, join', () => {
  expect(decompile('func_8000113C_1D3C', SPLAT_CLAMP, MIPS_IDO).source).toBe(
    's32 func_8000113C_1D3C(s32 a0) {\n' +
      '    s32 v0;\n' +
      '    if (a0 > 0) {\n' +
      // `(s16)` and not the raw `<< 16 >> 16` because IDO lowers a signed narrowing cast to
      // exactly that pair, so the cast idiom folds here (pattern/engine.ts). BYTE-NEUTRAL, compiled
      // both ways at this row's flags: the two spellings of this whole function are one object,
      // `blez / move / sll 8 / ori / sll 0x10 / jr / sra 0x10 / jr / move`.
      '        v0 = (s16)(a0 << 8 | 255);\n' +
      '    } else {\n' +
      '        v0 = 0;\n' +
      '    }\n' +
      '    return v0;\n' +
      '}\n',
  );
});

test('splat: a lui/ori constant-expression pair folds to the 32-bit literal', () => {
  expect(decompile('func_80000EFC_1AFC', SPLAT_CONST, MIPS_IDO).source).toBe(
    's32 func_80000EFC_1AFC(void) {\n    return 6684932;\n}\n', // 0x660104
  );
});

test('splat: the requested name selects ITS function; an absent symbol declines loud', () => {
  expect(decompile('add1', SPLAT_TWO, MIPS_IDO).source).toBe('s32 add1(s32 a0) {\n    return a0 + 1;\n}\n');
  expect(decompile('add2', SPLAT_TWO, MIPS_IDO).source).toBe('s32 add2(s32 a0) {\n    return a0 + 2;\n}\n');
  expect(() => parseSplatMips(SPLAT_TWO, 'ghost')).toThrow(/functions present: add1, add2/);
});

test('splat: a lui %hi + lw %lo pair recovers a scalar global read (bare name, no NaN)', () => {
  // the whole point of preserving %hi/%lo: they fold to a `gaddr`, not a NaN immediate
  expect(decompile('getGlobal', SPLAT_GLOBAL, MIPS_IDO).source).toBe(
    's32 getGlobal(void) {\n    return D_800A2884;\n}\n',
  );
});

test('splat: a read-modify-write through one global recovers to `g = g + 1`', () => {
  const rmw = `glabel bump
    /* 100 80000100 3C02800A */  lui        $v0, %hi(gCounter)
    /* 104 80000104 8C430000 */  lw         $v1, %lo(gCounter)($v0)
    /* 108 80000108 24630001 */  addiu      $v1, $v1, 1
    /* 10C 8000010C 03E00008 */  jr         $ra
    /* 110 80000110 AC430000 */   sw        $v1, %lo(gCounter)($v0)
endlabel bump
`;
  expect(decompile('bump', rmw, MIPS_IDO).source).toContain('gCounter = gCounter + 1;');
});

test('splat: a %hi/%lo pair with an addend recovers an aggregate access through the symbol', () => {
  // `%hi(SYM + 0x8)` / `%lo(SYM + 0x8)` → the global accessed at byte offset 8 → the `&`-address form
  const agg = `glabel getField
    /* 100 80000100 3C02800A */  lui        $v0, %hi(gStruct + 0x8)
    /* 104 80000104 03E00008 */  jr         $ra
    /* 108 80000108 8C420008 */   lw        $v0, %lo(gStruct + 0x8)($v0)
endlabel getField
`;
  expect(decompile('getField', agg, MIPS_IDO).source).toContain('&gStruct');
});

test('splat: an escaping interior global pointer (&SYM + N as a value) intifies, never element-scales', () => {
  // `addiu a1, rHi, %lo(SYM + 0x18)` makes `&SYM + 24 bytes`; returning it as a VALUE must not
  // emit `&SYM + 24` (C element-scales by sizeof(SYM), unknowable here). The additive lowering
  // spells the honest integer math on the address instead — `(u32)&SYM + 24`, byte-exact under
  // any project declaration. (An addend that stays a load/store BASE folds byte-correctly via
  // memAccess; this pins the escaping VALUE form, which used to decline the whole function.)
  const interior = `glabel f
    /* 100 80000100 3C05800A */  lui        $a1, %hi(GwPlayer + 0x18)
    /* 104 80000104 24A50018 */  addiu      $a1, $a1, %lo(GwPlayer + 0x18)
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 00A01021 */   addu      $v0, $a1, $zero
endlabel f
`;
  const src = decompile('f', interior, MIPS_IDO).source;
  expect(src).toContain('(u32)&GwPlayer + 24');
  expect(src).not.toMatch(/[^)]&GwPlayer \+/); // the bare, element-scaling form must be gone
});

test('splat: an FP global load (lwc1 %lo) declines loud, never a silently dropped access', () => {
  const fp = `glabel getF
    /* 100 80000100 3C02800A */  lui        $v0, %hi(gFloat)
    /* 104 80000104 C4400000 */  lwc1       $f0, %lo(gFloat)($v0)
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 00000000 */   nop
endlabel getF
`;
  // The load is decoded (frontend/mips.ts `emitFpMemory`), and a Splat name no symbol table
  // places may be a compiler's float literal, so it still declines, naming the symbol it read.
  expect(() => decompile('getF', fp, MIPS_IDO)).toThrow(
    /'lwc1' at 0x80000104 loads a float from 'gFloat', which no symbol table places in a section/,
  );
});

// A FLOAT LITERAL A SPLAT TREE MIGRATED INTO ITS ONE READER'S FILE (frontend/splat.ts
// `splatReadOnlyFloats`, read by frontend/mips.ts `rodataLiteral`): af's IDO float pool entry in
// `.late_rodata`, and mp3's and sbk2's gcc/KMC double in `.rodata`, each `dlabel`…`enddlabel` with
// the ROM bytes in its prefix. The function reads it as the literal; a size, an offset, or a line
// whose value the bytes do not spell keeps a refusal.
describe('splat: a read-only float entry of the input file is the literal its bytes spell', () => {
  const file = (rodata: string, load: string, op = 'mul.s      $fv0, $fa0, $ft0') => `.section .late_rodata
.section .rodata
${rodata}

.section .text

glabel lit
    /* 100 80000100 3C018001 */  lui        $at, %hi(${load})
    /* 104 80000104 C4240000 */  lwc1       $ft0, %lo(${load})($at)
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 46000000 */   ${op}
endlabel lit
`;
  const lateFloat = `.section .late_rodata
dlabel RO_FLT_80010000
    /* 7EF1C4 80010000 3E4CCCCD */ .float 0.200000003
enddlabel RO_FLT_80010000`;
  const proto = (returns: 'float' | 'double', params: string[]) => ({
    prototypes: { lit: { returns, params } },
  });

  test('an IDO .late_rodata single and a gcc .rodata double lift as literals', () => {
    for (const target of [MIPS_IDO, MIPS_GCC]) {
      expect(decompile('lit', file(lateFloat, 'RO_FLT_80010000'), target, proto('float', ['float'])).source).toBe(
        'float lit(float a0) {\n    return a0 * 0.2f;\n}\n',
      );
    }
    const dbl = `dlabel D_80010008
    /* A8EC0 80010008 40D0000000000000 */ .double 16384
enddlabel D_80010008`;
    const src = file(dbl, 'D_80010008', 'mul.d      $fv0, $fa0, $ft0').replace('lwc1       $ft0', 'ldc1       $ft0');
    expect(decompile('lit', src, MIPS_GCC, proto('double', ['double'])).source).toBe(
      'double lit(double a0) {\n    return a0 * 16384.0;\n}\n',
    );
  });

  test('an entry read other than whole, or one whose value the bytes do not spell refuses', () => {
    const dblEntry = `dlabel D_80010008
    /* A8EC0 80010008 40D0000000000000 */ .double 16384
enddlabel D_80010008`;
    expect(() => decompile('lit', file(dblEntry, 'D_80010008'), MIPS_IDO, proto('float', ['float']))).toThrow(
      /'lwc1' at 0x80000104 loads the read-only entry 'D_80010008' of this file, which is 8 bytes, and the access reads 4/,
    );
    expect(() => decompile('lit', file(dblEntry, 'D_80010008 + 4'), MIPS_IDO, proto('float', ['float']))).toThrow(
      /which is read at byte 4, not whole/,
    );
    for (const bad of [
      lateFloat.replace('.float 0.200000003', '.float 0.5'),
      lateFloat.replace('.float 0.200000003', '.word 0x3E4CCCCD'),
      lateFloat.replace('.section .late_rodata', '.section .data'),
      lateFloat.replace('enddlabel RO_FLT_80010000', ''),
      `${lateFloat}\ndlabel RO_FLT_80010000\n    /* 0 80010004 3F000000 */ .float 0.5\nenddlabel RO_FLT_80010000`,
    ]) {
      expect(() => decompile('lit', file(bad, 'RO_FLT_80010000'), MIPS_IDO, proto('float', ['float']))).toThrow(
        /loads a float from 'RO_FLT_80010000', which no symbol table places in a section/,
      );
    }
  });

  test('the side table lists each whole entry by name, its bytes big-endian and its lines', () => {
    const data = splatReadOnlyFloats(
      `${lateFloat}\n.section .rodata\ndlabel D_1\n    /* 0 0 3FF0000000000000 */ .double 1\n` +
        '    /* 8 8 40000000 */ .float 2\nenddlabel D_1\n',
    );
    expect([...data].map(([n, e]) => [n, e.section, [...e.bytes], e.lines])).toEqual([
      ['RO_FLT_80010000', '.late_rodata', [0x3e, 0x4c, 0xcc, 0xcd], [4]],
      ['D_1', '.rodata', [0x3f, 0xf0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0], [8, 4]],
    ]);
  });

  // SPIMDISASM FOLDS ALIGNMENT PADDING INTO THE LABEL BEFORE IT: af's `RO_FLT_80916E58_jp` is
  // `.float 0.009999999776` then `.float 0` (IDO's `.late_rodata` padded to 8), and Mario Party 3's
  // `D_800A89F0_A95F0` a `.double` then `.double 0` (16). Where nothing in the function reads past the
  // access, the zero lines after it are padding, and the entry's first lines are the literal.
  test('an entry the access reads up to zero padding nothing reads is the literal of its first lines', () => {
    const padded = lateFloat.replace(
      '.float 0.200000003',
      '.float 0.200000003\n    /* 7EF1C8 80010004 00000000 */ .float 0',
    );
    expect(decompile('lit', file(padded, 'RO_FLT_80010000'), MIPS_IDO, proto('float', ['float'])).source).toBe(
      'float lit(float a0) {\n    return a0 * 0.2f;\n}\n',
    );
    const dbl = `dlabel D_80010008
    /* A8EC0 80010008 40D0000000000000 */ .double 16384
    /* A8EC8 80010010 0000000000000000 */ .double 0
enddlabel D_80010008`;
    const src = file(dbl, 'D_80010008', 'mul.d      $fv0, $fa0, $ft0').replace('lwc1       $ft0', 'ldc1       $ft0');
    expect(decompile('lit', src, MIPS_GCC, proto('double', ['double'])).source).toBe(
      'double lit(double a0) {\n    return a0 * 16384.0;\n}\n',
    );
    // a nonzero line past the access, an access ending inside a line, and a load past the access
    // keep the refusal
    const refusal =
      /loads the read-only entry 'RO_FLT_80010000' of this file, which is 8 bytes, and the access reads 4/;
    const nonzero = lateFloat.replace(
      '.float 0.200000003',
      '.float 0.200000003\n    /* 0 80010004 3F000000 */ .float 0.5',
    );
    expect(() => decompile('lit', file(nonzero, 'RO_FLT_80010000'), MIPS_IDO, proto('float', ['float']))).toThrow(
      refusal,
    );
    const half = `dlabel RO_FLT_80010000
    /* A8EC0 80010008 40D0000000000000 */ .double 16384
enddlabel RO_FLT_80010000`;
    expect(() => decompile('lit', file(half, 'RO_FLT_80010000'), MIPS_IDO, proto('float', ['float']))).toThrow(refusal);
    const readsPast = file(padded, 'RO_FLT_80010000')
      .replace('/* 10C 8000010C 46000000 */ ', '/* 110 80000110 46000000 */ ')
      .replace(
        '    /* 108 80000108 03E00008 */  jr         $ra',
        '    /* 108 80000108 C4260004 */  lwc1       $ft1, %lo(RO_FLT_80010000 + 4)($at)\n' +
          '    /* 10C 8000010C 03E00008 */  jr         $ra',
      );
    expect(() => decompile('lit', readsPast, MIPS_IDO, proto('float', ['float']))).toThrow(refusal);
  });

  // AN ENTRY WHOSE ADDRESS THE FUNCTION FORMS IS AN OBJECT: a store through that address, or a callee
  // handed it, may change the bytes before the load, so every use of the name but its `%hi` must be a
  // load (the Splat side of the object's `readOnlyEntryEscapes`). Hand-built: no af, mp3 or sbk2
  // function forms the address of a float entry it loads.
  test('an entry whose address the function forms, stored through or passed to a callee, refuses', () => {
    const formed = (body: string) => `${lateFloat}

.section .text

glabel lit
    /* 100 80000100 3C028001 */  lui        $v0, %hi(RO_FLT_80010000)
${body}
    /* 10C 8000010C 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 110 80000110 C4200000 */  lwc1       $fv0, %lo(RO_FLT_80010000)($at)
    /* 114 80000114 03E00008 */  jr         $ra
    /* 118 80000118 00000000 */   nop
endlabel lit
`;
    const stored = formed(
      '    /* 104 80000104 24420000 */  addiu      $v0, $v0, %lo(RO_FLT_80010000)\n' +
        '    /* 108 80000108 E44C0000 */  swc1       $fa0, 0x0($v0)',
    );
    const passed = `${lateFloat}

.section .text

glabel lit
    /* 0F8 800000F8 27BDFFE8 */  addiu      $sp, $sp, -0x18
    /* 0FC 800000FC AFBF0010 */  sw         $ra, 0x10($sp)
    /* 100 80000100 3C028001 */  lui        $v0, %hi(RO_FLT_80010000)
    /* 104 80000104 0C000000 */  jal        func_80000000
    /* 108 80000108 24440000 */   addiu     $a0, $v0, %lo(RO_FLT_80010000)
    /* 10C 8000010C 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 110 80000110 C4200000 */  lwc1       $fv0, %lo(RO_FLT_80010000)($at)
    /* 114 80000114 8FBF0010 */  lw         $ra, 0x10($sp)
    /* 118 80000118 03E00008 */  jr         $ra
    /* 11C 8000011C 27BD0018 */   addiu     $sp, $sp, 0x18
endlabel lit
`;
    const withCallee = {
      prototypes: {
        lit: { returns: 'float', params: ['float'] },
        func_80000000: { returns: 'void', params: ['void *'] },
      },
    };
    for (const src of [stored, passed]) {
      expect(() => decompile('lit', src, MIPS_GCC, withCallee)).toThrow(
        /loads the read-only entry 'RO_FLT_80010000' of this file, which may be reached through the address the 'addiu' at 0x8000010[48] forms, so it is an object and not a literal/,
      );
    }
  });

  // A NEIGHBOUR'S ADDRESS REACHES THE ENTRY AT AN OFFSET, AND THE TEXT MAY HOLD OTHER USES: an
  // address formed from the entry before it (`addiu v0,%lo(RO_FLT_8000FFFC)`; `swc1 $fa0,4(v0)`),
  // another function of the same text that writes the entry, or a `.data` word pointing at it, each
  // makes the entry an object. The object path refuses all three by its section-wide relocation
  // scan (`readOnlyEntryEscapes`); here `splatEntryEscapes` and frontend/splat.ts
  // `readOnlyUsesOutside`. Hand-built: compiled C writes no read-only data.
  test('an entry that the address of a neighbour, another function, or a data word may reach refuses', () => {
    const proto = { prototypes: { lit: { returns: 'float', params: ['float'] } } };
    const neighbour = `.section .late_rodata
dlabel RO_FLT_8000FFFC
    /* 7EF1C0 8000FFFC 3F800000 */ .float 1
enddlabel RO_FLT_8000FFFC
${lateFloat}

.section .text

glabel lit
    /* 100 80000100 3C028001 */  lui        $v0, %hi(RO_FLT_8000FFFC)
    /* 104 80000104 2442FFFC */  addiu      $v0, $v0, %lo(RO_FLT_8000FFFC)
    /* 108 80000108 E44C0004 */  swc1       $fa0, 0x4($v0)
    /* 10C 8000010C 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 110 80000110 03E00008 */  jr         $ra
    /* 114 80000114 C4200000 */   lwc1      $fv0, %lo(RO_FLT_80010000)($at)
endlabel lit
`;
    const writer = `${lateFloat}

.section .text

glabel g
    /* 0F0 800000F0 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 0F4 800000F4 03E00008 */  jr         $ra
    /* 0F8 800000F8 E42C0000 */   swc1      $fa0, %lo(RO_FLT_80010000)($at)
endlabel g

glabel lit
    /* 100 80000100 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 104 80000104 C4240000 */  lwc1       $ft0, %lo(RO_FLT_80010000)($at)
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 46000000 */   mul.s      $fv0, $fa0, $ft0
endlabel lit
`;
    const pointer = `${file(lateFloat, 'RO_FLT_80010000')}
.section .data
dlabel D_80020000
    /* 1000 80020000 80010000 */ .word RO_FLT_80010000
enddlabel D_80020000
`;
    for (const target of [MIPS_IDO, MIPS_GCC]) {
      expect(() => decompile('lit', neighbour, target, proto)).toThrow(
        /loads the read-only entry 'RO_FLT_80010000' of this file, which may be reached through the address the 'addiu' at 0x80000104 forms by the neighbouring entry 'RO_FLT_8000FFFC', so it is an object and not a literal/,
      );
      expect(() => decompile('lit', writer, target, proto)).toThrow(
        /loads the read-only entry 'RO_FLT_80010000' of this file, which may be reached through 'swc1 +\$fa0, %lo\(RO_FLT_80010000\)\(\$at\)', which names the read-only entry 'RO_FLT_80010000' of this file other than by a load/,
      );
      expect(() => decompile('lit', pointer, target, proto)).toThrow(
        /which may be reached through '\.word RO_FLT_80010000', which names the read-only entry 'RO_FLT_80010000' of this file other than by a load/,
      );
    }
    // a neighbour defined by a plain label, or by a `dlabel` gas places in `.late_rodata` again
    // through `.pushsection`/`.popsection`, is a neighbour all the same
    const below = (definition: string) => `${lateFloat}
${definition}
    /* 7EF1C8 80010004 3F800000 */ .float 1

.section .text

glabel lit
    /* F0 800000F0 3C058001 */  lui        $a1, %hi(RO_FLT_80010004)
    /* F4 800000F4 24A50004 */  addiu      $a1, $a1, %lo(RO_FLT_80010004)
    /* F8 800000F8 E4ACFFFC */  swc1       $fa0, -0x4($a1)
    /* FC 800000FC 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 100 80000100 C4240000 */  lwc1       $ft0, %lo(RO_FLT_80010000)($at)
    /* 104 80000104 03E00008 */  jr         $ra
    /* 108 80000108 46000000 */   mul.s      $fv0, $fa0, $ft0
endlabel lit
`;
    for (const target of [MIPS_IDO, MIPS_GCC]) {
      expect(() => decompile('lit', below('RO_FLT_80010004:'), target, proto)).toThrow(
        /may be reached through the address the 'addiu' at 0x800000f4 forms by the neighbouring entry 'RO_FLT_80010004', so it is an object and not a literal/,
      );
    }
    const placed = (definition: string) =>
      below(definition).replaceAll('.section .text\n', '.section .text\n.set noreorder\n');
    // a neighbour placed where this reader cannot see, behind an include whose text is not in hand
    // or in a section no table places: its data may be an instruction too, and the file is unread
    for (const definition of [
      '.section .data\n.include "ro.inc"\nRO_FLT_80010004:',
      '.section .rodata.cst4\nRO_FLT_80010004:',
    ]) {
      expect(() => decompile('lit', placed(definition), MIPS_IDO, proto)).toThrow(
        /the file holds '\.float 1' outside a data section, which may be an instruction this reader does not see/,
      );
    }
    // a section other than `.text` flagged executable holds code whatever its name, data its name
    // places included: Splat flags only `.text`
    for (const section of ['.data, "awx"', '.late_rodata, "ax"']) {
      expect(() => decompile('lit', placed(`.section ${section}\nRO_FLT_80010004:`), MIPS_IDO, proto)).toThrow(
        `the file holds '.section ${section}'`,
      );
    }
    // text spimdisasm never writes, which may place a symbol or switch a section unseen (a
    // conditional, a user macro or its call, a repeat, a section stack, a symbol set to a value),
    // makes every entry of the file an object
    for (const [definition, holds] of [
      ['.if 0\n.section .data\n.endif\nRO_FLT_80010004:', "holds '.if 0'"],
      ['.macro ro\n.section .late_rodata\n.endm\n.section .text\nro\nRO_FLT_80010004:', "holds '.macro ro'"],
      ['.macro alabel label\n\\label:\nRO_FLT_80010004:\n.endm\nalabel RO_X', "holds '.macro alabel label'"],
      ['.irp x,RO_FLT_80010004\n\\x:\n.endr', "holds '.irp x,RO_FLT_80010004'"],
      ['.pushsection .data\n.popsection\ndlabel RO_FLT_80010004', "holds '.pushsection .data'"],
      ['.section .data\n.previous\ndlabel RO_FLT_80010004', "holds '.previous'"],
      ['.set RO_FLT_80010004, 0x80010004', "holds '.set RO_FLT_80010004, 0x80010004'"],
      ['.struct 0x80010004\nRO_FLT_80010004:', "holds '.struct 0x80010004'"],
    ] as const) {
      expect(() => decompile('lit', placed(definition), MIPS_IDO, proto)).toThrow(
        `may be placed or reached by text this reader does not follow: the file ${holds}`,
      );
    }
    // an address no symbol names, built near the entry: `lui $a1, 0x8001; swc1 $fa0, 0($a1)`,
    // however gas spells the number, or one gas spells past this reader
    for (const [operand, why] of [
      ['0x8001', /'lui +\$a1, 0x8001' builds, which names no symbol, so it is an object and not a literal/],
      ['(0x80010000 >> 16)', /'lui +\$a1, \(0x80010000 >> 16\)' builds/],
      ['+0x8001', /'lui +\$a1, \+0x8001' builds/],
    ] as const) {
      const raw = below('RO_FLT_80010004:')
        .replace('%hi(RO_FLT_80010004)', operand)
        .replace('addiu      $a1, $a1, %lo(RO_FLT_80010004)', 'nop')
        .replace('-0x4($a1)', '0x0($a1)');
      expect(() => decompile('lit', raw, MIPS_IDO, proto)).toThrow(why);
    }
    // …in another function of the text too, where a spelling this one would refuse is read: an
    // octal number, and an expression this reader does not evaluate refuses every entry
    const elsewhere = (operand: string, insn = `lui        $a1, ${operand}`) => `${lateFloat}

.section .text
.set noreorder

glabel w
    /* F0 800000F0 3C058001 */  ${insn}
    /* F4 800000F4 03E00008 */  jr         $ra
    /* F8 800000F8 E4AC0000 */   swc1      $fa0, 0x0($a1)
endlabel w

glabel lit
    /* 100 80000100 3C018001 */  lui        $at, %hi(RO_FLT_80010000)
    /* 104 80000104 C4240000 */  lwc1       $ft0, %lo(RO_FLT_80010000)($at)
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 46000000 */   mul.s      $fv0, $fa0, $ft0
endlabel lit
`;
    expect(() => decompile('lit', elsewhere('0100001'), MIPS_IDO, proto)).toThrow(/'lui +\$a1, 0100001' builds/);
    expect(() => decompile('lit', elsewhere('0x8001 * 1'), MIPS_IDO, proto)).toThrow(/'lui +\$a1, 0x8001 \* 1' builds/);
    for (const [insn, why] of [
      ['lui        $a1, %hi(0x80010000)', /'lui +\$a1, %hi\(0x80010000\)' builds/],
      ['lui        $a1, 0b1000000000000001', /'lui +\$a1, 0b1000000000000001' builds/],
      ['la         $a1, 0x80010000($zero)', /'la +\$a1, 0x80010000\(\$zero\)' builds/],
      ['.word 0x3C058001', /holds '\.word 0x3C058001' outside a data section/],
    ] as const) {
      expect(() => decompile('lit', elsewhere('', insn), MIPS_IDO, proto)).toThrow(why);
    }
    expect(decompile('lit', elsewhere('0x3f80'), MIPS_IDO, proto).source).toBe(
      'float lit(float a0) {\n    return a0 * 0.2f;\n}\n',
    );
    // a definition is one however it is prefixed, and `nonmatching NAME` defines `NAME.NON_MATCHING`
    expect(() => decompile('lit', placed('    /* 7EF1C8 80010004 0 */ RO_FLT_80010004:'), MIPS_IDO, proto)).toThrow(
      /by the neighbouring entry 'RO_FLT_80010004'/,
    );
    expect(() =>
      decompile(
        'lit',
        placed('nonmatching RO_X').replaceAll('(RO_FLT_80010004)', '(RO_X.NON_MATCHING)'),
        MIPS_IDO,
        proto,
      ),
    ).toThrow(/by the neighbouring entry 'RO_X\.NON_MATCHING'/);
    // a Splat macro's visibility argument is spelled as a directive by its body: only a visibility
    expect(() => decompile('lit', placed('jlabel 0, rdata\ndlabel RO_FLT_80010004'), MIPS_IDO, proto)).toThrow(
      "the file holds 'jlabel 0, rdata'",
    );
    // an included symbol set to a number is an address this reader cannot place
    expect(() =>
      decompile('lit', `.include "macro.inc"\n${placed('RO_FLT_80010004:')}`, MIPS_IDO, {
        ...proto,
        asmIncludes: new Map([['macro.inc', '.set RO_ADDR, 2147549188\n']]),
      }),
    ).toThrow("the file includes '.set RO_ADDR, 2147549188'");
    // a load or store macro spelling an address past 16 bits is gas's `lui at` and the access
    for (const insn of ['swc1       $fa0, 0x80010000', 'sw         $a0, 0x80010000($zero)']) {
      expect(() => decompile('lit', elsewhere('', insn), MIPS_IDO, proto)).toThrow(/0x80010000.* builds/);
    }
    // a data word holding the entry's address as a number, or bytes the text does not hold
    const data = (directive: string) =>
      `${elsewhere('0x3f80')}\n.section .data\ndlabel D_80020000\n    /* 1000 80020000 80010000 */ ${directive}\nenddlabel D_80020000\n`;
    expect(() => decompile('lit', data('.word 0x80010000'), MIPS_IDO, proto)).toThrow(
      /an address the '\.data' data spells as a number, which names no symbol/,
    );
    expect(() => decompile('lit', data('.incbin "ptr.bin"'), MIPS_IDO, proto)).toThrow(
      `the file holds '.incbin "ptr.bin"', whose bytes this reader does not spell`,
    );
    // however the data spells the number, an aligned word near the entry is its address; an
    // expression or `.fill` this reader does not spell makes the file unread
    for (const directive of [
      '.half 0x8001, 0',
      '.byte 0x80, 1, 0, 0',
      '.float -9.183549615799121e-41',
      '.space 1, 0x80\n.space 1, 1\n.space 2',
      '.short 0x8001\n.short 0',
    ]) {
      expect(() => decompile('lit', data(directive), MIPS_IDO, proto)).toThrow(/data spells as a number/);
    }
    for (const directive of ['.word 0x80010000 + 0', '.word 0x8001 << 16', '.fill 1, 4, 0x80010000']) {
      expect(() => decompile('lit', data(directive), MIPS_IDO, proto)).toThrow(
        /whose bytes this reader does not spell/,
      );
    }
    // gas aligns `.half`, `.word` and their kin to their width, so the word after a byte is aligned
    expect(() => decompile('lit', data('.byte 7\n.word 0x80010000'), MIPS_IDO, proto)).toThrow(
      /data spells as a number/,
    );
    // `.align 0` stops gas aligning until the next section, so the half below sits at offset 1 and
    // the word at 0 is the entry's address; an alignment with a fill or a bound pads or not past
    // what this reads, and one past 2^9 past what a number holds: each makes the file unread, as
    // Splat writes none
    for (const directive of [
      '.align 0\n.byte 0x80\n.half 0x0100\n.byte 0',
      '.byte 0x80\n.balign 2,,0\n.half 0x0100',
      '.space 0\n.p2align 1024\n.word 0x80010000',
    ]) {
      expect(() => decompile('lit', data(directive), MIPS_IDO, proto)).toThrow(
        /the file holds '\.(?:align 0|balign 2,,0|p2align 1024)'/,
      );
    }
    // two operators outside parentheses, a number past 2^53 and data past the bound are not spelled
    for (const directive of [
      '.word 0x80010000 & 0xFFFFFFFF0 >> 4',
      `.word ${'9'.repeat(400)} & 0xFF`,
      Array<string>(400).fill('.space 0x10000, 1').join('\n'),
      Array<string>(400).fill('.space 0x10000').join('\n'),
    ]) {
      expect(() => decompile('lit', data(directive), MIPS_IDO, proto)).toThrow(
        /whose bytes this reader does not spell|more than this reader spells/,
      );
    }
    // a long string is read whole
    expect(decompile('lit', data(`.ascii "${'a'.repeat(300_000)}"`), MIPS_IDO, proto).source).toBe(
      'float lit(float a0) {\n    return a0 * 0.2f;\n}\n',
    );
    // a word that is no address near the entry, `1.0f`'s bits beside it included, leaves the literal
    expect(decompile('lit', data('.float 1\n.word 0x3E4CCCCD'), MIPS_IDO, proto).source).toBe(
      'float lit(float a0) {\n    return a0 * 0.2f;\n}\n',
    );
    // an instruction operand spelled as an expression this reader does not evaluate
    for (const insn of ['swc1       $fa0, 0x8001 << 16', 'swc1       $fa0, 0x40008000+0x40008000']) {
      expect(() => decompile('lit', elsewhere('', insn), MIPS_IDO, proto)).toThrow(/builds, which names no symbol/);
    }
    // a call into data runs bytes no line here decodes
    expect(() =>
      decompile(
        'lit',
        `${elsewhere('', 'jal        D_80020000')}\n.section .data\ndlabel D_80020000\n    /* 1000 80020000 3C058001 */ .word 0x3C058001\nenddlabel D_80020000\n`,
        MIPS_IDO,
        proto,
      ),
    ).toThrow(/runs in a data section, which this reader does not decode/);
    // Splat's whole-file header `.section .text, "ax"` is code, and its labels are no neighbours
    expect(
      decompile('lit', elsewhere('0x3f80').replaceAll('.section .text\n', '.section .text, "ax"\n'), MIPS_IDO, proto)
        .source,
    ).toBe('float lit(float a0) {\n    return a0 * 0.2f;\n}\n');
    // a prefixed `name :` is a label, not an instruction
    expect(() => decompile('lit', placed('    /* 7EF1C8 80010004 0 */ ron :'), MIPS_IDO, proto)).toThrow(
      /the file holds 'ron :'/,
    );
    // the include guard is an absolute symbol (`*ABS* 1`): an address built from it names no entry
    const guard = '.ifndef _MACRO_INC_GUARD\n.set _MACRO_INC_GUARD, 1\n.endif\n';
    expect(() =>
      decompile('lit', `.include "macro.inc"\n${elsewhere('%hi(_MACRO_INC_GUARD + 0x8000FFFF)')}`, MIPS_IDO, {
        ...proto,
        asmIncludes: new Map([['macro.inc', guard]]),
      }),
    ).toThrow(/names the include guard, an absolute symbol/);
    // an included alias is a register's, never a symbol's
    expect(() =>
      decompile('lit', `.include "macro.inc"\n${placed('$RO_N:')}`, MIPS_IDO, {
        ...proto,
        asmIncludes: new Map([['macro.inc', '.set ALIAS, $RO_N\n']]),
      }),
    ).toThrow("the file includes '.set ALIAS, $RO_N'");
    // a Splat-named macro whose header is not Splat's (a visibility default its body spells as a
    // directive) is a user macro
    expect(() =>
      decompile('lit', `.include "macro.inc"\n${placed('jlabel 0\ndlabel RO_FLT_80010004')}`, MIPS_IDO, {
        ...proto,
        asmIncludes: new Map([
          ['macro.inc', '.macro jlabel label, visibility=rdata\n    .\\visibility \\label\n    \\label:\n.endm\n'],
        ]),
      }),
    ).toThrow("the file includes '.macro jlabel label, visibility=rdata'");
    // an included file other than Splat's own macros may define anything
    expect(() =>
      decompile('lit', `.include "ro2.inc"\n${placed('RO_FLT_80010004:')}`, MIPS_IDO, {
        ...proto,
        asmIncludes: new Map([['ro2.inc', '.macro ro\n.section .late_rodata\n.endm\n']]),
      }),
    ).toThrow("the file includes '.macro ro'");
    // Splat's own label macros, included, are read as the definitions they are, and the literal lifts
    const macros =
      '.ifndef _MACRO_INC_GUARD\n.set _MACRO_INC_GUARD, 1\n' +
      '.macro glabel label\n    .global \\label\n    \\label:\n.endm\n.macro endlabel label\n.endm\n' +
      '.macro dlabel label\n    .global \\label\n    \\label:\n.endm\n.macro enddlabel label\n.endm\n.endif\n';
    expect(
      decompile(
        'lit',
        `.include "macro.inc"\n${file(lateFloat, 'RO_FLT_80010000').replace('glabel lit', '.set noreorder\nglabel lit')}`,
        MIPS_IDO,
        {
          ...proto,
          asmIncludes: new Map([['macro.inc', macros]]),
        },
      ).source,
    ).toBe('float lit(float a0) {\n    return a0 * 0.2f;\n}\n');
    // another function that reads the entry makes it no file's one-reader literal
    const reader = writer.replace('swc1      $fa0, %lo(RO_FLT_80010000)', 'lwc1      $fv0, %lo(RO_FLT_80010000)');
    expect(() => decompile('lit', reader, MIPS_IDO, proto)).toThrow(
      /'RO_FLT_80010000' of this file, which is named outside the function by 'lui +\$at, %hi\(RO_FLT_80010000\)'/,
    );
    // another function's load of its own read-only entry, beside this one's, leaves the literal
    const other = `.section .late_rodata
dlabel RO_FLT_8000FFFC
    /* 7EF1C0 8000FFFC 3F800000 */ .float 1
enddlabel RO_FLT_8000FFFC
${writer.replace('swc1      $fa0, %lo(RO_FLT_80010000)', 'lwc1      $fv0, %lo(RO_FLT_8000FFFC)').replace('lui        $at, %hi(RO_FLT_80010000)\n    /* 0F4', 'lui        $at, %hi(RO_FLT_8000FFFC)\n    /* 0F4')}`;
    expect(other).toContain('lwc1      $fv0, %lo(RO_FLT_8000FFFC)');
    expect(decompile('lit', other, MIPS_IDO, proto).source).toBe('float lit(float a0) {\n    return a0 * 0.2f;\n}\n');
  });
});

test('splat: an unpaired %lo (no matching %hi in scope) declines loud, never a fabricated base', () => {
  const unpaired = `glabel f
    /* 100 80000100 8C820000 */  lw         $v0, %lo(gX)($a0)
    /* 104 80000104 03E00008 */  jr         $ra
    /* 108 80000108 00000000 */   nop
endlabel f
`;
  expect(() => decompile('f', unpaired, MIPS_IDO)).toThrow(/a0 holds no high half here/);
});

test('splat: a GOT/PIC relocation operand still declines loud (small-data access not modelled)', () => {
  const got = `glabel f
    /* 100 80000100 8F820000 */  lw         $v0, %got(gX)($gp)
    /* 104 80000104 03E00008 */  jr         $ra
    /* 108 80000108 00000000 */   nop
endlabel f
`;
  expect(() => decompile('f', got, MIPS_IDO)).toThrow(FrontendUnsupportedError);
  expect(() => decompile('f', got, MIPS_IDO)).toThrow(/PIC data access/);
});

test('splat: a data directive in the code stream declines (no silent deletion)', () => {
  const withData = `glabel f
    /* 100 80000100 24020001 */  addiu      $v0, $zero, 1
    /* 104 80000104 00000000 */  .word      0xDEADBEEF
    /* 108 80000108 03E00008 */  jr         $ra
    /* 10C 8000010C 00000000 */   nop
endlabel f
`;
  expect(() => parseSplatMips(withData, 'f')).toThrow(/data directive '\.word'/);
});

test('splat: a tail-call jump to a non-local target declines loud, never a TypeError crash', () => {
  const tail = `glabel f
    /* 100 80000100 08000456 */  j          func_other
    /* 104 80000104 00000000 */   nop
endlabel f
`;
  // `j func_other` leaves no resolvable local label — must decline, not crash in succ()
  expect(() => decompile('f', tail, MIPS_IDO)).toThrow(FrontendUnsupportedError);
  expect(() => decompile('f', tail, MIPS_IDO)).toThrow(/tail call \/ cross-function branch not modelled/);
});

test('splat: addiu sign-extends a masked low-half ≥ 0x8000 (matches objdump semantics)', () => {
  // `lui 0x8001; addiu -0x5433` materialises 0x8000ABCD; Splat spells the low half as an unsigned
  // mask `(0x8000ABCD & 0xFFFF)` = 0xABCD, which addiu sign-extends to -0x5433. The two spellings
  // (Splat masked vs objdump signed) must fold to the SAME constant.
  const masked = `glabel f
    /* 100 80000100 3C028001 */  lui        $v0, (0x8001ABCD >> 16)
    /* 104 80000104 03E00008 */  jr         $ra
    /* 108 80000108 2442ABCD */   addiu     $v0, $v0, (0x8001ABCD & 0xFFFF)
endlabel f
`;
  const signed = `glabel f
    /* 100 80000100 3C028001 */  lui        $v0, 0x8001
    /* 104 80000104 03E00008 */  jr         $ra
    /* 108 80000108 2442ABCD */   addiu     $v0, $v0, -0x5433
endlabel f
`;
  const a = decompile('f', masked, MIPS_IDO).source;
  const b = decompile('f', signed, MIPS_IDO).source;
  expect(a).toBe(b); // 0x8001ABCD - 0x5433 low-half correction → same 32-bit literal
});

test('splat: classifyAsmText names the format so a mis-fed Splat file declines on other frontends', () => {
  expect(classifyAsmText(SPLAT_CLAMP)).toBe('splat');
  // objdump / gnu-as inputs are unaffected by the new signal
  expect(classifyAsmText('00000000 <add1>:\n   0:\tjr\tra\n   4:\taddiu\tv0,a0,1\n')).toBe('objdump');
  // a Splat file handed to the ARM/agbcc (gnu-as) target declines at the format boundary
  expect(() => decompile('func_8000113C_1D3C', SPLAT_CLAMP, ARMV4T_AGBCC)).toThrow(/looks like Splat/);
});

// gas for MIPS reads `;` as a statement separator and `#` as a comment (mips-linux-gnu-as
// -march=vr4300 + objdump: each line below assembles `addiu v0,a0,1; addiu v0,v0,4; jr ra; nop`,
// a function returning a0 + 5). Read by its first token, the line hid the second `addiu` and
// lifted `return a0 + 1;`. Every statement is now read on its own, and the unaddressed one declines.
describe('every statement of a Splat line is read, as gas for MIPS reads it', () => {
  const fn = (middle: string) =>
    'glabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1' +
    middle +
    '\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 00000000 */   nop\nendlabel f\n';
  test.each(['\n    .set K, 1; addiu $v0, $v0, 4', '; addiu $v0, $v0, 4'])(
    'a statement after `;` (`%s`) declines',
    (middle) => {
      expect(() => decompile('f', fn(middle), MIPS_IDO)).toThrow(
        /unrecognised line in the Splat disassembly: 'addiu \$v0, \$v0, 4'/,
      );
    },
  );
  test('a `;` inside a `#` comment or a `/* … */` comment separates nothing', () => {
    expect(decompile('f', fn(' # x; addiu $v0, $v0, 4'), MIPS_IDO).source).toContain('return a0 + 1;');
    expect(decompile('f', fn(' /* x; y */'), MIPS_IDO).source).toContain('return a0 + 1;');
  });
  test('a comment left open at the end of a line declines', () => {
    expect(() => decompile('f', fn(' /* x\n */'), MIPS_IDO)).toThrow(
      /leaves a comment, string or character constant open/,
    );
  });
});

// mips-linux-gnu-as -march=vr4300: `.if 0` around an addressed instruction, or a `.macro` body
// nothing invokes, assembles no instruction there (`addiu v0,a0,1; nop; jr ra; nop`, a0 + 1).
// Read as written, the `addiu $v0, $v0, 4` lifted (a0 + 1 + 4).
describe('a directive that decides which Splat lines are assembled declines', () => {
  const body =
    '    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    OPEN\n' +
    '    /* 104 80000104 24420004 */  addiu $v0, $v0, 4\n    CLOSE\n' +
    '    /* 104 80000104 00000000 */  nop\n    /* 108 80000108 03E00008 */  jr         $ra\n' +
    '    /* 10C 8000010C 00000000 */   nop\n';
  test.each([
    ['.if 0', '.endif'],
    ['.macro m', '.endm'],
  ])('`%s` … `%s` inside the function declines', (open, close) => {
    const asm = `glabel f\n${body.replace('OPEN', open).replace('CLOSE', close)}endlabel f\n`;
    expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/inside the function changes which lines are assembled/);
  });
  test('a `glabel` inside `.if 0` declines', () => {
    const asm =
      '.if 0\nglabel f\n    /* 108 80000108 03E00008 */  jr         $ra\n    /* 10C 8000010C 24820001 */   addiu      $v0, $a0, 1\nendlabel f\n.endif\n';
    expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/sits inside a conditional, macro or repeated body/);
  });
});

// mips-linux-gnu-as: an addressed instruction under `.section .rodata` is not in the function's
// code (`addiu v0,a0,1; nop; jr ra; nop`). Skipped as transparent, the switch let it lift (a0 + 1 + 4).
test('a Splat instruction in another section than `.text` declines', () => {
  const asm =
    'glabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    .section .rodata\n' +
    '    /* 104 80000104 24420004 */  addiu $v0, $v0, 4\n    .text\n    /* 104 80000104 00000000 */  nop\n' +
    '    /* 108 80000108 03E00008 */  jr         $ra\n    /* 10C 8000010C 00000000 */   nop\nendlabel f\n';
  expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/is assembled into another section than the function's `\.text`/);
});

// mips-linux-gnu-as: `.sbss`, `.struct 0` and `.offset 0` each move the addressed `addiu` out of
// `.text` (gas: `addiu v0,a0,1; nop; jr ra; nop`). Any directive the reader does not know to keep
// the section counts as another section.
test.each(['.sbss', '.struct 0', '.offset 0'])('a Splat instruction after `%s` declines', (dir) => {
  const asm =
    `glabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    ${dir}\n` +
    '    /* 104 80000104 24420004 */  addiu $v0, $v0, 4\n    .text\n    /* 104 80000104 00000000 */  nop\n' +
    '    /* 108 80000108 03E00008 */  jr         $ra\n    /* 10C 8000010C 00000000 */   nop\nendlabel f\n';
  expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/is assembled into another section than the function's `\.text`/);
});

// mips-linux-gnu-as: each of these changes the instruction stream between the addressed lines.
// `.set ., .+4` (or `.equ`) puts a nop in `jr`'s delay slot, `.balign 16` puts two nops there, and
// `.set reorder` lets gas insert its own delay-slot nop: each machine returns a0 + 1, where the
// lines as written read a0 + 1 + 4.
describe('fill or reordering gas adds between Splat instructions declines', () => {
  const fn = (between: string, before = '') =>
    `glabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n${before}` +
    `    /* 104 80000104 03E00008 */  jr         $ra\n${between}` +
    '    /* 108 80000108 24420004 */  addiu $v0, $v0, 4\nendlabel f\n';
  test.each(['.set ., .+4', '.equ ., .+4', '.set ".", .+4', '.balign 16', '.align 3'])(
    '`%s` in the function declines',
    (dir) => {
      expect(() => decompile('f', fn(`    ${dir}\n`), MIPS_IDO)).toThrow(/can emit fill between instructions/);
    },
  );
  test('an instruction under `.set reorder` declines', () => {
    expect(() => decompile('f', fn('', '    .set reorder\n'), MIPS_IDO)).toThrow(/assembled under `\.set reorder`/);
  });
  // `.set pop` back to a saved `.set reorder` lets gas move `addiu v0,a0,1` into the slot (a0 + 1)
  test.each([
    ['.set reorder\n.set push\n.set noreorder\n.set pop\n', ''],
    ['', '    .set push\n'],
  ])('`.set push` / `.set pop` declines (%#)', (before, inside) => {
    expect(() => decompile('f', `${before}${fn('', inside)}`, MIPS_IDO)).toThrow(/saves or restores assembler options/);
  });
  test('`.set reorder` before the function carries into it', () => {
    expect(() => decompile('f', `.set reorder\n${fn('')}`, MIPS_IDO)).toThrow(/assembled under `\.set reorder`/);
    expect(decompile('f', `.set reorder\n.set noreorder\n${fn('')}`, MIPS_IDO).source).toContain('a0 + 1 + 4');
  });
});

// gas's reorder mode is read as an allowlist (`reorderEffect`): it is known only from a literal
// top-level `.set (no)reorder`, and a statement off the list of those that provably leave it alone
// (a macro call, an `.include`, a labelled or unknown directive, a `.set` spelt through `\x` or
// `\()`, anything inside a body) makes it unknown until the next literal one; an instruction under
// an unknown mode declines. Every row is one of 37 probes assembled with mips-linux-gnu-as 2.42
// -march=vr4300 behind glabel/endlabel macros and a leading `.text`, `-I` holding r.inc
// (`.set reorder`), m.inc (`.macro m` / `.set reorder` / `.endm`) and n.inc (`.set noreorder`).
// The function is `addiu v0,a0,1; jr ra; addiu v0,v0,4`: a0 + 1 + 4 as written, a0 + 1 wherever
// gas fills the slot itself. The rows that lift are the ones gas assembles as written (a19 an empty
// macro, a24 an empty `.if`, b09 `.set noreorder` after the `.include`, b04g a function before the
// `.include`). Every other row declines: in a15-a17, a22, a23, b05, b06 and b08 main lifted
// a0 + 1 + 4 where gas gives a0 + 1, and a08, a11 and b10 (which gas assembles as written) decline
// because the reader cannot tell. A file that never sets the mode is read as noreorder text, as
// Splat's per-function files are assembled inside INCLUDE_ASM's own `.set noreorder`.
describe('the reorder mode is known only from a literal top-level `.set`', () => {
  test.each([
    [
      'a01',
      '.if 0\n.set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a02',
      '.if 1\n.if 0\n.set noreorder\n.endif\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a03',
      '.ifdef FOO\n.set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a04',
      '.ifc a,b\n.set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a05',
      '.ifeqs "a","b"\n.set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a06',
      '.if 1\n.else\n.set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a07',
      '.macro m\n.set noreorder\n.ENDM\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a08',
      '.macro m\n.set noreorder\n.endm\nm\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a09',
      '.set noreorder\n.macro m\n.set reorder\n.endm\n.text\nm\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a10',
      '.rept 0\n.set noreorder\n.endr\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a11',
      '.irpc x,\n.set noreorder\n.endr\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a12',
      'x: .if 0\n.set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a13',
      '.if 0; .set noreorder; .endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a14',
      '.IF 0\n.SET noreorder\n.ENDIF\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a15',
      '.set noreorder\n.irp x,reorder\n.set \\x\n.endr\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a16',
      '.set noreorder\n.macro m x\n.set \\x\n.endm\n.text\nm reorder\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a17',
      '.set noreorder\nx: .set reorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a18',
      '.set noreorder\n.if 1\n.set reorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a19',
      '.set noreorder\n.macro m\n.endm\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      'a0 + 1 + 4',
    ],
    [
      'a20',
      '.if 0\n.set noreorder\n.endif; .text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a21',
      '.set noreorder\n.irp x,a\n.set reorder\n.endr\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a22',
      '.if 0\nx: .set noreorder\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a23',
      '.set noreorder\n.macro m\n.set re\\()order\n.endm\n.text\nm\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'a24',
      '.set noreorder\n.equ R, 1\n.if R\n.endif\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      'a0 + 1 + 4',
    ],
    [
      'b01',
      '.set noreorder\n.include "r.inc"\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b02',
      '.set noreorder\n.text\n.include "r.inc"\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b03',
      '.set noreorder\n.include r.inc\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b04',
      '.set noreorder\nglabel g\n    /* 0F0 800000F0 03E00008 */  jr         $ra\n    /* 0F4 800000F4 24820002 */   addiu $v0, $a0, 2\nendlabel g\n.include "r.inc"\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b04g',
      '.set noreorder\nglabel g\n    /* 0F0 800000F0 03E00008 */  jr         $ra\n    /* 0F4 800000F4 24820002 */   addiu $v0, $a0, 2\nendlabel g\n.include "r.inc"\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      'a0 + 2',
    ],
    [
      'b05',
      '.include "m.inc"\n.set noreorder\n.text\nm\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b06',
      '.set noreorder\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n.include "r.inc"\n.text\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b07',
      '.set noreorder\n.INCLUDE "r.inc"\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b08',
      '.set noreorder\nx: .include "r.inc"\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'b09',
      '.include "r.inc"\n.set noreorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      'a0 + 1 + 4',
    ],
    [
      'b10',
      '.set noreorder\n.include "n.inc"\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'c01',
      '.set noreorder\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\nx: .set reorder\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
    [
      'c02',
      '.set noreorder\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n.include "r.inc"\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      null,
    ],
  ] as [string, string, string | null][])('%s', (probe, src, lifts) => {
    const sym = probe === 'b04g' ? 'g' : 'f';
    if (lifts === null) {
      expect(() => decompile(sym, src, MIPS_IDO)).toThrow(FrontendUnsupportedError);
    } else {
      expect(decompile(sym, src, MIPS_IDO).source).toContain(`return ${lifts};`);
    }
  });
  const fn =
    'glabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n' +
    '    /* 104 80000104 03E00008 */  jr         $ra\n' +
    '    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n';
  test('a mode made unknown names the statement that made it so', () => {
    expect(() => decompile('f', `.set noreorder\nx: .set reorder\n.text\n${fn}`, MIPS_IDO)).toThrow(
      /'x: \.set reorder' may set the reorder mode/,
    );
  });
  test('a file that never sets the mode, and the whole-file Splat header, read as written', () => {
    expect(decompile('f', fn, MIPS_IDO).source).toContain('a0 + 1 + 4');
    const header =
      '.include "macro.inc"\n\n/* assembler directives */\n.set noat      /* allow manual use of $at */\n' +
      '.set noreorder /* don\'t insert nops after branches */\n.set gp=64\n\n.section .text, "ax"\n\n';
    expect(decompile('f', `${header}${fn}`, MIPS_IDO).source).toContain('a0 + 1 + 4');
  });
  test('a label on a data directive leaves the mode alone; on another directive it does not', () => {
    const tbl = '.section .rodata\njpt_1: .word .L1\n.text\n';
    expect(decompile('f', `.set noreorder\n${tbl}${fn}`, MIPS_IDO).source).toContain('a0 + 1 + 4');
    expect(() => decompile('f', `.set noreorder\nx: .include "r.inc"\n.text\n${fn}`, MIPS_IDO)).toThrow(
      /may set the reorder mode/,
    );
  });
  test('`.set REORDER` is not the literal option gas reads, so the mode is unknown', () => {
    expect(() => decompile('f', `.set REORDER\n${fn}`, MIPS_IDO)).toThrow(/may set the reorder mode/);
  });
});

// gas expands a macro BEFORE it reads a machine instruction of that name, and a macro may shadow a
// real mnemonic with no warning (mips-linux-gnu-as 2.42 -march=vr4300, harness as above). d01: an
// addressed `m` whose macro says `.set reorder`, after the `.set noreorder` (gas a0 + 1). d17: a
// `.macro nop` saying `.set reorder` and `.word 0`, called by f's addressed `nop` (gas a0 + 1).
// d26: a `.macro addiu a,b,c` emitting `addiu v0,a0,2` (gas a0 + 2). Main lifted a0 + 1 + 4, a0 + 1 + 4
// and a0 + 1. An addressed line naming a macro the file defines now declines, wherever it sits.
describe('an addressed line that calls a macro the file defines declines', () => {
  test.each([
    [
      'd01',
      '.macro m\n.set reorder\n.endm\n.set noreorder\n.text\n    /* 0F0 800000F0 00000000 */  m\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      'm',
    ],
    [
      'd17',
      '.macro nop\n.set reorder\n.word 0\n.endm\n.set noreorder\n.text\nglabel f\n    /* 0FC 800000FC 00000000 */  nop\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
      'nop',
    ],
    [
      'd26',
      '.macro addiu a,b,c\n.word 0x24820002\n.endm\n.set noreorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 00000000 */   nop\nendlabel f\n',
      'addiu',
    ],
  ])('%s', (_probe, asm, call) => {
    expect(() => decompile('f', asm, MIPS_IDO)).toThrow(
      new RegExp(`calls '${call}', a name a \`\\.macro\` in this file or a file it includes defines`),
    );
  });
  test('a macro name is read without case, and inside a body that never runs', () => {
    const fn =
      'glabel f\n    /* 100 80000100 03E00008 */  jr         $ra\n    /* 104 80000104 00000000 */   NOP\nendlabel f\n';
    expect(() => decompile('f', `.set noreorder\n.if 0\n.macro Nop\n.endm\n.endif\n.text\n${fn}`, MIPS_IDO)).toThrow(
      /calls 'nop'/,
    );
  });
  // e16: a line before the function that leaves a `/*` open was skipped, so the next line,
  // `*/ .macro nop`, read as one statement starting with `*/` and the macro went unseen (gas: the
  // call runs it, a0 + 1; main lifted a0 + 1 + 4). Such a line now declines before the function as it
  // does inside it. e17 (`*/ .set reorder`) is the control, which declined already.
  test.each([
    [
      'e16',
      '/* a\n*/ .macro nop\n.set reorder\n.word 0\n/* b\n*/ .endm\n.set noreorder\n.text\nglabel f\n    /* 0FC 800000FC 00000000 */  nop\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'e17',
      '/* a\n*/ .set reorder\n.set noreorder\n/* b\n*/ .set reorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
  ])('%s: a line before the function that leaves a comment open declines', (_probe, asm) => {
    expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/'\/\* a' leaves a comment, string or character constant open/);
  });
  // A NUL ends a statement for gas (mips-linux-gnu-as 2.42), where this reader kept it inside one.
  // g05 (`.globl f<NUL>.set reorder` before f) and g19 (`addiu …<NUL>.set reorder` inside f): gas
  // runs the `.set reorder` (a0 + 1); main lifted a0 + 1 + 4. g16 and g20 declined already; g21
  // (`# x<NUL>.set reorder`, which gas reads as one comment) now declines too, as every line holding
  // a control byte other than TAB does, wherever it sits.
  test.each([
    [
      'g05',
      '.set noreorder\n.globl f\u0000.set reorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'g16',
      '.set noreorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\u0000.set reorder\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'g19',
      '.set noreorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\u0000.set reorder\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'g20',
      '.set noreorder\n.text\u0000.set reorder\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'g21',
      '.set noreorder\n# x\u0000.set reorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
  ])('%s: a line holding a control byte declines', (_probe, asm) => {
    expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/holds a control byte/);
  });
  // JS `trim()` and `\s` read U+00A0, U+2028, U+3000 as blank space; gas reads them (and U+0085) as
  // name characters, so `.set noreorder<U+00A0>` is an unrecognised option, a warning, and the
  // mode stays reorder (mips-linux-gnu-as 2.42: a0 + 1; main lifted a0 + 1 + 4). A line holding a
  // non-ASCII character outside a comment or string declines.
  test.each([
    [
      'h01',
      '.set reorder\n.set noreorder\u00a0\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'h02',
      '.set reorder\n.set \u00a0noreorder\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'h09',
      '.set reorder\n.set noreorder\u2028\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'h11',
      '.set reorder\n.set noreorder\u0085\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
    [
      'h13',
      '.set reorder\n.set noreorder\u3000\n.text\nglabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
    ],
  ])('%s: a non-ASCII character in code declines', (_probe, asm) => {
    expect(() => decompile('f', asm, MIPS_IDO)).toThrow(/holds a non-ASCII character outside a comment or string/);
  });
  test('a CRLF line and a non-ASCII comment still read', () => {
    const fn =
      'glabel f\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1 /* café */\n' +
      '    /* 104 80000104 03E00008 */  jr         $ra\n' +
      '    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n';
    expect(decompile('f', `.set noreorder\n${fn}`.replace(/\n/g, '\r\n'), MIPS_IDO).source).toContain('a0 + 1 + 4');
  });
  // KNOWN GAP (probe d24): a macro an `.include` NOBODY HANDED IN defines is not seen, so d17 with its
  // `.macro nop` moved into `m2.inc` still lifts a0 + 1 + 4 where gas gives a0 + 1. Declining every
  // addressed line after an `.include` would cost the whole-file Splat sources that open with
  // `.include "macro.inc"`, which gas finds only through the build's `-I`. Handed in, the file is read
  // (`asmIncludes` below). This pins the reading without a map so a change to it is seen.
  test('d24: a macro from an `.include` with no map is not seen (known gap)', () => {
    expect(
      decompile(
        'f',
        '.include "m2.inc"\n.set noreorder\n.text\nglabel f\n    /* 0FC 800000FC 00000000 */  nop\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n',
        MIPS_IDO,
      ).source,
    ).toContain('a0 + 1 + 4');
  });
});

// INCLUDED TEXTS (`LiftOptions.asmIncludes`): gas reads an `.include "x"` as the text of `x` on that
// line. Probes in the d24 harness (mips-linux-gnu-as -march=vr4300, no -I, run from the file's
// directory): the function is `nop; addiu v0,a0,1; jr ra; addiu v0,v0,4`.
describe('a Splat `.include` handed in is read as the text gas reads', () => {
  const fn =
    'glabel f\n    /* 0FC 800000FC 00000000 */  nop\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n' +
    '    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n';
  const nopMacro = '.macro nop\n.set reorder\n.word 0\n.endm\n';
  const glabelMacros = '.macro glabel label\n    .global \\label\n    \\label:\n.endm\n.macro endlabel label\n.endm\n';
  const lift = (asm: string, includes: Record<string, string>) =>
    decompile('f', asm, MIPS_IDO, { asmIncludes: new Map(Object.entries(includes)) }).source;
  const refuse = (asm: string, includes: Record<string, string>) => () => lift(asm, includes);

  test('d24: the included `.macro nop` is seen, and the addressed `nop` declines (gas a0 + 1)', () => {
    expect(refuse(`.include "m2.inc"\n.set noreorder\n.text\n${fn}`, { 'm2.inc': nopMacro })).toThrow(
      /calls 'nop', a name a `\.macro` in this file or a file it includes defines/,
    );
  });
  test('n01: an include that defines only glabel-style macros lifts as it does with no map (gas a0 + 1 + 4)', () => {
    const asm = `.include "macro.inc"\n.set noreorder\n.text\n${fn}`;
    expect(lift(asm, { 'macro.inc': glabelMacros })).toContain('a0 + 1 + 4');
    expect(decompile('f', asm, MIPS_IDO).source).toContain('a0 + 1 + 4');
  });
  test('n02: with no `.set noreorder` after it, the macro bodies leave the mode unknown, as the `.include` did', () => {
    expect(refuse(`.include "macro.inc"\n.text\n${fn}`, { 'macro.inc': glabelMacros })).toThrow(
      /may set the reorder mode/,
    );
  });
  test('n04: a nested include is read too', () => {
    expect(
      refuse(`.include "nest.inc"\n.set noreorder\n.text\n${fn}`, {
        'nest.inc': '.include "nopmac.inc"\n',
        'nopmac.inc': nopMacro,
      }),
    ).toThrow(/calls 'nop'/);
  });
  test('n05: an include of itself declines (gas repeats it until it fails)', () => {
    expect(refuse(`.include "cyc.inc"\n.set noreorder\n.text\n${fn}`, { 'cyc.inc': '.include "cyc.inc"\n' })).toThrow(
      /includes itself/,
    );
  });
  test('n06: an operand the map does not hold keeps the reading it has with no map', () => {
    const asm = `.include "missing.inc"\n.set noreorder\n.text\n${fn}`;
    expect(lift(asm, { 'other.inc': nopMacro })).toBe(decompile('f', asm, MIPS_IDO).source);
    expect(refuse(`.set noreorder\n.include "missing.inc"\n.text\n${fn}`, { 'other.inc': nopMacro })).toThrow(
      /may set the reorder mode/,
    );
  });
  test('n09: an include that assembles an instruction inside the function declines', () => {
    const asm =
      '.set noreorder\n.text\nglabel f\n.include "ins.inc"\n    /* 100 80000100 24820001 */  addiu      $v0, $a0, 1\n' +
      '    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 24420004 */   addiu $v0, $v0, 4\nendlabel f\n';
    expect(refuse(asm, { 'ins.inc': '    /* 0F8 800000F8 24420008 */  addiu $v0, $v0, 8\n' })).toThrow(
      /the included file "ins.inc" assembles .* inside the function/,
    );
    expect(refuse(asm, { 'ins.inc': '.word 0x24420008\n' })).toThrow(/inside the function/);
  });
  test('n09b: a marker-less fragment is all function, so any included statement in it declines', () => {
    expect(
      refuse(
        '.set noreorder\n.include "ins.inc"\n    /* 104 80000104 03E00008 */  jr         $ra\n    /* 108 80000108 00000000 */   nop\n',
        {
          'ins.inc': '.set noat\n',
        },
      ),
    ).toThrow(/inside the function/);
  });
  test('n10: data an include emits before the function is outside it, and the function lifts', () => {
    const asm = `.include "data.inc"\n.set noreorder\n.text\n${fn}`;
    expect(lift(asm, { 'data.inc': '.data\n.word 0x12345678\n' })).toContain('a0 + 1 + 4');
    // as with a `.word` the file itself holds there, data left in the current section is read as
    // another section, and the function after it declines
    expect(refuse(`.set noreorder\n.text\n.include "data.inc"\n${fn}`, { 'data.inc': '.word 0x12345678\n' })).toThrow(
      /another section/,
    );
  });
  test("n11: an included `.set reorder` after the file's `.set noreorder` is read (gas fills the slot)", () => {
    expect(refuse(`.set noreorder\n.include "reord.inc"\n.text\n${fn}`, { 'reord.inc': '.set reorder\n' })).toThrow(
      /assembled under `\.set reorder`/,
    );
  });
  test('n11b: an included literal `.set noreorder` is read as one', () => {
    expect(lift(`.include "nr.inc"\n.text\n${fn}`, { 'nr.inc': '.set noreorder\n' })).toContain('a0 + 1 + 4');
  });
  test('n12: an include that leaves another section current is read so', () => {
    expect(refuse(`.set noreorder\n.text\n.include "sect.inc"\n${fn}`, { 'sect.inc': '.section .data\n' })).toThrow(
      /another section/,
    );
  });
  test('n13: an included line with a control byte declines, as one in the file does', () => {
    expect(
      refuse(`.include "ctl.inc"\n.set noreorder\n.text\n${fn}`, { 'ctl.inc': '.set gp=64\n\x01.set reorder\n' }),
    ).toThrow(/control byte/);
  });
  test('n16: a resolved include inside a conditional body declines', () => {
    expect(
      refuse(`.if 0\n.include "nopmac.inc"\n.endif\n.set noreorder\n.text\n${fn}`, { 'nopmac.inc': nopMacro }),
    ).toThrow(/inside a conditional, macro or repeated body/);
  });
  test('n17: a resolved include sharing its line with another statement declines', () => {
    expect(refuse(`.include "macro.inc"; .set noreorder\n.text\n${fn}`, { 'macro.inc': glabelMacros })).toThrow(
      /shares its line/,
    );
  });
  test("n18: an include after the function's `endlabel` is not the function", () => {
    expect(lift(`.set noreorder\n.text\n${fn}.include "nopmac.inc"\n`, { 'nopmac.inc': '.set noat\n' })).toContain(
      'a0 + 1 + 4',
    );
  });
  test('a function whose `glabel` an included file holds declines', () => {
    const g =
      'glabel g\n    /* 200 80000200 03E00008 */  jr         $ra\n    /* 204 80000204 00000000 */   nop\nendlabel g\n';
    expect(refuse(`.set noreorder\n.text\n.include "f.inc"\n${g}`, { 'f.inc': fn })).toThrow(/inside the function/);
  });
});
