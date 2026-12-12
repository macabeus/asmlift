// asmlift — the address→symbol map seam (research/symbol-map-plan-2026-07-22.md).
//
// A `SymbolMap` tells the pipeline what the project knows about its absolute addresses: the
// name (from the ELF `.symtab`), and optionally the byte-sensitive declaration shape (from the
// project's DWARF types-sidecar). Core only consumes the VALUE — providers that read files live
// in @asmlift/cli; tests and the webapp hand-build maps. Absent map ⇒ behavior byte-identical
// (the `prototypes`/`asmData` optionality contract).
//
// An address legitimately carries SEVERAL symbols in real projects (ldscript aliases, rename
// leftovers, deliberate typed views of one RAM region), hence `SymbolInfo[]` per address with
// the provider's canonical pick at index 0.
import { type IrType, T } from './ir/types';
import type { ContextGlobals } from './proto-context';

/** One field of a struct-shaped global, from the sidecar DWARF layout. */
export interface SymbolStructField {
  name: string;
  /** byte offset from the struct start */
  offset: number;
  /** bytes read at `offset` (null for flexible/unknown members) */
  size: number | null;
  /** the field type's base-type signedness (absent = not a base type / unknown) — drives the
   *  u8-vs-s8 spelling of a SYNTHESIZED field decl (an s8 read is ldrb+lsl+asr, u8 is ldrb) */
  signed?: boolean;
  /** the field's resolved type is a pointer — synthesis must spell it as one, or relational
   *  compares of the loaded value flip signedness (s32 `blt` vs the pointer truth's `bcc`) */
  pointer?: boolean;
  /** POINTER field only: the byte width of what it points AT, when that is a base type
   *  (`u16 *p` → 2). The cell is 4 bytes whatever it addresses; this is the OTHER end, and it is
   *  byte-load-bearing because POINTER ARITHMETIC SCALES BY IT — `p - 4` through a `u16 *` and
   *  through a `void *` address different memory. Absent ⇒ the target is not a base type
   *  (`void *`, `struct S *`) and `void *` remains the honest spelling. */
  pointeeSize?: number;
  /** POINTER field only: signedness of the pointed-at base type, on the same terms as
   *  {@link pointeeSize} — it types the LOAD through the pointer (`s8` is ldrsb, `u8` ldrb). */
  pointeeSigned?: boolean;
  /** the field's type chain is volatile-qualified (the `vu16 field;` MMIO idiom) — a decl that
   *  drops it lets the compiler fold repeated reads (wrong bytes AND wrong semantics) */
  volatile?: boolean;
  /** the field's type chain is const-qualified — a STORE through the member's name is a hard
   *  error where the cast spelling it replaces only warned, so a named store declines on it */
  const?: boolean;
  /** ARRAY field only: the byte size of ONE element — `size` above is the WHOLE member (`u8
   *  x[16]` → 16), so this is the stride an indexed `field[i]` spelling needs. Its PRESENCE is
   *  what marks a field an array, which the exact-match field rules must exclude: a one-element
   *  array (`u8 x[1]`, size 1) would otherwise match a byte access and spell `->x`, which is not
   *  an lvalue of that width. */
  elemSize?: number;
  /** ARRAY field only: the ELEMENT's base-type signedness (absent = not a base type) — the same
   *  u8-vs-s8 fact `signed` carries for a scalar field, and the guard an indexed spelling needs
   *  (an s8 element read is ldrb+lsl+asr where u8 is ldrb alone) */
  elemSigned?: boolean;
  /** ARRAY field only: the element count (absent for a flexible array member, which declares a
   *  stride but no bound) — types the synthesized `T name[n];` field decl */
  length?: number;
  /** ARRAY field only: the RANK — the per-dimension extents, outermost first (`u8 x[6][8]` →
   *  `[6, 8]`), `null` for an unbounded one. {@link SymbolInfo.dims}'s law, one indirection down,
   *  and for the same reason: `length` is the PRODUCT of the dimensions, so it cannot say how many
   *  subscripts reach an ELEMENT. `->x[i]` on a `[6][8]` member is a ROW, and against the
   *  project's own header that is a type error — or, where the row address flows into an integer
   *  context, silently the wrong address.
   *
   *  ABSENCE READS DIFFERENTLY HERE THAN IT DOES FOR A GLOBAL, and the difference is the whole
   *  point of the field. {@link arrayInnerExtents} may read an absent `SymbolInfo.dims` as rank 1
   *  because the ELF provider's capability gate refuses a @gba-kit/debug-info that cannot report
   *  a global's rank. No such gate covers a MEMBER's rank — a member simply omits the key both
   *  when the DWARF carries no subranges and when the package is too old to look — so absence
   *  here means "the map could not say". A consumer that must type-check against a FOREIGN
   *  declaration (the indexed member spelling, structure/memory-access.ts's `pointeeElement`) refuses on
   *  absence; a consumer synthesizing its OWN declaration may still flatten, because its access
   *  and its declaration then agree by construction. That is why {@link structFieldInnerExtents}
   *  answers `[]` for absence and the refusal lives at the access site instead. */
  dims?: (number | null)[];
  /** BITFIELD field only: the field's width in BITS. Its PRESENCE is what marks a field a
   *  bitfield — `size` above stays the byte SPAN its bits touch, which is why the exact
   *  (offset,size) scalar-field rules must exclude it. The span is NOT the access the compiler
   *  uses: measured with the pinned agbcc, `u32 x : 8` at bit 12 spans 2 bytes and is reached by
   *  a WORD, `u32 a : 20` spans 3, and `u16 a : 2` spans 1 in a 2-byte container. A consumer
   *  needing the access width computes it from `bitOffset`/`bitWidth` (structure/bitfields.ts). The
   *  provider only emits these for LITTLE-ENDIAN ELFs: both the extract equation the access
   *  recognizer solves and the `u32 name : n` layout model the synthesis verifies are LE-GCC
   *  semantics, so a big-endian map carries no bitfield members at all (today's behavior). */
  bitWidth?: number;
  /** BITFIELD field only: the bit position of the field's LOW bit within the byte at `offset`
   *  (LSB-first) — the field's absolute low bit is `offset*8 + bitOffset`. Required alongside
   *  `bitWidth`; a bitfield missing it is malformed and declines the whole layout. */
  bitOffset?: number;
}

