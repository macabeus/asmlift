// asmlift — the Splat-dialect MIPS reader. Splat (the N64 disassembler that pmret/decomp.me-style
// projects run) emits a GNU-as flavour that neither `objdump -d` nor a compiler produce, so the
// shared objdump scaffolding (frontend/disasm.ts) reads nothing from it. This module normalises
// that dialect into the SAME `DisasmInstr[]` the objdump parser yields, so the whole MIPS frontend
// (delay slots, blocks, SSA, recovery) runs downstream unchanged — mirroring how the Thumb frontend
// grew a second dialect for pret/luvdis splits.
//
// What the dialect adds over objdump:
//   • `glabel NAME` / `endlabel NAME` function markers (objdump uses `ADDR <sym>:` headers);
//   • a `/* ROM VRAM BYTES */` comment prefix on every instruction (the addr lives INSIDE it, so
//     disasm.ts's `ADDR:` line anchor never matches) — the VRAM word is the instruction address;
//   • `$`-prefixed registers (`$v0`, `$sp`) — stripped to the bare names the frontend's guards expect;
//   • `.L<vram>_<rom>` local labels as branch/jump TARGETS (objdump prints a resolved address) —
//     resolved here to the target instruction's address;
//   • constant immediate EXPRESSIONS (`(0x660104 >> 16)`, `(x & 0xFFFF)`) — the assembler's hi/lo
//     split of a 32-bit literal, evaluated here to the plain number the decode switch parses.
//
// `%hi`/`%lo` operands (a global's address) are turned into exactly what a relocatable object
// carries — an `R_MIPS_HI16`/`R_MIPS_LO16` record on the instruction, plus the immediate the
// instruction really encodes — so both MIPS dialects reach ONE fold (frontend/mips.ts,
// frontend/high-half.ts) and neither gets a pairing rule of its own. The encoding is the
// assembler's: `%hi(x)` is `((x + 0x8000) >> 16) & 0xffff`, ADJUSTED so the sign-extended low half
// cancels the carry, and `%lo(x)` is the sign-extended low 16 bits — which is what lets the fold
// recover `x` as `(hi << 16) + (s16)lo` for a positive or a negative offset alike.
// The other GOT/PIC relocations (`%gp_rel`, `%got`, …) are declined LOUD — small-data /
// position-independent access is not modelled.
//
// INCLUDED FILES. gas reads an `.include "x"` as if the text of `x` sat on that line, so a macro the
// included file defines (`.macro nop` / `.set reorder` / `.endm`), and every reorder-mode or section
// statement in it, is in force for the lines after it. A caller that has read those files hands
// them in (`LiftOptions.asmIncludes`: each operand, as spelled, to its file's text, nested ones
// included), and this reader then reads the included text in the place of the `.include` line
// (`expandIncludes`), under every rule the input's own text is read by. What an included file
// assembles is not the function: one of its statements inside the function's slice declines. An
// `.include` whose operand the map does not hold, and every one when no map is given, is read as
// before: the reorder mode is unknown until the next literal `.set (no)reorder`.
// KNOWN GAP: a macro that an UNRESOLVED include defines is not seen, so where a file includes one
// that names a mnemonic (`.macro nop`) and a literal `.set noreorder` follows the `.include`, the
// addressed `nop` lifts as the instruction while gas expands the macro. The CLI resolves only what
// gas finds with no `-I` (packages/cli/src/asm-includes.ts), and real projects' `macro.inc` is found
// only through the build's `-I include`, so those keep this reading.
import { singleBits } from '../ir/float-bits';
import { type ConstantBits, dataSectionKind, readU32 } from './asmdata';
import { CONTROL_BYTE, asciiTrim, isNonAscii } from './control-byte';
import type { DisasmInstr, DisasmReloc } from './disasm';
import { FrontendUnsupportedError } from './errors';
import { GAS_WORD_END, GAS_WORD_MIN, gasIntLiteral } from './gas-int';

// One instruction line: `/* ROM VRAM BYTES */  MNEMONIC  OPS`. Group 1 is the VRAM address word.
const INSN_LINE =
  /^\/\*[ \t\r]*[0-9A-Fa-f]+[ \t\r]+([0-9A-Fa-f]+)[ \t\r]+[0-9A-Fa-f]+[ \t\r]*\*\/[ \t\r]*([^ \t\r]+)[ \t\r]*(.*)$/;
