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
import { readObjdiffUnits } from '@asmlift/cli/dtk-unit';
import { definesCode, elfSymbols, readElf32 } from '@asmlift/cli/elf-section';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The objdump flags the real tier's CodeWarrior disassembly uses (`MWCC_PPC_TOOLCHAIN.objdumpFlags`,
 *  and the CLI's `PPC_DISASM_FLAGS`, which a test pins this equal to). `-M gekko`, or a paired-single
 *  save reads as a VSX compare. */
export const DTK_DISASM_FLAGS = ['-d', '-r', '-M', 'gekko', '--no-show-raw-insn'] as const;

/** The names the CLI lifts by `--name` (cli main.ts `IDENT`, which a test pins this against through
 *  `runCli`): the emitted C declares the function under its symbol, so a C++ template instance
 *  (`size__7Parm<f>Fv`) would come back as C that does not compile, and the CLI refuses the name
 *  instead. A sweep that reads as the CLI reads records such a function `input-shape`, not lifted. */
export const CLI_SYMBOL_NAME = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;

/** Why the CLI would not lift a function of this name, or undefined when it would. */
export function nameRefusal(name: string): string | undefined {
  return CLI_SYMBOL_NAME.test(name)
    ? undefined
    : `the CLI refuses --name ${JSON.stringify(name)}: not an identifier, so the C emitted under it would not compile`;
}

/** One `objdiff.json` unit, as far as a sweep reads it: every unit, built from source or not, since
 *  a function with no flags to lift it at is still counted. (cli dtk-unit.ts `DtkUnit` is the narrower
 *  shape the CLI looks a symbol's unit up in: units WITH a compiler and flags.) */
export interface UnitEntry {
  name: string;
  /** the object split from the original binary, relative to the project root */
  targetPath?: string;
  /** decomp.me's name for the compiler (`mwcc_242_81`) */
  compiler?: string;
  /** the flags, as the build spells them (one shell string) */
  cflags?: string;
  /** decomp.me's name for the platform (`gc_wii`) */
  platform?: string;
}

/** Every unit of the project at `root`, in `objdiff.json` order, read by the CLI's own reader
 *  (`readObjdiffUnits`). Throws on a root that is no dtk project, naming the file. */
export function readDtkUnits(root: string): UnitEntry[] {
  const read = readObjdiffUnits(root);
  if (read === undefined) {
    throw new Error(
      `--dtk ${root}: no objdiff.json there — point --dtk at a dtk project's root, where configure.py wrote it`,
    );
  }
  return read.units.flatMap((o): UnitEntry[] =>
    typeof o.name !== 'string'
      ? []
      : [
          {
            name: o.name,
            ...(typeof o.target_path === 'string' ? { targetPath: o.target_path } : {}),
            ...(typeof o.scratch?.compiler === 'string' ? { compiler: o.scratch.compiler } : {}),
            ...(typeof o.scratch?.c_flags === 'string' ? { cflags: o.scratch.c_flags } : {}),
            ...(typeof o.scratch?.platform === 'string' ? { platform: o.scratch.platform } : {}),
          },
        ],
  );
}

/** What a unit is lifted at: its own compiler, when asmlift has a target of that name, and its own
 *  flags. A compiler asmlift has no target for is REFUSED by name and never mapped onto a
 *  neighbouring build: two CodeWarrior builds differ in codegen, which is the whole reason there are
 *  three targets (the CLI refuses the same unit the same way, cli flags.ts). */
export type UnitFlags =
  | { kind: 'known'; toolchain: string; cflags: string }
  | { kind: 'unknown'; compiler: string }
  | { kind: 'missing'; what: string };

export function unitFlags(u: UnitEntry, isToolchain: (id: string) => boolean): UnitFlags {
  if (u.compiler === undefined || u.cflags === undefined) {
    return { kind: 'missing', what: u.compiler === undefined ? 'scratch.compiler' : 'scratch.c_flags' };
  }
  return isToolchain(u.compiler)
    ? { kind: 'known', toolchain: u.compiler, cflags: u.cflags }
    : { kind: 'unknown', compiler: u.compiler };
}

/** decomp.me's platform for the GameCube and Wii, the one a `--dtk` sweep reads: its objects are
 *  disassembled by a PowerPC objdump and lifted by a CodeWarrior target. */
export const DTK_PLATFORM = 'gc_wii';