/** What a `shape:'pointer'` global POINTS AT, when the sidecar says its target is a struct/union.
 *  The pointer cell itself is 4 bytes whatever it addresses; this is about the OTHER end — it is
 *  what lets an access through the LOADED pointer spell `gPtr->field` instead of byte arithmetic
 *  on the cell's value. Absent when the target is not a struct (a scalar/pointer/function target). */
export interface SymbolPointee {
  /** the name the pointee type is declared under — a struct tag, or the typedef alias for the
   *  `typedef struct {…} T;` idiom (absent when the DWARF gives the target no name at all) */
  structName?: string;
  /** total byte size of the pointee type */
  size?: number;
  /** the pointee's fields — absent when the sidecar carries no layout for the named type, which
   *  is exactly when no field spelling may be attempted */
  layout?: SymbolStructField[];
  /** the POINTEE type is volatile-qualified (`volatile struct S *g`) — a fact about the OTHER end
   *  of the pointer, independent of the cell's own qualifiers (`struct S *volatile g`, which is
   *  `SymbolInfo.volatile`). Synthesis must reproduce it, and it forbids the named spelling
   *  outright: `gPtr->m` would be a volatile access where the cast form it replaces was plain */
  volatile?: boolean;
  /** the POINTEE type is const-qualified (`const struct S *g`) — same independence from the
   *  cell's own `const`. A STORE through a member's name is then a hard error */
  const?: boolean;
}

/** One declared type in a signature — width, signedness, pointer-ness. Deliberately the same
 *  vocabulary a struct member uses, so a parameter and a field of the same C type describe
 *  identically. `size: null` = the DWARF did not size it.
 *
 *  NO POINTEE, and the absence is UPSTREAM's rather than a shape asmlift dropped:
 *  `@gba-kit/debug-info`'s `TypeFacts` — what a `FunctionSignature`'s params are made of — is
 *  exactly these three fields. {@link SymbolInfo.pointee} exists only for a symbol AT AN ADDRESS.
 *  Widening this is priced in docs/level-tower.md and pinned in test/param-pointee-variation.test.ts. */
export interface SymbolTypeFacts {
  size: number | null;
  signed: boolean | null;
  pointer?: boolean;
}

/** A CODE symbol's declared signature, read from the project's own DWARF.
 *
 *  LEAKAGE WARNING, and it is the whole reason `asIfUndecompiled` exists: a compiler emits this
 *  only for a function it COMPILED. Every benchmark row is already decompiled, so the row's own
 *  signature is present there and absent for the user, who is decompiling the one function whose
 *  definition their project does not have. Only CALLEE signatures transfer. */
export interface SymbolSignature {
  /** the return type, or null for `void` */
  returns: SymbolTypeFacts | null;
  /** the definition's own parameter list — authoritative (a definition records what it takes) */
  params: SymbolTypeFacts[];
}

export interface SymbolInfo {
  name: string;
  kind: 'code' | 'data';
  /** `kind: 'code'` only — the declared signature from the project's DWARF. DEFINITION-DERIVED:
   *  see {@link SymbolSignature} and {@link asIfUndecompiled}. */
  signature?: SymbolSignature;
  /** a DWARF DIE exists for this name ⇒ the project headers declare it (safe to emit) */
  declared?: boolean;
  /** total byte size — complete-typed globals only; an unsized extern array has none */
  size?: number;
  /** the byte-sensitive declaration shape (drives P2 rendering; absent ⇒ name-only) */
  shape?: 'scalar' | 'array' | 'struct' | 'pointer';
  /** scalar signedness for `shape:'scalar'` (absent = not a base type, e.g. an enum) — types
   *  the synthesized `extern T name;` declaration */
  signed?: boolean;
  /** element byte width for `shape:'array'` — enables the bare `gSym[i]` spelling */
  elemSize?: number;
  /** element signedness for `shape:'array'` — types the env entry. ABSENT is an element that is
   *  no base type (DWARF's pointer, struct or enum element), which the bare `gSym[i]` spelling
   *  never reads as an integer (structure/globalaccess.ts `bareArrayElement`); a synthesized
   *  declaration still reads it unsigned */
  elemSigned?: boolean;
  /** the element of a `shape:'array'` is a POINTER by the declaration the output compiles against.
   *  No map states it: the structurer sets it on the shape it reads where the declaration context
   *  declares the array of pointers (structure/declared-storage.ts `contextPointerElement`), no
   *  word access of the function may be the element under another type (`wordAliasesElement`) and
   *  the function stores into no `const` element (`storesConstElement`). The bare `gSym[i]` is
   *  then a pointer value, read through a cast to the integer the assembly reads (`(s32)gSym[i]`)
   *  and stored through `(void *)` (structure/globalaccess.ts `bareArrayElement`) */
  elemPointer?: true;
  /** ARRAY RANK for `shape:'array'` — the per-dimension extents, outermost first (`u16
   *  g[4][0x400]` → `[4, 1024]`), `null` for an unbounded one. It is NOT `size`/`elemSize`
   *  restated: those size the object, this says how many subscripts reach an ELEMENT. `gSym[i]`
   *  on a rank-2 array is a ROW — against the project's own header that is a type error, or,
   *  where the row address flows into an integer context, silently the wrong address. So the
   *  bare spelling needs the leading subscripts (`gSym[0][i]`), and its ABSENCE is what forbids
   *  the bare spelling from being attempted at all (see the provider's dims capability gate:
   *  a package that cannot report rank must not be read as "rank 1"). */
  dims?: (number | null)[];
  /** the real struct tag for `shape:'struct'` — names the synthesized struct declaration
   *  (absent ⇒ synthesis mints a placeholder tag; the tag is codegen-arbitrary) */
  structName?: string;
  /** the declaration is volatile-qualified — load-bearing for synthesis: a non-volatile decl
   *  of an MMIO global lets the compiler fold/reorder accesses (wrong bytes AND semantics) */
  volatile?: boolean;
  /** the declaration is const-qualified (ROM tables) — spelling fidelity */
  const?: boolean;
  /** field names/offsets for `shape:'struct'` — enables `gSym.field` interior spelling */
  layout?: SymbolStructField[];
  /** the pointee facts for `shape:'pointer'` — enables the `gPtr->field` interior spelling
   *  (absent ⇒ the target is not a struct, or the sidecar named no layout for it) */
  pointee?: SymbolPointee;
  /** This name is an ADDRESS-CAST MACRO, and this is its body verbatim from the project header
   *  (`(*(u32 *)0x03005290)`). Some projects name a fixed RAM cell that way instead of declaring
   *  an `extern` — and the two are not interchangeable in the bytes: an `extern` makes the
   *  compiler emit a RELOCATED pool word (`.word gSym`), while the macro expands to a literal
   *  address and emits a NUMERIC one (`.word 0x3005290`). Matching a target that shows the
   *  numeric word therefore requires the macro spelling, not merely a name.
   *
   *  Everything else about it is already the global machinery: the macro expands to an lvalue, so
   *  `gName`, `gName = v` and `&gName` all mean what they mean for an `extern`. Only the
   *  DECLARATION differs — `#define name body` instead of `extern T name;` — which is why the
   *  body is carried rather than reconstructed. */
  macroBody?: string;
  /** This name is a FILE-SCOPE GLOBAL REGISTER VARIABLE, and this is the register's `__asm__` name
   *  (`target.globalRegisterVariables`): the lift reads and writes a callee-saved register no
   *  prologue saved as this global. `gName` and `gName = v` mean what they mean for an `extern`, and
   *  `&gName` is an error, as for any register variable. Only the DECLARATION differs —
   *  `register T name __asm__("r8");` instead of `extern T name;`. */
  globalRegister?: string;
}

