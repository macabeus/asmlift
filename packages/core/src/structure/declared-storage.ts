// asmlift structurer — whether a global's declared storage agrees with the one access the
// assembly makes of it: the symbol map's sized scalar (`mappedStorage`), the comparison with a
// declaration (`storageDisagrees`), and whether a narrow read's extension is read at all
// (`extensionImmaterial`). structure.ts's declaration-shape override reads these to decide when a
// bare global name would read or write something other than what the assembly does.
import { type DemandedBitsIndex, demandedBits } from '../ir/bits';
import { Fn, Op, Value, defOpMap } from '../ir/core';
import { qualifiedBy } from '../ir/discipline';
import type { DeclaredArrayStorage, DeclaredStorage } from '../proto-context';
import type { SymbolInfo } from '../symbols';
import type { UseSite } from './analysis';

/** The storage a symbol map states for a scalar or pointer global ({@link DeclaredStorage}): its
 *  `size`, and for a scalar its `signed`, which the map leaves out where the type is no base type
 *  (an enum, a float) and so states no sign. A map does not say whether a scalar is an integer or a
 *  float, so it is `sized`, compared by width and sign alone. None for a name the map sizes not, or
 *  describes as no scalar. */
export function mappedStorage(info: SymbolInfo | undefined): DeclaredStorage | MappedStorage | undefined {
  if (info?.size === undefined || (info.shape !== 'scalar' && info.shape !== 'pointer')) {
    return undefined;
  }
  return { kind: 'sized', bytes: info.size, signed: info.shape === 'scalar' ? info.signed : undefined };
}

/** A symbol map's scalar ({@link mappedStorage}): an integer, a float or an enum it does not tell
 *  apart, of `bytes` bytes and the sign it states, if any. */
interface MappedStorage {
  kind: 'sized';
  bytes: number;
  signed: boolean | undefined;
}

/** One global's one access, as the declaration-shape override compares it with a declaration:
 *  `width` bytes at offset 0, and `signed` the extension of a read whose extension some use reads
 *  (undefined for a write, or a read every use of which takes only its own bytes:
 *  `extensionImmaterial`). It moves integer bits: no frontend models a float load or store of a
 *  global's relocated address (`lwc1`/`swc1` against a `%lo`, `lfs`/`stfs` against a small-data
 *  relocation decline loudly, and agbcc's soft-float helpers refuse an operand loaded from memory:
 *  raise/floathelpers.ts). */
interface GlobalAccess {
  width: number;
  signed: boolean | undefined;
}

/** Whether a global's declared storage disagrees with its one access: a bare name then reads or
 *  writes what the declaration says rather than what the assembly does. An integer agrees with an
 *  access of its own width, and a read narrower than a register with its sign too, a plain `char`
 *  by the target's `plainCharSigned`; a write stores the same bytes either way. A float agrees with
 *  no access, every one of which moves integer bits (`GlobalAccess`): `*(u16 *)&gF` reinterprets
 *  the bytes the bare name would convert. An enum is an integer of the target's `enumBytes`, with
 *  no sign this knows. What the target does not measure, or the context cannot read, agrees with
 *  nothing, which costs a spelling and never the C. No storage (no declaration) never disagrees. */
export function storageDisagrees(
  declared: DeclaredStorage | MappedStorage | undefined,
  access: GlobalAccess,
  facts: { enumBytes: number | undefined; plainCharSigned: boolean | undefined },
): boolean {
  switch (declared?.kind) {
    case undefined:
      return false;
    case 'unread':
    case 'reference':
      return true;
    case 'float':
      return true;
    case 'enum':
      return (
        declared.unsized ||
        facts.enumBytes === undefined ||
        storageDisagrees({ kind: 'integer', bytes: facts.enumBytes, signed: undefined }, access, facts)
      );
    case 'integer':
    case 'sized': {
      if (declared.bytes !== access.width) {
        return true;
      }
      const signed = declared.signed === 'char' ? facts.plainCharSigned : declared.signed;
      return access.width < 4 && access.signed !== undefined && signed !== access.signed;
    }
  }
}

/** Whether no use of the narrow `load` (`width` bytes) reads the bits its extension fills: no reader
 *  of its value needs a bit past its own bytes (`demandedBits`, which follows it through
 *  arithmetic, masks, shifts and extensions, and across an edge into the join it reaches). A
 *  zero-extending `lbz` whose only use is an `extsb` then reads the byte a signed declaration names,
 *  and its bare name is the same program; so does the read-modify-write `gN += x`, whose `ldrh` /
 *  `add` / `strh` stores the same halfword whichever way the read extended, and `gN & 0x7f`. A load
 *  nothing uses is not one: what reads it is out of sight. A `ret` reads every bit, whatever the
 *  function returns. */