/** Why `--dtk <root>` cannot be swept, before anything is lifted; undefined when it can. Refused
 *  rather than thrown from the driver, where a raw stack lands on exit 1, this command's "rows moved"
 *  code: a root with no readable `objdiff.json`, a project none of whose units is a GameCube/Wii
 *  one (an agbcc project's `objdiff.json` reads as well as a dtk one's, and its objects are no
 *  PowerPC), and a project with no PowerPC objdump to disassemble its objects with. */
export function dtkProjectRefusal(root: string): string | undefined {
  let units: UnitEntry[];
  try {
    units = readDtkUnits(root);
  } catch (e) {
    return firstLineOf(e);
  }
  if (!units.some((u) => u.platform === DTK_PLATFORM)) {
    const platforms = [...new Set(units.map((u) => u.platform ?? '(none)'))].join(', ');
    return `--dtk ${root}: no unit of its objdiff.json is a ${DTK_PLATFORM} (GameCube/Wii) one — its units name platform ${platforms || '(no units)'}. --dtk sweeps a decomp-toolkit PowerPC project; another project is swept with --asm-dir, or as dataset rows.`;
  }
  if (dtkObjdump(root) === undefined) {
    return `--dtk ${root}: no PowerPC objdump — the project has no build/binutils/powerpc-eabi-objdump, which its configure.py and a first ninja build download (with the unit objects --dtk reads)`;
  }
  return undefined;
}

const firstLineOf = (e: unknown): string => String(e instanceof Error ? e.message : e).split('\n')[0];

/** One function symbol of an object: its name, and the index of the code section defining it. */
export interface ObjFunction {
  name: string;
  section: number;
  value: number;
  size: number;
}

const STT_FUNC = 2;

/** The object's code sections and its function symbols (`STT_FUNC`, defined in a code section), in
 *  symbol-table order, off the CLI's one walk of the table (`elfSymbols`); undefined for bytes that
 *  are no 32-bit ELF, or whose symbol table this reader cannot walk. What `objdump -t` lists as
 *  `F .text`, keyed by section INDEX: a CodeWarrior unit gets one `.text` per part, all named `.text`
 *  and all starting at address 0, so a section's name says nothing about which one it is. */
export function objectFunctions(bytes: Uint8Array): { codeSections: number[]; functions: ObjFunction[] } | undefined {
  const elf = readElf32(bytes);
  if (elf === undefined) {
    return undefined;
  }
  try {
    const functions = [...elfSymbols(elf)]
      .filter((s) => s.type === STT_FUNC && definesCode(elf, s.shndx))
      .map((s) => ({ name: s.name, section: s.shndx, value: s.value, size: s.size }));
    return { codeSections: elf.sections.map((_, i) => i).filter((i) => definesCode(elf, i)), functions };
  } catch {
    return undefined;
  }
}

/** How one function's listing, as asmlift's own slice reads it out of the object, compares with the
 *  extent its symbol states, `[start, end)`.
 *
 *  The listing is NOT cut here: the sweep hands a lift exactly what the CLI reads for
 *  `asmlift <object> --name <sym>` (core `sliceSymbol`, from the symbol's label to the next label), so
 *  its denominator counts what a user is answered. Two shapes of a dtk SPLIT object make that slice
 *  disagree with the symbol, and the CLI declines both:
 *
 *  - `past`: the bytes between two functions — the linker's alignment zeros — sit after the first
 *    one's last instruction and print as `.long 0x0` under its label (Pikmin's `jaudio/sample.o`
 *    `Jac_bcopyfast__FPUlPUlUl`: "objdump line '7c: .long 0x0' carries an address but no
 *    instruction"). An object the compiler wrote has no such gap, which is why the real tier never
 *    meets it.
 *  - `short`: a global label INSIDE the function ends the slice early (Mario Party 4's
 *    `OSDisableInterrupts` stops at `__RAS_OSDisableInterrupts_end`, one `blr` short; the runtime's
 *    `__save_gpr` at its first entry label).
 *
 *  The caller records such a function's decline as the slice's, not the decompiler's. A zero size (a
 *  symbol that states none) is `whole`. A trailing `...` (objdump eliding a zero run) reaches the end. */
export type ListingExtent = 'whole' | 'past' | 'short';

