// asmlift — the AsmData side-table. MIPS/PPC frontends parse
// `objdump -d` (`.text` only), so a dense-switch's case→target jump table — which lives in a DATA
// section (`.rodata`/`.data`/`.sdata2`) as bytes + relocations — never reaches them. This module is
// an ISA-agnostic bag of `{ section bytes, relocations, symbols }` extracted from a companion
// `objdump -s`/`-r`/`-t` pass on the SAME object, threaded as an OPTIONAL `lift()` parameter.
// Absent ⇒ the frontends decline; only Regime-B recovery reads it. Reloc *interpretation* (MIPS
// gp-relative vs PPC named-symbol) stays per-frontend — this layer is pure parse + a fail-closed
// table reader.
//
// Empirically grounded against the three
// toolchains: IDO stores `.text` offsets in `.rodata` with `R_MIPS_GPREL32 .text` relocs; KMC gcc
// stores them in `.rodata` with `R_MIPS_32 .text`; mwcc stores ZERO bytes in `.data` and carries
// the whole map in `R_PPC_ADDR32 <fn>+<off>` relocs. All three reduce to: target .text offset =
// symbolBase(reloc.sym) + reloc.addend + inlineWord — the reader below.
import { singleBits } from '../ir/float-bits';

/** One relocation record (from `objdump -r`). `sym` is the target symbol (a section symbol like
 *  `.text`/`.rodata`, an object symbol like `@15`, or a function symbol like `sw_jt`); `addend` is the
 *  RELA addend (0 for REL relocs, whose addend lives inline in the section bytes). */
export interface Reloc {
  section: string;
  offset: number;
  type: string;
  sym: string;
  addend: number;
}

/** A parsed object's data sections + relocations + symbol offsets. Big-endian for MIPS-N64 / PPC (the
 *  only Regime-B consumers today); `bigEndian` records it so the word reader is not ISA-hardcoded. */
export interface AsmData {
  sections: Map<string, Uint8Array>; // section name → raw bytes (file order)
  relocs: Reloc[];
  symbols: Map<string, AsmSymbol>;
  /** how many symbols the `objdump -t` listing printed — the symbol table's entries past its null one */
  symbolCount: number;
  bigEndian: boolean;
}

/** One `objdump -t` symbol: its section, offset in it and size, and `index`, its position in the
 *  listing counting from 1 — its symbol-table index, which is what a per-symbol side table in the
 *  object (mwcc's `.comment`, frontend/local-object.ts) is indexed by. */
export interface AsmSymbol {
  section: string;
  value: number;
  size: number;
  index: number;
}

/** The word at byte `off` of `b`, in the object's byte order. */
export const readU32 = (b: Uint8Array, off: number, big: boolean): number =>
  big
    ? ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0
    : ((b[off + 3] << 24) | (b[off + 2] << 16) | (b[off + 1] << 8) | b[off]) >>> 0;

// Parse an `objdump -r` VALUE field: `sw_jt+0x00000020` / `.text` / `@15` → {sym, addend}. A
// negative RELA addend prints as `garr-0x00000004` (mwcc's `&garr[-1]`, compiled), and is kept as
// the same 32-bit word a positive one is.
function parseRelocValue(v: string): { sym: string; addend: number } {
  const minus = v.match(/^(.+)-(0x[0-9a-f]+)$/i);
  if (minus) {
    return { sym: minus[1], addend: -parseInt(minus[2], 16) >>> 0 };
  }
  const plus = v.indexOf('+');
  if (plus < 0) {
    return { sym: v, addend: 0 };
  }
  const a = v.slice(plus + 1).trim();
  return { sym: v.slice(0, plus), addend: parseInt(a, /^0x/i.test(a) ? 16 : 10) >>> 0 };
}

/** Parse the three companion objdump dumps into an `AsmData`. Pure (no shell) so it is unit-testable
 *  against captured output; the callers (cli score.ts, benchmark cache.ts) supply the strings. */