// A Splat instruction-comment prefix anywhere in the text — the load-bearing format signal.
const INSN_SIGNAL = /\/\*[ \t\r]*[0-9A-Fa-f]+[ \t\r]+[0-9A-Fa-f]+[ \t\r]+[0-9A-Fa-f]+[ \t\r]*\*\//;
// A local-label DEFINITION on its own line (`.L800011C0_1DC0:`); the colon is required.
const LABEL_DEF = /^(\.[\w.$]+):$/;
// A GOT/PIC relocation operand this reader does not support (small-data / position-independent
// access) — declined loud. `%hi`/`%lo` are NOT here: they name a global's address and become
// relocation records for the MIPS frontend to fold (see normalizeOperand / frontend/mips.ts).
const RELOC_OP = /%(gp_rel|gprel|got|call16|call_hi|call_lo|higher|highest|neg|tprel|dtprel)\b/i;
// Any `%hi`/`%lo` spelling at all, so a half `normalizeOperand`'s pattern cannot resolve is caught
// rather than falling through to the paths that read an operand as arithmetic.
const HILO_OP = /%(hi|lo)[ \t\r]*\(/i;
// Data directives whose bytes could encode an effect: skipping one inside a function slice would
// silently delete it, so they decline (mirrors the Thumb frontend's in-code-data guard).
const DATA_DIRECTIVE =
  /^\.(byte|half|hword|short|2byte|word|4byte|long|dword|8byte|quad|float|double|ascii|asciz|string|incbin|space|skip|fill|zero)\b/i;

/** A Splat line cut into the statements gas for MIPS assembles from it (mips-linux-gnu-as
 *  measured): `;` separates statements and `#` comments out the rest of the line, except inside a
 *  string, a character constant (`'c`, an optional closing `'`) or a `/* … *\/` comment. Every
 *  statement is then read on its own, so `.set K, 1; addiu $v0, $v0, 4` or a second instruction
 *  after an addressed one is an unrecognised line that declines, where reading the line by its
 *  first token skipped an instruction gas assembles. The `/* ROM VRAM BYTES *\/` prefix is kept on
 *  its statement, since it is what marks an instruction. Null where the line's reading runs into
 *  the next one (a comment, string or character constant left open), which this reader does not
 *  follow. `seen.nonAsciiCode` is set when a code point outside ASCII sits in code, not in a
 *  comment, string or character constant. */
function splatStatements(line: string, seen?: { nonAsciiCode: boolean }): string[] | null {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '/' && line[i + 1] === '*') {
      const close = line.indexOf('*/', i + 2);
      if (close === -1) {
        return null;
      }
      cur += line.slice(i, close + 2);
      i = close + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') {
        j += line[j] === '\\' ? 2 : 1;
      }
      if (j >= line.length) {
        return null;
      }
      cur += line.slice(i, j + 1);
      i = j;
    } else if (c === "'") {
      let j = i + 1 + (line[i + 1] === '\\' ? 1 : 0);
      if (j >= line.length) {
        return null;
      }
      j += line[j + 1] === "'" ? 2 : 1;
      cur += line.slice(i, j);
      i = j - 1;
    } else if (c === '#') {
      break;
    } else if (c === ';') {
      out.push(cur);
      cur = '';
    } else {
      if (seen && isNonAscii(c)) {
        seen.nonAsciiCode = true;
      }
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

// A section switch, and whether it makes plain `.text` (subsection 0) current. Any other section,
// or `.text` with a subsection, is "another section" to this reader.
const SECTION_SWITCH =
  /^\.(section|text|data|bss|rdata|sdata|rodata|late_rodata|pushsection|popsection|previous|subsection)\b[ \t\r]*(.*)$/i;
const isPlainText = (sw: RegExpMatchArray): boolean => {
  const kind = sw[1].toLowerCase();
  const arg = asciiTrim(sw[2]);
  return kind === 'section' ? /^"?\.text"?[ \t\r]*(?:,|$)/.test(arg) : kind === 'text' && (arg === '' || arg === '0');
};

// The directives known to leave the section and location where they are: an allowlist, so a
// directive missing from it reads as a switch to another section.
const keepsSplatSection = (line: string): boolean =>
  /^\.(?:set|globl|global|type|size|ent|end|aent|frame|mask|fmask|(?:b|p2)?align|loc|file|ident|option|abicalls|nan|gnu_attribute|module|weak|local|hidden|equ|equiv|eqv|cfi_\w+)\b/i.test(
    line,
  );

// What one top-level statement does to gas's reorder mode, read as an ALLOWLIST: a literal
// unlabelled `.set noreorder` / `.set reorder` sets it, and the statements below provably leave it
// alone. Anything else (a macro call, an `.include`, a labelled or unknown directive, a `.set`
// whose option is not a literal word, a spelling through `\x` or `\()`) may set it in text this
// reader does not expand, so the mode becomes unknown. The safe directives are #459's
// `keepsSplatSection` list (its `.set` taken out and read here), the section switches and the data
// directives. gas compares the option case-sensitively (`.set REORDER` is not reorder), so only the
// directive name is read without case.
const bareStatement = (statement: string): string => asciiTrim(statement.replace(/\/\*.*?\*\//g, ' '));
type ReorderEffect = 'noreorder' | 'reorder' | 'safe' | 'unknown';
const SPLAT_MARKER = /^(?:glabel|endlabel|dlabel|enddlabel|jlabel|alabel|nonmatching)\b/;
const SAFE_SET = /^\.set[ \t\r]+(?:noat|at|mips\d+(?:r\d+)?|gp=\d+|fp=\d+|[A-Za-z_$][\w.$]*[ \t\r]*,.*)$/i;
function reorderEffect(statement: string): ReorderEffect {
  if (INSN_LINE.test(statement)) {
    return 'safe';
  }
  const t = bareStatement(statement);
  const mode = t.match(/^\.[sS][eE][tT][ \t\r]+(no)?reorder$/);
  if (mode) {
    return mode[1] === undefined ? 'reorder' : 'noreorder';
  }
  if (t === '' || /^[\w.$]+:$/.test(t) || SPLAT_MARKER.test(t)) {
    return 'safe';
  }
  // a label on a data directive (a jump table's `jpt_400130: .word .L004000D4`) is data alone; on
  // any other directive the label hides what the directive is
  if (DATA_DIRECTIVE.test(t.replace(/^(?:[\w.$]+:[ \t\r]*)+/, ''))) {
    return 'safe';
  }
  if (/^\.set\b/i.test(t)) {
    return SAFE_SET.test(t) ? 'safe' : 'unknown';
  }
  return SECTION_SWITCH.test(t) || keepsSplatSection(t) ? 'safe' : 'unknown';
}

// A directive that decides which lines gas assembles: conditional assembly, macro definition and
// repetition (the Thumb frontend's LINE_DIRECTIVES).
const LINE_DIRECTIVE = /^\.(if\w*|else\w*|endif|rept|irpc?|endr|macro|endm|exitm)\b/i;

/** Does this text look like Splat-dialect MIPS? Both signals (`glabel` markers and the
 *  three-word instruction-comment prefix) are unique to Splat — objdump and compiler `.s` carry
 *  neither — so a positive match is unambiguous. */
export function isSplatMips(asm: string): boolean {
  return /^[ \t\r]*glabel[ \t\r]+[^ \t\r]+/m.test(asm) || INSN_SIGNAL.test(asm);
}

/** The name of every `.macro` the text defines, lower-cased (gas reads a macro name without
 *  case), wherever it sits: inside a body, under `.if 0`, after a `.purgem`, so the set errs toward
 *  declining. gas expands a macro BEFORE it reads a machine instruction of that name, and a macro
 *  may shadow a real mnemonic (`.macro nop`, `.macro addiu a,b,c`) with no warning (measured,
 *  mips-linux-gnu-as 2.42), so an addressed line naming one runs the macro's body, not the
 *  instruction written. `*` stands for a name this reader cannot read (`.macro \\x`), which matches
 *  every mnemonic, and so does a line that leaves a comment, string or character constant open
 *  or holds a control byte or a non-ASCII character in code.
 *  `lines` holds the text of every `.include` the caller handed in (`expandIncludes`); a macro an
 *  unresolved `.include` defines is not seen here (the header's KNOWN GAP). */
function definedMacros(lines: string[]): Set<string> {
  const names = new Set<string>();
  for (const raw of lines) {
    const seen = { nonAsciiCode: false };
    const sts = CONTROL_BYTE.test(raw) ? null : splatStatements(raw, seen);
    if (sts === null || seen.nonAsciiCode) {
      names.add('*'); // a line this reader cannot cut may hide a `.macro` in what it leaves open
      continue;
    }
    for (const st of sts) {
      const t = bareStatement(st).replace(/^(?:[\w.$]+:[ \t\r]*)+/, '');
      const m = t.match(/^\.macro\b[ \t\r]*([^ \t\r,]*)/i);
      if (m) {
        names.add(/^[A-Za-z_.$][\w.$]*$/.test(m[1]) ? m[1].toLowerCase() : '*');
      }
    }
  }
  return names;
}

// `.include "x"` as one statement: gas's spelling with a plain quoted operand. Any other spelling of
// an `.include` is read as one whose file nobody handed in.
const INCLUDE_STATEMENT = /^\.include[ \t\r]+"([^"\\]*)"$/i;

/** One line as gas reads it: `from` names the include chain whose text holds it, absent for the
 *  input's own lines. */
interface SplatLine {
  text: string;
  from?: string;
}

// How deep, and how many lines, an include chain may run to before it declines.
const MAX_INCLUDE_DEPTH = 32;
const MAX_INCLUDED_LINES = 1_000_000;

/** The input's lines with each `.include` the map holds replaced by its file's lines, recursively
 *  (see the header). An `.include` the map does not hold stays a line. A resolved one declines where
 *  this reader cannot place its text as gas does: sharing its line with another statement, inside
 *  a conditional, macro or repeated body (gas reads it there only as the body says), an operand
 *  already on the chain (gas includes it again until it fails), or a chain past the bounds above. */
function expandIncludes(name: string, asm: string, includes: ReadonlyMap<string, string> | undefined): SplatLine[] {
  const lines = asm.split('\n');
  if (includes === undefined || includes.size === 0) {
    return lines.map((text) => ({ text }));
  }
  const out: SplatLine[] = [];
  let depth = 0;
  const visit = (text: readonly string[], chain: readonly string[]): void => {
    const from = chain.length === 0 ? undefined : chain.map((c) => JSON.stringify(c)).join(' -> ');
    for (const raw of text) {
      const sts = CONTROL_BYTE.test(raw) ? null : splatStatements(raw);
      const bare = (sts ?? []).map(bareStatement);
      const at = bare.findIndex((t) => INCLUDE_STATEMENT.test(t) && includes.has(t.match(INCLUDE_STATEMENT)![1]));
      if (at === -1) {
        for (const t of bare) {
          const d = t.match(LINE_DIRECTIVE)?.[1].toLowerCase();
          depth +=
            d === undefined ? 0 : /^(?:if\w*|macro|rept|irpc?)$/.test(d) ? 1 : /^(?:endif|endm|endr)$/.test(d) ? -1 : 0;
        }
        out.push(from === undefined ? { text: raw } : { text: raw, from });
        continue;
      }
      const op = bare[at].match(INCLUDE_STATEMENT)![1];
      const refuse = (why: string): never => {
        throw new FrontendUnsupportedError(`cannot lift '${name}': \`.include "${op}"\` ${why}`);
      };
      if (bare.some((t, k) => k !== at && t !== '')) {
        refuse('shares its line with another statement, which this reader does not place around the included text');
      }
      if (depth !== 0) {
        refuse('sits inside a conditional, macro or repeated body, where gas reads it only as the body says');
      }
      if (chain.includes(op)) {
        refuse(
          `includes itself (${[...chain, op].map((c) => JSON.stringify(c)).join(' -> ')}), which gas repeats until it fails`,
        );
      }
      if (chain.length >= MAX_INCLUDE_DEPTH || out.length > MAX_INCLUDED_LINES) {
        refuse('nests deeper or includes more text than this reader reads');
      }
      visit(includes.get(op)!.split('\n'), [...chain, op]);
    }
  };
  visit(lines, []);
  return out;
}

// One data line of a float constant: `/* ROM VRAM BYTES */ .float 0.200000003` or `.double 16384`.
const FLOAT_DATA_LINE =
  /^\/\*[ \t\r]*[0-9A-Fa-f]+[ \t\r]+[0-9A-Fa-f]+[ \t\r]+([0-9A-Fa-f]+)[ \t\r]*\*\/[ \t\r]*\.(float|double)[ \t\r]+([^ \t\r]+)[ \t\r]*$/i;

/** The big-endian bits of `value` as gas assembles `.float`/`.double` of it, in hex digits. */
function directiveBits(directive: 'float' | 'double', value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  if (directive === 'float') {
    view.setFloat32(0, value);
  } else {
    view.setFloat64(0, value);
  }
  const n = directive === 'float' ? 4 : 8;
  return Array.from(new Uint8Array(view.buffer, 0, n), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** One read-only float entry of a Splat file (`splatReadOnlyFloats`): its bytes, big-endian, and the
 *  byte length of each `.float`/`.double` line, in order. */
export interface SplatFloatEntry {
  section: string;
  bytes: Uint8Array;
  lines: readonly number[];
  /** Every symbol the text defines in read-only data (a `dlabel`, a plain `NAME:` label, `NAME = …`),
   *  or where it cannot follow the section, this entry's included: an address formed from any of them
   *  may reach this entry at an offset, so the reader's own uses are checked against them all. */
  readOnly: ReadonlySet<string>;
  /** Why the entry is an object and not a literal, from a line outside the function read
   *  (`readOnlyUsesOutside`), or undefined where no such line names it or a read-only neighbour. */
  escapes?: string;
}

/** THE INPUT FILE'S OWN READ-ONLY FLOAT CONSTANTS, by name, which only the literal reader reads
 *  (frontend/mips.ts `rodataLiteral`, through `readSplatFloat`): spimdisasm migrates a read-only
 *  entry into a function's own `.s` file only when that function is its one reader (an IDO float
 *  pool entry in `.late_rodata`, `dlabel RO_FLT_808F5B14_jp` / `.float 0.200000003`; a gcc or KMC
 *  double in `.rodata`, `dlabel D_800A82C0_A8EC0` / `.double 16384`), so the entry is the literal
 *  that function's source wrote, and its bytes are in the file. Each `dlabel NAME` … `enddlabel
 *  NAME` under a section `dataSectionKind` places as read-only data is an entry, its bytes the ROM
 *  bytes of the instruction-comment prefix, big-endian, where every line of it is one `.float` or
 *  `.double` whose value gas assembles to exactly those bytes. An entry with any other line (a
 *  `.word` gas may relocate, an `.asciz`), a value the bytes do not spell (a hand-edited line), a
 *  section switch or a second definition of its name inside or around it, or no `enddlabel`, is
 *  left out, and a load of it keeps its refusal. Only the text given is read, never an included
 *  file. An entry has no address here, only its bytes: a reader takes it by name, never by an
 *  address past one. That premise is the tree's, not the text's: what the text handed in does with
 *  the entry outside the function `name` is read too (`readOnlyUsesOutside`, which `includes`
 *  feeds), and an entry it may write is marked so (`escapes`). */
export function splatReadOnlyFloats(
  asm: string,
  name = '',
  includes?: ReadonlyMap<string, string>,
): ReadonlyMap<string, SplatFloatEntry> {
  const entries = new Map<string, Omit<SplatFloatEntry, 'readOnly' | 'escapes'>>();
  const vrams = new Map<string, number>();
  const seen = new Set<string>();
  let section: string | undefined;
  let entry:
    { name: string; section: string; bytes: number[]; lines: number[]; ok: boolean; vram?: number } | undefined;
  for (const raw of asm.split('\n')) {
    const line = asciiTrim(raw);
    const sw = line.match(SECTION_SWITCH);
    if (sw) {
      const kind = sw[1].toLowerCase();
      const arg = asciiTrim(sw[2])
        .split(/[ \t\r,]/)[0]
        .replace(/^"|"$/g, '');
      section =
        kind === 'section'
          ? arg
          : /^(?:pushsection|popsection|previous|subsection)$/.test(kind)
            ? undefined
            : `.${kind}`;
      if (entry !== undefined) {
        entry.ok = false;
      }
      continue;
    }
    const label = line.match(/^(dlabel|enddlabel|glabel|jlabel|alabel)[ \t\r]+([^ \t\r,]+)/);
    if (label?.[1] === 'dlabel') {
      if (seen.has(label[2])) {
        entries.delete(label[2]);
        entry = undefined;
        continue;
      }
      seen.add(label[2]);
      entry =
        section !== undefined && dataSectionKind(section) === 'rodata'
          ? { name: label[2], section, bytes: [], lines: [], ok: true }
          : undefined;
      continue;
    }
    if (label?.[1] === 'enddlabel' && entry !== undefined && label[2] === entry.name) {
      if (entry.ok && entry.bytes.length > 0) {
        entries.set(entry.name, { section: entry.section, bytes: Uint8Array.from(entry.bytes), lines: entry.lines });
        vrams.set(entry.name, entry.vram!);
      }
      entry = undefined;
      continue;
    }
    if (entry === undefined || line === '') {
      continue;
    }
    const data = line.match(FLOAT_DATA_LINE);
    const directive = data?.[2].toLowerCase() as 'float' | 'double' | undefined;
    const value = data === null ? Number.NaN : Number(data[3]);
    if (
      data === null ||
      directive === undefined ||
      !Number.isFinite(value) ||
      directiveBits(directive, value) !== data[1].toLowerCase()
    ) {
      entry.ok = false;
      continue;
    }
    // the instruction-comment prefix is `/* ROM VRAM BYTES */`: the entry's address is its first VRAM
    entry.vram ??= Number.parseInt(line.match(/^\/\*[ \t\r]*[0-9A-Fa-f]+[ \t\r]+([0-9A-Fa-f]+)/)![1], 16);
    for (let i = 0; i < data[1].length; i += 2) {
      entry.bytes.push(Number.parseInt(data[1].slice(i, i + 2), 16));
    }
    entry.lines.push(data[1].length / 2);
  }
  if (entries.size === 0) {
    return new Map();
  }
  const { readOnly, escapes } = readOnlyUsesOutside(expandIncludes(name, asm, includes), name, vrams);
  return new Map([...entries].map(([n, e]) => [n, { ...e, readOnly, escapes: escapes.get(n) }]));
}

// The label macros of Splat's own `macro.inc`, whose bodies only define and mark the label they name
// (`glabel`, `dlabel`, …): an invocation is read as that definition.
const SPLAT_MACROS = /^(?:glabel|endlabel|alabel|ehlabel|jlabel|dlabel|enddlabel|nonmatching)$/i;
// What a Splat-named macro's body may hold, as Splat's `macro.inc` writes it: the label's visibility,
// marks and definition, nothing that switches a section or defines another symbol.
const SPLAT_MACRO_BODY =
  /^(?:\.\\visibility[ \t\r]+\\label|\.(?:type|ent|aent|end|size|global|globl)[ \t\r]+\\label\b.*)$/;
// The label a Splat macro's body defines, as Splat writes it: `\label:` in the macros that define
// their argument, `\label\().NON_MATCHING:` in `nonmatching`, which defines `NAME.NON_MATCHING`.
const SPLAT_MACRO_LABEL: Readonly<Record<string, string>> = {
  glabel: '\\label:',
  alabel: '\\label:',
  ehlabel: '\\label:',
  jlabel: '\\label:',
  dlabel: '\\label:',
  nonmatching: '\\label\\().NON_MATCHING:',
};
// The visibility argument a Splat label macro takes, which its body spells as a directive.
const SPLAT_VISIBILITY = '(?:global|local|weak|hidden|internal|protected)';
// What else an included `macro.inc` holds: its include guard and register aliases.
const SPLAT_INCLUDE_LINE =
  /^(?:\.ifndef[ \t\r]+[\w.$]+|\.endif|\.internal[ \t\r]+[\w.$]+|\.set[ \t\r]+_MACRO_INC_GUARD[ \t\r]*,[ \t\r]*1|\.set[ \t\r]+[\w.$]+[ \t\r]*,[ \t\r]*\$f?\d+)$/i;
// The directives spimdisasm writes in a Splat file that place, mark or hold data, and leave the
// section and the symbols where they are.
const SPLAT_OWN_DIRECTIVE =
  /^(?:\.set[ \t\r]+(?:noat|at|noreorder|reorder|gp=\d+|fp=\d+|mips\d+(?:r\d+)?)|\.(?:align|balign|p2align)[ \t\r]+[1-9]\d*|\.late_rodata_alignment[ \t\r]+\d+|\.(?:globl|global|local|weak|type|size|ent|end|aent|frame|mask|fmask|file|ident|option|abicalls|gnu_attribute)\b.*|\.include[ \t\r]+"[^"\\]*"|(?:endlabel|enddlabel)[ \t\r]+[^ \t\r,]+)$/i;
// A Splat label macro's header, as Splat's `macro.inc` writes it: the label, and the default
// visibility or size its body spells.
const SPLAT_MACRO_HEADER = /^\.macro[ \t\r]+(\w+)[ \t\r]+label(?:[ \t\r]*,[ \t\r]*(?:visibility=global|size=1))?$/i;
/** Whether a section may hold read-only data at a neighbour's address: one `dataSectionKind` places
 *  as read-only, or one it does not place at all (`.rodata.cst4`) that is no code section. */
const mayHoldReadOnly = (section: string): boolean => {
  const kind = dataSectionKind(section);
  return kind === 'rodata' || (kind === undefined && !/^\.text(?:\.|$)/.test(section));
};
/** A number as gas reads one: hex, octal or decimal, signed, in parentheses or shifted right
 *  (spimdisasm's `(0x80010000 >> 16)`) or masked (`(0x80010698 & 0xFFFF)`), or undefined for any
 *  other spelling, a safe integer's only. Two operators outside parentheses are undefined: gas's
 *  precedence among them is not modelled. */
function gasNumber(text: string): number | undefined {
  const t = text.replace(/[ \t\r]/g, '');
  if ((t.replace(/\([^()]*\)/g, '').match(/&|>>/g) ?? []).length > 1) {
    return undefined;
  }
  const mask = t.match(/^(.+)&(0x[0-9a-f]+|\d+)$/i);
  if (mask !== null) {
    const v = gasNumber(mask[1]);
    const m = gasNumber(mask[2]);
    return v === undefined || m === undefined ? undefined : Number(BigInt(v) & BigInt(m));
  }
  const shift = t.match(/^(.+)>>(\d+)$/);
  if (shift !== null) {
    const v = gasNumber(shift[1]);
    return v === undefined ? undefined : Math.floor(v / 2 ** Number(shift[2]));
  }
  if (t.startsWith('(') && t.endsWith(')')) {
    return gasNumber(t.slice(1, -1));
  }
  const m = t.match(/^([+-]?)(?:0x([0-9a-f]+)|0b([01]+)|(0[0-7]*)|([1-9]\d*))$/i);
  if (m === null) {
    return undefined;
  }
  const v: number =
    m[2] !== undefined
      ? parseInt(m[2], 16)
      : m[3] !== undefined
        ? parseInt(m[3], 2)
        : m[4] !== undefined
          ? parseInt(m[4], 8)
          : parseInt(m[5], 10);
  return Number.isSafeInteger(v) ? (m[1] === '-' ? -v : v) : undefined;
}
// A symbol, plus or minus a number: an operand that names an address, which the neighbour checks read.
const NAMED = /^[A-Za-z_.$][\w.$]*(?:[ \t\r]*[+-][ \t\r]*(?:0x[0-9a-f]+|\d+))?$/i;
/** A statement's operands, split at the commas outside parentheses and quotes. */
function operandsOf(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      quoted = !(c === '"' && text[i - 1] !== '\\');
    } else if (c === '"') {
      quoted = true;
    } else if (c === '(') {
      depth++;
    } else if (c === ')') {
      depth--;
    } else if (c === ',' && depth === 0) {
      out.push(asciiTrim(cur));
      cur = '';
      continue;
    }
    cur += c;
  }
  return [...out, asciiTrim(cur)].filter((o) => o !== '');
}
/** THE ADDRESSES AN INSTRUCTION BUILDS FROM NUMBERS, no symbol named: the upper half a `lui` sets,
 *  the word an `li`/`la` loads, a `%hi`/`%lo` of a number, and a number no 16-bit field holds,
 *  which gas expands with its upper half (`swc1 $f12, 0x80010000` is `lui at, 0x8001` and the
 *  store); `'unknown'` where an operand is spelled past what this reads (`0x8001 << 16`). */
function rawAddress(statement: string): number[] | 'unknown' {
  const m = statement.match(/^(\S+)(?:[ \t\r]+(.*))?$/);
  const mnemonic = (m?.[1] ?? '').toLowerCase();
  const out: number[] = [];
  for (const o of operandsOf(m?.[2] ?? '')) {
    if (/^\$\w+$/.test(o)) {
      continue; // a register
    }
    const rel = o.match(/^%(hi|lo)\((.*?)\)(?:[ \t\r]*\([ \t\r]*\$\w+[ \t\r]*\))?$/i);
    if (rel !== null) {
      if (NAMED.test(asciiTrim(rel[2]))) {
        continue;
      }
      const v = gasNumber(rel[2]);
      if (v === undefined) {
        return 'unknown';
      }
      out.push(v >>> 0);
      continue;
    }
    const based = o.match(/^(.*?)\([ \t\r]*\$\w+[ \t\r]*\)$/);
    const n = asciiTrim(based?.[1] ?? o);
    if (n === '' || NAMED.test(n)) {
      continue;
    }
    const v = gasNumber(n);
    if (v === undefined) {
      return 'unknown';
    }
    if (mnemonic === 'lui') {
      out.push((v & 0xffff) * 0x10000);
    } else if (/^d?l[ia]$/.test(mnemonic) || v < -0x8000 || v > 0xffff) {
      out.push(v >>> 0);
    }
  }
  return out;
}
// The byte width of each data directive that emits numbers or names.
const DATA_WIDTH: Readonly<Record<string, number>> = {
  byte: 1,
  half: 2,
  hword: 2,
  short: 2,
  '2byte': 2,
  word: 4,
  '4byte': 4,
  long: 4,
  dword: 8,
  '8byte': 8,
  quad: 8,
};
// The directives gas on MIPS aligns to their width before their first operand (`.2byte` and its
// kin are never aligned).
const AUTO_ALIGN: Readonly<Record<string, number>> = {
  half: 2,
  hword: 2,
  short: 2,
  word: 4,
  long: 4,
  float: 4,
  dword: 8,
  quad: 8,
  double: 8,
};
// In a data stream: a byte of a word the linker writes.
const LINKED = -1;
// The most data bytes a file may spell before this reader stops reading it.
const MAX_STREAM_BYTES = 1 << 20;
/** THE BYTES A DATA DIRECTIVE EMITS, big-endian, where every operand is a plain number, a name, a
 *  float or a string: a name's bytes are the linker's (`LINKED`). `'unknown'` for anything else (an
 *  expression, `.fill`, a `.space` past 64 KiB). */
function dataBytes(line: string): number[] | 'unknown' {
  const m = line.match(/^\.(\w+)(?:[ \t\r]+(.*))?$/);
  const kind = (m?.[1] ?? '').toLowerCase();
  const ops = operandsOf(m?.[2] ?? '');
  const width = DATA_WIDTH[kind];
  const out: number[] = [];
  if (width !== undefined) {
    for (const o of ops) {
      if (NAMED.test(o)) {
        out.push(LINKED, ...Array<number>(width - 1).fill(LINKED));
        continue;
      }
      const v = gasNumber(o);
      if (v === undefined || !Number.isSafeInteger(v) || Math.abs(v) >= 2 ** Math.min(8 * width, 53)) {
        return 'unknown';
      }
      let big = BigInt.asUintN(8 * width, BigInt(v));
      const bytes: number[] = [];
      for (let k = 0; k < width; k++, big >>= 8n) {
        bytes.unshift(Number(big & 0xffn));
      }
      out.push(...bytes);
    }
    return out;
  }
  if (kind === 'float' || kind === 'double') {
    for (const o of ops) {
      const v = Number(o);
      if (!/^[+-]?(?:\d|\.\d)/.test(o) || !Number.isFinite(v)) {
        return 'unknown';
      }
      const hex = directiveBits(kind, v);
      for (let i = 0; i < hex.length; i += 2) {
        out.push(Number.parseInt(hex.slice(i, i + 2), 16));
      }
    }
    return out;
  }
  if (/^(?:ascii|asciz|asciiz|string)$/.test(kind)) {
    for (const o of ops) {
      const str = o.match(/^"((?:[^"\\]|\\.)*)"$/);
      if (str === null) {
        return 'unknown';
      }
      const body = str[1].replace(/\\([0-7]{1,3}|x[0-9a-f]{1,2}|.)/gi, (_, e: string) => {
        const c = /^[0-7]/.test(e)
          ? Number.parseInt(e, 8) & 0xff
          : /^x/i.test(e)
            ? Number.parseInt(e.slice(1), 16)
            : ({ n: 10, t: 9, r: 13, b: 8, f: 12, '\\': 92, '"': 34, "'": 39 } as Record<string, number>)[e];
        return c === undefined ? '￿' : String.fromCharCode(c);
      });
      if (body.includes('￿') || [...body].some((c) => c.charCodeAt(0) > 0xff)) {
        return 'unknown';
      }
      for (const c of body) {
        out.push(c.charCodeAt(0));
      }
      if (kind !== 'ascii') {
        out.push(0);
      }
    }
    return out;
  }
  if (/^(?:space|skip|zero)$/.test(kind)) {
    const n = gasNumber(ops[0] ?? '');
    const fill = ops[1] === undefined ? 0 : gasNumber(ops[1]);
    if (n === undefined || fill === undefined || ops.length > 2 || n < 0 || n > 0x10000) {
      return 'unknown';
    }
    return Array<number>(n).fill(fill & 0xff);
  }
  return 'unknown';
}
/** A data section's bytes as this file emits them, from offset 0 of its part of the section, which
 *  the linker places word-aligned: zero bytes are left out. */
