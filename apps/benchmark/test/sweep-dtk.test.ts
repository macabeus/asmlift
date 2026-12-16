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
  extentReason,
  listingExtent,
  nameRefusal,
  objectFunctions,
  readDtkUnits,
  sectionPlan,
  unitFlags,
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

describe('an object with several code sections is read one section at a time', () => {
  const fn = (name: string, section: number, value = 0) => ({ name, section, value, size: 8 });

  it('reads a single-section object whole, as the real tier reads a row', () => {
    const plan = sectionPlan('main/u', [1], [fn('f', 1), fn('g', 1, 8)]);
    expect(plan.unscopable).toEqual([]);
    expect(plan.reads).toEqual([
      {
        section: 1,
        scoped: false,
        functions: [
          { fn: fn('f', 1), id: 'dtk:main/u:f' },
          { fn: fn('g', 1, 8), id: 'dtk:main/u:g' },
        ],
      },
    ]);
  });

  it('scopes each section by its index, and keeps one name in two sections apart by section', () => {
    // the 2-section shape: a function at offset 0 of each, and a `static` both parts define
    const plan = sectionPlan('static/Famicom/famicom', [1, 3], [fn('a', 1), fn('s', 1, 8), fn('b', 3), fn('s', 3, 8)]);
    expect(plan.unscopable).toEqual([]);
    expect(plan.reads.map((r) => [r.section, r.scoped, r.functions.map((f) => f.id)])).toEqual([
      [1, true, ['dtk:static/Famicom/famicom:a', 'dtk:static/Famicom/famicom:s@1']],
      [3, true, ['dtk:static/Famicom/famicom:b', 'dtk:static/Famicom/famicom:s@3']],
    ]);
  });

  it('reads a section that defines no name of its own, and names a function its name-keyed slice cannot cut', () => {
    // section 5 holds only a name section 1 holds too: its index still scopes it
    const plan = sectionPlan(
      'u',
      [1, 3, 5],
      [fn('a', 1), fn('s', 1, 8), fn('d', 3), fn('d', 3, 8), fn('e', 3, 16), fn('s', 5)],
    );
    expect(plan.reads.map((r) => [r.section, r.scoped, r.functions.map((f) => f.id)])).toEqual([
      [1, true, ['dtk:u:a', 'dtk:u:s@1']],
      [3, true, ['dtk:u:e']],
      [5, true, ['dtk:u:s@5']],
    ]);
    expect(plan.unscopable.map((f) => [f.id, f.reason])).toEqual([
      ['dtk:u:d@3+0x0', 'code section 3 defines d twice'],
      ['dtk:u:d@3+0x8', 'code section 3 defines d twice'],
    ]);
    // a name twice in ONE section of a single-section object
    expect(sectionPlan('u', [1], [fn('d', 1), fn('d', 1, 8)]).unscopable.map((f) => f.reason)).toEqual([
      'code section 1 defines d twice',
      'code section 1 defines d twice',
    ]);
  });

  it('scopes the fixture object to each section by index, the bytes of that part alone', async () => {
    const { sectionScopedObjectAt } = await import('@asmlift/cli/elf-section');
    // both parts define the same static name, so neither has a name of its own to be found by
    const object = multiTextObject(CODE, ['ext', 'ext'], { names: ['s', 's'] });
    const listing = objectFunctions(object)!;
    const plan = sectionPlan('u', listing.codeSections, listing.functions);
    expect(plan.reads).toHaveLength(2);
    for (const read of plan.reads) {
      const scoped = objectFunctions(sectionScopedObjectAt(object, read.section)!)!;
      expect(scoped.codeSections).toHaveLength(1);
      expect(scoped.functions.map((f) => f.name)).toEqual(['s']);
    }
    // no code section at that index
    expect(sectionScopedObjectAt(object, 0)).toBeUndefined();
    // the CLI's name-keyed seam is the index-keyed one at the section defining the name
    const { sectionScopedObject } = await import('@asmlift/cli/elf-section');
    const named = multiTextObject(CODE, ['ext', 'ext'], { names: ['a', 'b'] });
    expect(Buffer.from(sectionScopedObject(named, 'b')!)).toEqual(Buffer.from(sectionScopedObjectAt(named, 3)!));
  });
});