/** The struct tag a struct global is declared by: the map's `structName`, else the placeholder the
 *  declarations block (declare.ts) defines it under. The ONE copy of that rule, so a local typed by
 *  it (l3/structbase.ts) names the struct the declarations block defines. */
export function structTag(name: string, info: Pick<SymbolInfo, 'structName'>): string {
  return info.structName ?? `Asmlift_${name}`;
}

/** THE one reading of {@link SymbolInfo.dims} for spelling C, shared by the access side
 *  (structure.ts's bare-name gate) and the declaration side (declare.ts) so the two cannot
 *  disagree about an array's shape.
 *
 *  Returns the INNER extents — every dimension but the outermost. The outermost is excluded
 *  because C lets a declaration omit it, and the inner ones are exactly what scales a leading
 *  subscript. `[]` is the rank-1 answer: one subscript, `extern T gSym[];`, the spelling this has
 *  always had.
 *
 *  An ABSENT `dims` also reads as rank 1, because that is what the author of such a map said: the
 *  ELF provider's capability gate refuses a @gba-kit/debug-info that cannot report rank, so
 *  absence here can only come from a hand-written map whose `shape:'array'` states a plain array.
 *  Absence never means "the package could not say" — that case fails loudly at load.
 *
 *  Null means NO consistent pair is available (a stated rank with an unknown inner extent, which
 *  neither a declaration nor a subscript can spell). Both sides honour it the same way: the access
 *  falls back to `((T *)&gSym)[i]`, the declaration to the flat `extern T gSym[];` — valid
 *  together under whatever the project's own header says. */
export function arrayInnerExtents(info: SymbolInfo): number[] | null {
  const dims = info.shape === 'array' ? info.dims : undefined;
  if (dims === undefined || dims.length <= 1) {
    return [];
  }
  const inner = dims.slice(1);
  return inner.every((d) => typeof d === 'number' && d > 0) ? (inner as number[]) : null;
}

/** {@link arrayInnerExtents}, one indirection down: the INNER extents of an array MEMBER, shared
 *  by the access side (structure.ts's indexed member spelling) and the declaration side
 *  (symbolFieldType) so the two cannot disagree about a member's shape.
 *
 *  `[]` is the rank-1 answer — one subscript, `u8 x[48];`, the spelling every map has had. It is
 *  ALSO what an absent `dims` answers, because the declaration synthesis that reads this renders
 *  the member itself and so cannot be wrong about it. A consumer type-checking against a header it
 *  did NOT write must test `f.dims === undefined` first and decline; see {@link
 *  SymbolStructField.dims} for why that asymmetry is real rather than a shortcut.
 *
 *  Null means NO consistent pair is available (a stated rank with an unknown or non-positive inner
 *  extent, which neither a declaration nor a subscript can spell), and both sides honour it the
 *  same way: the declaration falls back to the flat member, the access to the cast form. */
export function structFieldInnerExtents(f: SymbolStructField): number[] | null {
  const dims = isArrayField(f) ? f.dims : undefined;
  if (dims === undefined || dims.length <= 1) {
    return [];
  }
  const inner = dims.slice(1);
  return inner.every((d) => typeof d === 'number' && d > 0) ? (inner as number[]) : null;
}

/** address → symbols at that address; `[0]` is the provider's canonical pick. */
export type SymbolMap = Map<number, SymbolInfo[]>;

/** THE one test for "is this field an array". The PRESENCE of `elemSize` is what marks one (see
 *  the field doc) — `length` is a separate fact that a flexible array member legitimately lacks,
 *  so testing it instead silently reclassifies such a member as a scalar cell. */
export function isArrayField(f: SymbolStructField): boolean {
  return f.elemSize !== undefined;
}

/** THE one test for "is this field a POINTER", and it is a test of TWO facts. The flag alone is
 *  not enough: {@link symbolFieldType} declares a pointer only at `size === 4`, so a `pointer`
 *  member of any other size declares as a scalar cell or a byte array — and a consumer trusting
 *  the flag alone would spell pointer arithmetic on a value the very declaration beside it calls a
 *  `u16`. The two answers must be the SAME answer, for the same reason declaredFields and the
 *  synthesis must: core reasoning about a member as something the declaration does not declare is
 *  non-compiling C. */
export function isPtrField(f: SymbolStructField): boolean {
  return f.pointer === true && f.size === 4;
}