interface DataStream {
  off: number;
  bytes: Map<number, number>;
}
/** The numbers the aligned words of a data stream spell, each a possible address that names no
 *  symbol. A word the linker writes holds a name, which the neighbour checks read. */
function streamNumbers(stream: DataStream): number[] {
  const words = new Set([...stream.bytes.keys()].map((o) => o - (o % 4)));
  const out: number[] = [];
  for (const w of words) {
    const bytes = [0, 1, 2, 3].map((k) => stream.bytes.get(w + k) ?? 0);
    if (!bytes.includes(LINKED)) {
      out.push(bytes.reduce((a, b) => a * 0x100 + b, 0));
    }
  }
  return out;
}
// A statement naming a symbol only to mark or describe it, never to read or write its bytes.
const MARKS_SYMBOL = /^(?:dlabel|enddlabel|nonmatching|\.size|\.type|\.globl|\.global)\b/i;
// A statement that only defines a label where it stands: it names the symbol, and reads or writes
// nothing.
const DEFINES_LABEL = /^(?:(?:glabel|jlabel|alabel)[ \t\r]+[^ \t\r]+|[A-Za-z_.$][\w.$]*:)$/i;
// The loads by which another function may name a read-only neighbour of the entry: they read bytes,
// and form no address the text keeps.
const SPLAT_LOAD = /^(?:lui|lb|lbu|lh|lhu|lw|lwl|lwr|lwu|ld|ldl|ldr|lwc1|ldc1)$/i;

