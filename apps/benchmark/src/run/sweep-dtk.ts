// `bench sweep --dtk <project root>`: the population of a decomp-toolkit (dtk) project, read off the
// objects its build wrote, one record per function.
//
// WHY OBJECTS AND NOT THE PROJECT'S `.s`. dtk writes one GNU-as `.s` per unit, holding every `.fn` of
// it, and the PowerPC frontend reads objdump output: `--asm-dir build/<ver>/asm` lifted ONE symbol per
// FILE, named after the file, and every one of them came back as an input-shape stub — on both trees,
// so three GameCube held-out sweeps compared "0 moved" while measuring no decompiler. The unit's
// object (`target_path` in `objdiff.json`) is what the real tier reads for a row of the same project:
// disassembled whole, cut per function (`functionDisassembly`), lifted by name at the UNIT's compiler
// and flags, with the tree's own `rankOptionsFor` over the same object.
//
// WHAT LIVES HERE is the half that is the METHOD, the same on both sides of a comparison: which units,
// which functions, which section each is read from, which objdump. It is node-only — plus two
// node-only helpers of the cli package, the ELF section reader and the scratch directories — because
// `sweep-driver.ts` loads the tree under test by path and must share no module instance with it. What
// the tree under test decides (its flags parser, its function cut, its options, its decompiler) is
// loaded from that tree by the driver.
import { type SectionHeader, isCode, readElf32 } from '@asmlift/cli/elf-section';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The objdump flags the real tier's CodeWarrior disassembly uses (`MWCC_PPC_TOOLCHAIN.objdumpFlags`,
 *  and the CLI's `PPC_DISASM_FLAGS`, which a test pins this equal to). `-M gekko`, or a paired-single
 *  save reads as a VSX compare. */
export const DTK_DISASM_FLAGS = ['-d', '-r', '-M', 'gekko', '--no-show-raw-insn'] as const;

/** One `objdiff.json` unit, as far as a sweep reads it. */
export interface DtkUnit {
  name: string;
  /** the object split from the original binary, relative to the project root */
  targetPath?: string;
  /** decomp.me's name for the compiler (`mwcc_242_81`) */
  compiler?: string;
  /** the flags, as the build spells them (one shell string) */
  cflags?: string;
}

/** Every unit of the project at `root`, in `objdiff.json` order. Throws on a root that is no dtk
 *  project, naming the file. */
export function readDtkUnits(root: string): DtkUnit[] {
  const path = join(root, 'objdiff.json');
  if (!existsSync(path)) {
    throw new Error(
      `--dtk ${root}: no objdiff.json there — point --dtk at a dtk project's root, where configure.py wrote it`,
    );
  }
  const units = (JSON.parse(readFileSync(path, 'utf8')) as { units?: unknown }).units;
  if (!Array.isArray(units)) {
    throw new Error(`${path} has no units list`);
  }
  return units.flatMap((u: unknown): DtkUnit[] => {
    const o = u as { name?: unknown; target_path?: unknown; scratch?: { compiler?: unknown; c_flags?: unknown } };
    if (typeof o?.name !== 'string') {
      return [];
    }
    return [
      {
        name: o.name,
        ...(typeof o.target_path === 'string' ? { targetPath: o.target_path } : {}),
        ...(typeof o.scratch?.compiler === 'string' ? { compiler: o.scratch.compiler } : {}),
        ...(typeof o.scratch?.c_flags === 'string' ? { cflags: o.scratch.c_flags } : {}),
      },
    ];
  });
}

/** What a unit is lifted at: its own compiler, when asmlift has a target of that name, and its own
 *  flags. A compiler asmlift has no target for is REFUSED by name and never mapped onto a
 *  neighbouring build: two CodeWarrior builds differ in codegen, which is the whole reason there are
 *  three targets (the CLI refuses the same unit the same way, cli flags.ts). */
export type UnitFlags =
  | { kind: 'known'; toolchain: string; cflags: string }
  | { kind: 'unknown'; compiler: string }
  | { kind: 'missing'; what: string };

export function unitFlags(u: DtkUnit, isToolchain: (id: string) => boolean): UnitFlags {
  if (u.compiler === undefined || u.cflags === undefined) {
    return { kind: 'missing', what: u.compiler === undefined ? 'scratch.compiler' : 'scratch.c_flags' };
  }
  return isToolchain(u.compiler)
    ? { kind: 'known', toolchain: u.compiler, cflags: u.cflags }
    : { kind: 'unknown', compiler: u.compiler };
}