/** THE one test for "is this field a bitfield" — the PRESENCE of `bitWidth` (see the field doc).
 *  The exact (offset,size) scalar-field rules must exclude these: a 7-bit field whose bits span
 *  2 bytes carries `size: 2` and would otherwise match a plain u16 read at its offset. */
export function isBitfieldField(f: SymbolStructField): boolean {
  return f.bitWidth !== undefined;
}

/** Does this declaration make an access at `byte` of the object volatile? The object's own
 *  qualifier answers for every byte. A qualified MEMBER answers only for the bytes it spans — the
 *  `vu16 field;` idiom puts one in a struct whose other members are ordinary cells — and one of
 *  unknown extent spans whatever follows it. `null` is an access whose offset is not pinned, which
 *  may reach any member, so only a layout whose every member is qualified answers it. A member this
 *  module cannot read (`SymbolMap` is caller-supplied) qualifies nothing. */
export function declaresVolatile(info: SymbolInfo | undefined, byte: number | null): boolean {
  if (info?.volatile === true) {
    return true;
  }
  const layout: unknown = info?.layout;
  if (!Array.isArray(layout) || layout.length === 0) {
    return false;
  }
  const qualified = (f: unknown): f is SymbolStructField => wellFormedField(f) && f.volatile === true;
  if (byte === null) {
    return layout.every(qualified);
  }
  return layout.some((f) => qualified(f) && byte >= f.offset && (f.size === null || byte < f.offset + f.size));
}

/** IS THE GLOBAL `sym` DECLARED WITH NO VOLATILE BYTE AT `byte`? (`declared-plain`) `null` is an
 *  access that names no byte, which is plain only where no byte of the object is qualified. The map
 *  answers before the context where it lays the object out, as raise/declared-volatile.ts reads them;
 *  a struct the map names with no layout, and an object neither declares, answer no — nothing is in
 *  evidence. So does an array whose element the map does not name a base type (no `elemSigned`):
 *  the map carries the qualifiers of the array's element chain and no element layout, so klonoa's
 *  `struct EntityAnimationInfo gEntityAnimationInfo[]`, whose `frame` member is `volatile u8`,
 *  reads as an array with no volatile byte. A struct member that nests a struct holding a volatile
 *  field is still judged by the member's own qualifier: the map's member facts do not tell it from
 *  an enum, and calling every enum member unknown would stamp the merged-arm reads this gate
 *  refuses. */
export function declaredPlain(
  sym: string,
  byte: number | null,
  info: SymbolInfo | undefined,
  context: ContextGlobals | undefined,
): boolean {
  const layout = Array.isArray(info?.layout) ? info.layout : [];
  if (layout.length > 0) {
    return byte === null
      ? info?.volatile !== true && !layout.some((f) => f.volatile === true)
      : !declaresVolatile(info, byte);
  }
  if (context?.volatiles.has(sym) === true) {
    return false;
  }
  if (info?.declared === true && info.shape !== undefined && info.shape !== 'struct') {
    if (info.shape === 'array' && typeof info.elemSigned !== 'boolean') {
      return info.volatile !== true && context?.declared.has(sym) === true;
    }
    return info.volatile !== true;
  }
  return context?.declared.has(sym) === true;
}

/** DO THE DECLARATIONS ADD NO QUALIFIER TO ANY READ OF THE GLOBAL `sym`, OR THROUGH IT? The
 *  whole-object sibling of `declaredPlain`, for a reader that merges two reads spelled alike
 *  (l3/initfirst.ts, through `SFn.plainGlobals`) where `declaredPlain` only declines to pin one.
 *  It differs on purpose:
 *   - it asks of every byte of the object and, where the object is a pointer, of what it points
 *     at, since the merged read may be one through the pointer's value;
 *   - the context must declare the object — the map alone is not enough, as it is there for a
 *     scalar or an array it shapes — and neither the context nor the map may qualify a byte,
 *     where `declaredPlain` lets a map layout answer alone.
 *  The map's member facts miss a volatile field inside a nested struct (`declaredPlain`'s note);
 *  the context reads members through, and here it must declare the object. */
export function declaredPlainThroughout(
  sym: string,
  info: SymbolInfo | undefined,
  context: ContextGlobals | undefined,
): boolean {
  // a map is public input: a layout this cannot read is not in evidence, so it answers no
  const layouts: unknown[] = [info?.layout, info?.pointee?.layout].filter((l) => l !== undefined);
  const mapQualifies =
    info?.volatile === true ||
    info?.pointee?.volatile === true ||
    layouts.some((l) => !Array.isArray(l) || l.some((f: unknown) => !wellFormedField(f) || f.volatile === true));
  return (
    context?.declared.has(sym) === true &&
    !context.volatiles.has(sym) &&
    !context.pointeeVolatiles.has(sym) &&
    !mapQualifies
  );
}

/** Does the map declare a bitfield member anywhere, in a symbol's own layout or its pointee's? */
export function declaresBitfields(symbols: SymbolMap): boolean {
  return [...symbols.values()].some((infos) =>
    infos.some((i) => [...(i.layout ?? []), ...(i.pointee?.layout ?? [])].some(isBitfieldField)),
  );
}

/** A layout member that {@link declaredFields} passed: sizable, and seated at an offset no
 *  earlier member already covers. */
export type DeclaredField = SymbolStructField & { size: number };

/** Is `f` shaped like a layout member at all? `SymbolMap` is public API — a caller-supplied map
 *  (the webapp accepts one) must be DECLINED, never crash the pipeline. */
