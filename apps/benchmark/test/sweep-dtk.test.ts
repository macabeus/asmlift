// `bench sweep --dtk` (src/run/sweep-dtk.ts): which functions a dtk project's unit objects define, and
// what each is lifted at. Disassembling and lifting need a PowerPC objdump and the project's build,
// which the CI mirror gate has neither of; what is pinned here is the method around them.
import { PPC_DISASM_FLAGS } from '@asmlift/cli/objfile';
import { processScratchDir } from '@asmlift/cli/scratch';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { multiTextObject } from '../../../packages/cli/test/offline/multi-text-object';
import {
  DTK_DISASM_FLAGS,
  dtkId,
  dtkObjdump,
  objectFunctions,
  readDtkUnits,
  unitFlags,
  withinSymbol,
} from '../src/run/sweep-dtk';

const CODE = [Buffer.from('AAAAAAAA'), Buffer.from('BBBBBBBBBBBB')];

describe('the functions a unit object defines', () => {
  it('lists each function with the index of the code section defining it', () => {
    const fns = objectFunctions(multiTextObject(CODE, ['ext', 'ext'], { names: ['f', 'g'] }))!;
    expect(fns.codeSections).toEqual([1, 3]);
    expect(fns.functions).toEqual([
      { name: 'f', section: 1, value: 4, size: 4 },
      { name: 'g', section: 3, value: 4, size: 8 },
    ]);
  });

  it('keeps two functions at the same offset of two sections apart, even under one name', () => {
    // A CodeWarrior unit gets one `.text` per part, all at address 0: Animal Crossing's famicom.o has
    // five. Keyed by name or by address, the second function here is the first.
    const fns = objectFunctions(multiTextObject(CODE, ['ext', 'ext'], { names: ['f', 'f'] }))!;
    expect(fns.functions).toEqual([
      { name: 'f', section: 1, value: 4, size: 4 },
      { name: 'f', section: 3, value: 4, size: 8 },
    ]);
  });

  it('lists no function of a data symbol, and reads no function out of bytes that are no ELF', () => {
    const fns = objectFunctions(multiTextObject([CODE[0]], ['ext']))!;
    expect(fns.functions.map((f) => f.name)).toEqual(['f0']); // `roData` sits in .rodata
    expect(objectFunctions(new TextEncoder().encode('not an elf'))).toBeUndefined();
  });
});

describe("a function's listing ends where its symbol says", () => {
  // MEASURED: 4 of the first 25 Pikmin functions read declined on `.long 0x0` — the alignment zeros
  // a dtk object split out of the linked binary carries after a function, which objdump prints under
  // that function's label.
  const listing = [
    '00000060 <Jac_bcopyfast__FPUlPUlUl>:',
    '  60:\tlwz     r0,0(r3)',
    '\t\t\t62: R_PPC_EMB_SDA21\tx',
    '  78:\tblr',
    '  7c:\t.long 0x0',
    '\t\t\t7c: R_PPC_ADDR32\ty',
  ].join('\n');

  it('drops every instruction and relocation line at or past value + size', () => {
    expect(withinSymbol(listing, 0x7c, 0x60)).toEqual({ text: listing.split('\n').slice(0, 4).join('\n'), dropped: 2 });
  });

  it('cuts nothing within the extent, nor for a symbol that states no size', () => {
    expect(withinSymbol(listing, 0x80, 0x60)).toEqual({ text: listing, dropped: 0 });
    expect(withinSymbol(listing, 0x60, 0x60)).toEqual({ text: listing, dropped: 0 });
  });
});

describe('what a unit is lifted at', () => {
  const known = (id: string) => ['mwcc_242_81', 'mwcc_233_163n', 'mwcc_247_107'].includes(id);

  it('takes the unit’s own compiler and flags', () => {
    expect(unitFlags({ name: 'main/x', compiler: 'mwcc_233_163n', cflags: '-O4,p -lang=c++' }, known)).toEqual({
      kind: 'known',
      toolchain: 'mwcc_233_163n',
      cflags: '-O4,p -lang=c++',
    });
  });

  it('refuses a compiler asmlift has no target for by name, never a neighbouring build', () => {
    // mwcc_233_163 builds 771 of Pikmin's functions and mwcc_233_163n 7,156: one letter apart, two
    // builds, and only one of them is a target here
    expect(unitFlags({ name: 'main/y', compiler: 'mwcc_233_163', cflags: '-O4,p' }, known)).toEqual({
      kind: 'unknown',
      compiler: 'mwcc_233_163',
    });
  });

  it('says which field a unit is missing', () => {
    expect(unitFlags({ name: 'main/z', cflags: '-O4,p' }, known)).toEqual({
      kind: 'missing',
      what: 'scratch.compiler',
    });
    expect(unitFlags({ name: 'main/z', compiler: 'mwcc_242_81' }, known)).toEqual({
      kind: 'missing',
      what: 'scratch.c_flags',
    });
  });

  it('reads the units of objdiff.json, and refuses a root that has none', () => {
    const root = processScratchDir('sweep-dtk-');
    expect(() => readDtkUnits(root)).toThrow(/no objdiff\.json/);
    writeFileSync(
      join(root, 'objdiff.json'),
      JSON.stringify({
        units: [
          {
            name: 'main/a',
            target_path: 'build/obj/a.o',
            scratch: { compiler: 'mwcc_247_107', c_flags: '-pragma "cats off"' },
          },
          { name: 'main/b', target_path: 'build/obj/b.o' },
          { nameless: true },
        ],
      }),
    );
    expect(readDtkUnits(root)).toEqual([
      { name: 'main/a', targetPath: 'build/obj/a.o', compiler: 'mwcc_247_107', cflags: '-pragma "cats off"' },
      { name: 'main/b', targetPath: 'build/obj/b.o' },
    ]);
  });
});

describe('how a dtk project is disassembled', () => {
  it('with the flags the CLI reads an object with', () => {
    expect([...DTK_DISASM_FLAGS]).toEqual(PPC_DISASM_FLAGS);
  });

  it('with ASMLIFT_PPC_OBJDUMP where set, else the binutils dtk put in the project’s build', () => {
    const root = processScratchDir('sweep-dtk-od-');
    expect(dtkObjdump(root, {})).toBeUndefined();
    mkdirSync(join(root, 'build', 'binutils'), { recursive: true });
    writeFileSync(join(root, 'build', 'binutils', 'powerpc-eabi-objdump'), '');
    expect(dtkObjdump(root, {})).toBe(join(root, 'build', 'binutils', 'powerpc-eabi-objdump'));
    expect(dtkObjdump(root, { ASMLIFT_PPC_OBJDUMP: '/opt/od' })).toBe('/opt/od');
  });

  it('names a function by its unit, since REL modules repeat names', () => {
    expect(dtkId('REL/m401Dll/main', 'ObjectSetup')).toBe('dtk:REL/m401Dll/main:ObjectSetup');
  });
});
