// asmlift — a declared struct or union on a target: its size, and whether a function returning it
// by value hands it back through a hidden pointer. The members come from a declaration
// (`proto.ts` AggregateLayout); the layout rules and the return rule are the target's
// (`compilerBehaviors.aggregateBoundary`, `largestAlignment`, `aggregateReturn`).
import { type IrType, type StructField, T } from './ir/types';
import {
  type AggregateLayout,
  type AggregateMember,
  type DeclaredArgRegister,
  type DeclaredArgs,
  type FloatWidth,
  type FnProto,
  type Prototypes,
  STANDARD_SIGNATURES,
  declaredCallArgs,
  declaredSigned,
  declaredWidth,
  declaresAggregateReturn,
  declaresVoidReturn,
  isAddress,
  ownArgumentWords,
  ownLeadingWordParams,
  paramClassOf,
  separateFileParams,
  wordsOf,
} from './proto';
import type { TargetDescription } from './target';

/** The size and alignment of a laid-out aggregate in bytes, or undefined where the declaration or
 *  the target leaves either open: a member not laid out, a member whose size or placement the
 *  target does not state (an enum, a bitfield), or a target that states no largest alignment. */
export function aggregateSize(
  layout: AggregateLayout,
  target: TargetDescription,
): { size: number; align: number } | undefined {
  const placed = place(layout, target);
  return placed && { size: placed.size, align: placed.align };
}

/** The byte offset of the member `path` names inside `layout` on `target`, each step a member of
 *  the struct or union the step before it names, and none of them an array or a bitfield: what
 *  `aggregateSize`'s walk places it at. Undefined where the walk places nothing, or a step names no
 *  member or more than one. */
export function memberPathOffset(
  layout: AggregateLayout,
  path: readonly string[],
  target: TargetDescription,
): number | undefined {
  const placed = place(layout, target);
  const [first, ...rest] = path;
  const at = layout.members?.flatMap((m, i) => (m.name === first ? [i] : [])) ?? [];
  if (placed === undefined || at.length !== 1) {
    return undefined;
  }
  const m = layout.members![at[0]];
  if (m.dims !== undefined || m.bits !== undefined) {
    return undefined;
  }
  if (rest.length === 0) {
    return placed.offsets[at[0]];
  }
  const inner = typeof m.type === 'string' ? undefined : memberPathOffset(m.type, rest, target);
  return inner === undefined ? undefined : placed.offsets[at[0]] + inner;
}

/** Each member's offset — a bitfield's is the byte its first bit is in — with the aggregate's size
 *  and alignment: `aggregateSize`'s walk. The cursor is in bits, since a bitfield can end
 *  mid-byte. */
function place(
  layout: AggregateLayout,
  target: TargetDescription,
): { size: number; align: number; offsets: number[] } | undefined {
  const { aggregateBoundary, largestAlignment, bitfieldPacking, packedAttribute } = target.compilerBehaviors;
  if (layout.members === undefined || aggregateBoundary === undefined || largestAlignment === undefined) {
    return undefined;
  }
  // packed: every member at the next byte and no rounding (`packedAttribute`); a packed bitfield is
  // placed by a rule not read here
  const packed = layout.packed === true;
  if (packed && (packedAttribute !== 'byte' || layout.members.some((m) => m.bits !== undefined))) {
    return undefined;
  }
  let bits = 0;
  let align = packed ? 1 : aggregateBoundary;
  const offsets: number[] = [];
  for (const m of layout.members) {
    if (m.bits !== undefined) {
      if (bitfieldPacking !== 'contiguous' || m.bits === 0 || typeof m.type !== 'string') {
        return undefined;
      }
      if (scalarBytes(m.type, target) === undefined) {
        return undefined;
      }
      offsets.push(layout.kind === 'struct' ? Math.floor(bits / 8) : 0);
      bits = layout.kind === 'struct' ? bits + m.bits : Math.max(bits, m.bits);
      continue;
    }
    const sized = memberSize(m, target);
    if (sized === undefined) {
      return undefined;
    }
    const one = packed ? { size: sized.size, align: 1 } : sized;
    align = Math.max(align, one.align);
    if (layout.kind === 'struct') {
      offsets.push(roundUp(Math.ceil(bits / 8), one.align));
      bits = (offsets[offsets.length - 1] + one.size) * 8;
    } else {
      offsets.push(0);
      bits = Math.max(bits, one.size * 8);
    }
  }
  return { size: roundUp(Math.ceil(bits / 8), align), align, offsets };
}