function wellFormedField(f: unknown): f is SymbolStructField {
  if (typeof f !== 'object' || f === null) {
    return false;
  }
  const m = f as Partial<SymbolStructField>;
  if (
    typeof m.name !== 'string' ||
    typeof m.offset !== 'number' ||
    !Number.isFinite(m.offset) ||
    !(m.size === null || (typeof m.size === 'number' && Number.isFinite(m.size) && m.size >= 0))
  ) {
    return false;
  }
  // `dims`, when stated, must be an array of positive extents or nulls whose product is the
  // member's own `length` — three facts that contradict each other cannot all be trusted, exactly
  // as `elemSize * length !== size` declines the layout below. A member with no `elemSize` is not
  // an array and may not carry a rank at all.
  if (m.dims !== undefined) {
    if (
      !Array.isArray(m.dims) ||
      m.dims.length === 0 ||
      m.elemSize === undefined ||
      !m.dims.every((d) => d === null || (typeof d === 'number' && Number.isInteger(d) && d > 0))
    ) {
      return false;
    }
    // The product test has to hold over the NUMERIC extents alone, not only when every extent is
    // numeric. A partly-null rank still constrains `length`: `[null, 5]` says the member's
    // elements come in rows of five, so a `length` of 48 contradicts it exactly as `[6, 9]` and 48
    // do — and symbolFieldType, which recovers a missing outer extent as `length / prod(inner)`,
    // would spell that pair `u8 grid[9.6][5];`. A non-integral quotient is not a spelling defect
    // to patch downstream: it is the same three-facts-disagree malformation, declined here.
    const numeric = (m.dims as (number | null)[]).filter((d): d is number => typeof d === 'number');
    const stated = numeric.reduce((a, b) => a * b, 1);
    if (m.length !== undefined && (numeric.length === m.dims.length ? stated !== m.length : m.length % stated !== 0)) {
      return false;
    }
  }
  // A bitfield's two facts must be present TOGETHER and internally consistent — a bitWidth with
  // no bitOffset (or bits outside the byte span `size` claims) leaves the field unseatable, so
  // the member is malformed and the layout declines whole like any other malformed member.
  if (m.bitWidth !== undefined) {
    return (
      typeof m.bitWidth === 'number' &&
      Number.isInteger(m.bitWidth) &&
      m.bitWidth > 0 &&
      typeof m.bitOffset === 'number' &&
      Number.isInteger(m.bitOffset) &&
      m.bitOffset >= 0 &&
      typeof m.size === 'number' &&
      m.bitOffset + m.bitWidth <= m.size * 8
    );
  }
  return true;
}

/**
 * THE one definition of "which members of this layout exist", for every consumer: the declaration
 * SYNTHESIS that PRINTS them (declare.ts) and the access rules that NAME them (structure.ts).
 * Returns the members in offset order, or null when the layout cannot be reproduced faithfully at
 * all — and the two answers must be the same answer, because core naming a member that synthesis
 * does not declare is non-compiling C.
 *
 * Declines the WHOLE layout on an unsizable member (its successors' offsets are then unknowable,
 * so no member of it can be seated), on a malformed one, and on an array member whose
 * `elemSize * length` does not account for its `size` (the three facts contradict each other, so
 * none of them can be trusted). SELECTS by dropping a member an earlier one already covers — the
 * union-alias rule: `struct { u32 word; u16 half; }` at one offset declares the first view only,
 * so `half` is a name no declaration carries and no access may spell.
 */
export function declaredFields(layout: SymbolStructField[] | undefined): DeclaredField[] | null {
  if (!Array.isArray(layout)) {
    return null;
  }
  // Validate BEFORE sorting: the comparator reads `.offset`, so a malformed entry would throw
  // there rather than decline here — the crash this function exists to prevent.
  for (const m of layout) {
    if (!wellFormedField(m) || m.size === null) {
      return null;
    }
    if (isArrayField(m) && m.length !== undefined && m.elemSize! * m.length !== m.size) {
      return null;
    }
  }
  // The cursor is in BITS so co-located bitfields seat correctly: `u32 a:2; u32 b:3;` are two
  // members at byte offset 0, not a union alias. For plain members the arithmetic is the old
  // byte cursor times 8 — behavior-identical for every bitfield-free layout.
  const lowBitOf = (m: DeclaredField): number => m.offset * 8 + (m.bitWidth !== undefined ? m.bitOffset! : 0);
  const members = (layout as DeclaredField[])
    .slice()
    .sort((a, b) => lowBitOf(a) - lowBitOf(b) || (a.bitWidth ?? -1) - (b.bitWidth ?? -1));
  const out: DeclaredField[] = [];
  let bitCursor = 0;
  for (const m of members) {
    const lo = lowBitOf(m);
    if (lo < bitCursor) {
      continue; // an overlapping (union) member: the first view is declared, the alias is not
    }
    if (m.bitWidth !== undefined) {
      // The synthesis lays bitfields as LE-GCC `u32 name : n`, whose allocation never straddles
      // a 32-bit unit — a field that would cannot be reproduced, so it is not declared (its bits
      // pad instead) and no access may name it. The cursor does NOT advance: the bits stay a hole.
      if (Math.floor(lo / 32) !== Math.floor((lo + m.bitWidth - 1) / 32)) {
        continue;
      }
      out.push(m);
      bitCursor = lo + m.bitWidth;
    } else {
      out.push(m);
      bitCursor = (m.offset + m.size) * 8;
    }
  }
  return out;
}

/**
 * THE one copy of "what C type does a map field declare", consumed by the declaration SYNTHESIS
 * (declare.ts, which prints it). A per-consumer copy would let the emitted declaration and the
 * type a consumer reasoned against disagree about what a member is.
 *
 * An ARRAY field declares its own element type and length — spelling `u16 x[8]` as `u8 x[16]`
 * keeps the layout but makes `x[i]` index BYTES, a wrong address. That spelling is used ONLY when
 * the element is a 1/2/4-byte BASE type, `elemSigned` being the witness that it is one: an array
 * of 2-byte STRUCTS declared `u16 x[n]` acquires an alignment the real member does not have, and
 * at an odd offset the compiler then inserts padding that shifts every later member. Such a
 * member declares the byte array of its own size instead, which has no alignment to acquire.
 *
 * A POINTER field types `void *` (an integer guess flips relational compares of the loaded value).
 * Everything else is the 1/2/4 scalar cell at its declared signedness — with the 4-byte
 * no-base-type case (an enum member) spelled s32 on the C89 enum=int rule — or a `u8 name[size]`
 * byte array when it is no scalar cell at all (a nested struct, an 8-byte member).
 */