/** WHAT THE LINES OUTSIDE THE FUNCTION READ DO WITH ITS READ-ONLY ENTRIES. spimdisasm migrates an
 *  entry into a function's file only when that function is its one reader, but the text handed in
 *  may hold more than one function (`--name` picks one) or data that points at the entry, and then
 *  the entry is an object something else may write. So an entry is no literal where any statement
 *  outside the function's slice (`glabel NAME` to its `endlabel` or the next `glabel`, as
 *  `parseSplatMips` slices it; the whole text when there is none) names it other than to mark it
 *  (`MARKS_SYMBOL`), or where any statement outside the function's instructions names any symbol the
 *  text defines in read-only data (a `dlabel`, a plain label, an `=`; where `.popsection` or
 *  `.previous` leaves the section unknown, every symbol defined there) other than by a mark or, in
 *  another function, a load or `%hi`; or where the file holds text spimdisasm does not write (a
 *  conditional, a user macro, a repeat, a section stack, a symbol set to a value), or an address
 *  built from a number near the entry (`rawAddress`): an address
 *  formed from a neighbour, or a `.word` holding one, may reach the entry at an offset. The
 *  function's own instructions are the reader's to check (frontend/mips.ts `splatEntryEscapes`). */
function readOnlyUsesOutside(
  expanded: readonly SplatLine[],
  name: string,
  entries: ReadonlyMap<string, number>,
): { readOnly: ReadonlySet<string>; escapes: ReadonlyMap<string, string> } {
  const lines = expanded.map((l) => l.text);
  const readOnly = new Set<string>();
  // THE TEXT MUST BE AS SPIMDISASM WRITES IT for its sections and symbols to be read off its lines:
  // instructions and data under the instruction-comment prefix, Splat's label macros, `NAME:`
  // labels, `.section` switches and the directives that place or mark data (`SPLAT_OWN_DIRECTIVE`),
  // and an included `macro.inc` that defines only Splat's macros as Splat writes them. Anything else
  // (a conditional, a user macro or its call, a repeat, `.pushsection`, a symbol set to a value)
  // may place a symbol or switch a section where this reader cannot see, and makes every entry of
  // the file an object (`opaque`). An `.include` whose text is not in hand leaves the section
  // unknown until the next switch, and a symbol defined there counts as read-only; what such a file
  // itself defines (a macro shadowing a mnemonic, a symbol alias) is the gap frontend/splat.ts
  // already names for an unread include, and is not read here.
  let cur: string | null = '.text';
  let inMacro: string | undefined;
  // whether an include defined Splat's guard, an absolute symbol the file must not name
  let guarded = false;
  let opaque: string | undefined;
  const raws: string[] = [];
  // each data section's bytes, as `dataBytes` spells them, and the symbols data sections define
  const streams = new Map<string, DataStream>();
  const dataSymbols = new Set<string>();
  let spelled = 0;
  for (const { text: raw, from } of expanded) {
    const sts = CONTROL_BYTE.test(raw) ? null : splatStatements(raw);
    for (const st of sts ?? [raw]) {
      const line = bareStatement(st);
      if (line === '' || opaque !== undefined) {
        continue;
      }
      if (from !== undefined) {
        const macro = line.match(SPLAT_MACRO_HEADER)?.[1];
        if (/^\.(?:set|ifndef|internal)[ \t\r]+_MACRO_INC_GUARD\b/i.test(line)) {
          guarded = true;
        }
        if (macro !== undefined && inMacro === undefined && SPLAT_MACROS.test(macro)) {
          inMacro = macro.toLowerCase();
        } else if (/^\.endm$/i.test(line) && inMacro !== undefined) {
          inMacro = undefined;
        } else if (
          inMacro !== undefined
            ? !SPLAT_MACRO_BODY.test(line) && SPLAT_MACRO_LABEL[inMacro] !== line
            : !SPLAT_INCLUDE_LINE.test(line)
        ) {
          opaque = `includes '${line}'`;
        }
        continue;
      }
      if (guarded && /\b_MACRO_INC_GUARD\b/.test(line)) {
        opaque = `holds '${line}', which names the include guard, an absolute symbol`;
        continue;
      }
      // an instruction: a prefixed line led by a mnemonic, which defines nothing (`/* … */ RO_N:` and
      // `/* … */ dlabel RO_N` are definitions however they are prefixed)
      const insn = asciiTrim(st).match(INSN_LINE);
      if (
        insn !== null &&
        /^[a-z][a-z0-9.]*$/i.test(insn[2]) &&
        !SPLAT_MACROS.test(insn[2]) &&
        !/^[=:]/.test(asciiTrim(insn[3]))
      ) {
        raws.push(line);
        continue;
      }
      const sw = line.match(SECTION_SWITCH);
      if (sw !== null) {
        const kind = sw[1].toLowerCase();
        if (/^(?:pushsection|popsection|previous|subsection)$/.test(kind)) {
          opaque = `holds '${line}'`;
        } else {
          const arg = asciiTrim(sw[2])
            .split(/[ \t\r,]/)[0]
            .replace(/^"|"$/g, '');
          // a section flagged executable (`"ax"`) holds code whatever its name: Splat flags only `.text`
          if (kind === 'section' && /,[ \t\r]*"[^"]*x[^"]*"/i.test(sw[2]) && !/^\.text(?:\.|$)/.test(arg)) {
            opaque = `holds '${line}'`;
          }
          cur = kind === 'section' ? arg : `.${kind}`;
        }
        continue;
      }
      if (INCLUDE_STATEMENT.test(line)) {
        cur = null; // its text is not in hand
        continue;
      }
      const label = line.match(
        new RegExp(
          `^(dlabel|glabel|jlabel|alabel|ehlabel|nonmatching)[ \\t\\r]+([^ \\t\\r,]+)(?:[ \\t\\r]*,[ \\t\\r]*(\\w+))?$`,
        ),
      );
      const visible = label?.[3] === undefined || new RegExp(`^${SPLAT_VISIBILITY}$`).test(label[3]);
      const defined =
        label === null
          ? line.match(/^([A-Za-z_.$][\w.$]*):$/)?.[1]
          : label[1] !== 'nonmatching'
            ? visible
              ? label[2]
              : undefined
            : /^(?:0x[0-9a-f]+|\d+)?$/i.test(label[3] ?? '')
              ? `${label[2]}.NON_MATCHING`
              : undefined;
      if (DATA_DIRECTIVE.test(line)) {
        const bytes =
          cur === null || dataSectionKind(cur) === undefined
            ? undefined
            : line.length > MAX_STREAM_BYTES
              ? 'unknown'
              : dataBytes(line);
        if (bytes === undefined) {
          opaque = `holds '${line}' outside a data section, which may be an instruction this reader does not see`;
        } else if (bytes === 'unknown') {
          opaque = `holds '${line}', whose bytes this reader does not spell`;
        } else {
          const stream = streams.get(cur!) ?? { off: 0, bytes: new Map<number, number>() };
          const to = AUTO_ALIGN[line.match(/^\.(\w+)/)![1].toLowerCase()] ?? 1;
          stream.off = Math.ceil(stream.off / to) * to;
          if ((spelled += bytes.length) > MAX_STREAM_BYTES) {
            opaque = `holds more than ${MAX_STREAM_BYTES} bytes of data, more than this reader spells`;
            continue;
          }
          for (const [k, b] of bytes.entries()) {
            if (b !== 0) {
              stream.bytes.set(stream.off + k, b);
            }
          }
          stream.off += bytes.length;
          streams.set(cur!, stream);
        }
        continue;
      }
      const align = line.match(/^\.(align|balign|p2align)(?:[ \t\r]+(\d+))?/i);
      if (align !== null && cur !== null && streams.has(cur)) {
        // gas's `.align n` on MIPS, like `.p2align n`, is to 2^n bytes; `.balign n` to n
        const to = Math.max(
          align[1].toLowerCase() === 'balign' ? Number(align[2] ?? 1) : 2 ** Number(align[2] ?? 0),
          1,
        );
        const stream = streams.get(cur)!;
        stream.off = Math.ceil(stream.off / to) * to;
      }
      if (defined !== undefined) {
        if (cur === null || mayHoldReadOnly(cur)) {
          readOnly.add(defined);
        }
        if (cur === null || dataSectionKind(cur) !== undefined) {
          dataSymbols.add(defined);
        }
      } else if (!SPLAT_OWN_DIRECTIVE.test(line)) {
        opaque = `holds '${line}'`;
      }
    }
  }
  const glabel = lines.findIndex((l) =>
    new RegExp(`^[ \t\r]*glabel[ \t\r]+${escapeRegExp(name)}(?:[ \t\r]|$)`).test(l),
  );
  const anyGlabel = lines.some((l) => /^[ \t\r]*glabel\b/.test(l));
  let end = lines.length;
  for (let i = glabel + 1; glabel !== -1 && i < lines.length; i++) {
    if (/^[ \t\r]*(endlabel|glabel)\b/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const inSlice = (i: number) => (anyGlabel ? glabel !== -1 && i > glabel && i < end : true);
  const escapes = new Map<string, string>();
  let all: string | undefined;
  for (let i = 0; i < lines.length && all === undefined; i++) {
    const sts = CONTROL_BYTE.test(lines[i]) ? null : splatStatements(lines[i]);
    for (const st of sts ?? [lines[i]]) {
      const t = bareStatement(st);
      const named = t.split(/[^A-Za-z0-9_.$]+/).filter((w) => readOnly.has(w));
      if (named.length === 0 || MARKS_SYMBOL.test(t) || DEFINES_LABEL.test(t)) {
        continue;
      }
      // an instruction is a statement led by a mnemonic: no directive, no label
      const mnemonic = t.includes(':') ? undefined : t.match(/^([A-Za-z][\w.]*)(?:[ \t\r]|$)/)?.[1];
      if (mnemonic !== undefined && inSlice(i)) {
        continue;
      }
      const why = `is named outside the function by '${t}'`;
      for (const n of named) {
        if (entries.has(n) && !escapes.has(n)) {
          escapes.set(n, why);
        }
      }
      if (mnemonic === undefined || !SPLAT_LOAD.test(mnemonic)) {
        all = `may be reached through '${t}', which names the read-only entry '${named[0]}' of this file other than by a load`;
        break;
      }
    }
  }
  all ??=
    opaque === undefined
      ? undefined
      : `may be placed or reached by text this reader does not follow: the file ${opaque}`;
  if (all !== undefined) {
    for (const n of entries.keys()) {
      escapes.set(n, all);
    }
  }
  // An address built from a number (`lui $a1, 0x8001`) names no symbol, and reaches the entry where
  // its upper half and two 16-bit offsets can: spimdisasm names every address it resolves, so only
  // hand-written text spells one near an entry, and the entry it may reach is an object. An address
  // built by arithmetic (`lui 0x4000; ori 0x8000; sll 1`), like a store through a pointer the
  // function is handed, is bounded by no reader here: only that premise rules it out.
  for (const t of raws) {
    const at = rawAddress(t);
    // a jump into data runs bytes no line here decodes as instructions
    const mnemonic = t.match(/^\S+/)![0].toLowerCase();
    const intoData =
      /^(?:j|jal|b[a-z]*)$/.test(mnemonic) &&
      mnemonic !== 'break' &&
      operandsOf(t.slice(mnemonic.length)).some((o) => dataSymbols.has(o));
    for (const [n, vram] of entries) {
      if (escapes.has(n)) {
        continue;
      }
      if (intoData) {
        escapes.set(n, `may be reached by code '${t}' runs in a data section, which this reader does not decode`);
      } else if (at === 'unknown' || at.some((a) => Math.abs(a - vram) <= 0x10000)) {
        escapes.set(n, `may be reached through the address '${t}' builds, which names no symbol`);
      }
    }
  }
  for (const [section, stream] of streams) {
    const numbers = streamNumbers(stream);
    for (const [n, vram] of entries) {
      if (!escapes.has(n) && numbers.some((v) => Math.abs(v - vram) <= 0x10000)) {
        escapes.set(
          n,
          `may be reached through an address the '${section}' data spells as a number, which names no symbol`,
        );
      }
    }
  }
  return { readOnly, escapes };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The constant a Splat entry holds, read from its start: the access reads it whole, or, where the
 *  caller has proven nothing in the function reads past the access (`zeroPadded`), its first lines,
 *  if every line after them is zero. That is alignment padding spimdisasm folded into the label
 *  before it: it ends an IDO `.late_rodata` single at 8 bytes (af `RO_FLT_80916E58_jp`, `.float
 *  0.009999999776` then `.float 0`), and a gcc double in Mario Party 3's `.rodata` at 16 (`.double
 *  57.29…` then `.double 0`). An access ending inside a line (a `lwc1` of a `.double`) reads no
 *  constant the source wrote, and refuses. */
export function readSplatFloat(entry: SplatFloatEntry, bytes: 4 | 8, zeroPadded: boolean): ConstantBits {
  const size = entry.bytes.length;
  let covered = 0;
  for (const n of entry.lines) {
    if (covered >= bytes) {
      break;
    }
    covered += n;
  }
  const padding = covered === bytes && zeroPadded && entry.bytes.subarray(bytes).every((b) => b === 0);
  if (size !== bytes && !padding) {
    return { refused: `is ${size} bytes, and the access reads ${bytes}` };
  }
  const word = (k: number) => singleBits(readU32(entry.bytes, k, true));
  return { bits: bytes === 4 ? word(0) : word(0) + word(4) };
}

/** Parse Splat-dialect text into one function's `DisasmInstr[]`. When `glabel` markers are present
 *  the text is sliced to exactly `name` (an absent symbol declines LOUD — emitting some other
 *  function's body under the requested name is the silent miscompile the cardinal rule forbids);
 *  a marker-less fragment is parsed whole. Branch targets are resolved against the local-label
 *  map, so an unresolved `.L` target declines here rather than crashing deep in the frontend. */
export function parseSplatMips(asm: string, name: string, includes?: ReadonlyMap<string, string>): DisasmInstr[] {
  const expanded = expandIncludes(name, asm, includes);
  const lines = expanded.map((l) => l.text);
  const macros = definedMacros(lines);
  // A line that leaves a comment, string or character constant open hides from this reader what
  // gas assembles after it (a `*/ .macro nop` on the next line is a macro definition, measured), so
  // it declines wherever the reader reads it: before the function and inside it alike.
  // A control byte (other than TAB, and a CR closing a CRLF line) is read by gas as a statement end
  // or worse (mips-linux-gnu-as: `.globl f<NUL>.set reorder` runs the `.set reorder`), where this
  // reader keeps it inside a statement; such a line declines as well.
  const readStatements = (raw: string): string[] => {
    if (CONTROL_BYTE.test(raw)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': ${JSON.stringify(asciiTrim(raw))} holds a control byte, which gas reads as a statement ` +
          `end where this reader does not, so this reader cannot tell which statements gas assembles`,
      );
    }
    const seen = { nonAsciiCode: false };
    const sts = splatStatements(raw, seen);
    if (sts === null) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${asciiTrim(raw)}' leaves a comment, string or character constant open at the end of ` +
          `its line, so this reader cannot tell which statements gas assembles`,
      );
    }
    // gas reads a non-ASCII code point in code as a name character (`.set noreorder<U+00A0>` is an
    // unrecognised option), where JS reads several as blank space; such a line declines.
    if (seen.nonAsciiCode) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': ${JSON.stringify(asciiTrim(raw))} holds a non-ASCII character outside a comment or ` +
          `string, which gas reads as part of a name, so this reader cannot tell which statements gas assembles`,
      );
    }
    return sts;
  };
  const macroCall = (statement: string): void => {
    const call = statement.match(INSN_LINE)?.[2].toLowerCase();
    if (call !== undefined && (macros.has(call) || macros.has('*'))) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${statement}' calls '${call}', a name a \`.macro\` in this file or a file it ` +
          `includes defines, and gas ` +
          `expands the macro before it reads an instruction of that name, which this reader does not do`,
      );
    }
  };

  // Slice to the requested function: `glabel NAME` … its `endlabel`/the next `glabel`/EOF.
  const glabels: { line: number; sym: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^[ \t\r]*glabel[ \t\r]+([^ \t\r]+)/);
    if (m) {
      glabels.push({ line: i, sym: m[1] });
    }
  }
  let slice = lines;
  let sliceFrom = 0;
  if (glabels.length > 0) {
    const at = glabels.findIndex((g) => g.sym === name);
    if (at === -1) {
      throw new FrontendUnsupportedError(
        `symbol '${name}' not found in the Splat disassembly (functions present: ${glabels.map((g) => g.sym).join(', ')})`,
      );
    }
    let end = lines.length;
    for (let i = glabels[at].line + 1; i < lines.length; i++) {
      if (/^[ \t\r]*(endlabel|glabel)\b/.test(lines[i])) {
        end = i;
        break;
      }
    }
    slice = lines.slice(glabels[at].line, end);
    sliceFrom = glabels[at].line;

    // A function whose `glabel` sits inside a conditional, macro or repeated body is assembled as
    // the body is (never, under `.if 0`), which this reader does not model.
    let depth = 0;
    for (const raw of lines.slice(0, glabels[at].line)) {
      for (const st of readStatements(raw)) {
        const d = asciiTrim(st).match(LINE_DIRECTIVE)?.[1].toLowerCase();
        depth +=
          d === undefined ? 0 : /^(?:if\w*|macro|rept|irpc?)$/.test(d) ? 1 : /^(?:endif|endm|endr)$/.test(d) ? -1 : 0;
      }
    }
    if (depth !== 0) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': its \`glabel\` sits inside a conditional, macro or repeated body, which this reader ` +
          `does not model`,
      );
    }
  }

  // What an included file assembles is not the function: its `glabel`, or any statement of it
  // inside the slice (a marker-less fragment's slice is the whole text), declines.
  for (let i = sliceFrom; i < sliceFrom + slice.length; i++) {
    const from = expanded[i].from;
    if (
      from !== undefined &&
      ((glabels.length > 0 && i === sliceFrom) || readStatements(lines[i]).some((st) => bareStatement(st) !== ''))
    ) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': the included file ${from} assembles '${asciiTrim(lines[i])}' inside the function, ` +
          `which is not the function's own text`,
      );
    }
  }

  // Flatten to instructions, assigning any pending label(s) to the NEXT instruction's address.
  const instrs: DisasmInstr[] = [];
  const labelAddr = new Map<string, number>();
  let pending: string[] = [];
  const statements = slice.flatMap(readStatements);
  // the section the lines before the slice leave current: a plain `.text` / `.section .text`, or
  // anything else (not modelled: a stack form before the function reads as another section)
  let inOtherSection = false;
  // `.set reorder` lets gas fill and move delay slots itself (measured: it inserts a nop after a
  // `jr`), so a function assembled under it is not the instruction stream written. The reader
  // reads every slot as written, so it declines an instruction unless the mode is noreorder. A
  // file that never sets the mode is read as noreorder: Splat's per-function files never say it,
  // because INCLUDE_ASM sets `.set noreorder` around the `.include` (measured: wrapped so, gas
  // assembles the text's own words). The mode is known only from a literal top-level `.set
  // (no)reorder` (`reorderEffect`); any other statement off its allowlist makes it unknown until
  // the next literal one. Every statement inside a conditional, macro or repeated body does too,
  // since gas assembles the body as its condition, invocation or count says (measured: `.if 0`
  // skips a `.set noreorder`); an empty body changes nothing.
  let reorder = false as boolean | 'unknown';
  let unknownBy = '';
  let depth = 0;
  const readMode = (t: string): void => {
    const d = t.match(LINE_DIRECTIVE)?.[1].toLowerCase();
    if (d !== undefined) {
      depth += /^(?:if\w*|macro|rept|irpc?)$/.test(d) ? 1 : /^(?:endif|endm|endr)$/.test(d) ? -1 : 0;
      return;
    }
    const effect = reorderEffect(t);
    if (effect === 'unknown' || (depth !== 0 && bareStatement(t) !== '')) {
      reorder = 'unknown';
      unknownBy = t;
    } else if (effect !== 'safe') {
      reorder = effect === 'reorder';
    }
  };
  for (const raw of lines.slice(0, sliceFrom)) {
    for (const st of readStatements(raw)) {
      const t = asciiTrim(st);
      // `.set push` / `.set pop` save and restore the reorder state (measured: a `pop` back to
      // `.set reorder` before the function lets gas fill its delay slot); not modelled.
      if (/^\.set[ \t\r]+(?:push|pop)\b/i.test(t)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': '${t}' saves or restores assembler options this reader does not track`,
        );
      }
      macroCall(t);
      readMode(t);
      const sw = t.match(SECTION_SWITCH);
      if (sw) {
        inOtherSection = !isPlainText(sw);
      } else if (t.startsWith('.') && !LABEL_DEF.test(t) && !keepsSplatSection(t)) {
        inOtherSection = true;
      }
    }
  }
  for (const raw of statements) {
    const line = asciiTrim(raw);
    if (!line) {
      continue;
    }
    // `.if 0` / an addressed instruction / `.endif` assembles nothing, and a `.macro` body only
    // where it is invoked (mips-linux-gnu-as measured): read as written, the instruction was
    // lifted. A directive that decides which lines are assembled declines inside the function.
    const lineDirective = line.match(LINE_DIRECTIVE);
    if (lineDirective) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${lineDirective[0]}' inside the function changes which lines are assembled, and ` +
          `this reader reads every line as written`,
      );
    }
    readMode(line);
    if (/^(glabel|endlabel|dlabel|jlabel)\b/.test(line) || /^nonmatching\b/.test(line)) {
      continue; // function/data markers and the objdiff scratch header
    }
    const labelDef = line.match(LABEL_DEF);
    if (labelDef) {
      pending.push(labelDef[1]);
      continue;
    }
    // Instructions are read as one run of `.text`: one under a `.section .rodata` (or any other
    // section) is not in the function's code (mips-linux-gnu-as: `.section .rodata` / an addressed
    // `addiu` / `.text` assembles no `addiu` there). A switch to plain `.text` is read; the stack and
    // subsection forms are not modelled and decline.
    const sw = line.match(SECTION_SWITCH);
    if (sw) {
      if (/^(?:pushsection|popsection|previous|subsection)$/i.test(sw[1])) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': '${line}' switches section in a way this reader does not model`,
        );
      }
      inOtherSection = !isPlainText(sw);
      continue;
    }
    if (/^\.set[ \t\r]+(?:push|pop)\b/i.test(line)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${line}' saves or restores assembler options this reader does not track`,
      );
    }
    // Inside the function, a directive that can emit bytes between instructions: a move of the
    // location counter (`.set ., .+4`, `. = …`, measured: a nop in the delay slot) or an
    // alignment (measured: `.balign 16` after a `jr` puts two nops before its delay slot). The
    // fill is not modelled, so each declines.
    if (
      /^\.(?:set|equ|eqv|equiv)[ \t\r]+(?:\.|"\.")[ \t\r]*,/i.test(line) ||
      /^\.[ \t\r]*=/.test(line) ||
      /^\.\w*align\w*\b/i.test(line)
    ) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${line}' inside the function can emit fill between instructions, which this ` +
          `reader does not model`,
      );
    }
    if (line.startsWith('.')) {
      // A data directive in the code stream could hide an instruction/effect — decline; other
      // bookkeeping directives (`.set`, `.align`, `.section`…) are transparent and skipped.
      if (DATA_DIRECTIVE.test(line)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': data directive '${line}' in the code stream — skipping it would silently delete its effect`,
        );
      }
      // any directive not known to keep the section (`.sbss`, `.struct 0`, `.offset 0`, an
      // `.include`, measured for the first three) leaves the instructions after it outside `.text`
      if (!keepsSplatSection(line)) {
        inOtherSection = true;
      }
      continue;
    }
    macroCall(line);
    const m = line.match(INSN_LINE);
    if (m && reorder === true) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${line}' is assembled under \`.set reorder\`, where gas fills delay slots itself`,
      );
    }
    if (m && inOtherSection) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${line}' is assembled into another section than the function's \`.text\``,
      );
    }
    if (m && reorder === 'unknown') {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${unknownBy}' may set the reorder mode (it is not a literal top-level ` +
          `\`.set (no)reorder\` nor a statement known to leave the mode alone), and no \`.set noreorder\` follows ` +
          `it, so this reader cannot tell whether gas fills the delay slots itself`,
      );
    }
    if (!m) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': unrecognised line in the Splat disassembly: '${line}'`,
      );
    }
    const addr = parseInt(m[1], 16);
    const mnemonic = m[2];
    // A data directive carrying an instruction-comment prefix (`/* … */ .word …`) would otherwise
    // be decoded as a mnemonic and silently become an opaque — decline it like the bare form.
    if (DATA_DIRECTIVE.test(mnemonic)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': data directive '${mnemonic}' in the code stream — skipping it would silently delete its effect`,
      );
    }
    // A block comment is whitespace to gas wherever it sits in the operands, so it is read as a
    // space here, before any operand is cut out or read: Splat writes one after an instruction it
    // did not attribute to the compiler (`lw $v0, 0x8($a0) /* handwritten instruction */`, 140 lines
    // in marioparty3's OS asm, `addi $t7, $a1, 0x20 /* … */` in af's). Read as part of the operand it
    // would hide the memory shape, or the rest of an expression (`0x8 /* x */ + 1 /* y */`, gas 9).
    // The statement reader has already closed every comment, so the first `*\/` after a `/*` is that
    // comment's end.
    const operands = asciiTrim(m[3].replace(/\/\*.*?\*\//g, ' '));
    const normalized = operands ? splitOperands(operands).map((o) => normalizeOperand(name, o)) : [];
    const ops = normalized.map((n) => n.op);
    // At most one relocation per instruction — the same invariant disasm.ts enforces on objdump
    // output, and for the same reason: two would leave one symbol standing for the other's operand.
    const relocs = normalized.map((n) => n.reloc).filter((r): r is DisasmReloc => r !== undefined);
    if (relocs.length > 1) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': two relocation operands on one instruction ('${mnemonic}' at ` +
          `0x${addr.toString(16)}): '${relocs[0].sym}' and '${relocs[1].sym}'`,
      );
    }
    // addi/addiu SIGN-EXTEND their 16-bit immediate; Splat may spell the low half of a materialised
    // constant as an unsigned mask (`(0x8000ABCD & 0xFFFF)` = 0xABCD), so re-sign it here to match
    // the hardware — and the objdump path, which prints the already-signed value. Zero-extending ops
    // (ori/andi/xori) and lui keep the unsigned value, so they are deliberately excluded.
    // Every literal spelling is re-signed, `0XFFFF` too. `slti`/`sltiu` sign-extend the same field
    // (`sltiu` then compares unsigned against the extended word): `slti $v0, $a0, 0xFFFF` encodes
    // `slti v0,a0,-1`. A value no 16-bit field holds is gas's "operand 3 out of range" on all four,
    // and refuses rather than being masked (`addiu $v0, $a0, 0x10000` is not `a0 + 0`).
    const field = SIGNED_FIELD.test(mnemonic) && ops.length === 3 ? gasIntLiteral(ops[2]) : null;
    if (field !== null) {
      if (field < -0x8000 || field > 0xffff) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': '${mnemonic}' at 0x${addr.toString(16)} has the immediate '${ops[2]}', ` +
            `which its 16-bit field does not hold`,
        );
      }
      ops[2] = String(signExtend16(field));
    }
    // The other fields an immediate fills hold what gas lets them, and anything else is gas's
    // "operand N out of range" too (`mips-linux-gnu-as -march=r4300`): `lui $v0, 0x10000`,
    // `andi $v0, $a0, -1`, `sll $v0, $a0, 32`. An input the assembler refuses has no encoding to
    // lift, so it refuses here as well. A `%lo`
    // operand is the relocation's to fill, and its immediate here is the signed low half.
    const bounded = relocs.length === 0 ? UNSIGNED_FIELD[mnemonic] : undefined;
    const at = mnemonic === 'lui' ? 1 : 2;
    const fieldValue = bounded !== undefined && ops.length === at + 1 ? gasIntLiteral(ops[at]) : null;
    if (bounded !== undefined && fieldValue !== null && (fieldValue < 0 || fieldValue > bounded)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${mnemonic}' at 0x${addr.toString(16)} has the immediate '${ops[at]}', ` +
          `which its field (0..${bounded}) does not hold`,
      );
    }
    for (const l of pending) {
      labelAddr.set(l, addr);
    }
    pending = [];
    instrs.push({ addr, mnemonic, ops, reloc: relocs[0] });
  }

  // Resolve every branch/jump's target label to an address. A target that is not a local label of
  // this function — an unresolvable `.L`, or a bare symbol (`j func` tail call) — declines LOUD
  // rather than leaving `target` undefined for the frontend to crash on (`succ(undefined)`).
  for (const ins of instrs) {
    if (!isBranchMnemonic(ins.mnemonic)) {
      continue;
    }
    const label = ins.ops[ins.ops.length - 1];
    const t = label !== undefined ? labelAddr.get(label) : undefined;
    if (t === undefined) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': branch/jump target '${label ?? ''}' is not a local label in this function ` +
          `(tail call / cross-function branch not modelled)`,
      );
    }
    ins.target = t;
  }
  return instrs;
}