/** A declared struct as the IR types it: `name` at the size this target lays it out at, spelled as
 *  the headers spell it (`spelling`, which is what marks it theirs — ir/types.ts), with a field at
 *  its offset for each member the IR can type: a scalar, a pointer, or an array of either. A member
 *  it cannot — a nested struct or union, a bitfield, an enum, a plain `char`, whose signedness is
 *  the compiler's and stated nowhere — has no field, and so no read of it is typed. The struct is
 *  DEFINED from the declaration (declare.ts), not from these fields. Undefined for a union, whose IR
 *  type carries no name to declare it by, and where this target does not size it. */
export function aggregateType(
  name: string,
  spelling: string,
  layout: AggregateLayout,
  target: TargetDescription,
): IrType | undefined {
  const placed = layout.kind === 'struct' ? place(layout, target) : undefined;
  if (placed === undefined) {
    return undefined;
  }
  return {
    kind: 'struct',
    name,
    fields: typedFields(layout, placed.offsets, target),
    size: placed.size,
    declared: spelling,
  };
}

/** The fields the IR types for `layout`'s members at their `offsets`: a scalar, a pointer, or an
 *  array of either, and — with `nestUnder`, the name a nested type is built under — a nested
 *  struct or union member that is no array, typed the same way ({@link declaredElementType}). A
 *  bitfield is never a field. THE one builder, so the two entry points cannot come to type a
 *  member differently. */
function typedFields(
  layout: AggregateLayout,
  offsets: readonly number[],
  target: TargetDescription,
  nestUnder?: string,
): StructField[] {
  const fields: StructField[] = [];
  for (const [i, m] of layout.members!.entries()) {
    const type =
      m.bits !== undefined
        ? undefined
        : typeof m.type === 'string'
          ? scalarType(m.type)
          : nestUnder !== undefined && m.dims === undefined
            ? nestedType(`${nestUnder}_${m.name}`, m.type, target)
            : undefined;
    if (type !== undefined) {
      const typed = (m.dims ?? []).reduceRight<IrType>((elem, n) => T.array(elem, n), type);
      fields.push({ off: offsets[i], type: typed, name: m.name });
    }
  }
  return fields;
}

/** A declared struct as the ELEMENT of an array a declaration context declares is typed for the
 *  structurer (structuring-options.ts): `aggregateType`'s fields, and a field for each nested struct
 *  or union member that is no array, typed by its own members the same way (a union's at offset 0),
 *  so that every step of a member path through it (`g[i].u.s.m`) types. An access names the
 *  scalar at the end of the path (memory-access.ts `declaredMemberPath`); no declaration is
 *  printed from these fields, since the declarations block defines the element from its
 *  declaration (declare.ts), and a nested type's `name` (`<element>_<member>`) is never spelled.
 *  Kept apart from `aggregateType`, whose callers read a nested member's lack of a field as its
 *  bytes being untyped (`nestsFloat`, frontend/own-struct-return.ts). */
export function declaredElementType(
  name: string,
  spelling: string,
  layout: AggregateLayout,
  target: TargetDescription,
): IrType | undefined {
  return layout.kind === 'struct' ? nestedType(name, layout, target, spelling) : undefined;
}

function nestedType(
  name: string,
  layout: AggregateLayout,
  target: TargetDescription,
  spelling?: string,
): IrType | undefined {
  const placed = place(layout, target);
  if (placed === undefined) {
    return undefined;
  }
  const fields = typedFields(layout, placed.offsets, target, name);
  return layout.kind === 'union'
    ? { kind: 'union', members: fields, size: placed.size }
    : { kind: 'struct', name, fields, size: placed.size, ...(spelling !== undefined ? { declared: spelling } : {}) };
}

/** Whether a member `aggregateType` gives no field — a nested struct or union — holds a float at
 *  any depth. Its bytes are then read untyped, as the word, and nothing downstream sees the float
 *  that `*(s32 *)&s` would convert under a float reader (structure.ts `floatMemberBits` sees only
 *  the fields), so a caller that hands such bits out declines it here. */
export function nestsFloat(layout: AggregateLayout): boolean {
  const holdsFloat = (l: AggregateLayout): boolean =>
    (l.members ?? []).some((m) =>
      typeof m.type === 'string' ? scalarType(m.type)?.kind === 'float' : holdsFloat(m.type),
    );
  return (layout.members ?? []).some((m) => typeof m.type !== 'string' && holdsFloat(m.type));
}