export function symbolFieldType(f: DeclaredField): IrType {
  if (isArrayField(f)) {
    const scalarElem = f.elemSigned !== undefined && (f.elemSize === 1 || f.elemSize === 2 || f.elemSize === 4);
    if (!(scalarElem && f.length !== undefined && f.elemSize! * f.length === f.size)) {
      return T.array(T.u(8), f.size);
    }
    // The declared RANK, when the map states one: `u8 x[6][8]` rather than `u8 x[48]`. Same
    // object and same size either way — but a foreign header declares the member ONE of those two
    // ways, and an access spelled against the other does not type-check (see
    // SymbolStructField.dims). An unspellable rank (null) keeps the flat member.
    //
    // The outer extent is RECOVERED as `length / prod(inner)` — the map may leave the outermost
    // subrange null where it knows the total. wellFormedField already declines a `length` the
    // inner extents do not divide, so the quotient is a whole number for any layout that reached
    // here; it is re-checked rather than assumed because this function is exported and a
    // fractional extent prints `u8 grid[9.6][5];`, which is not C. The flat member is the honest
    // fallback, the same one an unspellable inner extent takes.
    const inner = structFieldInnerExtents(f);
    const elem = T.int(f.elemSize! * 8, f.elemSigned!);
    if (inner === null || inner.length === 0) {
      return T.array(elem, f.length);
    }
    const outer = f.length / inner.reduce((a, b) => a * b, 1);
    return Number.isInteger(outer) && outer > 0
      ? [outer, ...inner].reverse().reduce<IrType>((t, n) => T.array(t, n), elem)
      : T.array(elem, f.length);
  }
  if (f.pointer && f.size === 4) {
    // The pointee width is byte-load-bearing: arithmetic on the loaded pointer scales by it, so
    // `p - 4` through the header's `u16 *` and through a guessed `void *` reach different bytes.
    // Only a base-type target is spelled; anything else keeps `void *`, which is address-identical
    // for any object pointer and never derefs.
    const scalarPointee = f.pointeeSize === 1 || f.pointeeSize === 2 || f.pointeeSize === 4;
    return T.ptr(scalarPointee ? T.int(f.pointeeSize! * 8, f.pointeeSigned ?? false) : T.void());
  }
  if (isBitfieldField(f)) {
    // The BASE type of the synthesized `u32 name : n` — the `: n` itself is the declaration
    // renderer's job (StructFieldDecl.bits). 32-bit base always: that is the LE-GCC unit model
    // declaredFields verified the layout against. A signless bitfield declares unsigned — the
    // extract recognizer refuses to NAME one anyway, so the choice only types padding.
    return T.int(32, f.signed ?? false);
  }
  if (isScalarCellSize(f.size)) {
    return scalarCellType(f.size, f.signed);
  }
  return T.array(T.u(8), f.size);
}

/** The array shape the DECLARATION actually spells for a member — the extents outermost first and
 *  the element type left at the bottom — read back out of {@link symbolFieldType} rather than
 *  re-derived from the map's own facts. It answers whatever that declaration is, which for a
 *  member with no spellable element type is the flat `u8 name[size]`: extents `[size]` over `u8`,
 *  not the empty shape.
 *
 *  Exists because "how many subscripts does this member take, and of what" was being answered
 *  twice: once here (which needs `length` and a base-type `elemSigned`, and declares the flat byte
 *  array without either) and once straight off `dims` at the access site. `dims` and `length` are
 *  INDEPENDENT facts — a flexible array member states a stride and no bound (see
 *  SymbolStructField.length), and a member whose OUTERMOST subrange is unbounded (`u8 data[][8]`,
 *  legal C) reaches a map as `dims: [null, 8]` with no `length` at all. The declaration then spells
 *  `u8 grid[48];` while an access reading the rank off `dims` spells `gPtr->grid[0][a0];`, which is
 *  not C (`subscripted value is not an array, pointer, or vector`). An access side that asks THIS
 *  question cannot diverge from the declaration whatever gate symbolFieldType grows next. */
export function declaredArrayShape(f: DeclaredField): { extents: number[]; elem: IrType } {
  let t = symbolFieldType(f);
  const extents: number[] = [];
  while (t.kind === 'array') {
    extents.push(t.count);
    t = t.elem;
  }
  return { extents, elem: t };
}

/** A 4-byte member/scalar with NO base-type signedness is the enum idiom — C89 says int. */
export const ENUM_IS_SIGNED = true;

/** Is this byte size one a base type can spell? */
export function isScalarCellSize(size: number | undefined): size is 1 | 2 | 4 {
  return size === 1 || size === 2 || size === 4;
}

/** THE SIGNEDNESS AN ACCESS OF THIS WIDTH STATES. A sub-word load says in the instruction whether
 *  it sign- or zero-fills; a whole-word one performs no extension at all, so whatever `signed`
 *  its attrs carry says nothing about the cell. Every comparison between an access and a
 *  declaration normalizes both sides through here — `rank-declare.ts`'s `bareGlobalAccessFacts`
 *  for a bare name over a whole function, `raise/offsetnames.ts` for the accesses made through one
 *  address — or a 4-byte load's incidental attr decides a declaration. */
export function accessSignedness(width: number, signed: boolean | undefined): boolean {
  return signed === true && width < 4;
}

/** THE DECLARED type of a 1/2/4-byte scalar cell — what `extern T gSym;` synthesis writes, and
 *  therefore what `&gSym` actually points to.
 *
 *  Extracted because this rule had drifted into a fourth copy. It is NOT `scalarTypeForAccess`,
 *  which answers a different question — the type an ACCESS of that width reads — and collapses
 *  every 4-byte access to `s32` whatever the signedness. Using that one to decide "does `&gSym`
 *  already have the destination's type" silently answered YES for a `u32` cell reaching an
 *  `s32 *`, and the incompatible-pointer assignment survived. Declaration side and access side are
 *  separate facts; this is the declaration one. */
export function scalarCellType(size: 1 | 2 | 4, signed: boolean | undefined): IrType {
  return T.int(size * 8, signed ?? (size === 4 ? ENUM_IS_SIGNED : false));
}

