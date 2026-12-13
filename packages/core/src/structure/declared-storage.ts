// asmlift structurer — whether a global's declared storage agrees with the one access the
// assembly makes of it: the symbol map's sized scalar (`mappedStorage`), the comparison with a
// declaration (`storageDisagrees`), and whether a narrow read's extension is read at all
// (`extensionImmaterial`). structure.ts's declaration-shape override reads these to decide when a
// bare global name would read or write something other than what the assembly does.
import { type DemandedBitsIndex, demandedBits } from '../ir/bits';
import { Block, Fn, Op, Value, defOpMap, successorsOf } from '../ir/core';
import { qualifiedBy } from '../ir/discipline';
import type { IrType } from '../ir/types';
import type { ContextGlobals, DeclaredArrayStorage, DeclaredStorage } from '../proto-context';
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
 *  `extensionImmaterial`). `float` says every access moves a float of that width (a float load or
 *  store, frontend/fpu.ts `fpMemoryOp`); otherwise it moves integer bits. */
interface GlobalAccess {
  width: number;
  signed: boolean | undefined;
  float?: boolean;
}

/** Whether a bare name may spell a global every access of which moves a float of `width` bytes:
 *  only where a declaration states that float. The lift's own declaration of a name nothing declares
 *  is an integer of the access width, through which C converts the float, so there the cast cell
 *  `*(float *)&g` states the access instead. */