// A control transfer whose last operand is a code-label target: `b`, `j`, and the conditional
// branches (`beq`/`bnez`/`bc1f`…). NOT `jal`/`jalr` (calls) or `jr` (register) — the MIPS frontend
// owns those declines; `break` is a trap, not a branch.
const isBranchMnemonic = (mn: string): boolean => mn === 'j' || (mn[0] === 'b' && mn !== 'break');

/** The instructions whose 16-bit immediate field the hardware sign-extends. */
const SIGNED_FIELD = /^(addi|addiu|slti|sltiu)$/;

/** The largest value of the zero-extended immediate fields gas assembles, by mnemonic: the 16-bit
 *  logical immediates and `lui`'s upper half, and the 5-bit shift amount. Each bound is gas's own,
 *  `mips-linux-gnu-as -march=r4300` refusing one past it and any negative. */
const UNSIGNED_FIELD: Readonly<Record<string, number>> = {
  andi: 0xffff,
  ori: 0xffff,
  xori: 0xffff,
  lui: 0xffff,
  sll: 31,
  srl: 31,
  sra: 31,
};

// Re-sign a raw 16-bit immediate: a value with bit 15 set becomes negative (two's complement),
// matching how addi/addiu/slti/sltiu sign-extend the field. A value already ≤ 0x7FFF is unchanged.
function signExtend16(n: number): number {
  const v = n & 0xffff;
  return v & 0x8000 ? v - 0x10000 : v;
}

