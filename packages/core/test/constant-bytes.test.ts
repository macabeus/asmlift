// The bytes of a constant read out of the object (frontend/asmdata.ts `readConstant`), ISA-neutral and
// fail-closed. The dumps are captured objdump output: ac-decomp check_percent_abs (mwcc 2.4.2, -O4,s
// -sdata2 0), whose `.rodata` holds the anonymous pool entries `@193`/`@194`/`@195` it reads with
// `lfs`, and marioparty4 ObjectSetup's `.data` string `@280`.
import { expect, test } from 'vitest';

import { parseAsmData, readConstant, readConstantSymbol } from '../src/frontend/asmdata';

const SYMBOLS = `
target.o:     file format elf32-powerpc

SYMBOL TABLE:
00000000 l    df *ABS*\t00000000 u.c
00000000 l    d  .text\t00000000 .text
00000000 l    d  .rodata\t00000000 .rodata
00000010 l     O .rodata\t00000004 @193
00000014 l     O .rodata\t00000004 @194
00000018 l     O .rodata\t00000004 @195
00000000  w    O .rodata\t00000008 _half$localstatic3$sqrtf
00000008  w    O .rodata\t00000008 _three$localstatic4$sqrtf
00000040 l     O .data\t00000023 @280
00000000 g     F .text\t00000094 check_percent_abs
`;
const SECTIONS = `
Contents of section .rodata:
 0000 3fe00000 00000000 40080000 00000000  ?.......@.......
 0010 00000000 3f800000 bf800000           ....?.......    
Contents of section .data:
 0040 2a2a2a2a 2a2a2a20 4d343136 4f626a65  ******* M416Obje
`;
const RELOCS = `
RELOCATION RECORDS FOR [.text]:
OFFSET   TYPE              VALUE
0000001e R_PPC_ADDR16_HA   @193
00000022 R_PPC_ADDR16_LO   @193
`;
const ad = parseAsmData(SECTIONS, RELOCS, SYMBOLS, true);

test('a pool entry is read whole, in the object byte order', () => {
  expect(readConstantSymbol(ad, '@193', 4)).toEqual({ bits: '00000000' });
  expect(readConstantSymbol(ad, '@194', 4)).toEqual({ bits: '3f800000' });
  expect(readConstantSymbol(ad, '@195', 4)).toEqual({ bits: 'bf800000' });
  // sqrtf's 0.5 and 3.0, the doubles beside them
  expect(readConstantSymbol(ad, '_half$localstatic3$sqrtf', 8)).toEqual({ bits: '3fe0000000000000' });
  expect(readConstant(ad, '.rodata', 8, 8)).toEqual({ bits: '4008000000000000' });
});

test('a little-endian object reads its words, and a double its high word second', () => {
  const le = parseAsmData(
    'Contents of section .rodata:\n 0000 0000803f 00000000 0000f03f  ...?.......?\n',
    '',
    '',
    false,
  );
  expect(readConstant(le, '.rodata', 0, 4)).toEqual({ bits: '3f800000' });
  expect(readConstant(le, '.rodata', 4, 8)).toEqual({ bits: '3ff0000000000000' });
});

test('a constant the object does not hand over whole refuses, saying why', () => {
  // a string in writable data: its bytes are an initial value
  expect(readConstantSymbol(ad, '@280', 4)).toEqual({ refused: 'is 35 bytes, and the access reads 4' });
  expect(readConstant(ad, '.data', 0x40, 4)).toMatchObject({ refused: expect.stringMatching(/not read-only data/) });
  // a section neither table places is unknown, not called writable
  expect(readConstant(ad, '.ctors', 0, 4)).toEqual({
    refused: "lies in '.ctors', which no table here places as read-only or writable data",
  });
  expect(readConstant(ad, '.text', 0, 4)).toMatchObject({ refused: expect.stringMatching(/no table here places/) });
  // a width that is not the symbol's
  expect(readConstantSymbol(ad, '@193', 8)).toMatchObject({ refused: 'is 4 bytes, and the access reads 8' });
  // past the section's bytes
  expect(readConstant(ad, '.rodata', 0x1a, 4)).toMatchObject({ refused: expect.stringMatching(/past the 28 bytes/) });
  // a symbol the table does not list, and a section whose bytes were not dumped
  expect(readConstantSymbol(ad, '@999', 4)).toMatchObject({ refused: expect.stringMatching(/symbol table/) });
  expect(readConstant(ad, '.sdata2', 0, 4)).toMatchObject({ refused: expect.stringMatching(/bytes are not in/) });
});

test('a relocated word is an address the linker writes, not a constant', () => {
  const withReloc = parseAsmData(
    SECTIONS,
    'RELOCATION RECORDS FOR [.rodata]:\nOFFSET   TYPE              VALUE\n00000016 R_PPC_ADDR32      gTable\n',
    SYMBOLS,
    true,
  );
  expect(readConstantSymbol(withReloc, '@194', 4)).toEqual({
    refused: "holds a relocation against 'gTable', an address the linker writes and not a constant",
  });
  expect(readConstantSymbol(withReloc, '@193', 4)).toEqual({ bits: '00000000' });
});