export function parseAsmData(
  sectionsDump: string,
  relocsDump: string,
  symbolsDump: string,
  bigEndian: boolean,
): AsmData {
  // --- `objdump -s`: `Contents of section .rodata:` then ` 0000 00000034 0000003c …  ascii` ---
  const sections = new Map<string, Uint8Array>();
  let curSec: string | null = null;
  let bytes: number[] = [];
  const flush = () => {
    if (curSec) {
      sections.set(curSec, Uint8Array.from(bytes));
    }
    curSec = null;
    bytes = [];
  };
  for (const line of sectionsDump.split('\n')) {
    const hdr = line.match(/^Contents of section (\S+):/);
    if (hdr) {
      flush();
      curSec = hdr[1];
      continue;
    }
    if (!curSec) {
      continue;
    }
    // ` 0000 00000034 0000003c 00000044 0000004c  ...4...<...D...L` — hex columns end at the 2-space
    // gap before the ascii gutter; take everything between the offset and that gap.
    const m = line.match(/^\s*[0-9a-f]+\s+([0-9a-f ]+?)\s{2,}/i);
    if (!m) {
      continue;
    }
    for (const grp of m[1].trim().split(/\s+/)) {
      for (let i = 0; i + 1 < grp.length; i += 2) {
        bytes.push(parseInt(grp.slice(i, i + 2), 16));
      }
    }
  }
  flush();

  // --- `objdump -r`: `RELOCATION RECORDS FOR [.text]:` then `OFFSET TYPE VALUE` rows ---
  const relocs: Reloc[] = [];
  let relSec: string | null = null;
  for (const line of relocsDump.split('\n')) {
    const hdr = line.match(/^RELOCATION RECORDS FOR \[(\S+)\]:/);
    if (hdr) {
      relSec = hdr[1];
      continue;
    }
    if (!relSec) {
      continue;
    }
    const m = line.match(/^([0-9a-f]+)\s+(R_\S+)\s+(\S+)/i);
    if (!m) {
      continue;
    }
    const { sym, addend } = parseRelocValue(m[3]);
    relocs.push({ section: relSec, offset: parseInt(m[1], 16), type: m[2], sym, addend });
  }

  // --- `objdump -t`: `VALUE FLAGS SECTION\tSIZE NAME` (section/size split by TAB) ---
  const symbols = new Map<string, AsmSymbol>();
  let symbolCount = 0;
  for (const line of symbolsDump.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) {
      continue;
    }
    const left = line.slice(0, tab),
      right = line.slice(tab + 1);
    const lm = left.match(/^([0-9a-f]+)\s+.{6,8}\s(\S+)\s*$/i); // value … flags(7) section
    const rm = right.match(/^([0-9a-f]+)\s+(.+?)\s*$/i); // size name
    if (!lm || !rm) {
      continue;
    }
    symbolCount++;
    symbols.set(rm[2], { section: lm[2], value: parseInt(lm[1], 16), size: parseInt(rm[1], 16), index: symbolCount });
  }

  return { sections, relocs, symbols, symbolCount, bigEndian };
}

/** Read a dense jump table's N target `.text` byte-offsets, or `null` if ANYTHING doesn't resolve
 *  cleanly (fail-closed — a partial/ambiguous table declines, never a wrong switch).
 *
 *  `tableSym`/`tableAddend` locate the table (from the dispatch's `.text` reloc: MIPS `GOT16`/`HI16`/
 *  `LO16 .rodata`; PPC `ADDR16_HA/LO @tbl`). Each entry resolves to a `.text` offset via
 *  `symbolBase(entryReloc.sym) + entryReloc.addend + inlineWord`, and MUST target `.text`. */