// Split an operand list on top-level commas (commas inside `(...)` — a memory operand or a
// constant expression — do not separate operands).
function splitOperands(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
    }
    if (ch === ',' && depth === 0) {
      out.push(asciiTrim(cur));
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (asciiTrim(cur)) {
    out.push(asciiTrim(cur));
  }
  return out;
}

/** A COPROCESSOR-1 REGISTER, in every spelling either MIPS dialect writes. THE ONE COPY: this
 *  reader decides which tokens keep the `$` sigil and `frontend/mips.ts` passes the same object as
 *  `OpaquePolicy.fpReg`, so the two questions — "does this survive normalisation with its sigil?"
 *  and "is this the FPU's file?" — are answered by one predicate. Two copies are sequenced rather
 *  than merely duplicated: widening the frontend's alone changes nothing, because this one has
 *  already stripped the token, and widening this one alone hands the frontend a sigil its own
 *  predicate rejects. Each half is silent on its own and the result is an opaque on a register in
 *  a file nothing models.
 *
 *  Why the sigil: objdump writes a GPR bare (`v0`) and an FPU register with the sigil (`$f12`), so
 *  an FPU register is the one operand shape this reader must NOT strip, or the two dialects hand
 *  the frontend two different spellings of the same register. It is REQUIRED rather than optional
 *  because the bare form is indistinguishable from an objdump branch target, which is also bare
 *  lower-case hex (`f4`, `fa0`).
 *
 *  The spellings, and all three are live in the trees: objdump's numbers (`$f12`), this dialect's
 *  o32 ABI names (`$ft2`, `$fv0`, `$fa0`, `$fs0`), and the trailing `f` those names take for the
 *  ODD HALF of a double-precision pair (`$ft0f`, `$fa1f`). `$fp` is the frame pointer and is
 *  stripped like any GPR: the digit is what decides, and it is what excludes it.
 *
 *  Across every `$`-token in the three MIPS `asm/` trees this matches 52 tokens and every one is an
 *  FPU register:
 *  `grep -rhoE '\$[A-Za-z0-9_]+' apps/benchmark/checkouts/{af,marioparty3,snowboardkids2-decomp}/asm
 *   | sort -u | grep -icE '^\$f[vats]?[0-9]+f?$'` */