/** One function symbol of an object: its name, and the index of the code section defining it. */
export interface ObjFunction {
  name: string;
  section: number;
  value: number;
  size: number;
}

const STT_FUNC = 2;
const SHT_SYMTAB = 2;
const SYM_ENTSIZE = 16;

/** The object's code sections and its function symbols (`STT_FUNC`, defined in a code section), in
 *  symbol-table order; undefined for bytes that are no 32-bit ELF. What `objdump -t` lists as
 *  `F .text`, keyed by section INDEX: a CodeWarrior unit gets one `.text` per part, all named `.text`
 *  and all starting at address 0, so a section's name says nothing about which one it is. */
export function objectFunctions(bytes: Uint8Array): { codeSections: number[]; functions: ObjFunction[] } | undefined {
  const elf = readElf32(bytes);
  if (elf === undefined) {
    return undefined;
  }
  const { bytes: buf, littleEndian: le, sections } = elf;
  const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const code = (i: number): boolean => sections[i] !== undefined && isCode(sections[i] as SectionHeader);
  const functions: ObjFunction[] = [];
  for (const tab of sections.filter((s) => s.type === SHT_SYMTAB)) {
    const strings = sections[tab.link]?.offset ?? 0;
    for (let at = tab.offset; at + SYM_ENTSIZE <= tab.offset + tab.size; at += SYM_ENTSIZE) {
      const shndx = u16(at + 14);
      if ((buf[at + 12] & 0xf) !== STT_FUNC || !code(shndx)) {
        continue;
      }
      const from = strings + u32(at);
      const to = buf.indexOf(0, from);
      functions.push({
        name: buf.toString('latin1', from, to < 0 ? buf.length : to),
        section: shndx,
        value: u32(at + 4),
        size: u32(at + 8),
      });
    }
  }
  return { codeSections: sections.map((_, i) => i).filter(code), functions };
}

/** One function's listing cut at the end its symbol states, `value + size`: every instruction line
 *  and relocation line at or past it is dropped, with how many.
 *
 *  WHY. A dtk target object is SPLIT out of the linked binary, so the bytes between two functions —
 *  the linker's alignment, zeros — sit in the section after the first one's last instruction, and
 *  objdump prints them as `.long 0x0` under the first function's label. A function cut at the next
 *  label (`functionDisassembly`) carries them, and the frontend declines the line ("carries an
 *  address but no instruction this reader can decode"): 4 of the first 25 Pikmin functions read.
 *  An object the compiler wrote has no such gap, which is why the real tier never meets it. The
 *  symbol's size is the function's extent — the same bound `functionScopedDump` narrows the data
 *  dump to. A zero size (a symbol that states none) cuts nothing. */
export function withinSymbol(listing: string, end: number, start = 0): { text: string; dropped: number } {
  if (end <= start) {
    return { text: listing, dropped: 0 };
  }
  let dropped = 0;
  const kept = listing.split('\n').filter((line) => {
    const at = /^\s+([0-9a-f]+):/.exec(line);
    if (at !== null && parseInt(at[1], 16) >= end) {
      dropped++;
      return false;
    }
    return true;
  });
  return { text: kept.join('\n'), dropped };
}

/** The objdump a `--dtk` sweep disassembles with: `ASMLIFT_PPC_OBJDUMP` where set (the name the CLI
 *  and the toolchains package read), else the binutils dtk downloads into the project's own build
 *  (`build/binutils/powerpc-eabi-objdump`). Undefined when neither exists — refused by the caller. */
export function dtkObjdump(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.ASMLIFT_PPC_OBJDUMP) {
    return env.ASMLIFT_PPC_OBJDUMP;
  }
  const own = join(root, 'build', 'binutils', 'powerpc-eabi-objdump');
  return existsSync(own) ? own : undefined;
}

/** How one object is read, one code section at a time.
 *
 *  A CodeWarrior unit gets one `.text` per part, every one named `.text` and starting at address 0
 *  (Animal Crossing: 197 objects, 11,378 of its 20,271 functions), so the whole object's disassembly
 *  labels several functions at one address and a name-keyed cut can read another part's bytes. Each
 *  section is therefore read from a copy of the object holding that section alone
 *  (`sectionScopedObject`, the CLI's own seam) — which finds the section by a function NAME, so each
 *  section is scoped through a function whose name no other code section of the object defines.
 *
 *  A name two sections define (a `static` in two parts) is kept apart by its section in the id. A
 *  section with no name of its own to scope by, or a name defined twice in ONE section, cannot be
 *  cut soundly: those functions are listed in `unscopable` with why, and recorded as `unsplit`. A
 *  single-code-section object is read whole, as the real tier reads a row's (`scopeBy` undefined). */