/** A declared UNION OF INTEGERS as a local of it is typed: every member a field at offset 0, which
 *  a read names by its own width (structure.ts `frameStructMember`), at the size this target lays
 *  the union out at and spelled as the headers spell it, `union Un`. The IR has no named union
 *  (ir/types.ts's `union` is a cell's views, declared inline), so it is typed as the struct kind
 *  whose `declared` spelling the declarations block defines by the layout's own kind (declare.ts).
 *  Undefined unless every member is an integer scalar the IR types — no bitfield, array, nested
 *  aggregate, pointer or float — so no two fields at one offset share a width, and an access
 *  names at most one of them. */
export function integerUnionType(
  name: string,
  spelling: string,
  layout: AggregateLayout,
  target: TargetDescription,
): IrType | undefined {
  // the spelling must name a union too (`union Un`, or a typedef name the block binds to it)
  const placed = layout.kind === 'union' && !/^struct\s/.test(spelling) ? place(layout, target) : undefined;
  if (placed === undefined || layout.members!.length === 0) {
    return undefined;
  }
  const fields: StructField[] = [];
  for (const m of layout.members!) {
    const scalar =
      m.bits === undefined && m.dims === undefined && typeof m.type === 'string' ? scalarType(m.type) : undefined;
    if (scalar?.kind !== 'int' || fields.some((f) => f.type.kind === 'int' && f.type.width === scalar.width)) {
      return undefined;
    }
    fields.push({ off: 0, type: scalar, name: m.name });
  }
  return { kind: 'struct', name, fields, size: placed.size, declared: spelling };
}

/** The tag a struct or union spelling declares it by, with the spelling itself, qualifiers aside:
 *  `struct Tag` and `union Tag` name theirs, and a bare name is a typedef the declarations block
 *  defines under that name. Undefined for any other spelling, which names no type a local or an
 *  element of it could be declared with. */