export const MIPS_FP_REG = /^\$f[vats]?\d+f?$/i;

/** The o32 ABI names of the EVEN FPU registers, by register number — the only ones a
 *  single-precision arithmetic instruction names under the FR=0 register model these compilers
 *  target. Read off the instruction words, not a manual: over 9,981 `add.s`/`sub.s`/`mul.s`/`div.s`
 *  lines in the `af` and `marioparty3` trees, decoding each word's `fd`/`fs`/`ft` fields gives every
 *  name one number and no name two. */
const O32_FP_NAMES: ReadonlyMap<string, number> = new Map([
  ['fv0', 0],
  ['fv1', 2],
  ['ft0', 4],
  ['ft1', 6],
  ['ft2', 8],
  ['ft3', 10],
  ['fa0', 12],
  ['fa1', 14],
  ['ft4', 16],
  ['ft5', 18],
  ['fs0', 20],
  ['fs1', 22],
  ['fs2', 24],
  ['fs3', 26],
  ['fs4', 28],
  ['fs5', 30],
]);

/** An FPU register token, in either dialect's spelling, as the ONE key both dialects share — the
 *  objdump number (`$fa0` and `$f12` are both `$f12`) — or null for anything this does not name: a
 *  GPR, or an ODD half (`$f13`, `$fa0f`), which only a double-precision value or a word move uses.
 *  A key is what the SSA builder names a register by, so two spellings of one register that did
 *  not meet here would be two variables. */
export function mipsEvenFpKey(tok: string): string | null {
  if (!MIPS_FP_REG.test(tok)) {
    return null;
  }
  const bare = tok.slice(1).toLowerCase();
  const num = /^f\d+$/.test(bare) ? Number(bare.slice(1)) : O32_FP_NAMES.get(bare);
  return num !== undefined && num < 32 && num % 2 === 0 ? `$f${num}` : null;
}

// Rewrite one Splat operand into the canonical objdump spelling the frontend consumes: strip the
// `$` register sigil (except on an FPU register, where objdump keeps it), fold a memory operand's
// displacement expression, evaluate a bare constant expression, split a `%hi`/`%lo` reference into
// an immediate plus its record, decline a PIC one.
function normalizeOperand(name: string, op: string): { op: string; reloc?: DisasmReloc } {
  // `%hi(SYM)` / `%lo(SYM + N)` / `%lo(SYM)(base)` — a global's address. Becomes the relocation
  // record an object file would carry plus the immediate the instruction really encodes, so the
  // frontend folds this dialect through the same path as objdump; NOT declined like the PIC relocs.
  // The addend is a constant expression like any other here, so its RADIX is {@link evalConst}'s
  // question rather than this pattern's — {@link refuseOctal} says why the placement is the rule.
  const hilo = op.match(
    /^%(hi|lo)\([ \t\r]*([A-Za-z_.$][\w.$]*)[ \t\r]*(?:([+-])[ \t\r]*(0x[0-9a-fA-F]+|\d+))?[ \t\r]*\)(?:\((\$?[A-Za-z]\w*)\))?$/,
  );
  if (hilo) {
    const addend = hilo[4] ? evalConst(name, hilo[4]) * (hilo[3] === '-' ? -1 : 1) : 0;
    const imm = hilo[1] === 'hi' ? ((addend + 0x8000) >> 16) & 0xffff : (addend << 16) >> 16;
    const reloc: DisasmReloc = { type: hilo[1] === 'hi' ? 'R_MIPS_HI16' : 'R_MIPS_LO16', sym: hilo[2], addend: 0 };
    return { op: hilo[5] ? `${imm}(${registerToken(name, hilo[5], op)})` : String(imm), reloc };
  }
  // A `%hi`/`%lo` the pattern above did NOT convert is still a relocation operand, and the paths
  // below it read an operand as arithmetic: `%lo(0x800A1234)($v0)` matches the memory-operand shape
  // and `evalConst` drops the tokens it does not know, so the displacement becomes the bare number
  // and the access lifts as an index into the base register. A bare `%hi(…)` falls through to
  // `plain` and the frontend refuses it one level down as a non-numeric immediate; refusing here
  // says instead that what it saw was a relocation.
  if (HILO_OP.test(op)) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': relocation operand '${op}' — this reader resolves a '%hi'/'%lo' half ` +
        `only against a symbol ('SYM' or 'SYM ± <integer>'), and will not treat one it cannot ` +
        `resolve as arithmetic`,
    );
  }
  if (RELOC_OP.test(op)) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': relocation operand '${op}' (small-data / PIC data access) — not modelled`,
    );
  }
  const plain = (v: string) => ({ op: v });
  // Memory operand `DISP(base)` — base is a register (letter-first), DISP a constant/expression.
  // The displacement is an address addend, and gas adds it in a 32-bit address: `evalConst` gives a
  // value in [2^31, 2^32) as that positive number, and gas encodes `lw $v0, 0xFFFFFFFC($a0)` and
  // `lh $v0, (0xFFFFFFFE | 0)($a0)` as `-4(a0)` and `-2(a0)` (mips-linux-gnu-as -march=r4300
  // -mabi=32), so it is re-signed to the word here, where read unsigned it lifted `a0[1073741823]`.
  const mem = op.match(/^(.*)\([ \t\r]*(\$?[A-Za-z]\w*)[ \t\r]*\)$/);
  if (mem) {
    const disp = asciiTrim(mem[1]);
    const off = disp === '' ? '0' : String(evalConst(name, disp) | 0);
    return plain(`${off}(${registerToken(name, mem[2], op)})`);
  }
  // A bare constant expression (`(0x660104 >> 16)`) — the assembler's hi/lo literal split.
  if (op.startsWith('(')) {
    return plain(String(evalConst(name, op)));
  }
  // The one path that hands an operand on UNREAD, to a reader somewhere else: `addiu`/`addi`'s
  // re-sign above is one, the MIPS frontend's `parseImm` another, and neither is told the radix, so
  // a leading-zero immediate stops here — `addiu $v0, $a0, 020` lifted as `a0 + 20` against the
  // assembler's 16.
  if (OCTAL_MAGNITUDE.test(op) && gasIntLiteral(op) === null) {
    refuseOctal(name, op, op);
  }
  return plain(MIPS_FP_REG.test(op) ? op : registerToken(name, op, op));
}