export function listingExtent(listing: string, start: number, end: number): ListingExtent {
  if (end <= start) {
    return 'whole';
  }
  let last = -1;
  let elided = false;
  for (const line of listing.split('\n')) {
    const at = /^\s+([0-9a-f]+):/.exec(line);
    if (at !== null) {
      const addr = parseInt(at[1], 16);
      if (addr >= end) {
        return 'past';
      }
      last = Math.max(last, addr);
      elided = false;
    } else if (/^\s+\.\.\.\s*$/.test(line)) {
      elided = true;
    }
  }
  return last >= 0 && last + 4 < end && !elided ? 'short' : 'whole';
}

/** The reason a declined function's record carries when its slice is not its symbol's extent. */
export function extentReason(extent: Exclude<ListingExtent, 'whole'>, size: number, decline: string): string {
  const what =
    extent === 'past'
      ? `asmlift's slice of the object runs past the symbol's 0x${size.toString(16)} bytes (a split object's padding)`
      : `asmlift's slice of the object ends inside the symbol's 0x${size.toString(16)} bytes (a label inside the function)`;
  return `${what}: ${decline}`;
}

/** The objdump a `--dtk` sweep disassembles with: the binutils dtk downloads into the project's own
 *  build (`build/binutils/powerpc-eabi-objdump`, GNU Binutils 2.42), which the same ninja build that
 *  writes the unit objects fetches, and which the real tier already reads a dtk project's vendored
 *  callee bodies with (`projectObjdump`). Undefined where the build has not fetched it — refused by
 *  `dtkProjectRefusal`, before any lift.
 *
 *  NOT `ASMLIFT_PPC_OBJDUMP`. The toolchains package reads that name too, for the asmData dump every
 *  lift reads, and runs it INSIDE the asmlift-ppc image: a host path there fails, and the lift reads
 *  no relocations or jump tables without a word. A sweep that honoured it for its listing invited the
 *  setting that silently degrades every lift it makes.
 *
 *  NOT THE IMAGE'S objdump (2.40), which the real tier lists a row with and the asmData dump runs.
 *  Measured on 32 unit objects across the three projects, the two versions' `-s -r -t` dumps (what
 *  asmData parses) are byte-identical, and over 180 sampled listings they differ only where
 *  `mftb`/`mftbu` sit: 2.42 decodes them and 2.40 prints `.long 0x7cac42e6`. Each project's `OSTime`
 *  holds four. Today every function holding one declines under either listing (`OSGetTick` at the
 *  `mftb`, the rest at a carry read or the retry loop: mp4 and ac-decomp, whose `OSTime` is lifted),
 *  so only decline text can move. A lane that models them would see them lift here, as a dtk user's
 *  CLI reading the project's objdump would, and not on a real-tier row that holds one. */
export function dtkObjdump(root: string): string | undefined {
  const own = join(root, 'build', 'binutils', 'powerpc-eabi-objdump');
  return existsSync(own) ? own : undefined;
}

/** How one object is read, one code section at a time.
 *
 *  A CodeWarrior unit gets one `.text` per part, every one named `.text` and starting at address 0
 *  (over half of Animal Crossing's functions sit in such objects), so the whole object's disassembly
 *  labels several functions at one address and a name-keyed cut can read another part's bytes. Each
 *  section of such an object is therefore read from a copy holding that section alone, scoped by its
 *  INDEX (`sectionScopedObjectAt`, beside the CLI's `sectionScopedObject`). A single-code-section
 *  object is read whole, as the real tier reads a row's (`scoped` false).
 *
 *  A name two sections define (a `static` in two parts) is kept apart by its section in the id. A
 *  name ONE section defines twice cannot be cut: the slice is keyed by name (`functionDisassembly`)
 *  and would read the first definition for both. Those are listed in `unscopable` with why, and
 *  recorded as `unsplit`; none of the three GameCube projects has one. */
export interface SectionRead {
  section: number;
  /** read from a copy of the object holding this code section alone; false: read the object whole */
  scoped: boolean;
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
  for (const section of codeSections) {
    const here = functions.filter((f) => f.section === section);
    if (here.length === 0) {
      continue;
    }
    const read: SectionRead = { section, scoped: codeSections.length > 1, functions: [] };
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
  /** functions whose slice ran past, or ended inside, their symbol's extent (`listingExtent`) */
  pastSize: number;
  shortOfSize: number;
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
  pastSize: 0,
  shortOfSize: 0,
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
    `function(s); ${c.pastSize} slice(s) run past their symbol's size and ${c.shortOfSize} end inside it (read as the CLI reads them; ` +
    `a decline there is recorded unsplit); functions by unit compiler: ${compilers || 'none'}; disassembled with ${objdump}`
  );
}