export function aggregateTag(spelling: string): { tag: string; spelling: string } | undefined {
  const s = spelling
    .replace(/\b(?:const|volatile)\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  const tag = /^(?:(?:struct|union) )?([A-Za-z_]\w*)$/.exec(s)?.[1];
  return tag === undefined ? undefined : { tag, spelling: s };
}

/** The IR type of a scalar or pointer member spelling: a pointer to a scalar keeps its pointee, any
 *  other pointer is `void *`, which lays out the same — a pointer to a function or to an array
 *  (`void (*)(u8)`, `u8 (*)[4]`) included, which is no integer to compare or shift. An integer
 *  whose signedness the spelling does not state (`size_t`, `uintptr_t`) is left untyped, as a
 *  plain `char` is. */
function scalarType(spelling: string): IrType | undefined {
  const s = spelling
    .replace(/\b(?:const|volatile)\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  if (s.endsWith('*')) {
    return T.ptr(scalarType(s.slice(0, -1)) ?? T.void());
  }
  if (isAddress(s)) {
    return T.ptr(T.void());
  }
  if (s === 'float' || s === 'double') {
    return s === 'float' ? T.f32() : T.f64();
  }
  const bits = declaredWidth(s);
  const signed = declaredSigned(s);
  return bits === undefined || signed === undefined ? undefined : T.int(bits, signed);
}

function memberSize(m: AggregateMember, target: TargetDescription): { size: number; align: number } | undefined {
  const count = (m.dims ?? []).reduce((n, d) => n * d, 1);
  if (typeof m.type !== 'string') {
    const inner = aggregateSize(m.type, target);
    return inner === undefined ? undefined : { size: inner.size * count, align: inner.align };
  }
  const bytes = scalarBytes(m.type, target);
  if (bytes === undefined) {
    return undefined;
  }
  return { size: bytes * count, align: Math.min(bytes, target.compilerBehaviors.largestAlignment!) };
}

/** The bytes a scalar or pointer member spelled `spelling` takes in storage. Not `declaredWidth`'s
 *  question, which is how many argument registers a parameter takes, and which leaves the floating
 *  types out because on an FPU target they take none: in memory a `float` is 4 bytes and a `double`
 *  8 on every target here (IEEE single and double). An enum (`enum E`) is the target's `enumBytes`,
 *  and unsized where it states none. */
function scalarBytes(spelling: string, target: TargetDescription): number | undefined {
  const s = spelling
    .replace(/\b(?:const|volatile)\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  if (/^enum [A-Za-z_]\w*$/.test(s)) {
    return target.compilerBehaviors.enumBytes;
  }
  const bits = s === 'float' ? 32 : s === 'double' ? 64 : declaredWidth(s);
  return bits === undefined ? undefined : bits / 8;
}

const roundUp = (n: number, to: number): number => Math.ceil(n / to) * to;

/** The aggregate a declaration says `p` returns by value (`declaresAggregateReturn`): its stated
 *  layout, or the bare kind its `returns` spells. */
export function returnedAggregate(p: FnProto): AggregateLayout {
  return p.returnLayout ?? { kind: /\bunion\b/.test(p.returns ?? '') ? 'union' : 'struct' };
}

/** THE ARGUMENT WORDS A FUNCTION'S OWN DECLARATION FILLS (`proto.ts` `ownArgumentWords`), with the
 *  hidden pointer a struct return may put ahead of them decided by this target's rule: a struct
 *  `returnsInMemory` answers `false` for comes back in registers and takes no argument word, as a
 *  call to it does (frontend/call-plan.ts `returnedStruct`). One the rule cannot place still counts
 *  the word, since the bound must not fall short. */
export function ownArgumentWordsOn(
  name: string,
  p: FnProto | undefined,
  target: TargetDescription,
): number | undefined {
  return ownArgumentWords(name, p, target, returnsAggregateInRegisters(p, target));
}

/** Whether `p` declares a struct or union return that `target`'s rule hands back in registers, so
 *  that no hidden pointer takes an argument register ahead of its parameters. False where `p`
 *  returns no aggregate, and where the rule puts it in memory or cannot say (`returnsInMemory`):
 *  the one test every reader of "is there a hidden pointer" asks. */
export function returnsAggregateInRegisters(p: FnProto | undefined, target: TargetDescription): boolean {
  return declaresAggregateReturn(p) && returnsInMemory(returnedAggregate(p!), target) === false;
}

/** The register each parameter of the own declaration `p` takes where the two files count
 *  independently (`proto.ts` `separateFileParams`), with the hidden pointer a struct return may put
 *  ahead of them decided by this target's rule: mwcc's struct of 8 bytes or less comes back in r3
 *  or r3:r4 and leaves r3 to the first integer parameter. */
export function separateFileParamsOn(
  p: FnProto | undefined,
  target: TargetDescription,
): DeclaredArgRegister[] | undefined {
  return separateFileParams(p, returnsAggregateInRegisters(p, target));
}

/** The first argument registers that surely hold one of the function's own word parameters
 *  (`proto.ts` `ownLeadingWordParams`), with the hidden pointer decided by this target's rule as
 *  {@link ownArgumentWordsOn} decides it. */
export function ownLeadingWordParamsOn(name: string, p: FnProto | undefined, target: TargetDescription): number {
  return ownLeadingWordParams(name, p, target, returnsAggregateInRegisters(p, target));
}

/** Whether a function declared to return `layout` by value hands it back through memory — so its
 *  caller passes the address as argument 0 — or `undefined` where the target states no rule or the
 *  rule needs a size the layout does not give. */
export function returnsInMemory(layout: AggregateLayout, target: TargetDescription): boolean | undefined {
  const rule = target.compilerBehaviors.aggregateReturn;
  if (rule === undefined) {
    return undefined;
  }
  if (rule === 'memory') {
    return true;
  }
  if (rule === 'svr4') {
    const size = aggregateSize(layout, target)?.size;
    return size === undefined ? undefined : size > 8;
  }
  // agbcc thumb.c:1423-1493: a struct's second member that is not a bitfield puts it in memory
  // whatever its size; otherwise anything over a word does
  const members = layout.members;
  if (layout.kind === 'struct' && members?.slice(1).some((m) => m.bits === undefined)) {
    return true;
  }
  const size = aggregateSize(layout, target)?.size;
  if (size === undefined) {
    return undefined;
  }
  if (size > 4 || layout.kind === 'struct') {
    return size > 4;
  }
  // a union: in memory as soon as one member would be on its own — an array member is an aggregate
  // that is neither a struct nor a union, which thumb.c puts in memory (line 1491)
  let answer: boolean | undefined = false;
  for (const m of members!) {
    const own = m.dims !== undefined ? true : typeof m.type === 'string' ? false : returnsInMemory(m.type, target);
    if (own === true) {
      return true;
    }
    if (own === undefined) {
      answer = undefined;
    }
  }
  return answer;
}

/** Whether a call to `callee` is KNOWN not to be handed a hidden struct-return pointer in
 *  argument 0. A callee that returns nothing has no such pointer to be given; neither has one
 *  whose return travels in a register. Every other answer — including silence — is `false`,
 *  because this is a fact a caller must be TOLD: the two frames are the same instructions in the
 *  same order, so there is nothing in the assembly to read it off.
 *
 *  A RETURN WIDER THAN A REGISTER STILL TRAVELS IN REGISTERS — it travels in a PAIR, which is
 *  still not a hidden pointer the caller supplied — so `declaredWidth` answering 64 is the right
 *  answer here rather than a width that slipped through a test meant for words. Nothing reaches
 *  it: `STANDARD_SIGNATURES` has one entry and it returns `void *`.
 *
 *  TWO SOURCES AND NEITHER RANKS ABOVE THE OTHER, because on this one question they cannot
 *  disagree: the project's own headers — `returnsVoid`, or a struct or union `target` hands back
 *  in a register — and the `returns` of a signature the C standard fixes, which is as known as its
 *  parameters. That a project may re-declare a standard function differently is real and is why
 *  `declaredCall` ranks the two for ARITY — but a re-declaration that changed `memcpy` into a
 *  struct-returning function would not be `memcpy`.
 *
 *  `Object.hasOwn`, not `in`: `prototypes` is caller-supplied JSON and the table is an object
 *  literal, so `in` would answer for `toString` and every other name on `Object.prototype`. The
 *  ENTRY is read through `?.` for the other half of the same fact: `decompile` is a published
 *  entry point that runs no `validatePrototypes`, so a `null` entry out of parsed JSON reaches
 *  here, and a raw TypeError would leave through neither the decline channel nor anything a
 *  caller can act on. Every other reader of this table — `declaredCallArgs`, and `declaredCall`
 *  through it — answers "nothing is declared" for such an entry, and so does this. */
export function returnsWithoutHiddenPointer(
  callee: string,
  prototypes: Prototypes,
  target: TargetDescription,
): boolean {
  // Nothing at all, a value in registers, or a spelling nobody here can size — the last of which is
  // the only one that leaves the hidden pointer open. A pair is `declaredWidth` 64 and still
  // travels in registers, so a width wider than a word is an answer here and not an overflow.
  const travelsInRegisters = (spelling: string): boolean => {
    const t = spelling.trim();
    return t === 'void' || declaredWidth(t) !== undefined;
  };
  const own = Object.hasOwn(prototypes, callee) ? prototypes[callee] : undefined;
  if (declaresVoidReturn(own)) {
    return true;
  }
  // A STRUCT OR UNION IS THE TARGET'S TO PLACE — agbcc hands a one-word struct back in r0, mwcc up
  // to eight bytes in r3/r3:r4 — so this asks the rule the call lowering reads, and the two cannot
  // disagree. A rule or a size nothing states leaves the pointer open.
  if (own && declaresAggregateReturn(own)) {
    return returnsInMemory(returnedAggregate(own), target) === false;
  }
  // A PROJECT'S OWN `returns` ANSWERS THIS THROUGH THE SAME READING A STANDARD SIGNATURE'S DOES,
  // and it ranks above the table for the same reason `declaredCall` ranks a re-declaration above
  // one: a project that spells the return has told you about the function it is building.
  if (own?.returns !== undefined) {
    return travelsInRegisters(own.returns);
  }
  return Object.hasOwn(STANDARD_SIGNATURES, callee) && travelsInRegisters(STANDARD_SIGNATURES[callee].returns);
}

/** One struct a call passes by value in argument words (`byValueCallArgs`). */
export interface ByValueArg {
  /** the parameter's index in the declared list */
  readonly param: number;
  /** its first argument word, among the call's widths */
  readonly word: number;
  /** how many argument words it fills */
  readonly words: number;
  /** the struct as the IR types it (`aggregateType`) */
  readonly type: IrType;
}

/** Where a declaration's by-value structs travel (`byValueCallArgs`), or why that is not known. */
type ByValueLayout = (DeclaredArgs & { byValue: readonly ByValueArg[] }) | { refused: string; param: number };

/** THE ARGUMENT WORDS OF A DECLARATION WITH A STRUCT PASSED BY VALUE, where the target passes one
 *  in consecutive argument words (`compilerBehaviors.byValueAggregateArgWords`) and the declaration
 *  lays it out (`FnProto.byValueLayouts`): each such parameter is its size in words, rounded up, of
 *  32 bits each, and every other parameter is what `declaredCallArgs` makes of it. Undefined where
 *  any parameter is unsized that way — a union, a layout this target does not size, a spelling that
 *  names no tag — or placed where no rule here follows it (`byValueRefusal` names which), and where
 *  the declaration passes no struct by value at all, which `declaredCallArgs` answers alone. */
export function byValueCallArgs(
  p: FnProto | undefined,
  target: TargetDescription,
  hidden = 0,
): (DeclaredArgs & { byValue: readonly ByValueArg[] }) | undefined {
  const laid = layOutByValue(p, target, hidden);
  return laid === undefined || 'refused' in laid ? undefined : laid;
}

/** Why `byValueCallArgs` places none of a declaration that does pass a struct or union by value:
 *  the parameter it stops at (an index into `params`) and the reason. Undefined where it places
 *  them, or where the declaration passes none. */
export function byValueRefusal(
  p: FnProto | undefined,
  target: TargetDescription,
  hidden = 0,
): { refused: string; param: number } | undefined {
  const laid = layOutByValue(p, target, hidden);
  return laid !== undefined && 'refused' in laid ? laid : undefined;
}

/** `hidden` is the argument words ahead of the declared list — 1 for a call handed a hidden
 *  struct-return pointer in argument 0 — which the even-word rule counts and `widths` leaves out. */
function layOutByValue(p: FnProto | undefined, target: TargetDescription, hidden: number): ByValueLayout | undefined {
  if (!Array.isArray(p?.params)) {
    return undefined;
  }
  const params = p.params;
  const first = params.findIndex((_, i) => paramClassOf(p, params, i) === 'by-value');
  if (first < 0) {
    return undefined;
  }
  if (!target.compilerBehaviors.byValueAggregateArgWords) {
    return { refused: 'this target states no rule for which argument words carry one', param: first };
  }
  const widths: number[] = [];
  const floats = new Map<number, FloatWidth>();
  const byValue: ByValueArg[] = [];
  for (const [i, t] of params.entries()) {
    if (paramClassOf(p, params, i) === 'by-value') {
      const layout =
        p.byValueLayouts !== undefined && Object.hasOwn(p.byValueLayouts, i) ? p.byValueLayouts[i] : undefined;
      if (layout === undefined) {
        return { refused: 'the declaration does not lay it out (a context does, by defining the struct)', param: i };
      }
      const named = aggregateTag(t);
      const type = named === undefined ? undefined : aggregateType(named.tag, named.spelling, layout, target);
      if (type?.kind !== 'struct' || type.size === undefined) {
        return { refused: 'it is a union, or has a member this target does not size', param: i };
      }
      // A STRUCT OF NO BYTES (GNU C's `struct E { };`) occupies no argument word, so it would be an
      // argument with no operand to name it, and the fold that names the struct has none to read.
      if (type.size === 0) {
        return { refused: 'it has no members, so no argument word carries it', param: i };
      }
      // An 8-aligned struct starts at an even argument word where the target aligns one
      // (`evenWordAlignedArgs`). Placed at an even word that changes nothing; placed at an odd
      // one, the skipped word would be an argument operand nothing passes, so that one refuses.
      // The word is counted from argument 0, a hidden struct-return pointer included: O32's
      // `struct S8 f(s32 k, struct L l)` passes `l` in a2:a3, and `struct S8 f(struct L l)` skips a1.
      if (
        target.evenWordAlignedArgs === true &&
        (aggregateSize(layout, target)?.align ?? 0) >= 8 &&
        (hidden + wordsOf(widths, target)) % 2 === 1
      ) {
        return {
          refused:
            'it is aligned to 8 and would start at an odd argument word, which this target skips — an argument word left empty is not modelled',
          param: i,
        };
      }
      const words = Math.ceil(type.size / 4);
      byValue.push({ param: i, word: widths.length, words, type });
      widths.push(...Array.from({ length: words }, () => 32));
      continue;
    }
    const one = declaredCallArgs({ params: [t], wordParams: p.wordParams?.includes(i) ? [0] : [] }, target);
    if (one === undefined) {
      return {
        refused: `its parameter ${i + 1} '${t}' is not sized, so where the struct starts is not known`,
        param: first,
      };
    }
    const f = one.floats.get(0);
    if (f !== undefined) {
      floats.set(widths.length, f);
    }
    widths.push(...one.widths);
  }
  return { widths, floats, byValue };
}