/**
 * THE gate on every spelling through a POINTER global's value: the members a `gPtr->member`
 * spelling may name, or null when nothing may be named through this pointee at all. Null unless
 * the pointee is named (synthesis has no tag to declare it under otherwise), sized (the struct
 * type is incomplete otherwise), and its layout is declarable ({@link declaredFields}) — the same
 * three conditions declare.ts needs to emit `struct Tag *gPtr;` rather than falling back to
 * `extern void *gPtr;`. Both must decline together: core naming a member of an undeclared pointee
 * is non-compiling C.
 */
export function pointeeFields(pointee: SymbolPointee | undefined): DeclaredField[] | null {
  if (pointee?.structName === undefined || pointee.size === undefined) {
    return null;
  }
  return declaredFields(pointee.layout);
}

/** A name C can spell. Splat's `func_X.NON_MATCHING` labels are sized data aliases that are not. */
const C_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** THE one object an address names, decided once per address so every lookup that lands there
 *  spells the same name. Two names for one object inside one function are not a style problem:
 *  the compiler treats distinct symbols as non-aliasing and forwards a store made through one past
 *  a store made through the other.
 *
 *  Usually the canonical `[0]`. The exception is an unsized data label ranked first over the sized
 *  object that starts at the same address (sa3's `gUnknown_08358528` over the 540-byte
 *  `Map_zone_1_act_hub_fg0`, pokeemerald's `gMultiBootProgram_BerryGlitchFix_End` over
 *  `gMultiBootProgram_PokemonColosseum_Start`): the object is the sized one, because only it has
 *  an extent, so both an exact hit and an interior hit name it. Never where any alias is code: a
 *  sized data alias there is a label over the function's bytes (MIPS `func_X.NON_MATCHING`, which
 *  splat maps rank behind an unsized `gcc2_compiled.` marker), not an object. */
function objectAt(infos: readonly SymbolInfo[]): SymbolInfo {
  const head = infos[0];
  if (head.kind !== 'data' || head.size !== undefined || infos.some((i) => i.kind === 'code')) {
    return head;
  }
  return infos.find((i) => i.kind === 'data' && i.size !== undefined && C_IDENTIFIER.test(i.name)) ?? head;
}

/** Kind-aware two-probe lookup for a pool-loaded 32-bit value. Exact match first (any kind), which
 *  names {@link objectAt}'s object; on miss, `value & ~1` — accepted ONLY when the hit is code,
 *  because ELF function addresses are stored with the Thumb bit cleared while a Thumb code pointer
 *  in a pool is odd. An exact odd-DATA hit therefore wins over a masked code hit (odd data
 *  addresses are real).
 *
 *  The masked probe asks for the CODE alias at that address, not for the canonical `[0]`: a
 *  table-end or segment marker can share its address with the function that follows it, and the
 *  provider may rank the marker first (pokeemerald's `gMysteryEventScriptCmdTableEnd` over
 *  `GameCubeMultiBoot_Hash`). An odd pool word there is still the function's Thumb pointer. */
export function lookupSymbol(map: SymbolMap, value: number): SymbolInfo | null {
  const exact = map.get(value);
  if (exact !== undefined && exact.length > 0) {
    return objectAt(exact);
  }
  if ((value & 1) === 1) {
    const code = map.get(value & ~1)?.find((info) => info.kind === 'code');
    if (code) {
      return code;
    }
  }
  return null;
}

/** Interior attribution: the data symbol whose `[address, address+size)` range contains
 *  `value` strictly inside (offset > 0 — exact bases go through `lookupSymbol`). Only
 *  complete-typed globals carry a size, so unsized arrays never attribute. The symbol at each
 *  base is {@link objectAt}'s, the same one an exact hit on that base names. */
export function lookupInterior(map: SymbolMap, value: number): { info: SymbolInfo; offset: number } | null {
  for (const [addr, infos] of map) {
    const info = objectAt(infos);
    if (info.kind !== 'data' || info.size === undefined) {
      continue;
    }
    if (value > addr && value < addr + info.size) {
      return { info, offset: value - addr };
    }
  }
  return null;
}

/** The `SymbolInfo` keys a project's DWARF can only carry because the symbol's DEFINITION was
 *  compiled from C. Everything else in the map survives a function that is still `INCLUDE_ASM`:
 *  its `.symtab` entry exists (the asm defines the label), and most globals it reads are typed by
 *  other code that references them. Listed here, once, so {@link asIfUndecompiled} and any later
 *  definition-derived fact (a signature, a local's type, a register location) stay in sync.
 *
 *  KNOWN GAP: "other code" is not guaranteed. agbcc writes a DWARF entry for an extern global only
 *  in a compilation unit that references it, so a global defined in asm (a NOTYPE symbol) that only
 *  the row's own body references takes its type from the row's decompiled C. Nothing here strips
 *  that type, because the map does not record which compilation unit typed a symbol. kleod has 10
 *  such globals across 6 rows, among them PauseMenuScreenHandler's `gUnk_081166F8[4][4]`. The
 *  CLI's repro reads the same ELF and sees the same types. */
const DEFINITION_DERIVED_KEYS = ['declared', 'signature'] as const satisfies readonly (keyof SymbolInfo)[];

/** The map a user actually has while decompiling `fn` — i.e. with `fn` still an `INCLUDE_ASM`
 *  stub in their project.
 *
 *  Every benchmark row is a function someone ALREADY decompiled, so the project ELF carries
 *  facts about it that exist only *because* the work is done. Scoring against those facts
 *  measures the harness, not the tool: it flatters any feature that reads them and transfers
 *  nothing to the user, who is decompiling the one function whose definition is absent. This
 *  rebuilds the map as that user's ELF would give it.
 *
 *  What it strips is the row's own DEFINITION-derived facts ({@link DEFINITION_DERIVED_KEYS}),
 *  NOT its name: an `INCLUDE_ASM` function still has a `.symtab` entry, so dropping the symbol
 *  outright would understate what a user has and make the map look worse than it is. Callee
 *  signatures, globals and struct layouts all stay — those are the transferable facts, and they
 *  are the point.
 *
 *  Address identity is preserved (aliases keep their order, `[0]` stays canonical) so a filtered
 *  map is a drop-in for the unfiltered one. */