export function readJumpTable(ad: AsmData, tableSym: string, tableAddend: number, n: number): number[] | null {
  if (n < 2) {
    return null;
  }
  const tsym = ad.symbols.get(tableSym);
  const section = tsym ? tsym.section : tableSym; // ".rodata" is its own section symbol
  const baseOff = (tsym ? tsym.value : 0) + tableAddend;
  const secBytes = ad.sections.get(section);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const slot = baseOff + i * 4;
    const r = ad.relocs.find((x) => x.section === section && x.offset === slot);
    if (!r) {
      return null;
    } // every entry must be a relocated pointer
    const rsym = ad.symbols.get(r.sym);
    const rsec = rsym ? rsym.section : r.sym; // ".text" section symbol → ".text"
    if (rsec !== '.text') {
      return null;
    } // only .text-directed entries are valid
    const inline = secBytes && slot + 4 <= secBytes.length ? readU32(secBytes, slot, ad.bigEndian) : 0;
    out.push(((rsym ? rsym.value : 0) + r.addend + inline) >>> 0);
  }
  return out;
}

/** The single `.text` relocation whose *instruction* address is `insnAddr` (a table-base HI/LO/GOT16
 *  or ADDR16 reloc), or `null`. Used by a frontend to find where its dispatch's table lives. */
export function textRelocAt(ad: AsmData, insnAddr: number): Reloc | null {
  return ad.relocs.find((r) => r.section === '.text' && r.offset === insnAddr) ?? null;
}

/** The sections a compiler puts CONSTANTS in, which a running program never writes: `.rodata`
 *  (every compiler here), mwcc's small read-only data `.sdata2`, the MIPS literal pools `.rdata`,
 *  `.lit4` and `.lit8`, and `.late_rodata`, where a Splat tree of IDO code puts IDO's float pool
 *  entries (asm-processor's name for the `.rodata` IDO emits after a function's code). A word in any
 *  other section (`.data`, `.sdata`, `.bss`) may be written before the read, so its bytes in the object are an initial value, not the value read. The one table:
 *  `dataSectionKind` answers by it, for `readConstant` and frontend/local-object.ts. */
export const READ_ONLY_DATA_SECTIONS: ReadonlySet<string> = new Set([
  '.rodata',
  '.sdata2',
  '.rdata',
  '.lit4',
  '.lit8',
  '.late_rodata',
]);

/** What a data section holds: constants (`rodata`), initialised writable data (`data`) or zeroed
 *  writable data (`bss`). */
export type DataSectionKind = 'rodata' | 'data' | 'bss';
const WRITABLE_DATA_SECTIONS: Readonly<Record<string, DataSectionKind>> = {
  '.data': 'data',
  '.sdata': 'data',
  '.bss': 'bss',
  '.sbss': 'bss',
};
/** THE ONE ANSWER TO "DOES THIS SECTION HOLD CONSTANTS": read-only data by `READ_ONLY_DATA_SECTIONS`,
 *  the writable sections every compiler here emits (`.data`, `.sdata`, `.bss`, `.sbss`), and
 *  undefined for a section neither table places. A caller treats undefined as unknown, neither a
 *  constant nor known writable, and refuses whatever depends on telling them apart. */
export const dataSectionKind = (section: string): DataSectionKind | undefined =>
  READ_ONLY_DATA_SECTIONS.has(section) ? 'rodata' : WRITABLE_DATA_SECTIONS[section];

/** A constant's bits, as the hex digits of its value (8 for 4 bytes, 16 for 8, as `ir/float-bits.ts`
 *  spells an `fconst`), or why the object does not hand them over: the clause completes a sentence
 *  about the constant (`'@193' <refused>`). */
export type ConstantBits = { bits: string } | { refused: string };

/** THE BYTES OF A CONSTANT, read out of the object: the `bytes` (4 or 8) at `offset` of `section`, in
 *  the object's byte order. ISA-neutral: a frontend locates the constant (PowerPC by its pool
 *  symbol, `readConstantSymbol`; a MIPS `.rodata` literal by its section symbol's `%lo`,
 *  `readAnonymousConstant`), and this answers what it holds.
 *  Fail-closed, so a value it returns is the one the program reads:
 *   - the section is read-only data (`READ_ONLY_DATA_SECTIONS`), and its bytes are in hand; a section
 *     `dataSectionKind` does not place refuses as unknown, not as writable;
 *   - the constant lies wholly inside them;
 *   - no relocation lands in it: a relocated word is an address the linker writes, and its printed
 *     bytes are the placeholder. */