export function floatScalarDeclared(
  declared: readonly (DeclaredStorage | MappedStorage | undefined)[],
  width: number,
): boolean {
  return declared.some((d) => d?.kind === 'float' && d.bytes === width);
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
  // A FLOAT ACCESS agrees with a declared float of its width, and with a map's scalar of its width
  // that states no sign (the map tells no float from an enum or an integer: `MappedStorage`); any
  // other declaration is a type through which C converts what the bare name reads or stores. That
  // SOME declaration states the float is the caller's check (`floatScalarDeclared`).
  if (access.float === true) {
    switch (declared?.kind) {
      case undefined:
        return false;
      case 'float':
        return declared.bytes !== access.width;
      case 'sized':
        return declared.bytes !== access.width || declared.signed !== undefined;
      default:
        return true;
    }
  }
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
 *  declared subscript ({@link contextPointerElement}), counted per object: each global a four-byte
 *  access reaches by name, and the ones NO GLOBAL'S NAME PLACES.
 *
 *  The declared subscript reads and writes the element at its DECLARED type, a pointer, where every
 *  word access the lift spells through a cast is an `s32`. Those are two alias sets to a compiler
 *  that analyses aliasing by type (agbcc at -O2, each pointer type a set of its own), which then
 *  forwards an element across an `s32` store and an `s32` read across an element store: over
 *  `extern struct N *gHeads[4];`, `gHeads[a1] = (void *)a0; *a0 = 0; return (s32)gHeads[a1];`
 *  returns `a0` with no reload, where the assembly reloads the slot and the cast spelling
 *  `((s32 *)&gHeads)[a1]`, an `s32` like the store between, does too. The source may have written
 *  that other access at the element's own type, and where it did the compiler kept the reload. It
 *  does so whatever object the other access names: agbcc tells an indexed element from no member
 *  of another struct, no element of another array and no escaped frame word by their addresses
 *  (`gHeads[i] = n; gP1.p = 0; return (int)gHeads[i];` reloads, and so does a store to a local
 *  `struct N *loc[2]` a callee was handed). So the subscript stands only where no LOAD can be
 *  carried across a STORE of the other spelling ({@link wordAliasesElement}).
 *
 *  One kind of access is never the other spelling: the FIXED CELL of a global the context declares
 *  a SCALAR OF ONE WORD (`extern struct N *gCur;`, `extern int gS;`), where the lift spells it by
 *  the bare name. agbcc forwards an indexed element across a store to one at its declared type
 *  (`gHeads[i] = n; gCur = 0; return (int)gHeads[i];` returns `n` with no reload), as the lift's
 *  `gCur = 0` does beside either spelling of the element. What the lift spells through a cast is
 *  not that: `*(struct N **)&gFl = 0` over `extern float gFl;` reloads the element, and the lift's
 *  `*(s32 *)&gFl = 0` beside the declared subscript forwards. So the cell is exempt only where
 *  the structurer spells the bare name (structure.ts `scalarGlobals`, whose conditions these are):
 *  every access of the global, of any width, is a word at the name's own address with no
 *  displacement, the function does no arithmetic on its address (`fixed`), and the context
 *  declares a word integer or pointer that a symbol map does not describe otherwise
 *  ({@link declaredWordScalar}):
 *
 *  - an access indexed from the scalar's name is another cell (`(&gCur)[j] = 0` reloads), and so
 *    is one displaced by a constant, which shares the name's address where the function reaches
 *    the cell beside it too (`gCur = n; (&gCur)[1] = 0;` is `str r1, [r2]; str r1, [r2, #4]`);
 *  - a narrower access of the same scalar makes the lift spell the word through a cast
 *    (`*(s32 *)&gS = v` beside `*(u16 *)&gS`), as a declaration of another width or a float does,
 *    the context's or a map's, and as a sum on the name's address does even where nothing is
 *    accessed through it (`return (int)(&gS + 1);`);
 *  - an element of an array the context declares of integers is never exempt:
 *    `((struct N **)gU)[j] = 0` over `extern u32 gU[4];` reloads the element too, where the lift's
 *    `((s32 *)&gU)[a1] = 0` beside the declared subscript forwards.
 *
 *  And an array's own accesses are trusted to one spelling only where each is the indexed element
 *  access of the name itself (`subscripted`): which of the others the subscript spells (a constant
 *  cell past the declared extent, a struct view of a row, a qualified access) is the structurer's.
 *
 *  An access narrower than a word was never in the `s32` set the cast spelling reads through. */
export interface WordAccesses {
  /** per named global a four-byte access reaches: how many reach it, how many of them load,
   *  whether a store is among them, whether every one is `aload`/`astore` of the bare name,
   *  unqualified (`subscripted`), and whether every access of the global, the narrower ones too, is
   *  a word `load`/`store` at the name's own address, undisplaced, every load extended alike, with
   *  no sum or difference on that address anywhere in the function (`fixed`) */
  named: ReadonlyMap<string, WordCount & { subscripted: boolean; fixed: boolean }>;
  /** the four-byte accesses no global's name places: through a parameter, a loaded pointer, a
   *  call's result or a join of addresses (a walk over the array itself is one), of the frame, and
   *  of a literal address */
  unplaced: WordCount;
  /** whether the function has a loop: a load in one is repeated, so it can be carried across a
   *  store with no second access of its object in sight */
  loops: boolean;
}

/** The four-byte accesses of one object ({@link WordAccesses}). */
interface WordCount {
  count: number;
  loads: number;
  stored: boolean;
}

const LITERAL = '#';

export function wordAccesses(fn: Fn): WordAccesses {
  const defs = defOpMap(fn);
  // the global an address is derived from, or null where no name places it
  const rootOf = (v: Value, depth = 0): string | null => {
    const d = defs.get(v);
    if (d === undefined || depth > 64) {
      return null;
    }
    switch (d.opcode) {
      case 'gaddr':
        return d.attrs.sym as string;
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
  const named = new Map<string, WordCount & { subscripted: boolean; fixed: boolean }>();
  const unplaced: WordCount = { count: 0, loads: 0, stored: false };
  // the globals the structurer spells through a cast for a reason no word access of them shows: a
  // narrower access, arithmetic on the name's address, word loads extended two ways
  const unfixed = new Set<string>();
  const loadSign = new Map<string, unknown>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      const flat = op.opcode === 'load' || op.opcode === 'store';
      if (op.opcode === 'add' || op.opcode === 'sub') {
        for (const o of op.operands) {
          const d = defs.get(o);
          if (d?.opcode === 'gaddr') {
            unfixed.add(d.attrs.sym as string);
          }
        }
      }
      if (!flat && op.opcode !== 'aload' && op.opcode !== 'astore') {
        continue;
      }
      // a struct-array element's `elemSize` is its stride: the width is its member's, which the
      // recovered element states (raise/struct-arrays.ts), and a member it does not is a word
      const word = flat
        ? op.attrs.width === 4
        : op.attrs.fieldOff !== undefined
          ? !narrowMember(op.operands[0].type, op.attrs.fieldOff as number)
          : op.attrs.elemSize === 4;
      const root = rootOf(op.operands[0]);
      if (!word) {
        if (root !== null && root !== LITERAL) {
          unfixed.add(root);
        }
        continue;
      }
      const stored = op.opcode === 'store' || op.opcode === 'astore';
      if (root === null || root === LITERAL) {
        unplaced.count++;
        unplaced.loads += stored ? 0 : 1;
        unplaced.stored ||= stored;
        continue;
      }
      const seen = named.get(root) ?? { count: 0, loads: 0, stored: false, subscripted: true, fixed: true };
      const atName = defs.get(op.operands[0])?.opcode === 'gaddr';
      if (op.opcode === 'load' && atName) {
        if (loadSign.has(root) && loadSign.get(root) !== op.attrs.signed) {
          unfixed.add(root);
        }
        loadSign.set(root, op.attrs.signed);
      }
      named.set(root, {
        count: seen.count + 1,
        loads: seen.loads + (stored ? 0 : 1),
        stored: seen.stored || stored,
        subscripted: seen.subscripted && !flat && op.attrs.fieldOff === undefined && atName && qualifiedBy(op) === null,
        fixed: seen.fixed && flat && atName && ((op.attrs.off as number | undefined) ?? 0) === 0,
      });
    }
  }
  for (const n of unfixed) {
    const seen = named.get(n);
    if (seen !== undefined) {
      named.set(n, { ...seen, fixed: false });
    }
  }
  return { named, unplaced, loops: hasCycle(fn) };
}

/** Whether the member at `off` of the struct `base` points at is an integer narrower than a word. */
function narrowMember(base: IrType, off: number): boolean {
  const member =
    base.kind === 'ptr' && base.to.kind === 'struct' ? base.to.fields.find((f) => f.off === off) : undefined;
  return member?.type.kind === 'int' && member.type.width < 32;
}

/** Whether a block of the function reaches itself. */
function hasCycle(fn: Fn): boolean {
  const done = new Set<Block>();
  const open = new Set<Block>();
  const visit = (b: Block): boolean => {
    if (open.has(b)) {
      return true;
    }
    if (done.has(b)) {
      return false;
    }
    open.add(b);
    const cyclic = successorsOf(b).some(visit);
    open.delete(b);
    done.add(b);
    return cyclic;
  };
  return fn.blocks.length > 0 && visit(fn.blocks[0]);
}

/** Whether a word access of the function may be an element of the array `name` under another type
 *  than the declared subscript's ({@link WordAccesses}), with a load one spelling makes carried
 *  across a store the other makes. `scalar` names the globals the context declares scalars of one
 *  word: one reached at its fixed cell only is never the other spelling. Three cases:
 *
 *  - the array's own accesses are not known to share a spelling, and one stores;
 *  - an element is loaded where another object is stored through;
 *  - an element is stored where another object is loaded.
 *
 *  A load is carried only where something repeats it: a second access of its object, or a loop.
 *  `gSel[b] = &script;` beside one read of `gMons[b].status` in a function with no loop is spelled
 *  by the subscript. Not asked in program order: the read that precedes the store is refused with
 *  the one that follows it. */
export function wordAliasesElement(words: WordAccesses, name: string, scalar: (name: string) => boolean): boolean {
  const own = words.named.get(name);
  if (own === undefined) {
    return false;
  }
  if (own.stored && own.count > 1 && !own.subscripted) {
    return true;
  }
  const carried = (o: WordCount): boolean => o.loads > 0 && (words.loops || o.count > 1);
  const apart = (n: string, o: { fixed: boolean }): boolean => n === name || (o.fixed && scalar(n));
  const others = [words.unplaced, ...[...words.named].flatMap(([n, o]) => (apart(n, o) ? [] : [o]))];
  return (carried(own) && others.some((o) => o.stored)) || (own.stored && others.some((o) => carried(o)));
}

/** Whether the function stores into an element the context declares `const`
 *  (`extern struct E *const gC[4];`): the declared subscript would assign to it, which IDO and mwcc
 *  refuse where agbcc and gcc warn, and the cast `((s32 *)&gC)[i] = v` compiles on all of them. */
export function storesConstElement(words: WordAccesses, name: string, declared: DeclaredArrayStorage): boolean {
  return declared.constant === true && words.named.get(name)?.stored === true;
}

/** Whether the context declares the global a scalar integer or pointer of one word, whose fixed
 *  cell the lift spells by the bare name and is then never the element of an array of pointers
 *  under another type ({@link WordAccesses}). A float, an enum, a scalar of another width, an
 *  aggregate and a type the context cannot read are none: the lift may spell a word of one through
 *  a cast. Nor is one that `info`, what a symbol map or a shape the assembly evidences says of the
 *  name, describes as an array, a struct or a scalar of another width, which takes the bare name
 *  away the same (structure.ts `scalarGlobals`). */
export function declaredWordScalar(
  context: Pick<ContextGlobals, 'declared' | 'storage' | 'aggregates' | 'arrayElementStorage'>,
  name: string,
  info: SymbolInfo | undefined,
): boolean {
  const storage = context.storage.get(name);
  return (
    context.declared.has(name) &&
    !context.aggregates.has(name) &&
    context.arrayElementStorage?.get(name) === undefined &&
    storage?.kind === 'integer' &&
    storage.bytes === 4 &&
    info?.shape !== 'array' &&
    info?.shape !== 'struct' &&
    !storageDisagrees(
      mappedStorage(info),
      { width: 4, signed: undefined },
      { enumBytes: undefined, plainCharSigned: undefined },
    )
  );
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