export function asIfUndecompiled(map: SymbolMap, fn: string): SymbolMap {
  const leaks = (info: SymbolInfo): boolean =>
    info.kind === 'code' && info.name === fn && DEFINITION_DERIVED_KEYS.some((k) => info[k] !== undefined);
  // Return the SAME map when the row's own symbol carries no definition-derived fact — the common
  // case today, and it keeps the filter free to apply unconditionally on every row of a run.
  let any = false;
  for (const infos of map.values()) {
    if (infos.some(leaks)) {
      any = true;
      break;
    }
  }
  if (!any) {
    return map;
  }
  const out: SymbolMap = new Map();
  for (const [addr, infos] of map) {
    out.set(
      addr,
      infos.map((info) => {
        if (!leaks(info)) {
          return info;
        }
        const stripped = { ...info };
        for (const k of DEFINITION_DERIVED_KEYS) {
          delete stripped[k];
        }
        return stripped;
      }),
    );
  }
  return out;
}

/** Every fact but the name, canonically ordered — the equality a name collision is judged by. */
function factsOf(info: SymbolInfo): string {
  return JSON.stringify(
    Object.keys(info)
      .filter((k) => k !== 'name')
      .sort()
      .map((k) => [k, info[k as keyof SymbolInfo]]),
  );
}

/** NAME-keyed view over every symbol in the map, or over the names in `only` — what the structurer
 *  consumes (it sees gaddr symbol names, not addresses). Aliases at one address each appear under
 *  their own name.
 *
 *  One name can sit at SEVERAL addresses in a real project (file-static `sMenu` in two
 *  translation units, a `.symtab` full of same-named locals). Where those entries agree on their
 *  facts the collision is harmless — `InitSprite` at 16 sa3 addresses is 16 identical name-only
 *  entries. Where they DISAGREE, silently keeping whichever the map iterated last would apply one
 *  address's declaration shape to another address's global: the same layout, the wrong struct.
 *
 *  So a disagreeing name degrades to NAME-ONLY rather than picking. The name survives (dropping it
 *  outright would leave the reference undeclarable in the self-declared scoring world, turning a
 *  spelling question into a compile failure); only the shape facts, which are what could be wrong,
 *  are withheld — the honest cast spellings take over. `kind` is kept: it never disagrees in the
 *  vendored maps, and it is settled address-side by `lookupSymbol` before a name is ever used. */
export function symbolsByName(map: SymbolMap, only?: ReadonlySet<string>): Map<string, SymbolInfo> {
  const byName = new Map<string, SymbolInfo>();
  const conflicted = new Set<string>();
  for (const infos of map.values()) {
    for (const info of infos) {
      if (only !== undefined && !only.has(info.name)) {
        continue;
      }
      const prev = byName.get(info.name);
      if (prev === undefined) {
        byName.set(info.name, info);
      } else if (factsOf(prev) !== factsOf(info)) {
        conflicted.add(info.name);
      }
    }
  }
  for (const name of conflicted) {
    byName.set(name, { name, kind: byName.get(name)!.kind });
  }
  return byName;
}

/** Serialize a SymbolMap to a byte-stable JSON object (hex keys, sorted; array order kept —
 *  `[0]` is the canonical pick). The benchmark vendors this; the ELF itself never leaves the
 *  project checkout. */
export function symbolMapToJson(map: SymbolMap): Record<string, SymbolInfo[]> {
  const out: Record<string, SymbolInfo[]> = {};
  for (const addr of [...map.keys()].sort((a, b) => a - b)) {
    out[`0x${addr.toString(16).padStart(8, '0')}`] = map.get(addr)!;
  }
  return out;
}

export function symbolMapFromJson(obj: Record<string, SymbolInfo[]>): SymbolMap {
  const map: SymbolMap = new Map();
  for (const [k, infos] of Object.entries(obj)) {
    map.set(Number.parseInt(k, 16), infos);
  }
  return map;
}

const HEX_KEY = /^(0x)?[0-9a-fA-F]+$/;

/** STRUCTURAL VALIDATION of the vendored-map JSON, in core because BOTH readers of that format
 *  need it and a second hand-rolled copy is how they come to disagree about what a map is: the
 *  webapp's Symbols pane (which degrades — a bad map is reported and the run proceeds without
 *  one) and the cli's `tools.asmlift.symbols` (which is LOUD — an explicit config that failed to
 *  load must never read like a row that never had a map).
 *
 *  `symbolMapFromJson` alone cannot serve either: it is a total function over `Object.entries`,
 *  so `[]` and `{}` and `{"nope": []}` all yield an EMPTY map and no error at all. An empty map
 *  is exactly what a map-less run holds, and the two produce different source — so the shapes
 *  that silently reduce to it are the ones this checks. Only the load-bearing minimum is
 *  validated (hex keys, non-empty arrays, string `name`, `kind` ∈ code|data); the declaration
 *  SHAPE fields are typed by this module and fail soft downstream.
 *
 *  Emptiness is REPORTED, not judged: a caller that tolerates an empty map reads `map.size`
 *  itself. */
export function parseSymbolMapJson(obj: unknown): { map: SymbolMap } | { error: string } {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return {
      error: 'expected an object of hex addresses, e.g. {"0x03001234": [{"name": "gCounter", "kind": "data"}]}',
    };
  }
  for (const [key, infos] of Object.entries(obj)) {
    if (!HEX_KEY.test(key)) {
      return { error: `"${key}" is not a hex address key (e.g. "0x03001234")` };
    }
    if (!Array.isArray(infos) || infos.length === 0) {
      return { error: `"${key}" must map to a non-empty array of symbols` };
    }
    for (const info of infos as unknown[]) {
      const si = info as Partial<SymbolInfo> | null;
      if (
        typeof si !== 'object' ||
        si === null ||
        typeof si.name !== 'string' ||
        (si.kind !== 'code' && si.kind !== 'data')
      ) {
        return { error: `"${key}": every symbol needs a string "name" and "kind": "code" | "data"` };
      }
    }
  }
  return { map: symbolMapFromJson(obj as Record<string, SymbolInfo[]>) };
}
