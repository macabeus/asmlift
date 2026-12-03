// asmlift — which callees this run has NO declared arity for.
//
// A callee still written in assembly carries no signature anywhere, so the frontend falls back to
// counting contiguous argument registers — and that guess is silent. `LoadBGTilemapData` scored
// 578 without `--proto '{"thunk_HeapFree":{"params":1}}'` against a 547 baseline: a plausible
// number, comparable to nothing, and indistinguishable in the log from a correct one. Over one
// working session 24 of the 79 ranked runs of that function were launched without the flag.
//
// So the CLI says which names it had to guess for. Purely textual: the asm the run was given, the
// `--proto` table it parsed, and the project ELF's callee signatures — no pipeline stage involved,
// and nothing here can change what is emitted.
import { byValueCallArgs, byValueRefusal } from '@asmlift/core/aggregate';
import type { Reloc } from '@asmlift/core/frontend/asmdata';
import type { CalleeBodyFact } from '@asmlift/core/pipeline';
import { type Prototypes, calleeDeclaration, declaredCallArgs, variadicRefusal } from '@asmlift/core/proto';
import { helperPrototypes } from '@asmlift/core/runtime-helpers';
import { type SymbolMap, symbolsByName } from '@asmlift/core/symbols';
import type { TargetDescription } from '@asmlift/core/target';

/** A label DEFINED in this asm — `foo:` at the start of a line. */
const LABEL_DEF = /^\s*([A-Za-z_.$][\w.$]*)\s*:/;
/** A directive or macro declaring a FUNCTION by name: `.type f, %function` (agbcc writes
 *  `.type\t f,function`), pret's `thumb_func_start f`, `glabel f`, `.ent f`. `.thumb_func` and
 *  `.func` mark the label that follows them instead (`MARKS_NEXT`). */