/** The O32 general registers by ABI name — the one spelling of a GPR the MIPS frontend reads, and
 *  the names objdump prints (`s8` and `fp` are both `$30`). Exported so `frontend/mips.ts` refuses
 *  every other token it is asked to read as a register by the same list. */
export const O32_GPR_NAME = /^(zero|at|v[01]|a[0-3]|t[0-9]|s[0-8]|k[01]|gp|sp|fp|ra)$/;

/** A GPR token as the frontend reads it: `$a0` becomes `a0`, objdump's spelling. ONLY a named
 *  register loses its sigil. To gas a register is `$name` or `$N` and a bare word is a symbol or a
 *  literal, so stripping every `$` would make two operands one text: `sll $v0, $a0, $2` (gas
 *  `sllv v0,a0,v0`) read as `a0 << 2`. A numbered register keeps its sigil, which no immediate
 *  reader and no register name accepts, so it refuses where it is used (over the three Splat trees
 *  a numbered operand is only a coprocessor register: `cfc1`/`ctc1`'s `$31`, filed by its mnemonic,
 *  and hand-written `mfc0`/`mtc0`, which refuse). A register NAME written bare is refused here:
 *  gas reads `a0` as a symbol (`addu $v0, a0, $a1` is "operand 2 must be constant", `lw $v0, 4(a0)`
 *  "invalid operands" under `mips-linux-gnu-as -march=r4300`), and this reader would read it as
 *  `$a0`. */
function registerToken(name: string, tok: string, operand: string): string {
  if (tok.startsWith('$') && O32_GPR_NAME.test(tok.slice(1))) {
    return tok.slice(1);
  }
  if (O32_GPR_NAME.test(tok) || (tok !== operand && !tok.startsWith('$'))) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': operand '${operand}' spells '${tok}' without the '$' the assembler ` +
        `reads a register by`,
    );
  }
  return tok;
}

/** A magnitude with a LEADING ZERO is octal to the assembler and decimal to every `parseInt(…, 10)`
 *  in this file. Both readings are measured rather than assumed: under `mips-linux-gnu-as` 2.45,
 *  `.word 020` assembles to 0x10 and `.word 010` to 8 read back out of `.data`, and
 *  `lw $v0, 020($a0)` encodes the displacement 16 — against the 20 and the 10 a decimal reader
 *  answers. The difference reached the emitted C as a different ELEMENT: `%lo(gTab + 020)` lifted
 *  as `((s32 *)&gTab)[5]` where the assembler's addend gives `[4]`, and `%lo(gTab + 010)` as the
 *  fractional index `2.5`. A wrong address compiles and scores, so this is not something to guess.
 *
 *  This reader models hex and decimal, so the third radix REFUSES rather than being resolved, save
 *  the spellings whose value no radix changes (`00`, `07`: zeros and one octal digit, which
 *  `gasIntLiteral` admits and this pattern therefore lets through):
 *  nothing produces the shape — 0 operand occurrences carrying a leading-zero integer over the
 *  4,200,524 operands of the 20,260 `.s` files that carry a `glabel` or a `.set noreorder` in the
 *  nine benchmark checkouts (counted with python; a recursive `grep` here skips `build/`) — so a
 *  reading for it would be a capability nothing could referee.
 *
 *  THE PLACEMENT IS THE POINT. The rule belongs to the readers that turn a digit string into a
 *  value, not to the patterns that feed them: a guard on one caller's regex leaves the next caller
 *  reading base 10. The three readers that do — `evalConst`'s literal, the signed-field re-sign
 *  and the shared `parseImm` — all read through `gasIntLiteral` (frontend/gas-int.ts), so they
 *  agree on every spelling; this pattern only names the refusal. */
const OCTAL_MAGNITUDE = /^[-+]?0\d/;
const refuseOctal = (name: string, tok: string, operand: string): never => {
  throw new FrontendUnsupportedError(
    `cannot lift '${name}': operand '${operand}' has a leading-zero magnitude ('${tok}'), which is ` +
      `octal to the assembler and a radix this reader does not model`,
  );
};

// Evaluate a constant integer expression (the assembler's hi/lo split: hex/dec literals with
// `+ - * << >> & | ^ ~` and parentheses). Precedence-climbing on GAS's precedence, which is not C's:
// three left-associative levels, `* << >>` above `| & ^` above `+ -` (the GNU as manual, "Infix
// Operators"): `(3 | 1 + 1)` is 4 and `(1 + 2 << 3)` 17 to `mips-linux-gnu-as -march=r4300` and
// `arm-none-eabi-as` both, where C's table gives 3 and 24. Anything unparsable
// declines LOUD rather than silently yielding NaN.
//
// THE ARITHMETIC IS EXACT, AND HELD TO A WORD. MIPS gas evaluates in a 64-bit word, and wrapped
// 32-bit JS arithmetic (with its shift counts taken mod 32) is a different machine: it gives
// `(0x1000 >> 32)` 4096 where gas encodes 0, and `((1 << 36) >> 24)` 0 where gas encodes 0x1000. So
// each value is computed exactly (BigInt), and
// every one — a literal, each operator's result — must lie in `[-2^31, 2^32)`, a shift count in
// 0..31, and a value shifted right must not be negative: inside those bounds gas's 64-bit word holds
// the exact value, outside them it does not (`((-16 >> 2) >> 28)` is a logical 64-bit shift to gas,
// "operand 3 out of range" in an `addiu`), and the expression refuses. Every real Splat expression
// is `(0xH >> 16)` or `(0xH & 0xFFFF)` on a 32-bit H, well inside them.
function evalConst(name: string, expr: string): number {
  // Every character is a token or whitespace: a match that skipped the rest would read
  // `(0x10 + K1)` as 0x10 + 1 (the `K` dropped) and `K1($a0)` as offset 1.
  const TOKEN = /0[xX][0-9a-fA-F]+|\d+|<<|>>|[-+*&|^()~]/g;
  const toks = expr.match(TOKEN);
  if (!toks || asciiTrim(expr.replace(TOKEN, ' ')) !== '') {
    throw new FrontendUnsupportedError(`cannot lift '${name}': unparsable constant expression '${expr}'`);
  }
  const prec: Record<string, number> = { '+': 1, '-': 1, '|': 2, '&': 2, '^': 2, '*': 3, '<<': 3, '>>': 3 };
  let p = 0;
  const fail = () => {
    throw new FrontendUnsupportedError(`cannot lift '${name}': unparsable constant expression '${expr}'`);
  };
  const WORD_MIN = BigInt(GAS_WORD_MIN);
  const WORD_END = BigInt(GAS_WORD_END);
  const unbounded = (): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': constant expression '${expr}' takes a value past a 32-bit word, a shift ` +
        `count past 31 or a right shift of a negative value, where gas's 64-bit arithmetic and the word ` +
        `this reader holds it to part`,
    );
  };
  const word = (v: bigint): bigint => (v >= WORD_MIN && v < WORD_END ? v : unbounded());
  const shiftCount = (v: bigint): bigint => (v >= 0n && v < 32n ? v : unbounded());
  const primary = (): bigint => {
    const t = toks[p++];
    if (t === undefined) {
      return fail();
    }
    if (t === '(') {
      const v = expr2(0);
      if (toks[p++] !== ')') {
        return fail();
      }
      return v;
    }
    if (t === '-') {
      return word(-unary());
    }
    if (t === '~') {
      return word(~unary());
    }
    if (/^\d/.test(t)) {
      const v = gasIntLiteral(t);
      if (v === null) {
        return OCTAL_MAGNITUDE.test(t) ? refuseOctal(name, t, expr) : unbounded();
      }
      return BigInt(v);
    }
    return fail();
  };
  const unary = (): bigint => primary();
  const expr2 = (minPrec: number): bigint => {
    let left = unary();
    for (;;) {
      const op = toks[p];
      if (op === undefined || prec[op] === undefined || prec[op] < minPrec) {
        break;
      }
      p++;
      const right = expr2(prec[op] + 1);
      switch (op) {
        case '+':
          left = left + right;
          break;
        case '-':
          left = left - right;
          break;
        case '*':
          left = left * right;
          break;
        case '<<':
          left = left << shiftCount(right);
          break;
        case '>>':
          left = left < 0n ? unbounded() : left >> shiftCount(right);
          break;
        case '&':
          left = left & right;
          break;
        case '|':
          left = left | right;
          break;
        case '^':
          left = left ^ right;
          break;
      }
      left = word(left);
    }
    return left;
  };
  const v = expr2(0);
  if (p !== toks.length) {
    return fail();
  }
  return Number(v);
}