describe("how a function's slice compares with its symbol's extent", () => {
  // The sweep reads what the CLI reads and does not cut: a dtk object SPLIT out of the linked binary
  // carries the linker's alignment zeros after a function, which objdump prints under its label (the
  // CLI declines Pikmin's Jac_bcopyfast__FPUlPUlUl on that `.long 0x0`), and a global label inside a
  // function ends the slice early (Mario Party 4's OSDisableInterrupts at __RAS_..._end).
  const padded = [
    '00000060 <Jac_bcopyfast__FPUlPUlUl>:',
    '  60:\tlwz     r0,0(r3)',
    '\t\t\t62: R_PPC_EMB_SDA21\tx',
    '  78:\tblr',
    '  7c:\t.long 0x0',
    '\t\t\t7c: R_PPC_ADDR32\ty',
  ].join('\n');
  const inner = ['00000000 <OSDisableInterrupts>:', '   0:\tmfmsr   r3', '   c:\trlwinm  r3,r3,17,31,31'].join('\n');

  it('names a slice that runs past value + size', () => {
    expect(listingExtent(padded, 0x60, 0x7c)).toBe('past');
  });

  it('names a slice that ends inside the symbol', () => {
    expect(listingExtent(inner, 0, 0x14)).toBe('short');
    expect(listingExtent(inner, 0, 0x10)).toBe('whole');
  });

  it('reads a slice within its extent, a size-less symbol, and an elided zero tail as whole', () => {
    expect(listingExtent(padded, 0x60, 0x80)).toBe('whole');
    expect(listingExtent(padded, 0x60, 0x60)).toBe('whole');
    expect(listingExtent(`${inner}\n\t...`, 0, 0x14)).toBe('whole');
  });

  it("puts the slice's shape before the decline it caused", () => {
    expect(extentReason('past', 0x3c, 'lift: x')).toBe(
      "asmlift's slice of the object runs past the symbol's 0x3c bytes (a split object's padding): lift: x",
    );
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

  it('with the binutils dtk put in the project’s build, and never ASMLIFT_PPC_OBJDUMP', () => {
    // that name is also what the asmData dump runs INSIDE the image, where a host path fails and the
    // lift silently reads no relocations; and a set-but-missing one crashed the sweep at exit 1
    const root = processScratchDir('sweep-dtk-od-');
    const before = process.env.ASMLIFT_PPC_OBJDUMP;
    process.env.ASMLIFT_PPC_OBJDUMP = '/nonexistent/powerpc-eabi-objdump';
    try {
      expect(dtkObjdump(root)).toBeUndefined();
      mkdirSync(join(root, 'build', 'binutils'), { recursive: true });
      writeFileSync(join(root, 'build', 'binutils', 'powerpc-eabi-objdump'), '');
      expect(dtkObjdump(root)).toBe(join(root, 'build', 'binutils', 'powerpc-eabi-objdump'));
    } finally {
      if (before === undefined) {
        delete process.env.ASMLIFT_PPC_OBJDUMP;
      } else {
        process.env.ASMLIFT_PPC_OBJDUMP = before;
      }
    }
  });

  it('names a function by its unit, since REL modules repeat names', () => {
    expect(dtkId('REL/m401Dll/main', 'ObjectSetup')).toBe('dtk:REL/m401Dll/main:ObjectSetup');
  });
});

describe('which dtk functions the sweep lifts by name', () => {
  it('exactly the names the CLI takes for --name, so a template instance is not counted lifted', async () => {
    // MEASURED: pikmin `animMgr` holds `size__7Parm<f>Fv`; the sweep recorded it lifted, as
    // `s32 size__7Parm<f>Fv(void)`, which is not C, while `asmlift animMgr.o --name …` exits 64
    const { runCli } = await import('@asmlift/cli/main');
    const names = [
      'size__7Parm<f>Fv',
      'size__13Parm<6String>Fv',
      '__ct__7AnimMgrFv',
      'a.b',
      '$x',
      '_',
      '1f',
      'a-b',
      '',
    ];
    for (const name of names) {
      const { code, stderr } = await runCli(['/nonexistent/u.o', '--target', 'mwcc_233_163n', '--name', name]);
      const cliRefuses = code === 64 && /--name must be a non-empty identifier/.test(stderr);
      expect({ name, sweepRefuses: nameRefusal(name) !== undefined }).toEqual({ name, sweepRefuses: cliRefuses });
    }
    expect(nameRefusal('size__7Parm<f>Fv')).toMatch(/the CLI refuses --name "size__7Parm<f>Fv"/);
  });
});