export interface SectionRead {
  section: number;
  /** the function name `sectionScopedObject` scopes this section by; undefined: read the object whole */
  scopeBy?: string;
  functions: { fn: ObjFunction; id: string }[];
}

export function sectionPlan(
  unit: string,
  codeSections: readonly number[],
  functions: readonly ObjFunction[],
): { reads: SectionRead[]; unscopable: { fn: ObjFunction; id: string; reason: string }[] } {
  const sectionsOf = new Map<string, Set<number>>();
  const timesIn = new Map<string, number>();
  for (const f of functions) {
    sectionsOf.set(f.name, (sectionsOf.get(f.name) ?? new Set()).add(f.section));
    timesIn.set(`${f.section}\0${f.name}`, (timesIn.get(`${f.section}\0${f.name}`) ?? 0) + 1);
  }
  // unique per record, since a comparison keys on the id: the section when two sections define the
  // name, and the offset too when one section defines it twice
  const idOf = (f: ObjFunction): string =>
    timesIn.get(`${f.section}\0${f.name}`)! > 1
      ? dtkId(unit, `${f.name}@${f.section}+0x${f.value.toString(16)}`)
      : sectionsOf.get(f.name)!.size > 1
        ? dtkId(unit, `${f.name}@${f.section}`)
        : dtkId(unit, f.name);
  const reads: SectionRead[] = [];
  const unscopable: { fn: ObjFunction; id: string; reason: string }[] = [];
  const multi = codeSections.length > 1;
  for (const section of codeSections) {
    const here = functions.filter((f) => f.section === section);
    if (here.length === 0) {
      continue;
    }
    const scopeBy = multi ? here.find((f) => sectionsOf.get(f.name)!.size === 1)?.name : undefined;
    if (multi && scopeBy === undefined) {
      for (const fn of here) {
        unscopable.push({
          fn,
          id: idOf(fn),
          reason: `code section ${section} defines no function name that another code section does not, so no copy of it can be scoped by name`,
        });
      }
      continue;
    }
    const read: SectionRead = { section, ...(scopeBy !== undefined ? { scopeBy } : {}), functions: [] };
    for (const fn of here) {
      if (timesIn.get(`${section}\0${fn.name}`)! > 1) {
        unscopable.push({ fn, id: idOf(fn), reason: `code section ${section} defines ${fn.name} twice` });
      } else {
        read.functions.push({ fn, id: idOf(fn) });
      }
    }
    reads.push(read);
  }
  return { reads, unscopable };
}

/** A sweep id for one function of one unit. The unit is in it because REL modules repeat names
 *  (every Mario Party 4 minigame has its own `REL/executor`). */
export const dtkId = (unit: string, sym: string): string => `dtk:${unit}:${sym}`;

/** What one `--dtk` pass read, beside its records: the units and objects that hold no function
 *  record, which a denominator must still name. */
export interface DtkCensus {
  units: number;
  /** units with no target object on disk (the project is not built, or not this version) */
  unbuilt: number;
  /** objects with no function in a code section (data-only units) */
  textless: number;
  /** objects this reader could not parse as 32-bit ELF */
  unreadable: number;
  /** objects with more than one code section, and the functions they hold */
  multiSection: number;
  multiSectionFunctions: number;
  /** functions whose listing ran past their symbol's size, cut there (`withinSymbol`) */
  cutAtSize: number;
  /** functions found, by the unit compiler that builds them */
  byCompiler: Record<string, number>;
}

export const emptyDtkCensus = (): DtkCensus => ({
  units: 0,
  unbuilt: 0,
  textless: 0,
  unreadable: 0,
  multiSection: 0,
  multiSectionFunctions: 0,
  cutAtSize: 0,
  byCompiler: {},
});

export function dtkCensusLine(root: string, objdump: string, c: DtkCensus): string {
  const compilers = Object.entries(c.byCompiler)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
  return (
    `asmlift: [sweep] --dtk ${root}: ${c.units} unit(s), ${c.unbuilt} with no object on disk, ${c.unreadable} unreadable, ` +
    `${c.textless} with no function; ${c.multiSection} object(s) with several code sections hold ${c.multiSectionFunctions} ` +
    `function(s); ${c.cutAtSize} listing(s) cut at their symbol's size; functions by unit compiler: ${compilers || 'none'}; disassembled with ${objdump}`
  );
}