const NAMES_FUNCTION =
  /^\s*(?:\.type\s+([A-Za-z_.$][\w.$]*)\s*,\s*[%@#]?function\b|(?:non_word_aligned_thumb_func_start|thumb_func_start|arm_func_start|glabel|\.ent)\s+([A-Za-z_.$][\w.$]*))/;
const MARKS_NEXT = /^\s*\.(?:thumb_func|func)\b/;

/** The labels this asm declares as functions. A `bl` to one is a call to another function in the
 *  same file, never an intra-function long branch: agbcc's long branches go to the function's own
 *  `.L` labels, and klonoa's disassembly marks no `_08…` label it branches to as a function. */
function functionLabels(lines: readonly string[]): Set<string> {
  const out = new Set<string>();
  let pending = false;
  for (const line of lines) {
    const named = NAMES_FUNCTION.exec(line);
    if (named) {
      out.add(named[1] ?? named[2]);
    }
    const label = LABEL_DEF.exec(line)?.[1];
    if (pending && label !== undefined) {
      out.add(label);
      pending = false;
    }
    pending ||= MARKS_NEXT.test(line);
  }
  return out;
}
/** The prefixes that sit in front of a mnemonic in the two dump formats this CLI also accepts:
 *  a pret-style `/* addr bytes *​/` block comment, and objdump's `  8004b60:\tf7ff fffe \t`. */
const PREFIX = /\/\*[\s\S]*?\*\//g;
const OBJDUMP_PREFIX = /^\s*[0-9a-fA-F]+:\s+(?:[0-9a-fA-F]{2,8} )*\s*/;
/** A DIRECT call and its target — the mnemonics that NAME the function they call, in both
 *  operand spellings: a bare symbol (`bl foo`, hand-written and compiler `.s`) and objdump's
 *  `8004b50 <foo>`.
 *
 *  Indirect calls are deliberately absent, because there is nothing here for them to report: PPC's
 *  `bctrl` branches to CTR and MIPS' `jalr` to a register, so the callee is not in the text and no
 *  arity can be asked for by name. */
const CALL = /^\s*(?:bl|blx|jal)\s+(?:[^<]*<([^>+]+)>|([A-Za-z_.$][\w.$]*))\s*(?:@|#|;|\/\/|$)/;

/** The names this asm CALLS, in first-appearance order.
 *
 *  A `bl` whose target is a label defined in the same asm is NOT a call: agbcc emits `bl` as an
 *  intra-function long branch (one klonoa function is 28 KB of it), and treating those targets as
 *  callees would bury the real ones — UNLESS the asm declares that label a function
 *  (`functionLabels`): then it is a callee whose arity is guessed like any other's. The function's
 *  own name is dropped too — a recursive call needs no external arity. */
export function calleeNames(asm: string, self?: string, relocs?: readonly Reloc[]): string[] {
  const all = asm.split('\n');
  const [from, to] = ownRange(all, self);
  const functions = functionLabels(all);
  const defined = new Set<string>();
  for (const line of all.slice(from, to)) {
    const m = LABEL_DEF.exec(line);
    if (m && !functions.has(m[1])) {
      defined.add(m[1]);
    }
  }
  // The relocation against a call names its callee: the `<name>` objdump puts in the operand is
  // the address the unrelocated field holds — an O32 `jal 0` reads as the symbol at .text+0 — and
  // only a relocation against a section (`.text`, a static callee) leaves that one right. `objdump
  // -dr` prints it under the call (PowerPC); the MIPS dump has none, and the object's side table
  // (`relocs`) does, by section and offset.
  const relocAt = new Map((relocs ?? []).map((r) => [`${r.section} ${r.offset}`, r.sym]));
  let section: string | undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [i, line] of all.entries()) {
    section = SECTION.exec(line)?.[1] ?? section;
    if (i < from || i >= to) {
      continue;
    }
    const op = line.replace(PREFIX, ' ').replace(OBJDUMP_PREFIX, ' ');
    const m = CALL.exec(op);
    const at = /^\s*([0-9a-fA-F]+):/.exec(line)?.[1];
    const reloc = !CALL_OP.test(op)
      ? undefined
      : (RELOC.exec(all[i + 1] ?? '')?.[1] ??
        (at !== undefined && section !== undefined ? relocAt.get(`${section} ${parseInt(at, 16)}`) : undefined));
    const target = reloc !== undefined && !reloc.startsWith('.') ? reloc : (m?.[1] ?? m?.[2]);
    if (!target || defined.has(target) || target === self || seen.has(target)) {
      continue;
    }
    seen.add(target);
    out.push(target);
  }
  return out;
}

/** A direct call's mnemonic, whatever its operand spells. */
const CALL_OP = /^\s*(?:bl|blx|jal)\s/;
/** A relocation line of `objdump -dr`, and the symbol it is against. */
const RELOC = /^\s*[0-9a-fA-F]+:\s+R_\w+\s+([A-Za-z_.$][\w.$]*)(?:[+-]0x[0-9a-fA-F]+)?\s*$/;
/** An `objdump -d` function header, `00000030 <rt1>:`, and a section's. */
const OBJDUMP_HEADER = /^[0-9a-fA-F]+ <([^>]+)>:\s*$/;
const SECTION = /^Disassembly of section (\S+):\s*$/;

/** The lines of `self` in an objdump of a whole object — from its header to the next — where the
 *  dump has one; otherwise all of them. An object's disassembly holds every function in it, and a
 *  call another one makes is no callee of this lift. */
function ownRange(lines: readonly string[], self: string | undefined): [number, number] {
  const start = self === undefined ? -1 : lines.findIndex((l) => OBJDUMP_HEADER.exec(l)?.[1] === self);
  if (start < 0) {
    return [0, lines.length];
  }
  const end = lines.findIndex((l, i) => i > start && (OBJDUMP_HEADER.test(l) || SECTION.test(l)));
  return [start, end < 0 ? lines.length : end];
}

/** Of those callees, the ones whose arity this run had to GUESS: no `--proto` entry this can
 *  convert into argument registers, no signature in the target's runtime table or the C standard's
 *  behind it, and no signature in the project's own DWARF either.
 *
 *  `declaredCallArgs` IS THE READER, AND IT IS THE ONE THE FRONTEND ACTS ON, asked about the same
 *  target. Three declarations state nothing it can lay out — `params` omitted, `params` mistyped
 *  (`"2"`), and a typed list holding a spelling asmlift cannot size — and all three leave the
 *  frontend at its own arg-register scan. A reader that answered "declared" for the third would stay silent about the
 *  one case where the user HAS a header, believes it was read, and is looking at a guess.
 *
 *  The frontend's TIER decision asks a different question with a different reader
 *  (`declaresParams`): whether the project re-declared the callee at all, which decides if a
 *  runtime-helper or C-standard signature may answer for it. A list too vague to lay out is still
 *  a re-declaration.
 *
 *  A list with a struct passed by value is laid out by `byValueCallArgs` instead, where the
 *  declaration lays the struct out and the target passes it in argument words; where it does not
 *  (`byValueRefusal`), the frontend refuses the call rather than guess, so that callee is not
 *  guessed either — and a `params: N` count, which would read the struct as N separate words, is
 *  not advice to give for it. A variadic declaration whose fixed parameters are not all words
 *  (`variadicRefusal`) refuses the same way, and a count would only state its arity for one call. */
export function guessedArityCallees(
  asm: string,
  self: string,
  target: TargetDescription,
  prototypes?: Prototypes,
  symbols?: SymbolMap,
  relocs?: readonly Reloc[],
): string[] {
  const declared = symbols ? symbolsByName(symbols) : undefined;
  const helpers = helperPrototypes(target);
  return calleeNames(asm, self, relocs).filter((n) => {
    // read at the declaration the lowering reads it at: a compiler's runtime helper (`__divsi3`,
    // `__addsf3`) and a C-standard function are signed by their table behind the project's own
    const at = calleeDeclaration(n, prototypes ?? {}, helpers);
    return (
      declaredCallArgs(at, target) === undefined &&
      byValueCallArgs(at, target) === undefined &&
      byValueRefusal(at, target) === undefined &&
      variadicRefusal(prototypes !== undefined && Object.hasOwn(prototypes, n) ? prototypes[n] : undefined) ===
        undefined &&
      declared?.get(n)?.signature === undefined
    );
  });
}

/** The stderr lines, or '' when every callee's arity was declared. A callee in `asked` (one whose
 *  body outside the input the lift asked, with what it reads at most in argument words: core
 *  `DecompileResult.calleeBodiesAsked`, of a body main.ts read off the linked ELF) is named on a line
 *  of its own. Its arity is still guessed from the argument registers, and the bound never caps it:
 *  what the body answered settled only the registers the caller did not set up for the call. A
 *  callee in `sized` (core `DecompileResult.calleeStackSized`, with the stack words its call was laid
 *  out at) was no guess: it is named on a line of its own, as sized by the stack words its body
 *  loads. A callee in `files` had its body read off that file of the project's assembly, proven to
 *  assemble to the linked code (splat-bodies.ts), and the note names the file instead of the ELF.
 *  A callee in `facts` (core `DecompileResult.calleeBodyFacts`) had its body, wherever it was read,
 *  decide more of the call than its registers: that it returns no struct through a hidden pointer,
 *  or that it reads its first argument register, so the call is passed the result an earlier call
 *  left there. It is named again, on a line of its own, with what its body decided. A callee in
 *  `below` (core `DecompileResult.calleeBodiesBelow`) is no callee of this function: its body was
 *  read under a body named above, and decided what that body answered. It is named on a line of its
 *  own, with the file it was read off. A callee in `sized` whose call was passed stack words past the
 *  ones its body reads (`exact`, core `DecompileResult.calleeStackExact`, with those) was sized by the
 *  words staged for it, not by its loads, and is named on a line of its own as passed them unread. */
export function guessedArityNote(
  asm: string,
  self: string,
  target: TargetDescription,
  prototypes?: Prototypes,
  symbols?: SymbolMap,
  relocs?: readonly Reloc[],
  asked?: ReadonlyMap<string, number>,
  sized?: ReadonlyMap<string, number>,
  files?: ReadonlyMap<string, string>,
  facts?: ReadonlyMap<string, readonly CalleeBodyFact[]>,
  below?: readonly string[],
  exact?: ReadonlyMap<string, number>,
): string {
  const all = guessedArityCallees(asm, self, target, prototypes, symbols, relocs);
  const passedUnread = (n: string) => sized?.has(n) === true && (exact?.get(n) ?? Infinity) < sized.get(n)!;
  const bodySized = all.filter((n) => sized?.has(n) && !passedUnread(n));
  const unreadSized = all.filter(passedUnread);
  const guessed = all.filter((n) => !asked?.has(n) && !sized?.has(n));
  const within = all.filter((n) => asked?.has(n) && !sized?.has(n) && !files?.has(n));
  const withinAsm = all.filter((n) => asked?.has(n) && !sized?.has(n) && files?.has(n));
  const remedy = (n: string) => `pass --proto '{"${n}":{"params":N}}' if a guess is wrong\n`;
  const words = (n: number) => `${n} argument word${n === 1 ? '' : 's'}`;
  const decided = [...(facts ?? [])].filter(([, said]) => said.length > 0);
  const said: Readonly<Record<CalleeBodyFact, string>> = {
    noHiddenPointer: 'returns no struct through a hidden pointer',
    readsFirst: "reads its first argument register, so the call is passed the earlier call's result left there",
    stackExact:
      'reads no incoming stack word past the ones it loads, so no word staged past those, or cleared before its call, is one it reads',
  };
  return (
    (guessed.length === 0
      ? ''
      : `asmlift: [proto] ${guessed.length} callee(s) have no declared arity, guessed from the argument registers: ` +
        `${guessed.join(', ')} — ${remedy(guessed[0])}`) +
    (within.length === 0
      ? ''
      : `asmlift: [proto] ${within.length} callee(s) have no declared arity, guessed from the argument registers, ` +
        'each register the call left unset checked against what its body in tools.asmlift.elf reads: ' +
        `${within.map((n) => `${n} (at most ${words(asked!.get(n)!)})`).join(', ')} — ` +
        remedy(within[0])) +
    (withinAsm.length === 0
      ? ''
      : `asmlift: [proto] ${withinAsm.length} callee(s) have no declared arity, guessed from the argument registers, ` +
        "each register the call left unset checked against what its body in the project's asm reads, where that " +
        'file assembles to the code in tools.asmlift.elf: ' +
        `${withinAsm.map((n) => `${n} (${files!.get(n)}, at most ${words(asked!.get(n)!)})`).join(', ')} — ` +
        remedy(withinAsm[0])) +
    (bodySized.length === 0
      ? ''
      : `asmlift: [proto] ${bodySized.length} callee(s) have no declared arity, each call sized by the incoming ` +
        'stack words its own body loads, past every argument register: ' +
        `${bodySized.map((n) => `${n} (${words(target.argRegs.length + sized!.get(n)!)})`).join(', ')} — ` +
        `pass --proto '{"${bodySized[0]}":{"params":N}}' to state it\n`) +
    (unreadSized.length === 0
      ? ''
      : `asmlift: [proto] ${unreadSized.length} callee(s) have no declared arity, each call passed every stack word ` +
        'staged for it, past every argument register, though its own body reads none past the ones it loads: ' +
        `${unreadSized
          .map(
            (n) =>
              `${n} (${words(target.argRegs.length + sized!.get(n)!)}, ${exact!.get(n)} stack word${exact!.get(n) === 1 ? '' : 's'} read)`,
          )
          .join(', ')} — ` +
        `pass --proto '{"${unreadSized[0]}":{"params":N}}' to state it\n`) +
    (decided.length === 0
      ? ''
      : `asmlift: [proto] ${decided.length} callee(s) with no declaration had a call decided by their own body: ` +
        `${decided
          .map(([n, f]) => `${n} (${files?.get(n) ?? 'tools.asmlift.elf'}: ${f.map((k) => said[k]).join('; ')})`)
          .join(', ')} — pass --proto '{"${decided[0][0]}":{"params":N,"returns":"T"}}' to state it\n`) +
    (below === undefined || below.length === 0 || all.length === 0
      ? ''
      : `asmlift: [proto] ${below.length} more bod${below.length === 1 ? 'y' : 'ies'}, read under the bodies above, ` +
        `decided what those bodies read: ${below.map((n) => `${n} (${files?.get(n) ?? 'tools.asmlift.elf'})`).join(', ')}\n`)
  );
}