export function extensionImmaterial(
  fn: Fn,
  load: Op,
  width: number,
  useSitesOf: ReadonlyMap<Value, readonly UseSite[]>,
  index: () => DemandedBitsIndex,
): boolean {
  const v = load.results[0];
  return (
    width < 4 &&
    (useSitesOf.get(v)?.length ?? 0) > 0 &&
    (demandedBits(fn, v, false, index()) & ~(2 ** (8 * width) - 1)) >>> 0 === 0
  );
}

/** Whether the array a context declares (proto-context.ts `ContextGlobals.arrayElementStorage`) is the shape
 *  the assembly evidences (raise/globalshape.ts): an element of the shape's width, of its sign where
 *  the element is narrower than a register, and the same inner extents — only then does the bare
 *  `gT[i]` compiled against the context read what the shape says. A shape's sign is its pick
 *  (`elemSigned`, unsigned where absent), so a context of the other sign keeps the cast; an
 *  element this reads no integer of (a pointer, a struct) agrees with no shape, an extent this
 *  does not read agrees with none, and nothing declared agrees with nothing. */
export function contextShapeAgrees(
  declared: DeclaredArrayStorage | undefined,
  shape: SymbolInfo,
  facts: { enumBytes: number | undefined; plainCharSigned: boolean | undefined },
): boolean {
  return (
    declared !== undefined &&
    declared.dims.every((n) => n !== undefined) &&
    !contextShapeContradicts(declared, shape, facts)
  );
}

/** Whether the array a context declares OF POINTERS is the array `shape` states: an element of a
 *  pointer's four bytes, the same rank and the same inner extents. The bare `gArr[i]` compiled
 *  against the context then addresses the element the shape does, and its value is a pointer, which
 *  the structurer reads through a cast to the integer the assembly reads (`(s32)gArr[i]`): the cast
 *  sits outside the subscript, so arithmetic and compares on it are the integer ones, where the
 *  bare `gArr[i] + 8` over `extern struct E *gArr[4];` adds eight `struct E`s. Whatever sign the
 *  shape states for its word is no contradiction: a word read extends nothing. `extentsRead` asks
 *  every extent of the context be a constant it reads, as {@link contextShapeAgrees} asks of a shape
 *  the assembly evidences; a map's shape stands on an extent the context does not read, as in
 *  {@link contextShapeContradicts}. */
export function contextPointerElement(
  declared: DeclaredArrayStorage | undefined,
  shape: SymbolInfo,
  extentsRead: boolean,
): boolean {
  if (declared?.pointer !== true || shape.shape !== 'array' || shape.elemSize !== 4) {
    return false;
  }
  const rank = shape.dims?.length ?? 1;
  const inner = (shape.dims ?? [null]).slice(1);
  return (
    declared.dims.length === rank &&
    !(extentsRead && declared.dims.some((n) => n === undefined)) &&
    !declared.dims.slice(1).some((n, k) => n !== undefined && n !== inner[k])
  );
}

/** The word accesses of a function that decide whether an array of pointers may be spelled by its
 *  declared subscript ({@link contextPointerElement}): the globals a four-byte access reaches by
 *  name, and whether one reaches memory NO NAME PLACES.
 *
 *  The declared subscript reads and writes the element at its DECLARED type, a pointer, where every
 *  other word access of a lift is an `s32`. Those are two alias sets to a compiler that analyses
 *  aliasing by type (agbcc at -O2, each pointer type a set of its own), which then forwards an
 *  element across an `s32` store and an `s32` read across an element store: over
 *  `extern struct N *gHeads[4];`, `gHeads[a1] = (void *)a0; *a0 = 0; return (s32)gHeads[a1];`
 *  returns `a0` with no reload, where the assembly reloads the slot and the cast spelling
 *  `((s32 *)&gHeads)[a1]`, an `s32` like the store between, does too. So the subscript stands only
 *  in a function where no word access under another type can be the element, or none of them
 *  stores ({@link wordAliasesElement}). Two kinds can be:
 *
 *  - one the names do not place: through a parameter, a loaded pointer, a call's result or a join
 *    of addresses (a walk over the array itself is one);
 *  - one of the array's own that the subscript may not spell: a constant cell past the declared
 *    extent, a struct view of a row, a qualified access. Which of them it spells is the
 *    structurer's, so the array's accesses are trusted to one spelling only where each is the
 *    indexed element access of the name itself (`subscripted`).
 *
 *  An access of ANOTHER named global, of the frame or of a literal address is a different object
 *  whatever its type, and an access narrower than a word was never in the `s32` set the cast
 *  spelling reads through. Not asked in program order: the read that precedes the store is refused
 *  with the one that follows it. */