export function readConstant(ad: AsmData, section: string, offset: number, bytes: 4 | 8): ConstantBits {
  const kind = dataSectionKind(section);
  if (kind === undefined) {
    return { refused: `lies in '${section}', which no table here places as read-only or writable data` };
  }
  if (kind !== 'rodata') {
    return { refused: `lies in '${section}', which is not read-only data, so its bytes are only an initial value` };
  }
  const sec = ad.sections.get(section);
  if (sec === undefined) {
    return { refused: `lies in '${section}', whose bytes are not in the object data this lift was given` };
  }
  if (offset < 0 || offset + bytes > sec.length) {
    return { refused: `lies at ${section}+0x${offset.toString(16)}, past the ${sec.length} bytes of that section` };
  }
  const reloc = ad.relocs.find((r) => r.section === section && r.offset >= offset && r.offset < offset + bytes);
  if (reloc !== undefined) {
    return { refused: `holds a relocation against '${reloc.sym}', an address the linker writes and not a constant` };
  }
  const word = (k: number) => singleBits(readU32(sec, offset + k, ad.bigEndian));
  if (bytes === 4) {
    return { bits: word(0) };
  }
  // the high word is the first in a big-endian object and the second in a little-endian one
  return { bits: ad.bigEndian ? word(0) + word(4) : word(4) + word(0) };
}

/** THE CONSTANT AT `off` BYTES PAST A READ-ONLY SECTION'S OWN SYMBOL, where no named symbol covers
 *  it: an anonymous entry, which is where a compiler puts the literal it loads (IDO 7.1 loads `0.1f`
 *  and every double literal from `.rodata` by the section symbol, gcc 2.7.2 and KMC a double literal
 *  and the few singles they do not build with `mtc1`; COMPILED, frontend/mips.ts `rodataLiteral`). Undefined where the address is no such
 *  entry, and the read is not this reader's to answer:
 *   - `sym` is no section's own symbol (a section symbol is listed in its own section, or, absent
 *     from the table, is spelled as a section is);
 *   - that section is no read-only data (`dataSectionKind`): IDO 7.1 lists no symbol for a file-scope
 *     static, so `static float s` is read by `.bss`'s own symbol and `static float s = 2.5f` by
 *     `.data`'s (COMPILED), an object whose load is memory, not a literal this reader refuses;
 *   - a symbol with a name of its own covers a byte of the access, or sits inside it: gcc 2.7.2
 *     reads a global `const float gk` by a `.rodata` relocation the symbol `gk` covers, and that is
 *     the source's object, not a literal. A zero-sized symbol counts as covering its one byte.
 *  Otherwise the bytes are `readConstant`'s answer, which refuses bytes not in hand, an access past
 *  the section and a relocation inside the entry. */
export function readAnonymousConstant(ad: AsmData, sym: string, off: number, bytes: 4 | 8): ConstantBits | undefined {
  const s = ad.symbols.get(sym);
  if (s === undefined ? !sym.startsWith('.') : s.section !== sym) {
    return undefined;
  }
  if (dataSectionKind(sym) !== 'rodata') {
    return undefined;
  }
  const at = (s?.value ?? 0) + off;
  for (const [name, t] of ad.symbols) {
    if (name !== t.section && t.section === sym && t.value < at + bytes && at < t.value + Math.max(t.size, 1)) {
      return undefined;
    }
  }
  return readConstant(ad, sym, at, bytes);
}

/** The constant a symbol names, read whole: the symbol must be in the object's table and exactly
 *  `bytes` long, so the access reads the whole object it names and nothing past it. */
export function readConstantSymbol(ad: AsmData, sym: string, bytes: 4 | 8): ConstantBits {
  const s = ad.symbols.get(sym);
  if (s === undefined) {
    return { refused: "is not in the object's symbol table this lift was given" };
  }
  if (s.size !== bytes) {
    return { refused: `is ${s.size} bytes, and the access reads ${bytes}` };
  }
  return readConstant(ad, s.section, s.value, bytes);
}