export interface WordAccesses {
  /** per named global a four-byte access reaches: how many reach it, whether a store is among
   *  them, and whether every one is `aload`/`astore` of the bare name, unqualified */
  named: ReadonlyMap<string, { count: number; stored: boolean; subscripted: boolean }>;
  /** the four-byte accesses no name, frame object or literal address places: `none`, `read` only,
   *  or `stored` where a store is among them */
  unplaced: 'none' | 'read' | 'stored';
}

const FRAME = '';
const LITERAL = '#';

export function wordAccesses(fn: Fn): WordAccesses {
  const defs = defOpMap(fn);
  // the object an address is derived from: a global's name, FRAME, LITERAL for a constant, null
  // where nothing places it
  const rootOf = (v: Value, depth = 0): string | null => {
    const d = defs.get(v);
    if (d === undefined || depth > 64) {
      return null;
    }
    switch (d.opcode) {
      case 'gaddr':
        return d.attrs.sym as string;
      case 'laddr':
        return FRAME;
      case 'const':
        return LITERAL;
      case 'sub': {
        // the right side is a distance, never a second object
        const a = rootOf(d.operands[0], depth + 1);
        return a !== LITERAL ? a : rootOf(d.operands[1], depth + 1) === LITERAL ? LITERAL : null;
      }
      case 'add': {
        const a = rootOf(d.operands[0], depth + 1);
        const b = rootOf(d.operands[1], depth + 1);
        // a constant displaces the other side's object, placed or not; of two runtime terms one
        // may be an index (`&gArr + (i << 2)`), and two placed objects are a base nothing tells apart
        if (a === LITERAL || b === LITERAL) {
          return a === LITERAL ? b : a;
        }
        return a !== null && b !== null ? null : (a ?? b);
      }
      default:
        return null;
    }
  };
  const named = new Map<string, { count: number; stored: boolean; subscripted: boolean }>();
  let unplacedRead = false;
  let unplacedStored = false;
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      const flat = op.opcode === 'load' || op.opcode === 'store';
      if (!flat && op.opcode !== 'aload' && op.opcode !== 'astore') {
        continue;
      }
      // a struct-array element's `elemSize` is its stride, and its member's width is not asked
      const word = flat ? op.attrs.width === 4 : op.attrs.fieldOff !== undefined || op.attrs.elemSize === 4;
      if (!word) {
        continue;
      }
      const stored = op.opcode === 'store' || op.opcode === 'astore';
      const root = rootOf(op.operands[0]);
      if (root === null) {
        unplacedRead ||= !stored;
        unplacedStored ||= stored;
      } else if (root !== FRAME && root !== LITERAL) {
        const seen = named.get(root) ?? { count: 0, stored: false, subscripted: true };
        named.set(root, {
          count: seen.count + 1,
          stored: seen.stored || stored,
          subscripted:
            seen.subscripted &&
            !flat &&
            op.attrs.fieldOff === undefined &&
            defs.get(op.operands[0])?.opcode === 'gaddr' &&
            qualifiedBy(op) === null,
        });
      }
    }
  }
  return { named, unplaced: unplacedStored ? 'stored' : unplacedRead ? 'read' : 'none' };
}

/** Whether a word access of the function may be an element of the array `name` under another type
 *  than the declared subscript's ({@link WordAccesses}): one no name places, or one of the array's
 *  own where they are not known to share a spelling, with a store among those and the array's. */
export function wordAliasesElement(words: WordAccesses, name: string): boolean {
  const own = words.named.get(name);
  if (words.unplaced !== 'stored' && own?.stored !== true) {
    return false;
  }
  return words.unplaced !== 'none' || (own !== undefined && own.count > 1 && !own.subscripted);
}

/** Whether the array a context declares states something a map's array shape does not: another
 *  rank, an inner extent this reads that differs, or an element of another storage (a pointer, a
 *  struct, another width or sign). An extent this does not read states nothing, so
 *  `extern u16 gLastMoves[MAX_BATTLERS_COUNT];` leaves a map's `u16` array standing while
 *  `extern struct E *gArr[N];` contradicts its integer element. */
export function contextShapeContradicts(
  declared: DeclaredArrayStorage,
  shape: SymbolInfo,
  facts: { enumBytes: number | undefined; plainCharSigned: boolean | undefined },
): boolean {
  if (shape.shape !== 'array' || shape.elemSize === undefined) {
    return true;
  }
  const rank = shape.dims?.length ?? 1;
  const inner = (shape.dims ?? [null]).slice(1);
  return (
    declared.dims.length !== rank ||
    declared.dims.slice(1).some((n, k) => n !== undefined && n !== inner[k]) ||
    storageDisagrees(declared.storage, { width: shape.elemSize, signed: shape.elemSigned ?? false }, facts)
  );
}
