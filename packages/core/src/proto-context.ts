import { returnsAggregateInRegisters } from './aggregate';
import { constantValue, integerLiteral } from './cdecl/constant';
import type { Tokens } from './cdecl/lex';
import {
  type Attribute,
  type Declaration,
  type Declarator,
  type DeclaredType,
  type Derivation,
  type Language,
  type ParsedContext,
  type Qualifier,
  type Range,
  type ScopedDeclaration,
  type TypeSpecifier,
  declaredType,
  memberDeclarations,
  parseDeclarations,
  scopedDeclarations,
} from './cdecl/parse';
import { asParameter, spellType } from './cdecl/spell';
import { type CwType, demangledName, implicitArgumentWords, mangleCw } from './mangle';
import type { AggregateLayout, AggregateMember, FnProto, ParamType, Prototypes } from './proto';
import {
  declaredCallArgs,
  declaredSigned,
  declaredWidth,
  declaresAggregateReturn,
  declaresVoidReturn,
  isFloatingSpelling,
  paramClassOf,
  statesNoReturn,
  symbolPrototype,
  validatePrototypes,
} from './proto';
import type { SymbolMap, SymbolTypeFacts } from './symbols';
import type { TargetDescription } from './target';

// asmlift — callee prototypes read out of a DECLARATION CONTEXT: the preprocessed headers a
// candidate is compiled against (a decomp project's `ctx.h`, m2c's `--context`). The compiler
// checks every candidate's calls against those declarations, so a call asmlift writes at a guessed
// arity is a candidate the context then refuses; read here, the declarations decide the arity
// instead of the argument-register scan.
//
// WHAT IS READ is what the parser reads (`cdecl/parse.ts`). Of it, this takes the functions the top
// level declares or defines, and the typedefs, tags and bodies their types name.
//
// KEYED BY THE DECLARED NAME, which is the symbol a call in the assembly names only for C linkage:
// a C++ free function is called by its mangled symbol, so linkage decides itself at the lookup. A
// name declared twice with different signatures (an overload) is dropped: the table cannot say which
// one a call means.
//
// A TYPEDEF RESOLVES ONLY TO THE SAME TYPE. A spelling here is printed into candidates beside the
// project's own headers (`declare.ts`), where a different type is a conflicting declaration. So a
// typedef resolves along its chain only until `declaredWidth` can size the spelling (`BOOL` →
// `int`); a function-pointer typedef resolves to its own abstract declarator (`void (*)(s32)`);
// a struct or enum keeps its name, which sizes to nothing and makes the list abstain. Resolution
// is on the parsed type, never its spelling: a typedef name stands for its base and derivations,
// and the name's own qualifiers qualify the derivation they bind (`const Cb` is
// `void (* const)(s32)`).
//
// A TYPEDEF WITH AN ATTRIBUTE NAMES NO TYPE HERE: the attribute may make it a different type from
// the one it spells (`realigns`), so no spelling resolves through it. One on a parameter of a
// function the typedef points at is that parameter's (`ownAttributes`).

/** The layout of the struct or union a type names, at a nesting depth. */
type LayoutOf = (t: DeclaredType, depth: number) => AggregateLayout | undefined;

/** The callee prototypes a preprocessed declaration context states. `language` decides what an
 *  empty parameter list means: none in C++, unstated in C (a pre-ANSI declaration). With `names`,
 *  each entry also carries the names its declaration gives its parameters (`FnProto.paramNames`),
 *  which only the printed names of the function being lifted read: a reader that hands the table
 *  on to a lift asks for them, one that reads a callee's types does not need them. */
export function prototypesFromContext(src: string, language: Language, opts?: { names?: boolean }): Prototypes {
  const ctx = parseDeclarations(src, language);
  const table = typeTable(ctx);
  return functionPrototypes(ctx, table, layoutReader(ctx, table), opts?.names === true);
}

/** What a preprocessed declaration context states about the globals it declares, beyond their
 *  prototypes. The sets travel together: the aggregate spelling `*(T *)&g` is a cast, which drops
 *  the declaration's qualifiers, so a reader handed the aggregates without the volatile objects
 *  would print a plain read of a volatile one. */
export interface ContextGlobals {
  /** The objects declared as a struct, a union or an array. Such an object has no value a bare name
   *  reads: `v = gInfo;` over `extern struct Info gInfo;` is a compile error, and over
   *  `extern u8 gBuf[];` it reads the address. A project whose symbol map does not describe a
   *  global (one its linker script places has no DWARF) states it here, so the structurer reads
   *  this set where it would read the map's `shape`. A type this cannot resolve — an unexpanded
   *  macro — is left out, which keeps the usage-inferred spelling. */
  aggregates: ReadonlySet<string>;
  /** The objects any byte of which is volatile (`hasQualifiedStorage`): the object, an array's
   *  element, a typedef in its chain, or a member of a struct or union in it, nested or anonymous.
   *  A body this cannot read counts as volatile. The set is not per byte: a read of the plain member
   *  of `struct { vu16 a; u16 b; }` is placed too, which costs at most a read the compiler kept that
   *  the source did not ask it to, never one it may drop. raise/declared-volatile.ts stamps every
   *  access to such an object the map does not lay out, and the structurer then puts the qualifier
   *  on the cast (`*(volatile u16 *)&gV`). Scalars are in it too: the header already qualifies
   *  `gReg` where it is spelled bare, and the stamp keeps the raising passes from merging two of its
   *  reads. */
  volatiles: ReadonlySet<string>;
  /** The objects declared as a pointer whose pointee has a volatile byte, read as `volatiles` reads
   *  an object: `extern volatile u16 *gP;`, `extern volatile struct V *gQ;`. The pointer itself is
   *  plain, so a read of `gP` is not placed; an access through the value it holds is, and the
   *  structurer puts the qualifier on the cast it is spelled through (`*(volatile u16 *)gP`).
   *  Without it, `while (*gP == 0);` lifts as a plain read the compiler hoists out of the loop. */
  pointeeVolatiles: ReadonlySet<string>;
  /** Every object the context declares, volatile or not; a function is no object. Read beside
   *  `volatiles`: an object here and not there is declared with no volatile byte, which is what the
   *  dead-read pin's `declared-plain` gate reads (frontend/dead-reads.ts) — the source spelled a
   *  read of it plain, so a read the target keeps that nothing uses is not the source's `volatile`. */
  declared: ReadonlySet<string>;
  /** The type each object of `declared` that is no array, pointer or function is declared as, as
   *  written (`Q_t`, `struct Q`). An object passed bare as a struct by value must be declared as
   *  that struct (frontend/call-plan.ts `foldByValueArgs`): `gQs` over `extern struct Q gQs[4];` or
   *  `gO2` over `extern struct O2 gO2;` names the right address and is a type error as an argument
   *  of `struct Q`. Compared by the struct it names (`structNamed`, which follows the typedefs),
   *  not by spelling. */
  objectTypes: ReadonlyMap<string, string>;
  /** The struct or union each typedef name stands for, as far as its chain goes with no
   *  derivation: by its tag (`struct Q`), or, for an untagged body, by the typedef name that binds
   *  it. Read through `structNamed`, which is how two spellings of one struct are told to be one:
   *  `typedef struct Q {…} Q;` spells the struct `Q`, `struct Q` and every other alias of it. */
  structTypes: ReadonlyMap<string, string>;
  /** The storage each object of `declared` that is no aggregate and no function is declared with,
   *  its typedefs resolved (`declaredWidth`, `declaredSigned`): `extern s32 gN;` is a four-byte
   *  signed integer, `extern u8 *gP;` a four-byte one whose sign nothing reads, `extern float gF;`
   *  a four-byte float. A bare name reads and writes exactly this, so the structurer spells a
   *  global bare only where its one access agrees (structure.ts, the declaration-shape override): a
   *  byte read of `gN` is `*(u8 *)&gN`, never `gN`, and so is a halfword read of `gF`, which
   *  reinterprets the bytes where the bare name would convert them. A type this cannot read — a
   *  typedef carrying an attribute, an unexpanded macro, a name it never saw — is `unread`, which
   *  agrees with no access: the cast states the access whatever the declaration is. A pointer
   *  behind an attributed typedef is still read as one (`writtenDerivation`). A C++ reference is
   *  a `reference`, whose cell no spelling names, so the structurer declines a function that
   *  touches it. */
  storage: ReadonlyMap<string, DeclaredStorage>;
  /** The objects declared as an ARRAY OF A STRUCT OR UNION the context lays out, with that element:
   *  `extern struct BgInfo gBgInfo[4];` is `{ spelling: 'struct BgInfo', dims: [4], layout }`. The
   *  structurer reads it to spell an element's member through the declaration (`gBgInfo[i].hOfs`,
   *  structure/memory-access.ts `declaredElementMember`). An array whose element is laid out by an
   *  attribute other than `packed` (`packs`), has a member this cannot read, or whose inner extent
   *  is not a constant is left out; so is one declared through an array typedef. The outermost extent is null where the
   *  declaration leaves it unsized (`extern struct S gS[];`). Absent reads as empty: a context
   *  read by an older reader states no element. */
  arrayElements?: ReadonlyMap<string, DeclaredArrayElement>;
  /** The objects declared as a pointer, directly or through a typedef (an attributed one too, as
   *  `storage` reads it), a function pointer included. C scales arithmetic on such an object's
   *  VALUE by its pointee, so a byte offset added to it is spelled through a byte cast
   *  (`(u8 *)gP + 6`), never on the bare name: `gP + 6` over `extern struct E *gP;` adds six
   *  elements. The structurer reads it where it would read the map's `shape:'pointer'`
   *  (structuring-options.ts `pointerGlobals`). Absent reads as empty: a context read by an older
   *  reader states no pointer. */
  pointers?: ReadonlySet<string>;
  /** The objects declared as an array, by their own declarator or an array typedef it names: the
   *  storage of ONE element, read as `storage` reads an object, and the extents outermost first,
   *  `null` where one is unsized (`extern u16 gT[][8];` is a two-byte unsigned integer over
   *  `[null, 8]`) and `undefined` where one is no constant this reads (`gT[N]` over an enum
   *  constant, `gT[sizeof(int)]`, an unexpanded macro). The bare `gT[i]` means what this says, so
   *  the structurer spells an array shape the assembly evidences (raise/globalshape.ts) by the bare
   *  name only where it says the same, and keeps a map's array shape only where this does not
   *  contradict it (structure.ts). An element that is a pointer is `unread`, which agrees with no
   *  shape: `gArr[i] + 8` over `extern struct E *gArr[4];` adds eight elements of the pointee. It
   *  is stated a `pointer` beside that, which is what tells it from a struct element (also
   *  `unread`; its members are `arrayElements`). An extent it cannot read leaves the
   *  element stated: `extern struct E *gArr[N];` contradicts an integer element as plainly. Absent
   *  reads as empty: a context read by an older reader states no element. */
  arrayElementStorage?: ReadonlyMap<string, DeclaredArrayStorage>;
  /** The objects declared as a FUNCTION POINTER, or as an array of them, with the function type it
   *  points at read as a prototype (`proto`) and the pointer type as C spells it (`spelling`: the
   *  typedef name it is declared through, or `R (*)(P…)` as written). A call through a word loaded
   *  from such an object calls a function of that type (frontend/indirect-callee.ts), so its
   *  arguments and return are what the type says. `elements` is how many elements an array holds
   *  (`null` where unsized or not a constant this reads), and absent for a single pointer. A pointer
   *  `const` itself, or one through an array typedef, is left out. Absent reads as empty. */
  functionPointers?: ReadonlyMap<string, DeclaredFunctionPointer>;
  /** The objects declared as a struct or union, or an array of them, that hold a FUNCTION POINTER
   *  member, at any depth of nested struct or union members that are no array: each such member by
   *  its path of member names, with its type read as `functionPointers` reads an object's. A word
   *  loaded at that member's offset of a whole element is a pointer of that type, as the object's own
   *  declaration states it; the offsets are the target's (aggregate.ts `memberPathOffset`), so they are
   *  laid out where the call is read. An array member is not read. Absent reads as empty. */
  functionPointerMembers?: ReadonlyMap<string, DeclaredFunctionPointerMembers>;
  /** The function-pointer types the context's function declarations give a PARAMETER, keyed by the
   *  type as a declaration's `params` spell it (`void (*)(int)`, `Fn *`), each read as
   *  `functionPointers` reads an object's. The function's own declaration types its incoming
   *  argument registers, so a call through one it still holds is a call through a pointer of that
   *  type (frontend/indirect-callee.ts). A spelling two declarations read as different types is left
   *  out. Absent reads as empty. */
  functionPointerTypes?: ReadonlyMap<string, DeclaredPointerType>;
}

/** A function-pointer type a declaration states: the function type read as a prototype, and the
 *  pointer type as C spells it. */
export interface DeclaredPointerType {
  proto: FnProto;
  spelling: string;
}

/** The function-pointer members of one struct or union object, or of each element of an array of
 *  them ({@link ContextGlobals.functionPointerMembers}): the element's layout, how many elements an
 *  array holds (as {@link DeclaredFunctionPointer.elements}), and each member's path and type. */
export interface DeclaredFunctionPointerMembers {
  layout: AggregateLayout;
  elements?: number | null;
  members: readonly ({ path: readonly string[] } & DeclaredPointerType)[];
}

/** One object a context declares as a function pointer or an array of them
 *  ({@link ContextGlobals.functionPointers}). */
export interface DeclaredFunctionPointer {
  proto: FnProto;
  spelling: string;
  elements?: number | null;
}

/** One element of an array a context declares, and its extents ({@link ContextGlobals.arrayElementStorage}). */
export interface DeclaredArrayStorage {
  storage: DeclaredStorage;
  /** the element is a pointer, to an object or a function, directly or through a typedef (an
   *  attributed one too, as {@link ContextGlobals.pointers} reads an object). Its `storage` stays
   *  `unread`: the bare `gArr[i]` is a pointer value, which no integer shape reads. */
  pointer?: true;
  /** the pointer element is itself `const` (`extern struct E *const gC[4];`, or through a typedef):
   *  an assignment to the bare `gC[i]` is one a compiler may refuse */
  constant?: true;
  /** outermost first: `null` where unsized, `undefined` where no constant this reads */
  dims: (number | null | undefined)[];
}

/** The element of an array a context declares ({@link ContextGlobals.arrayElements}). */
export interface DeclaredArrayElement {
  /** the element type as the declaration writes it (`struct BgInfo`, `BgInfo`) */
  spelling: string;
  /** the extents, outermost first; the outermost is null where it is unsized */
  dims: (number | null)[];
  /** the element's members, which the target lays out (`aggregate.ts`) */
  layout: AggregateLayout;
  /** some byte of the array is `const` (`hasQualifiedStorage`): the array itself, its element type
   *  or a member at any depth, or a body this cannot read. Not per byte, like `volatiles`: a store
   *  to the plain member beside a const one keeps its cast, which costs a spelling, never valid C. */
  readOnly: boolean;
}

/** What one declared object that is no aggregate occupies ({@link ContextGlobals.storage}). */
export type DeclaredStorage =
  /** an integer or a pointer of `bytes` bytes; `signed` says whether a read sign-extends it, `char`
   *  for a plain `char`, whose sign is the compiler's (`compilerBehaviors.plainCharSigned`), and
   *  undefined where nothing reads it (a pointer). A declaration with no type specifier at all
   *  (`extern gN;`, C89's implicit `int`) is an `int`. */
  | { kind: 'integer'; bytes: number; signed: boolean | 'char' | undefined }
  /** an enum, whose size is the compiler's (`compilerBehaviors.enumBytes`), unless `unsized`: one
   *  `packed` or holding a value an int cannot (`TypeTable.unsizedEnums`) is no size this knows */
  | { kind: 'enum'; unsized: boolean }
  /** a `float` (4 bytes) or a `double` (8) */
  | { kind: 'float'; bytes: number }
  /** a C++ reference (`extern int &gRef;`): the symbol is a cell holding the referent's address,
   *  which no C++ spelling names — `gRef` and `&gRef` both name the referent */
  | { kind: 'reference' }
  /** a type this cannot read */
  | { kind: 'unread' };

/** The struct or union `spelling` names, qualifiers aside, by the identity `structTypes` keys it
 *  under: `struct Tag` as written, or what a typedef name stands for. Undefined for any other
 *  spelling, and for a name the context does not resolve to one — which then names no struct this
 *  can compare, and the spellings are compared as written. */
export function structNamed(
  spelling: string,
  context: Pick<ContextGlobals, 'structTypes'> | undefined,
): string | undefined {
  const s = spelling
    .replace(/\b(?:const|volatile)\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  return /^(?:struct|union) [A-Za-z_$][\w$]*$/.test(s) ? s : context?.structTypes.get(s);
}

/** The globals a preprocessed declaration context declares, read for {@link ContextGlobals}. */
export function globalsFromContext(src: string, language: Language): ContextGlobals {
  const ctx = parseDeclarations(src, language);
  const table = typeTable(ctx);
  const scope: QualifierScope = {
    qualifier: 'volatile',
    table,
    typedefs: typedefTypes(ctx),
    bodies: tagBodies(ctx),
    ctx,
    read: new Map(),
  };
  const constScope: QualifierScope = { ...scope, qualifier: 'const', read: new Map() };
  const layoutOf = layoutReader(ctx, table);
  const arrayElements = new Map<string, DeclaredArrayElement>();
  const aggregates = new Set<string>();
  const volatiles = new Set<string>();
  const pointeeVolatiles = new Set<string>();
  const declared = new Set<string>();
  const objectTypes = new Map<string, string>();
  const storage = new Map<string, DeclaredStorage>();
  const pointers = new Set<string>();
  const arrayElementStorage = new Map<string, DeclaredArrayStorage>();
  const functionPointers = new Map<string, DeclaredFunctionPointer>();
  const functionPointerMembers = new Map<string, DeclaredFunctionPointerMembers>();
  const functionPointerTypes = new Map<string, DeclaredPointerType | null>();
  const fnTypedefs = functionTypedefs(ctx);
  const pointerOf = (t: DeclaredType) => declaredFunctionPointer(t, ctx, table, scope.typedefs, fnTypedefs, layoutOf);
  for (const d of ctx.declarations) {
    if (d.specifiers.typedef || d.body !== undefined) {
      continue;
    }
    const implicit = language === 'c' ? implicitIntObject(d, table) : undefined;
    if (implicit !== undefined) {
      declared.add(implicit);
      objectTypes.set(implicit, 'int');
      storage.set(implicit, { kind: 'integer', bytes: 4, signed: true });
      if (d.specifiers.qualifiers.includes('volatile')) {
        volatiles.add(implicit);
      }
    }
    for (const x of d.declarators) {
      if (x.name === undefined || !WORD.test(x.name)) {
        continue;
      }
      const t = declaredType(d.specifiers, x.derivations);
      if (t.derivations[0]?.kind !== 'function') {
        declared.add(x.name);
      }
      const fn = t.derivations[0];
      for (const p of fn?.kind === 'function' && !fn.variadic ? (fn.params ?? []) : []) {
        const pt = asParameter(declaredType(p.specifiers, p.declarator.derivations));
        const read = pointerOf(pt);
        if (read !== undefined && read.elements === undefined) {
          const key = spellType(resolve(pt, table.typedefs, ctx.tokens), ctx.tokens);
          const seen = functionPointerTypes.get(key);
          const same =
            seen === undefined || (seen !== null && JSON.stringify(seen.proto) === JSON.stringify(read.proto));
          functionPointerTypes.set(key, same ? { proto: read.proto, spelling: key } : null);
        }
      }
      if (t.derivations.length === 0) {
        objectTypes.set(x.name, t.spelling);
      }
      if (isAggregate(t, table, scope.typedefs)) {
        aggregates.add(x.name);
        const element = arrayElement(t, table, layoutOf, ctx.tokens);
        if (element !== undefined) {
          arrayElements.set(x.name, { ...element, readOnly: hasQualifiedStorage(t, constScope, 0) });
        }
        const scalar = arrayScalarElement(t, table, scope.typedefs, ctx.tokens);
        if (scalar !== undefined) {
          arrayElementStorage.set(x.name, scalar);
        }
      } else if (t.derivations[0]?.kind !== 'function') {
        storage.set(x.name, declaredStorage(t, table, scope.typedefs, ctx.tokens));
        if (declaresPointer(t, table, scope.typedefs, ctx.tokens)) {
          pointers.add(x.name);
        }
      }
      const pointed = pointerOf(t);
      if (pointed !== undefined) {
        functionPointers.set(x.name, pointed);
      }
      const held =
        t.derivations[0]?.kind === 'function' ? undefined : pointerMembersOf(t, ctx, table, layoutOf, pointerOf);
      if (held !== undefined) {
        functionPointerMembers.set(x.name, held);
      }
      if (hasQualifiedStorage(t, scope, 0)) {
        volatiles.add(x.name);
      }
      const pointee = pointeeOf(t, scope.typedefs);
      if (pointee !== undefined && (namedByTypeof(pointee) || hasQualifiedStorage(pointee, scope, 0))) {
        pointeeVolatiles.add(x.name);
      }
    }
  }
  const structTypes = new Map<string, string>();
  for (const name of scope.typedefs.keys()) {
    const named = structOfTypedef(name, scope.typedefs);
    if (named !== undefined) {
      structTypes.set(name, named);
    }
  }
  return {
    aggregates,
    volatiles,
    pointeeVolatiles,
    declared,
    objectTypes,
    structTypes,
    storage,
    arrayElements,
    pointers,
    arrayElementStorage,
    functionPointers,
    functionPointerMembers,
    functionPointerTypes: new Map(
      [...functionPointerTypes].flatMap(([k, v]): [string, DeclaredPointerType][] => (v === null ? [] : [[k, v]])),
    ),
  };
}

/** The function-pointer members an object of type `t` holds ({@link ContextGlobals.functionPointerMembers}):
 *  `t` a struct or union, or an array of one, whose body this lays out. Each member that is a
 *  function pointer as `pointerOf` reads one, and each one inside a nested struct or union member, to
 *  the depth the layout reads; an array member, and a member of no name, are passed over, and so is
 *  every member of a union that also holds anything but a function pointer. Undefined where it holds
 *  none. */
function pointerMembersOf(
  t: DeclaredType,
  ctx: ParsedContext,
  table: TypeTable,
  layoutOf: LayoutOf,
  pointerOf: (t: DeclaredType) => DeclaredFunctionPointer | undefined,
): DeclaredFunctionPointerMembers | undefined {
  let k = 0;
  let elements: number | null = 1;
  for (; t.derivations[k]?.kind === 'array'; k++) {
    const d = t.derivations[k];
    const n = d.kind === 'array' && d.size !== undefined ? constantValue(ctx.tokens, d.size) : undefined;
    elements = n === undefined || elements === null ? null : elements * n;
  }
  const element: DeclaredType = { ...t, derivations: t.derivations.slice(k) };
  const layout = element.derivations.length === 0 ? layoutOf(element, 0) : undefined;
  if (layout?.members === undefined) {
    return undefined;
  }
  // the body a struct or union type names, as the layout reader finds it
  const bodyOf = (x: DeclaredType): Range | undefined => {
    if (x.type.kind === 'tag' && x.type.body !== undefined) {
      return x.type.keyword === 'struct' || x.type.keyword === 'union' ? x.type.body : undefined;
    }
    const keyword = x.type.kind === 'tag' ? x.type.keyword : undefined;
    const tag = keyword === 'struct' || keyword === 'union' ? tagOf(x) : undefined;
    const name = tag ?? nameOf(x);
    return name === undefined ? undefined : tag !== undefined ? table.tagged.get(tag) : table.named.get(name)?.body;
  };
  const isUnion = (x: DeclaredType): boolean =>
    x.type.kind === 'tag' ? x.type.keyword === 'union' : table.named.get(nameOf(x) ?? '')?.kind === 'union';
  // A UNION ANY OF WHOSE MEMBERS IS NO FUNCTION POINTER types none of its words: the source may call
  // through that other member under a cast (`((void (*)(int, int))gU.p)(x, 2)`), and the word
  // read is the same (two function pointers of different types are refused where they are read,
  // frontend/indirect-callee.ts `declaredPointerAt`).
  const holdsData = (body: Range): boolean => {
    const declared = memberDeclarations(ctx, body);
    return (
      declared === undefined ||
      declared.some(
        (m) =>
          !m.specifiers.typedef &&
          m.specifiers.storage.length === 0 &&
          (m.declarators.length === 0 ||
            m.declarators.some((d) => {
              const p = d.bits === undefined ? pointerOf(declaredType(m.specifiers, d.derivations)) : undefined;
              return p === undefined || p.elements !== undefined;
            })),
      )
    );
  };
  const members: ({ path: readonly string[] } & DeclaredPointerType)[] = [];
  const walk = (body: Range, union: boolean, path: readonly string[], depth: number): void => {
    if (union && holdsData(body)) {
      return;
    }
    for (const m of depth > 8 ? [] : (memberDeclarations(ctx, body) ?? [])) {
      if (m.specifiers.typedef || m.specifiers.storage.length > 0) {
        continue;
      }
      for (const d of m.declarators) {
        if (d.name === undefined || !WORD.test(d.name) || d.bits !== undefined) {
          continue;
        }
        const mt = declaredType(m.specifiers, d.derivations);
        const pointed = pointerOf(mt);
        if (pointed !== undefined) {
          if (pointed.elements === undefined) {
            members.push({ path: [...path, d.name], proto: pointed.proto, spelling: pointed.spelling });
          }
          continue;
        }
        const nested = mt.derivations.length === 0 ? bodyOf(mt) : undefined;
        if (nested !== undefined) {
          walk(nested, isUnion(mt), [...path, d.name], depth + 1);
        }
      }
    }
  };
  const body = bodyOf(element);
  if (body !== undefined) {
    walk(body, isUnion(element), [], 0);
  }
  return members.length === 0 ? undefined : { layout, members, ...(k === 0 ? {} : { elements }) };
}

/** What an object of type `t` declares as a function pointer, or an array of them, states
 *  ({@link ContextGlobals.functionPointers}): the leading extents are the array's, and the element is
 *  a pointer to a function written out (`void (*)(s32)`), named through typedefs
 *  (`typedef void (*F)(s32); F gTbl[4];`), or a pointer to a function typedef
 *  (`typedef void Fn(s32); Fn *gP;`). Undefined for anything else, a pointer qualified itself
 *  (`void (*const gP)(s32)`) included, and for a type whose prototype does not validate. */
function declaredFunctionPointer(
  t: DeclaredType,
  ctx: ParsedContext,
  table: TypeTable,
  written: ReadonlyMap<string, DeclaredType>,
  fnTypedefs: ReadonlyMap<string, DeclaredType>,
  layoutOf: LayoutOf,
): DeclaredFunctionPointer | undefined {
  let k = 0;
  let elements: number | null = 1;
  for (; t.derivations[k]?.kind === 'array'; k++) {
    const d = t.derivations[k];
    const n = d.kind === 'array' && d.size !== undefined ? constantValue(ctx.tokens, d.size) : undefined;
    elements = n === undefined || elements === null ? null : elements * n;
  }
  const element: DeclaredType = { ...t, derivations: t.derivations.slice(k) };
  let cur = element;
  for (let hops = 0; hops < 16; hops++) {
    if (cur.derivations.length > 0) {
      const returns = functionPointer(cur.derivations);
      const viaTypedef =
        returns === undefined &&
        cur.derivations.length === 1 &&
        cur.derivations[0].kind === 'pointer' &&
        isPointer(cur.derivations[0]) &&
        cur.derivations[0].qualifiers.length === 0
          ? fnTypedefs.get(nameOf({ ...cur, derivations: [] }) ?? '')
          : undefined;
      const [fn, ...rets] = viaTypedef?.derivations ?? cur.derivations.slice(1);
      const ret = returns ?? (viaTypedef === undefined ? undefined : rets);
      if (fn?.kind !== 'function' || ret === undefined || !ret.every(isPointer)) {
        return undefined;
      }
      const proto = admissible(
        '(*)',
        readSignature(
          { ...(viaTypedef ?? cur), derivations: ret },
          fn,
          ctx,
          table.typedefs,
          (x) => layoutOf(x, 0),
          (x) => passingOf(x, table, written),
        ),
      );
      return proto === undefined
        ? undefined
        : { proto, spelling: spellType(element, ctx.tokens), ...(k === 0 ? {} : { elements }) };
    }
    const name = nameOf(cur);
    const next = name === undefined ? undefined : written.get(name);
    if (next === undefined || nameOf(next) === name) {
      return undefined;
    }
    cur = next;
  }
  return undefined;
}

/** Whether `t` is named by the type of an expression (GNU's `__typeof__(gObj)`), which the
 *  declaration reader keeps as one word and does not resolve. A pointee so named may be anything,
 *  so it is read as volatile (`pointeeVolatiles`): that only keeps a read through the pointer. */
function namedByTypeof(t: DeclaredType): boolean {
  const words = t.type.kind === 'words' ? [...t.type.words, ...t.unknownWords] : t.unknownWords;
  return words.some((w) => /^(?:__typeof__|__typeof|typeof)\b/.test(w));
}

/** What the object `t` declares points at, where it is a pointer: derivations run outermost first,
 *  so the pointee is the rest. The pointer may be behind typedef names (`extern VP gQ;` over
 *  `typedef struct V *VP;`), followed as written. Undefined for any other object. */
function pointeeOf(t: DeclaredType, written: ReadonlyMap<string, DeclaredType>): DeclaredType | undefined {
  let cur = t;
  for (let hops = 0; hops < 32 && cur.derivations.length === 0; hops++) {
    const next = cur.type.kind === 'words' && cur.type.words.length === 1 ? written.get(cur.type.words[0]) : undefined;
    if (next === undefined) {
      return undefined;
    }
    cur = next;
  }
  return cur.derivations[0]?.kind === 'pointer' ? { ...cur, derivations: cur.derivations.slice(1) } : undefined;
}

/** One element of an object declared as an array ({@link ContextGlobals.arrayElementStorage}): its
 *  storage, `unread` for a pointer (stated `pointer` beside it), a struct or anything else no
 *  integer shape reads, and the extents, `undefined` for one that is no constant. The extents are
 *  the declarator's own and then those of the array typedefs its element names, followed as written
 *  as `isAggregate` follows them: `extern EArr gArr;` over `typedef struct E *EArr[4];` is four
 *  pointers. Undefined where neither makes it an array, or an extent is a constant no array can
 *  have. */
function arrayScalarElement(
  t: DeclaredType,
  table: TypeTable,
  written: ReadonlyMap<string, DeclaredType>,
  tokens: Tokens,
): DeclaredArrayStorage | undefined {
  const dims: (number | null | undefined)[] = [];
  let cur = t;
  // a qualifier on a type with no derivation but arrays left qualifies the element
  let constant = false;
  for (let hops = 0; hops < 16; hops++) {
    let k = 0;
    for (; cur.derivations[k]?.kind === 'array'; k++) {
      const d = cur.derivations[k];
      const n = d.kind === 'array' && d.size !== undefined ? constantValue(tokens, d.size) : undefined;
      if (n !== undefined && n <= 0) {
        return undefined;
      }
      dims.push(n ?? (dims.length === 0 && d.kind === 'array' && d.size === undefined ? null : undefined));
    }
    if (k < cur.derivations.length) {
      cur = { ...cur, derivations: cur.derivations.slice(k) };
      break;
    }
    // no derivation left: the element is the base type, which may name an array typedef
    constant ||= cur.qualifiers.includes('const');
    const name = nameOf(cur);
    const next = name === undefined ? undefined : (table.typedefs.get(name) ?? written.get(name));
    if (
      next === undefined ||
      nameOf(next) === name ||
      (next.derivations.length > 0 && next.derivations[0].kind !== 'array')
    ) {
      cur = { ...cur, derivations: [] };
      break;
    }
    cur = next;
  }
  if (dims.length === 0) {
    return undefined;
  }
  const element = cur;
  const aggregate = isAggregate(element, table, written);
  const pointer = !aggregate && declaresPointer(element, table, written, tokens);
  const plain = element.derivations.length === 0 && !aggregate && !pointer;
  return {
    storage: plain ? declaredStorage(element, table, written, tokens) : { kind: 'unread' },
    ...(pointer ? { pointer: true as const } : {}),
    ...(pointer && (constant || constPointer(element, written)) ? { constant: true as const } : {}),
    dims,
  };
}

/** Whether the pointer `t` declares is `const` itself: on its own derivation, or on a typedef name
 *  or the pointer derivation the typedefs reach as written (`writtenDerivation`). */
function constPointer(t: DeclaredType, written: ReadonlyMap<string, DeclaredType>): boolean {
  let cur = t;
  for (let hops = 0; hops < 16; hops++) {
    const [first] = cur.derivations;
    if (first !== undefined) {
      return first.kind === 'pointer' && first.qualifiers.includes('const');
    }
    if (cur.qualifiers.includes('const')) {
      return true;
    }
    const name = nameOf(cur);
    const next = name === undefined ? undefined : written.get(name);
    if (next === undefined || nameOf(next) === name) {
      return false;
    }
    cur = next;
  }
  return false;
}

/** The struct or union element of an object declared `t`, where its declarator makes it an array of
 *  one the context lays out ({@link ContextGlobals.arrayElements}). Only the declarator's own
 *  extents are read: an array typedef keeps its extents in the typedef, which this leaves out. */
function arrayElement(
  t: DeclaredType,
  table: TypeTable,
  layoutOf: LayoutOf,
  tokens: Tokens,
): Omit<DeclaredArrayElement, 'readOnly'> | undefined {
  if (t.derivations.length === 0 || !t.derivations.every((d) => d.kind === 'array')) {
    return undefined;
  }
  const dims: (number | null)[] = [];
  for (const [i, d] of t.derivations.entries()) {
    const n = d.kind === 'array' && d.size !== undefined ? constantValue(tokens, d.size) : undefined;
    if (n === undefined && !(i === 0 && d.kind === 'array' && d.size === undefined)) {
      return undefined;
    }
    if (n !== undefined && n <= 0) {
      return undefined;
    }
    dims.push(n ?? null);
  }
  const element: DeclaredType = { ...t, derivations: [] };
  const layout = layoutOf(element, 0) ?? layoutOf(resolve(element, table.typedefs, tokens), 0);
  if (layout?.members === undefined) {
    return undefined;
  }
  return { spelling: spellType(element, tokens), dims, layout };
}

/** The object a C declaration with a storage class and no type specifier declares, C89's implicit
 *  `int`: `extern gN;` reads as the type name `gN` with no declarator, since the parser cannot tell
 *  a name from an unknown type with nothing after it. Only a lone word that names no type the
 *  context declares and no base type is one. */
function implicitIntObject(d: Declaration, table: TypeTable): string | undefined {
  const { storage, type, unknownWords } = d.specifiers;
  if (d.declarators.length > 0 || unknownWords.length > 0 || type.kind !== 'words' || type.words.length !== 1) {
    return undefined;
  }
  const [w] = type.words;
  const named =
    !WORD.test(w) ||
    table.typedefs.has(w) ||
    table.enums.has(w) ||
    table.named.has(w) ||
    declaredWidth(w) !== undefined ||
    ['void', 'float', 'double', '_Bool'].includes(w);
  return !named && (storage.includes('extern') || storage.includes('static')) ? w : undefined;
}

/** The storage an object of type `t`, no aggregate and no function, is declared with
 *  ({@link DeclaredStorage}). `written` is every typedef as written, an attributed one included
 *  (`typedefTypes`), which `writtenDerivation` reads past. */
function declaredStorage(
  t: DeclaredType,
  table: TypeTable,
  written: ReadonlyMap<string, DeclaredType>,
  tokens: Tokens,
): DeclaredStorage {
  const [first] = t.derivations;
  if (first?.kind === 'reference') {
    return { kind: 'reference' };
  }
  if (first !== undefined && !isPointer(first)) {
    return { kind: 'unread' };
  }
  const r = resolve(t, table.typedefs, tokens);
  // the derivation the type reaches, through a typedef the table does not read too
  const behind = r.derivations[0] ?? writtenDerivation(r, written);
  if (behind?.kind === 'reference') {
    return { kind: 'reference' };
  }
  const spelled = spellType(r, tokens);
  const bare = spelled
    .replace(/\b(?:const|volatile)\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  const bits = declaredWidth(bare === '' ? 'int' : spelled);
  if (bits !== undefined) {
    const signed = bare === 'char' ? 'char' : declaredSigned(bare === '' ? 'int' : spelled);
    return { kind: 'integer', bytes: bits / 8, signed };
  }
  if (r.derivations.length > 0) {
    return { kind: 'unread' };
  }
  if (bare === 'float' || bare === 'double') {
    return { kind: 'float', bytes: bare === 'float' ? 4 : 8 };
  }
  if (table.enums.has(bare) || (r.type.kind === 'tag' && r.type.keyword === 'enum')) {
    return { kind: 'enum', unsized: table.unsizedEnums.has(bare) };
  }
  // A pointer behind a typedef that carries an attribute (`typedef u8 *P8
  // __attribute__((aligned(4)));`), which the table leaves unread because the attribute may retype
  // it (`realigns`). No attribute changes a pointer's width on these 32-bit targets — `aligned` and
  // `__declspec(align)` move its alignment alone, and `mode` takes no pointer mode but the 4-byte
  // one — so it is a 4-byte pointer, read and written bare as a word. Read `unread`, that word is
  // cast to an integer, which mwcc refuses wherever it flows into a pointer (`gQ = *(s32 *)&gP;`).
  return behind !== undefined && isPointer(behind)
    ? { kind: 'integer', bytes: 4, signed: undefined }
    : { kind: 'unread' };
}

/** Whether an object of type `t`, no aggregate and no function, is a pointer
 *  ({@link ContextGlobals.pointers}): its own outermost derivation, or the one its typedefs reach as
 *  written, the derivation `declaredStorage` reads. A C++ pointer to member is none: it is no
 *  address arithmetic adds to. */
function declaresPointer(
  t: DeclaredType,
  table: TypeTable,
  written: ReadonlyMap<string, DeclaredType>,
  tokens: Tokens,
): boolean {
  const [first] = t.derivations;
  if (first !== undefined) {
    return isPointer(first);
  }
  const r = resolve(t, table.typedefs, tokens);
  const behind = r.derivations[0] ?? writtenDerivation(r, written);
  return behind !== undefined && isPointer(behind);
}

/** The first derivation a type with none of its own reaches through the typedefs as written
 *  (`typedefTypes`), an attributed one and a reference the type table does not read included:
 *  `P8` over `typedef u8 *P8 __attribute__((aligned(4)));` is a pointer, `IR` over
 *  `typedef int &IR;` a reference. Undefined where the chain ends at a base type or a name it
 *  never saw. */
function writtenDerivation(t: DeclaredType, written: ReadonlyMap<string, DeclaredType>): Derivation | undefined {
  let cur = t;
  for (let hops = 0; hops < 16 && cur.derivations.length === 0; hops++) {
    const name = nameOf(cur);
    const next = name === undefined ? undefined : written.get(name);
    if (next === undefined || nameOf(next) === name) {
      return undefined;
    }
    cur = next;
  }
  return cur.derivations[0];
}

/** The struct or union the typedef `name` stands for (`ContextGlobals.structTypes`): its tag where
 *  the chain ends at one, else the last name in the chain, which binds the untagged body. */
function structOfTypedef(name: string, typedefs: ReadonlyMap<string, DeclaredType>): string | undefined {
  let binder = name;
  let at = typedefs.get(name);
  for (let hops = 0; hops < 16 && at !== undefined && at.derivations.length === 0; hops++) {
    const t = at.type;
    if (t.kind === 'tag') {
      return t.keyword === 'struct' || t.keyword === 'union'
        ? t.tag === undefined
          ? binder
          : `${t.keyword} ${t.tag}`
        : undefined;
    }
    if (t.words.length !== 1 || at.unknownWords.length > 0) {
      return undefined;
    }
    binder = t.words[0];
    at = typedefs.get(binder);
  }
  return undefined;
}

/** Every struct, union and class body the context defines, by `keyword Tag` (and, in C++, by the bare
 *  tag, as C++ spells one), attributed or not, at the top level and nested in another body. */
function tagBodies(ctx: ParsedContext): Map<string, Range> {
  const out = new Map<string, Range>();
  const visit = (ds: readonly Declaration[], depth: number): void => {
    for (const d of ds) {
      const t = d.specifiers.type;
      if (t.kind !== 'tag' || t.keyword === 'enum' || t.body === undefined) {
        continue;
      }
      if (t.tag !== undefined && WORD.test(t.tag)) {
        out.set(`${t.keyword} ${t.tag}`, t.body);
        if (ctx.language === 'c++') {
          out.set(t.tag, t.body);
        }
      }
      const members = depth < 8 ? memberDeclarations(ctx, t.body) : undefined;
      if (members !== undefined) {
        visit(members, depth + 1);
      }
    }
  };
  visit(ctx.declarations, 0);
  return out;
}

/** Every typedef name the context declares, and the type it stands for as written: with the body a
 *  typedef defines (`typedef struct { vu8 a; } S;`), its qualifiers (`typedef volatile struct {…} S;`)
 *  and an array's bounds (`typedef vu8 Buf[4];`), none of which the type table keeps — it binds a
 *  body's name to the name itself, and it reads no typedef of an array. */
function typedefTypes(ctx: ParsedContext): Map<string, DeclaredType> {
  const out = new Map<string, DeclaredType>();
  for (const d of ctx.declarations) {
    if (!d.specifiers.typedef) {
      continue;
    }
    for (const x of d.declarators) {
      const t = declaredType(d.specifiers, x.derivations);
      // `typedef S S;` restates a name and keeps the type it already stands for
      const restates = t.type.kind === 'words' && t.type.words.length === 1 && t.type.words[0] === x.name;
      if (x.name !== undefined && WORD.test(x.name) && !(restates && t.derivations.length === 0)) {
        out.set(x.name, t);
      }
    }
  }
  return out;
}

/** What `hasQualifiedStorage` reads a type through, and what it has already read: each typedef name
 *  and each body by its first token, so a type every member reaches through the same typedefs
 *  (`mActor_name_t`, then `u16`) is walked once, and a long chain of them costs no nesting depth.
 *  `qualifier` is the one the walk looks for; a scope reads one, since `read` remembers answers. */
interface QualifierScope {
  qualifier: 'volatile' | 'const';
  table: TypeTable;
  typedefs: ReadonlyMap<string, DeclaredType>;
  bodies: ReadonlyMap<string, Range>;
  ctx: ParsedContext;
  read: Map<string, boolean>;
}

/** Whether any byte of an object of type `t` carries the scope's qualifier: the type or an array's
 *  element is qualified, through the typedef names it is built on, or a struct or union in it has
 *  such a member. A pointer ends the walk at its own qualifiers, since what it points at is no byte
 *  of the object. A body that cannot be read, or bodies nested past the bound, is read as
 *  qualified: a qualifier placed where none was declared only keeps a read the compiler may have
 *  dropped (`volatile`) or a cast on a store (`const`). A tag with no body here has no member to
 *  qualify. A name met again while it is being read is a cycle, read as qualified (`once`). */
function hasQualifiedStorage(t: DeclaredType, scope: QualifierScope, depth: number): boolean {
  if (depth > 32) {
    return true;
  }
  for (const x of t.derivations) {
    if (x.kind === 'pointer') {
      return x.qualifiers.includes(scope.qualifier);
    }
    if (x.kind !== 'array') {
      return false;
    }
  }
  // GNU's alternate spellings, which the declaration parser keeps as words it does not know, or as
  // the type's own name when a typedef name follows (`__volatile__ u8 a;`)
  const words = t.type.kind === 'words' ? [...t.type.words, ...t.unknownWords] : t.unknownWords;
  if (
    t.qualifiers.includes(scope.qualifier) ||
    words.some((w) => w === `__${scope.qualifier}` || w === `__${scope.qualifier}__`)
  ) {
    return true;
  }
  let body: Range | undefined;
  if (t.type.kind === 'tag') {
    if (t.type.keyword === 'enum') {
      return false;
    }
    body = t.type.body ?? (t.type.tag !== undefined ? scope.bodies.get(`${t.type.keyword} ${t.type.tag}`) : undefined);
  } else if (t.type.words.length === 1) {
    const name = t.type.words[0];
    const next = scope.typedefs.get(name);
    if (next !== undefined) {
      const resolves = next.type.kind === 'words' && next.type.words.length === 1 && next.type.words[0] === name;
      return !resolves && once(scope, `typedef ${name}`, () => hasQualifiedStorage(next, scope, depth));
    }
    body = scope.table.named.get(name)?.body ?? scope.bodies.get(name);
  }
  if (body === undefined) {
    return false;
  }
  const members = memberDeclarations(scope.ctx, body);
  const bases = baseClause(scope.ctx, body);
  if (members === undefined || bases === undefined) {
    return true;
  }
  // a C++ member typedef names a type for the members after it, so they are read through it, in a
  // scope of their own. That scope also reads a body defined elsewhere through it, which can only
  // leave more out.
  const local = typedefTypes({ ...scope.ctx, declarations: members });
  const inner: QualifierScope =
    local.size === 0 ? scope : { ...scope, typedefs: new Map([...scope.typedefs, ...local]), read: new Map() };
  return once(
    scope,
    `body ${body.from}`,
    () =>
      // a C++ base's members are bytes of the object too, and a base with no body here (one a
      // namespace defines, which this does not read) is read as qualified
      bases.some((b) => !definesBody(b, inner) || hasQualifiedStorage(b, inner, depth + 1)) ||
      members.some((m) =>
        // a C++ member typedef or static member is no byte of the object
        m.specifiers.typedef || m.specifiers.storage.includes('static')
          ? false
          : m.declarators.length === 0
            ? hasQualifiedStorage(declaredType(m.specifiers, []), inner, depth + 1)
            : m.declarators.some((x) =>
                hasQualifiedStorage(declaredType(m.specifiers, x.derivations), inner, depth + 1),
              ),
      ),
  );
}

/** The C++ base classes ahead of `body`, each as the type its name spells, or undefined when a
 *  clause holds anything else (a qualified name, a template argument list, `decltype`), which the
 *  caller reads as volatile. Read backwards from the `{` to the clause's `:`; reaching the
 *  tag keyword first means there is no clause. */
function baseClause(ctx: ParsedContext, body: Range): DeclaredType[] | undefined {
  if (ctx.language !== 'c++') {
    return [];
  }
  const t = ctx.tokens;
  let k = body.from - 2;
  for (; k >= 0 && !t.is(k, ':'); k--) {
    if (TAG_KEYWORDS.has(t.text(k))) {
      return [];
    }
    if (t.kind(k) !== 'identifier' && !t.is(k, '::') && !t.is(k, ',')) {
      // an attribute, a template argument list: a `:` between it and the tag keyword is a clause
      // this does not read, and none means there is no clause
      for (let j = k; j >= 0 && !t.is(j, ';') && !t.is(j, '}') && !t.is(j, '{') && !TAG_KEYWORDS.has(t.text(j)); j--) {
        if (t.is(j, ':')) {
          return undefined;
        }
      }
      return [];
    }
  }
  if (k < 0) {
    return [];
  }
  const out: DeclaredType[] = [];
  let last: string | undefined;
  for (let j = k + 1; j < body.from; j++) {
    if (t.is(j, ',') || j === body.from - 1) {
      if (last === undefined) {
        return undefined;
      }
      out.push({
        qualifiers: [],
        type: { kind: 'words', words: [last] },
        unknownWords: [],
        spelling: last,
        derivations: [],
      });
      last = undefined;
    } else if (t.is(j, '::')) {
      return undefined;
    } else if (t.kind(j) === 'identifier' && !BASE_WORDS.has(t.text(j))) {
      last = t.text(j);
    }
  }
  return out;
}

/** Whether the base `b` names a typedef or a body this context defines. */
function definesBody(b: DeclaredType, scope: QualifierScope): boolean {
  const name = b.spelling;
  return scope.typedefs.has(name) || scope.table.named.get(name)?.body !== undefined || scope.bodies.has(name);
}

const TAG_KEYWORDS: ReadonlySet<string> = new Set(['struct', 'class', 'union', 'enum']);
const BASE_WORDS: ReadonlySet<string> = new Set(['public', 'protected', 'private', 'virtual']);

/** `read()`, remembered under `key`. A key met again while it is being read is a cycle no compiler
 *  lays out (`typedef T U; typedef U T;`, which C11 and C++ accept), read as qualified, for the same
 *  reason as an unreadable body. */
function once(scope: QualifierScope, key: string, read: () => boolean): boolean {
  const known = scope.read.get(key);
  if (known !== undefined) {
    return known;
  }
  scope.read.set(key, true);
  const v = read();
  scope.read.set(key, v);
  return v;
}

/** Whether `t` is a struct, union, class or array type, through the typedef names it is built on.
 *  A typedef the type table does not read — one of an array, `typedef u16 Arr4[4];` — is followed
 *  as written (`typedefTypes`), or `extern Arr4 gTB;` reads as a scalar whose offset-0 read is
 *  spelled `gTB`, the array's address. */
function isAggregate(t: DeclaredType, table: TypeTable, written: ReadonlyMap<string, DeclaredType>): boolean {
  let cur = t;
  for (let hops = 0; hops < 16; hops++) {
    const [first] = cur.derivations;
    if (first !== undefined) {
      return first.kind === 'array';
    }
    if (cur.type.kind === 'tag') {
      return cur.type.keyword !== 'enum';
    }
    const name = nameOf(cur);
    if (name === undefined) {
      return false;
    }
    if (table.named.has(name)) {
      return true;
    }
    const next = table.typedefs.get(name) ?? written.get(name);
    if (next === undefined || nameOf(next) === name) {
      return false;
    }
    cur = next;
  }
  return false;
}

const WORD = /^[A-Za-z_]\w*$/;

/** `mode(…)` in an attribute, in either spelling: it retypes what it is written on */
const MODE = /\b(?:__)?mode(?:__)?\s*\(/;

function typeTable(ctx: ParsedContext): TypeTable {
  const table: TableBuilder = {
    typedefs: new Map(),
    tagged: new Map(),
    packedTags: new Set(),
    named: new Map(),
    unspelledPointers: new Set(),
    enums: new Set(),
    unsizedEnums: new Set(),
    wideEnumerators: new Set(),
    realigned: false,
  };
  for (const d of ctx.declarations) {
    const tag = d.specifiers.type.kind === 'tag' ? d.specifiers.type : undefined;
    const attributes = d.specifiers.typedef || tag?.body !== undefined ? ownAttributes(d) : [];
    table.realigned ||= realigns(d, attributes);
    const unsizedEnum = tag !== undefined && readTag(table, d, tag, laysOut(d, attributes), packs(d.specifiers), ctx);
    if (d.specifiers.typedef && attributes.length === 0) {
      readTypedefs(table, d, unsizedEnum);
    }
  }
  return table;
}

/** What the declarations say about the types a prototype or a layout spells, while they are read. */
interface TableBuilder {
  /** each typedef name, and the type it stands for, before resolution */
  typedefs: Map<string, DeclaredType>;
  /** struct and union bodies by `struct Tag` spelling; none for a body an attribute lays out
   *  (`laysOut`), unless all it says is `packed` (`packs`) */
  tagged: Map<string, Range | undefined>;
  /** the `struct Tag` spellings of the bodies in `tagged` declared packed (`packs`) */
  packedTags: Set<string>;
  /** struct and union bodies by a typedef name bound to a body, which resolves to itself and spells
   *  no keyword — as C++ spells every tag, a declared one with no body included */
  named: Map<string, { kind: AggregateLayout['kind']; body?: Range }>;
  /** a typedef name for a pointer to a body nothing else names: a word, and no spelling of its own */
  unspelledPointers: Set<string>;
  /** a typedef name bound to an enum body */
  enums: Set<string>;
  /** an enum, by `enum Tag` or typedef name, that is not the target's enumBytes: `packed` makes it
   *  the smallest integer its values fit (agbcc c-common.c:446, c-decl.c:6123), and so does a value
   *  an int cannot hold (`enumMayWiden`) */
  unsizedEnums: Set<string>;
  /** the enumerators of an enum wider than an int, which widen any enum that names one */
  wideEnumerators: Set<string>;
  /** a typedef changed a type after its layout (`realigns`), which moves the layout of whatever
   *  holds it, so no layout is read */
  realigned: boolean;
}

/** What the declarations say about the types a prototype or a layout spells, once read. */
type TypeTable = Readonly<Omit<TableBuilder, 'wideEnumerators'>>;

/** What a struct, union, enum or class specifier says about its tag; whether it defines an enum
 *  the target does not size (`unsizedEnums`). `attributed`: an attribute lays its body out;
 *  `packed`: all it says is that a struct or union body is packed (`packs`). */
function readTag(
  table: TableBuilder,
  d: Declaration,
  tag: Extract<TypeSpecifier, { kind: 'tag' }>,
  attributed: boolean,
  packed: boolean,
  ctx: ParsedContext,
): boolean {
  const name = tag.tag !== undefined && WORD.test(tag.tag) ? tag.tag : undefined;
  const { body, keyword } = tag;
  const aggregate = keyword === 'struct' || keyword === 'union' ? keyword : undefined;
  if (aggregate !== undefined && body !== undefined && name !== undefined && !tag.base) {
    const key = `${aggregate} ${name}`;
    table.tagged.set(key, attributed && !packed ? undefined : body);
    if (packed) {
      table.packedTags.add(key);
    } else {
      table.packedTags.delete(key);
    }
  }
  // In C++ a class is a struct too. Its body (access labels, member functions), or one after a
  // base clause, whose members start past the base's, is none this lays out: the kind is known and
  // the members are not. A forward declaration states the kind alone, so a definition after it
  // replaces it, and nothing replaces a definition.
  if (
    ctx.language === 'c++' &&
    keyword !== 'enum' &&
    name !== undefined &&
    (body !== undefined || forwardDeclares(d)) &&
    table.named.get(name)?.body === undefined
  ) {
    const layable = aggregate !== undefined && !tag.base && !attributed;
    table.named.set(name, { kind: keyword === 'union' ? 'union' : 'struct', body: layable ? body : undefined });
  }
  if (keyword !== 'enum' || body === undefined) {
    return false;
  }
  const wide = enumMayWiden(ctx.tokens, body, table.wideEnumerators);
  if (wide) {
    for (const e of enumerators(ctx.tokens, body)) {
      table.wideEnumerators.add(e);
    }
  }
  if ((attributed || wide) && name !== undefined) {
    table.unsizedEnums.add(`enum ${name}`);
  }
  // In C++ an enum's tag names its type with no keyword, as a typedef bound to its body does in C
  // (`readTypedefs`), so the bare `Fmt` of `enum Fmt { … }` is that enum, sized as it is.
  if (ctx.language === 'c++' && name !== undefined) {
    table.enums.add(name);
    if (attributed || wide) {
      table.unsizedEnums.add(name);
    }
  }
  return attributed || wide;
}

/** Every name a typedef declares, into the table. `unsizedEnum`: the body it names is an enum the
 *  target does not size. */
function readTypedefs(table: TableBuilder, d: Declaration, unsizedEnum: boolean): void {
  const { type } = d.specifiers;
  const keyword = type.kind === 'tag' ? type.keyword : undefined;
  for (const td of typedefNames(d)) {
    table.typedefs.set(td.name, td.type);
    if (td.names === 'unspelled pointer') {
      table.unspelledPointers.add(td.name);
    } else if (td.names === 'body' && (keyword === 'struct' || keyword === 'union')) {
      table.named.set(td.name, { kind: keyword, body: type.kind === 'tag' ? type.body : undefined });
    } else if (td.names === 'body' && keyword === 'enum') {
      table.enums.add(td.name);
      if (unsizedEnum) {
        table.unsizedEnums.add(td.name);
      }
    }
  }
}

/** Whether the declaration states a tag and nothing else: `struct Fwd;`. */
function forwardDeclares(d: Declaration): boolean {
  const s = d.specifiers;
  return (
    d.declarators.length === 0 &&
    !s.typedef &&
    s.storage.length === 0 &&
    s.qualifiers.length === 0 &&
    s.attributes.length === 0 &&
    s.unknownWords.length === 0
  );
}

/** One name a `typedef` declares: the type it stands for (before resolution), and whether it names
 *  the struct, union or enum body the declaration defines, or a pointer to one that has no other name
 *  to spell it by. */
interface TypedefName {
  name: string;
  type: DeclaredType;
  names: 'body' | 'unspelled pointer' | 'other';
}

/** The type a lone name spells, which resolves to itself. */
const named = (name: string): DeclaredType => ({
  qualifiers: [],
  type: { kind: 'words', words: [name] },
  unknownWords: [],
  spelling: name,
  derivations: [],
});

/** The one name `t` is, where it is a name and nothing else: what a typedef may have declared. */
const nameOf = (t: DeclaredType): string | undefined =>
  t.derivations.length === 0 && t.unknownWords.length === 0 && t.type.kind === 'words' && t.type.words.length === 1
    ? t.type.words[0]
    : undefined;

/** `struct Tag`, `union Tag` or `enum Tag` where `t` is that tag and nothing else, qualifiers aside. */
const tagOf = (t: DeclaredType): string | undefined =>
  t.derivations.length === 0 &&
  t.unknownWords.length === 0 &&
  t.type.kind === 'tag' &&
  t.type.tag !== undefined &&
  WORD.test(t.type.tag)
    ? `${t.type.keyword} ${t.type.tag}`
    : undefined;

const isPointer = (x: Derivation): boolean => x.kind === 'pointer' && x.member === undefined;

/** The derivations of what a function pointer returns, where `derivations` are a plain `(*)` to a
 *  function returning the base or a pointer to it; otherwise undefined. */
function functionPointer(derivations: readonly Derivation[]): readonly Derivation[] | undefined {
  const [first, second, ...returns] = derivations;
  return first?.kind === 'pointer' &&
    first.qualifiers.length === 0 &&
    isPointer(first) &&
    second?.kind === 'function' &&
    returns.every(isPointer)
    ? returns
    : undefined;
}

/** Every name a `typedef` declares (`typedef struct R {…} R, *RP;` declares two). A plain declarator
 *  of a body names that body, qualified or not (`} const CR;`), and resolves to itself. A pointer
 *  declarator is a pointer to the body, qualifiers and all, spelled by the body's tag or by a plain
 *  name the same declaration gives it, and resolves to itself where the body has neither
 *  (`typedef struct {…} *PS;`). Without a body, a name is read when its type is the specifiers'
 *  own, a pointer to it (`u8 *`, `u8 * const *`) or a function pointer (`void (*)(s32)`); any other
 *  type, an array's or one that groups more than a function pointer, is not read. */
function typedefNames(d: Declaration): TypedefName[] {
  const s = d.specifiers;
  const declared = d.declarators.flatMap((x) =>
    x.name !== undefined && WORD.test(x.name) ? [{ ...x, name: x.name }] : [],
  );
  if (s.type.kind === 'tag' && s.type.body !== undefined) {
    // a plain name stands for the body with its qualifiers; a tag, without them
    const plain = declared.find((x) => x.derivations.length === 0)?.name;
    const tag = tagOf({ ...declaredType(s, []), unknownWords: [] });
    const pointee =
      tag !== undefined
        ? { ...declaredType(s, []), unknownWords: [], spelling: tag }
        : plain !== undefined
          ? named(plain)
          : undefined;
    return declared.flatMap((x): TypedefName[] => {
      if (x.derivations.length === 0) {
        return [{ name: x.name, type: named(x.name), names: 'body' }];
      }
      if (!x.derivations.every(isPointer)) {
        return [];
      }
      return [
        pointee === undefined
          ? { name: x.name, type: named(x.name), names: 'unspelled pointer' }
          : { name: x.name, type: { ...pointee, derivations: x.derivations }, names: 'other' },
      ];
    });
  }
  return declared
    .filter((x) => x.derivations.every(isPointer) || functionPointer(x.derivations) !== undefined)
    .map((x) => ({ name: x.name, type: declaredType(s, x.derivations), names: 'other' }));
}

/** The attributes a declaration writes on what it declares: among its specifiers and on its
 *  declarators. One inside a parameter list is the parameter's, and compiled, agbcc lets it reach no
 *  type outside it: it refuses `aligned` there and ignores `packed`. */
function ownAttributes(d: Declaration): Attribute[] {
  return [...d.specifiers.attributes, ...d.declarators.flatMap((x) => x.attributes)];
}

/** The attributes a declaration writes on what it declares and on the parameters of each function it
 *  declares, each parameter's own. One inside a parameter's own parameter list is that inner
 *  parameter's, and no parameter of the function. */
function parameterAttributes(d: Declaration): Attribute[] {
  return [
    ...ownAttributes(d),
    ...d.declarators.flatMap((x) => {
      const fn = x.derivations[0];
      return fn?.kind === 'function' ? functionParamAttributes(fn) : [];
    }),
  ];
}

/** The attributes written on the parameters of a function derivation. */
function functionParamAttributes(fn: Extract<Derivation, { kind: 'function' }>): Attribute[] {
  return (fn.params ?? []).flatMap((p) => [...p.specifiers.attributes, ...p.declarator.attributes]);
}

/** The function types the context's typedefs name (`typedef void Fn(float);`, and `typedef Fn
 *  Fn2;` after it), by typedef name, each as written. The type table holds none (`typedefNames`):
 *  a function type spells no parameter or object. An attributed typedef is left out, as there
 *  (`typeTable`). */
function functionTypedefs(ctx: ParsedContext): Map<string, DeclaredType> {
  const out = new Map<string, DeclaredType>();
  for (const d of ctx.declarations) {
    if (!d.specifiers.typedef || ownAttributes(d).length > 0) {
      continue;
    }
    // a typedef names a type declared ahead of it, so one walk in order follows a chain
    const restated =
      d.specifiers.qualifiers.length === 0 ? out.get(nameOf(declaredType(d.specifiers, [])) ?? '') : undefined;
    for (const x of d.declarators) {
      if (x.name === undefined || !WORD.test(x.name)) {
        continue;
      }
      if (x.derivations[0]?.kind === 'function') {
        out.set(x.name, declaredType(d.specifiers, x.derivations));
      } else if (x.derivations.length === 0 && restated !== undefined) {
        out.set(x.name, restated);
      } else {
        out.delete(x.name);
      }
    }
  }
  return out;
}

/** Whether an attribute in this declaration can move the layout of the body it defines. One in the
 *  specifier — ahead of the body or straight after it — lays that body out (c-parse.in:1464-1503).
 *  One elsewhere on a variable reaches that variable alone; one elsewhere in a typedef is read as
 *  moving it too, whatever it says (`realigns` has what it may do). */
function laysOut(d: Declaration, attributes: readonly Attribute[]): boolean {
  return d.specifiers.typedef ? attributes.length > 0 : d.specifiers.attributes.some(bodyAttribute);
}

/** Whether an attribute among a declaration's specifiers is written where it may lay out the body
 *  the declaration defines (`laysOut`). */
const bodyAttribute = (a: Attribute): boolean =>
  a.site === 'in-tag' || a.site === 'before-body' || a.site === 'after-body';

/** `__attribute__((packed))`, and nothing else in it, in any of gcc's spellings of either word. */
const PACKED = /^__attribute(?:__)?\s*\(\(\s*(?:__)?packed(?:__)?\s*\)\)$/;

/** Whether the attributes that lay out a struct or union body (`laysOut`) say only that it is packed,
 *  written as the type's own — in the tag or straight after the body, never ahead of the keyword,
 *  which compiled packs nothing (`Attribute`). Such a body is laid out (`AggregateLayout.packed`):
 *  gcc's c-common.c:444-446 sets TYPE_PACKED on it and nothing more, and stor-layout.c aligns each
 *  member to a byte and drops STRUCTURE_SIZE_BOUNDARY's rounding (aggregate.ts `place`). A typedef's
 *  attributes are read by no rule here, so a typedef carrying one is not packed but unread. */
function packs(specifiers: Declaration['specifiers']): boolean {
  if (specifiers.typedef) {
    return false;
  }
  const own = specifiers.attributes.filter(bodyAttribute);
  return own.length > 0 && own.every((a) => a.site !== 'before-body' && PACKED.test(a.text));
}

/** Whether a typedef in this declaration may change, after its layout, a type no body here stands
 *  for. An attribute outside a body's specifier is applied to the type the typedef names (c-common.c:
 *  392-399, 444-446, 623-624), whatever spelling it takes (`aligned`, `__aligned__`, :345-351): a
 *  struct tag, a pointer or a scalar such as `unsigned int` is re-aligned, which lays anything that
 *  holds it out anew, and an enum whose body comes later is packed. Compiled, `typedef struct R *RP
 *  __attribute__((aligned(8)))` makes `struct { struct R *p; }` 8 bytes, and `typedef enum E EA
 *  __attribute__((packed))` ahead of `enum E {…}` makes it 1. mwcc's `__declspec` is such an
 *  attribute too: compiled with mwcc 4.3, `typedef __declspec(align(8)) int AI` lays `struct { char c;
 *  AI a; }` out in 16 bytes. Which type that is, is not worked out here. Where the declaration's plain
 *  declarators name its own body, `laysOut` leaves that body unread instead — unless one attribute is
 *  `mode`, which hands every attribute after it a shared scalar type in place of the body
 *  (c-common.c:563, 996-1000): compiled, `typedef struct R {…} A __attribute__((mode(SI),
 *  aligned(8)))` makes every `int` 8-aligned. */
function realigns(d: Declaration, attributes: readonly Attribute[]): boolean {
  if (!d.specifiers.typedef || attributes.length === 0) {
    return false;
  }
  if (attributes.some((a) => MODE.test(a.text))) {
    return true;
  }
  const { type } = d.specifiers;
  const ownBody = type.kind === 'tag' && type.keyword !== 'class' && type.body !== undefined;
  return !(ownBody && d.declarators.length > 0 && d.declarators.every((x) => x.derivations.length === 0));
}

/** Whether agbcc may lay an enum with this body out wider than an int. It does for a value past 32
 *  bits (c-decl.c:6116-6123): a literal past 32 bits or of type `long long`, or an enumerator of an
 *  enum already that wide (`wide`). Compiled, `enum {B0, B1 = 0x100000000LL}` is 8 bytes, and so is
 *  `enum {C0, C1 = B1}`, where `enum {N0 = -1, N1 = 0xFFFFFFFF}` is 4. */
function enumMayWiden(tokens: Tokens, body: Range, wide: ReadonlySet<string>): boolean {
  for (let k = body.from; k < body.to; k++) {
    const kind = tokens.kind(k);
    const literal = kind === 'number' ? integerLiteral(tokens.text(k)) : undefined;
    if (literal !== undefined && (literal.value > 0xffffffffn || /l.*l/i.test(literal.suffix))) {
      return true;
    }
    if (
      kind === 'identifier' &&
      ((wide.size > 0 && wide.has(tokens.text(k))) || (tokens.is(k, 'long') && tokens.is(k + 1, 'long')))
    ) {
      return true;
    }
  }
  return false;
}

/** The names an enum body declares: the word that starts it, and each word after a comma. */
function enumerators(tokens: Tokens, body: Range): string[] {
  const out: string[] = [];
  for (let k = body.from; k < body.to; k++) {
    if ((k === body.from || tokens.is(k - 1, ',')) && tokens.kind(k) === 'identifier') {
      out.push(tokens.text(k));
    }
  }
  return out;
}

/** `t` with the typedef names it is built on resolved, each to the same type, until `declaredWidth`
 *  can size it: a pointer resolves what it points at, and a typedef name is replaced by the type it
 *  stands for. An array, a function, a reference or a pointer to member is kept as declared. */
function resolve(t: DeclaredType, typedefs: ReadonlyMap<string, DeclaredType>, tokens: Tokens): DeclaredType {
  const [first, ...rest] = t.derivations;
  if (first !== undefined) {
    if (!isPointer(first)) {
      return t;
    }
    const pointee = resolve({ ...t, derivations: rest }, typedefs, tokens);
    return { ...pointee, derivations: [first, ...pointee.derivations] };
  }
  let cur = t;
  for (let hops = 0; hops < 16 && declaredWidth(spellType(cur, tokens)) === undefined; hops++) {
    const name = nameOf(cur);
    const next = name === undefined ? undefined : typedefs.get(name);
    if (next === undefined || nameOf(next) === name) {
      break;
    }
    cur = qualified(next, cur.qualifiers);
  }
  return cur;
}

/** `t` qualified by `q`, as a typedef name's qualifiers qualify the type it stands for: the derivation
 *  nearest the name, or the base where there is none. An array's qualifier is its element's, and a
 *  function or a reference takes none. */
function qualified(t: DeclaredType, q: readonly Qualifier[]): DeclaredType {
  const union = (own: readonly Qualifier[]): Qualifier[] => [...q, ...own.filter((x) => !q.includes(x))];
  const [first, ...rest] = t.derivations;
  if (q.length === 0 || first?.kind === 'function' || first?.kind === 'reference') {
    return t;
  }
  if (first === undefined) {
    return { ...t, qualifiers: union(t.qualifiers) };
  }
  if (first.kind === 'pointer') {
    return { ...t, derivations: [{ ...first, qualifiers: union(first.qualifiers) }, ...rest] };
  }
  const element = qualified({ ...t, derivations: rest }, q);
  return { ...element, derivations: [first, ...element.derivations] };
}

/** A pointer to `t`, or `t` where it is a pointer already. */
const pointerTo = (t: DeclaredType): DeclaredType =>
  t.derivations.length > 0 && t.derivations.every(isPointer)
    ? t
    : { ...t, derivations: [{ kind: 'pointer', qualifiers: [] }, ...t.derivations] };

/** The layout of each struct or union a type names, read from its body when asked for.
 *  Memoised per type and depth: a body whose members point at bodies is walked once per depth, not
 *  once per path to it — each pointer member lays its pointee out, and K of them to depth 8 is K^8
 *  walks. */
function layoutReader(ctx: ParsedContext, table: TypeTable): LayoutOf {
  const laidOut = new Map<string, AggregateLayout | undefined>();
  const layoutOf: LayoutOf = (t, depth) => {
    const keyword = t.type.kind === 'tag' ? t.type.keyword : undefined;
    const tag = keyword === 'struct' || keyword === 'union' ? tagOf(t) : undefined;
    const name = tag ?? nameOf(t);
    if (name === undefined) {
      return undefined;
    }
    const key = `${depth} ${name}`;
    if (laidOut.has(key)) {
      return laidOut.get(key);
    }
    const kind = tag !== undefined ? (keyword as AggregateLayout['kind']) : table.named.get(name)?.kind;
    let layout: AggregateLayout | undefined;
    if (kind !== undefined) {
      const body = tag !== undefined ? table.tagged.get(tag) : table.named.get(name)?.body;
      const members = body === undefined || table.realigned ? undefined : readMembers(body, depth);
      const packed = tag !== undefined && table.packedTags.has(tag);
      layout = members === undefined ? { kind } : { kind, members, ...(packed ? { packed: true as const } : {}) };
    }
    laidOut.set(key, layout);
    return layout;
  };
  // A body's members, or undefined when one of them is a type this cannot lay out — a project
  // typedef that resolves to nothing sized, a nested aggregate with no body here, a flexible extent
  // or one that is not a constant expression — or carries an attribute of its own, which may place it
  // anywhere. Bounded in depth, since a body may name its own tag.
  const readMembers = (body: Range, depth: number): AggregateMember[] | undefined => {
    const declarations = depth > 8 ? undefined : memberDeclarations(ctx, body);
    if (declarations === undefined) {
      return undefined;
    }
    const out: AggregateMember[] = [];
    for (const m of declarations) {
      const read = members(m, depth);
      if (read === undefined) {
        return undefined;
      }
      out.push(...read);
    }
    return out;
  };
  // One member declaration's members: a static, a typedef or a declaration of no name is none this
  // places, and nor is one carrying an attribute, unless all it says is that the struct or union
  // body it defines inline is packed (`packs`).
  const members = (m: Declaration, depth: number): AggregateMember[] | undefined => {
    const s = m.specifiers;
    const inlineBody = s.type.kind === 'tag' && s.type.body !== undefined;
    const packed = inlineBody && packs(s);
    const attributed = ownAttributes(m).length > 0;
    if (s.typedef || s.storage.length > 0 || m.declarators.length === 0 || (attributed && !packed)) {
      return undefined;
    }
    if (packed && ownAttributes(m).some((a) => !bodyAttribute(a))) {
      return undefined;
    }
    let inline: AggregateLayout | undefined;
    if (s.type.kind === 'tag' && s.type.body !== undefined) {
      const kind = s.type.keyword;
      if (kind !== 'struct' && kind !== 'union') {
        return undefined;
      }
      const read = readMembers(s.type.body, depth + 1);
      if (read === undefined) {
        return undefined;
      }
      inline = { kind, members: read, ...(packed ? { packed: true as const } : {}) };
    }
    const out: AggregateMember[] = [];
    for (const d of m.declarators) {
      const shape = memberShape(d, ctx.tokens);
      const type =
        shape === undefined ? undefined : (inline ?? memberType(declaredType(s, shape.returns), shape.pointer, depth));
      if (shape === undefined || type === undefined || (typeof type !== 'string' && shape.bits !== undefined)) {
        return undefined;
      }
      out.push({
        name: shape.name,
        type: shape.pointer && typeof type !== 'string' ? 'void *' : type,
        ...(shape.dims ? { dims: shape.dims } : {}),
        ...(shape.bits !== undefined ? { bits: shape.bits } : {}),
      });
    }
    return out;
  };
  // The type of a member of `base`, or of a pointer to one (`pointer`), or undefined where it cannot
  // be laid out.
  const memberType = (base: DeclaredType, pointer: boolean, depth: number): ParamType | AggregateLayout | undefined => {
    const t = resolve(base, table.typedefs, ctx.tokens);
    const spelled = spellType(t, ctx.tokens);
    const spell = (x: DeclaredType): string => spellType(pointer ? pointerTo(x) : x, ctx.tokens);
    if (declaredWidth(spelled) !== undefined || spelled === 'float' || spelled === 'double') {
      return spell(t);
    }
    if (table.unspelledPointers.has(spelled)) {
      return 'void *';
    }
    if (table.unsizedEnums.has(spelled)) {
      return undefined;
    }
    // an enum, which the target sizes whatever it is called: spelled `enum` and its name
    if (table.enums.has(spelled)) {
      return spell(named(`enum ${spelled}`));
    }
    if (t.qualifiers.length === 0 && t.type.kind === 'tag' && t.type.keyword === 'enum' && tagOf(t) !== undefined) {
      return spell(t);
    }
    const nested = layoutOf(t, depth + 1);
    if (nested?.members !== undefined) {
      return nested;
    }
    // a pointer to it is still a word; anything else of it cannot be laid out
    return pointer ? spell(t) : undefined;
  };
  return layoutOf;
}

/** One member declarator: its name, whether it declares a pointer, its extents, its bit width, and
 *  the derivations of what a function pointer returns, which belong to the type it points at. Its
 *  extents are arrays of what it holds, and what it holds is the base, a pointer to it or a function
 *  pointer. */
function memberShape(
  d: Declarator,
  tokens: Tokens,
): { name: string; pointer: boolean; dims?: number[]; bits?: number; returns: readonly Derivation[] } | undefined {
  if (d.bits !== undefined) {
    const bits = constantValue(tokens, d.bits);
    return d.derivations.length > 0 || bits === undefined
      ? undefined
      : { name: d.name ?? '', pointer: false, bits, returns: [] };
  }
  if (d.name === undefined || !WORD.test(d.name)) {
    return undefined;
  }
  const returns = functionPointer(d.derivations);
  if (returns !== undefined) {
    return { name: d.name, pointer: true, returns };
  }
  const dims: number[] = [];
  let k = 0;
  for (let x = d.derivations[k]; x?.kind === 'array'; x = d.derivations[++k]) {
    const n = x.size === undefined ? undefined : constantValue(tokens, x.size);
    if (n === undefined || n === 0) {
      return undefined;
    }
    dims.push(n);
  }
  const stars = d.derivations.slice(k);
  if (!stars.every(isPointer)) {
    return undefined;
  }
  return { name: d.name, pointer: stars.length > 0, ...(dims.length > 0 ? { dims } : {}), returns: [] };
}

/** A declaration's reading: the entry as written, the `key` two declarations are compared by, and
 *  the `lists` of every declaration it stands for, which say whether a declaration that states no
 *  parameters can be one with a declaration that does (`composable`). */
type Read = { proto: FnProto; key: FnProto; lists: readonly ParameterList[] };

/** What a declaration's parentheses say of its parameters, as `composable` needs it: `()` in C,
 *  which states none; a list this could not read, with how many FIXED parameters its top-level commas
 *  separate and whether it ends in `...`; or a list it read, with whether every parameter keeps its
 *  type under the default argument promotions (C99 6.5.2.2p6) — undefined where one may not. */
type ParameterList =
  | { kind: 'unstated' }
  | { kind: 'unread'; fixed: number; variadic: boolean }
  | { kind: 'read'; fixed: number; variadic: boolean; promotes: boolean };

/** Every function the declarations name by a plain identifier, keyed by it. A declaration that
 *  spells no type is a constructor's, a destructor's or a conversion operator's; one that defines a
 *  body, or spells a `class`, declares no C function. */
function functionPrototypes(ctx: ParsedContext, table: TypeTable, layoutOf: LayoutOf, names: boolean): Prototypes {
  const found = new Map<string, Read | null>();
  const written = typedefTypes(ctx);
  const fnTypedefs = functionTypedefs(ctx);
  // a function one of whose declarations retypes a parameter with `mode`, which gives it the type
  // the mode names in place of the one spelled (c-common.c:563): compiled, `int x
  // __attribute__((mode(DI)))` takes a register pair. Its parameters are not read, in any
  // declaration of it; its return is.
  const unreadParams = new Set<string>();
  // Two declarations of one function name one type, and the entry is that type's: the same reading
  // twice, or — in C — a declaration whose parameters are not read (`()`, which states none, or a
  // list this cannot read, `const char *restrict fmt`) beside one whose are, where the return reads
  // alike and the two are COMPATIBLE (`composable`). The C compiler takes the composite of the two
  // (C99 6.2.7p3), which is the one that states the parameters, so the entry is that one: dropping
  // the name would drop the refusals its parameters carry with it, and send the call to the arity
  // guess. Anything else is a conflict (C++ overloads, or a header this misreads), and the name is
  // dropped.
  //
  // A `()` is read with a list only where it PRECEDES it: one that follows a list is a conflict,
  // whatever the types (below). And `()` beside a list that is not compatible with it is no
  // composite: agbcc, gcc2.7.2kmc and
  // gcc2.7.2 compile `void f(char); void f();` without a word, the later `()` wins, and a call is
  // compiled UNPROTOTYPED — any arity, no conversion. Read as `f(char)`, `f(1, 2)` would lift as
  // `f(1)`, and `f(5)` under `f(short, char)` as `f(5, a1)`.
  const unstated = (p: FnProto) => p.params === undefined && p.variadicParams === undefined;
  const merged = (kept: Read, a: Read, b: Read): Read => ({ ...kept, lists: [...a.lists, ...b.lists] });
  const composite = (a: Read, b: Read): Read | null => {
    if (b.lists.some((l) => l.kind === 'unstated') && a.lists.some((l) => l.kind === 'read')) {
      // a `()` AFTER a parameter list: mwcc (2.4.2, 2.4.7, 2.3.3) lets it replace the prototype
      // outright, even where every parameter is a word — `void f(int); void f();` compiles `f(1, 2)`
      // as two arguments, `f(1.5)` in f1, and `f(1)` under `void f(double)` in r3 — so the list is
      // no fact about the call. Read as the list, `f(1, 2)` lifts as `f(1)`. gcc and IDO reject what
      // that call would need, so nothing is lost on them by a conflict.
      return null;
    }
    if (same(a.key, b.key)) {
      return merged(b, a, b);
    }
    // …and where the list follows a `()` that itself followed a list this could not read, the `()`
    // still replaced it: the two keep their return (`same`, above), and no later list joins them
    const all = [...a.lists, ...b.lists];
    if (
      ctx.language !== 'c' ||
      all.some((l, i) => l.kind === 'unstated' && all.slice(0, i).some((m) => m.kind !== 'unstated'))
    ) {
      return null;
    }
    if (unstated(a.key) && same(a.key, returnOnly(b.key)) && composable(a.lists, b.lists)) {
      return merged(b, a, b);
    }
    return unstated(b.key) && same(b.key, returnOnly(a.key)) && composable(b.lists, a.lists) ? merged(a, a, b) : null;
  };
  const returnOnly = ({
    params: _unread,
    wordParams: _words,
    byValueParams: _copies,
    byValueLayouts: _layouts,
    variadicParams: _fixed,
    paramNames: _names,
    ...rest
  }: FnProto): FnProto => rest;
  for (const d of ctx.declarations) {
    const s = d.specifiers;
    if (
      s.typedef ||
      (s.spelling === '' && s.qualifiers.length === 0) ||
      (s.type.kind === 'tag' && (s.type.body !== undefined || s.type.keyword === 'class'))
    ) {
      continue;
    }
    const retyped = parameterAttributes(d).some((a) => MODE.test(a.text));
    for (const x of d.declarators) {
      // A FUNCTION DECLARED THROUGH A FUNCTION TYPEDEF (`typedef void Fn(float); extern Fn g1;`)
      // is declared as surely as one spelled out: its type is the typedef's, one hop, and an
      // attributed typedef names no type here (`typeTable`). Left out, the callee reads as one
      // nothing declares, and a declaration fitted to its call conflicts with the header's.
      const viaTypedef =
        x.derivations.length === 0 && s.qualifiers.length === 0
          ? fnTypedefs.get(nameOf(declaredType(s, [])) ?? '')
          : undefined;
      const [fn, ...returns] = viaTypedef?.derivations ?? x.derivations;
      if (
        fn?.kind !== 'function' ||
        x.name === undefined ||
        !WORD.test(x.name) ||
        !returns.every((r) => r.kind === 'pointer' || r.kind === 'reference')
      ) {
        continue;
      }
      if (retyped || (viaTypedef !== undefined && functionParamAttributes(fn).some((a) => MODE.test(a.text)))) {
        unreadParams.add(x.name);
      }
      const reading = (qualifiers: 'kept' | 'dropped') =>
        readSignature(
          viaTypedef === undefined ? declaredType(s, returns) : { ...viaTypedef, derivations: returns },
          fn,
          ctx,
          table.typedefs,
          (t) => layoutOf(t, 0),
          (t) => passingOf(t, table, written),
          qualifiers,
        );
      const read = reading('kept');
      // what the declaration says of the function's TYPE, which is what two declarations of it are
      // compared by: a parameter's top-level qualifiers are not part of it (C99 6.7.5.3p15), so
      // `void takeW(const struct W w);` and `void takeW(struct W w);` declare one function. Read
      // as a conflict, they would drop the name, and with it every refusal its entry carries
      // (`byValueRefusal`, `variadicRefusal`): the call would take the arity guess they exist to
      // refuse. The entry kept is the later declaration's, spelled as written.
      const typed = reading('dropped');
      // …and the names it gives its parameters, on the entry and never on the `key`: two
      // declarations that name a parameter differently declare one function (C99 6.7.5.3p15)
      const named = names ? withParamNames(read, fn) : read;
      const [proto, key] = unreadParams.has(x.name) ? [returnOnly(read), returnOnly(typed)] : [named, typed];
      const lists = [parameterList(fn, ctx, table.typedefs, (t) => passingOf(t, table, written))];
      const prior = found.get(x.name);
      const had =
        prior && unreadParams.has(x.name)
          ? { ...prior, proto: returnOnly(prior.proto), key: returnOnly(prior.key) }
          : prior;
      found.set(
        x.name,
        had === undefined ? { proto, key, lists } : had === null ? null : composite(had, { proto, key, lists }),
      );
    }
  }
  const out: Prototypes = {};
  for (const [name, read] of found) {
    const p = read?.proto ?? null;
    const valid = p === null ? undefined : admissible(name, p);
    if (valid !== undefined) {
      out[name] = valid;
    }
  }
  return out;
}

/** `p` with the names `fn` gives its parameters (`FnProto.paramNames`), where it has a typed
 *  `params` list of at least one parameter and names every one of them, no two alike; `p` as it is
 *  otherwise. A declaration that leaves one parameter unnamed (`void f(u8, s16 x);`) names none:
 *  a list that pairs a name with only some positions is a list a reader could misalign. */
function withParamNames(p: FnProto, fn: Extract<Derivation, { kind: 'function' }>): FnProto {
  const names = (fn.params ?? []).map((q) => q.declarator.name);
  if (
    !Array.isArray(p.params) ||
    p.params.length === 0 ||
    p.params.length !== names.length ||
    !names.every((n): n is string => n !== undefined && WORD.test(n)) ||
    new Set(names).size !== names.length
  ) {
    return p;
  }
  return { ...p, paramNames: names };
}

/** Whether declarations that state no parameters (`unstated`, each `()` or a list this could not
 *  read) are compatible with ones that state them (`stated`), as two declarations of one C function
 *  must be for their composite to be the stated one (C99 6.7.5.3p15). `()` is compatible with a
 *  list that is not variadic and whose every parameter keeps its type under the default argument
 *  promotions: not `char`, `short`, `float`, `_Bool`, nor a typedef or an enum that may be one — an
 *  enum's type is the compiler's to pick, and it may be narrow (`-fshort-enums`, mwcc's `-enum
 *  min`). A name the context never resolves is read by its spelling as `declaredWidth` reads it
 *  (`s32` is a word, `u8` a byte) and is otherwise taken to promote. An unread list is compatible with a list of as many fixed parameters, variadic alike. */
function composable(unstated: readonly ParameterList[], stated: readonly ParameterList[]): boolean {
  const lists = stated.filter((l) => l.kind === 'read');
  return (
    lists.length > 0 &&
    unstated.every((u) =>
      lists.every((l) =>
        u.kind === 'unstated'
          ? !l.variadic && !l.promotes
          : u.kind === 'unread' && u.fixed === l.fixed && u.variadic === l.variadic,
      ),
    )
  );
}

/** Whether `fn`'s parentheses are C's empty list: `(void)`, or one parameter whose type is `void`
 *  through a typedef (`typedef void V; int k(V);`, C99 6.7.5.3p10). Read as a list of one
 *  parameter spelled `void`, the second would have the call pass a register nothing set up for it
 *  (`k()` as `k(a0)`). */
function isVoidList(
  fn: Extract<Derivation, { kind: 'function' }>,
  tokens: Tokens,
  typedefs: ReadonlyMap<string, DeclaredType>,
): boolean {
  if (fn.list.to === fn.list.from + 1 && tokens.is(fn.list.from, 'void')) {
    return true;
  }
  const only = fn.params?.length === 1 && !fn.variadic ? fn.params[0] : undefined;
  return (
    only !== undefined &&
    spellType(resolve(declaredType(only.specifiers, only.declarator.derivations), typedefs, tokens), tokens) === 'void'
  );
}

/** What `fn`'s parentheses say of its parameters (`ParameterList`). */
function parameterList(
  fn: Extract<Derivation, { kind: 'function' }>,
  { tokens, language }: ParsedContext,
  typedefs: ReadonlyMap<string, DeclaredType>,
  passing: (t: DeclaredType) => Passing,
): ParameterList {
  const { params, list } = fn;
  if (params === undefined) {
    // the top-level commas, and a trailing `...`
    let items = list.to > list.from ? 1 : 0;
    let variadic = false;
    for (let i = list.from; i < list.to; i++) {
      const close = tokens.match(i);
      if (close > i) {
        i = close;
      } else if (tokens.is(i, ',')) {
        items++;
      } else if (tokens.is(i, '...')) {
        variadic = true;
      }
    }
    return { kind: 'unread', fixed: variadic ? items - 1 : items, variadic };
  }
  if (params.length === 0 && !fn.variadic && language === 'c') {
    return { kind: 'unstated' };
  }
  if (isVoidList(fn, tokens, typedefs)) {
    return { kind: 'read', fixed: 0, variadic: false, promotes: false };
  }
  const promotes = params.some((p) => {
    const declared = asParameter(declaredType(p.specifiers, p.declarator.derivations));
    if (passing(declared) === 'by-value') {
      // a struct, union or class, which no promotion converts
      return false;
    }
    const t = resolve(declared, typedefs, tokens);
    if (t.derivations.length > 0) {
      // a pointer, or an array or a function the parameter adjusts to one
      return false;
    }
    if (t.type.kind === 'tag') {
      return t.type.keyword === 'enum';
    }
    const spelled = spellType(withoutTopQualifiers(t), tokens);
    if (spelled === 'double' || spelled === 'long double') {
      return false;
    }
    const width = declaredWidth(spelled);
    return width === undefined || width < 32;
  });
  return { kind: 'read', fixed: params.length, variadic: fn.variadic, promotes };
}

/** The entry as a table `validatePrototypes` accepts, the check every `--proto` table passes, so a
 *  context's prototypes can travel as one: a `returns` it refuses is dropped — a return wider than a
 *  register with a parameter list that cannot be printed — and the entry with it if that is not
 *  enough. */
function admissible(name: string, p: FnProto): FnProto | undefined {
  if (validatePrototypes({ [name]: p }).length === 0) {
    return p;
  }
  const { returns: _dropped, ...rest } = p;
  return validatePrototypes({ [name]: rest }).length === 0 ? rest : undefined;
}

function readSignature(
  ret: DeclaredType,
  fn: Extract<Derivation, { kind: 'function' }>,
  { tokens, language }: ParsedContext,
  typedefs: ReadonlyMap<string, DeclaredType>,
  layoutOf: (t: DeclaredType) => AggregateLayout | undefined,
  passing: (t: DeclaredType) => Passing,
  qualifiers: 'kept' | 'dropped' = 'kept',
): FnProto {
  const proto: FnProto = {};
  const resolved = resolve(ret, typedefs, tokens);
  const r = spellType(resolved, tokens);
  // A struct or union returned by value is kept, spelled as the header spells it: it is the fact
  // that moves every argument one register up on a target that returns it through a hidden pointer.
  // A spelling that names one and reads as no type (`struct Blob64 EWRAM_FN`, a macro this never
  // expands) still returns one, and says nothing else about it.
  //
  // A floating return is kept as its keyword: where the FPU carries it, it is what refuses a call
  // that reads the general return register (frontend/call-plan.ts).
  //
  // A spelling that reads as no type and names no aggregate states nothing, and the parameters are
  // kept: in a vendored context that is an enum typedef, whose arguments sit where they are
  // declared. KNOWN GAP: a typedef this never saw (`Blob64T`, defined behind an
  // `#include` that the lexer skips) may be a struct returned through memory, whose hidden pointer
  // is then read as argument 0; a symbol map that sizes the return closes it
  // (`prototypesFromSymbols`).
  const layout = declaredWidth(r) === undefined ? layoutOf(resolved) : undefined;
  const keyword = resolved.type.kind === 'tag' ? resolved.type.keyword : undefined;
  if (r === 'void') {
    proto.returnsVoid = true;
  } else if (declaredWidth(r) !== undefined || isFloatingSpelling(r)) {
    proto.returns = r;
  } else if (layout !== undefined) {
    proto.returns = r;
    proto.returnLayout = layout;
  } else if (keyword !== undefined && keyword !== 'enum' && resolved.derivations.length === 0) {
    proto.returnLayout = { kind: keyword === 'union' ? 'union' : 'struct' };
  }
  const { params } = fn;
  if (params === undefined) {
    return proto;
  }
  if (params.length === 0 && !fn.variadic) {
    if (language === 'c++') {
      proto.params = [];
    }
    return proto;
  }
  if (isVoidList(fn, tokens, typedefs)) {
    proto.params = [];
    return proto;
  }
  // Each parameter's type, its name taken off: an array or a function nearest the name is a
  // pointer, and the typedef names it is built on resolve as a return's do. A spelling that sizes to
  // nothing and is no floating type is read through those names for what it positively is: a type
  // that still travels in one register — an enum, or an array or function type behind a typedef
  // name, which the parameter adjusts to a pointer (`GXTexFmt`, `Mtx`, `__va_list`) — listed in
  // `FnProto.wordParams`; or a struct, union or class passed BY VALUE, which mwcc passes as the
  // address of a copy in the caller's frame — listed in `FnProto.byValueParams`. A name the context
  // never resolves is in neither, and every reader leaves it unsized.
  //
  // A VARIADIC declaration's are read alike and kept as its fixed parameters (`variadicParams`): its
  // arity is the call's, so they are no `params`, and no layout is read for a struct among them,
  // whose call refuses (`variadicRefusal`).
  const types = params.map((p) => asParameter(declaredType(p.specifiers, p.declarator.derivations)));
  const spelled = types.map((t) => {
    const r = resolve(t, typedefs, tokens);
    return spellType(qualifiers === 'kept' ? r : withoutTopQualifiers(r), tokens);
  });
  if (fn.variadic) {
    proto.variadicParams = spelled;
  } else {
    proto.params = spelled;
  }
  const unsized = (k: number) => declaredWidth(spelled[k]) === undefined && !isFloatingSpelling(spelled[k]);
  const listed = (as: Passing) => types.flatMap((t, k) => (unsized(k) && passing(t) === as ? [k] : []));
  const words = listed('word');
  const copies = listed('by-value');
  if (words.length > 0) {
    proto.wordParams = words;
  }
  if (copies.length > 0) {
    proto.byValueParams = copies;
  }
  if (copies.length > 0 && !fn.variadic) {
    // …and the members of each one the context defines, which size it (`FnProto.byValueLayouts`)
    const layouts = Object.fromEntries(
      copies.flatMap((k) => {
        const l = layoutOf(resolve(types[k], typedefs, tokens));
        return l === undefined ? [] : [[k, l] as const];
      }),
    );
    if (Object.keys(layouts).length > 0) {
      proto.byValueLayouts = layouts;
    }
  }
  return proto;
}

/** `t` less its top-level qualifiers: the derivation nearest the name's (`char *const`), or the
 *  base's where there is none (`const struct W`). A pointer's target keeps its own (`const char *`). */
function withoutTopQualifiers(t: DeclaredType): DeclaredType {
  const [first, ...rest] = t.derivations;
  if (first === undefined) {
    return { ...t, qualifiers: [] };
  }
  return first.kind === 'pointer' ? { ...t, derivations: [{ ...first, qualifiers: [] }, ...rest] } : t;
}

/** How a parameter of type `t` is passed, read through the typedef names it is built on: in ONE
 *  WORD — an enum the target sizes; a pointer; an array or a function, which a parameter adjusts to
 *  a pointer — or BY VALUE, a struct, union or class (a tag, or a name bound to a body). Undefined
 *  where nothing here says: a name this never saw, or an enum the target does not size
 *  (`unsizedEnums`: `packed`, or a value an int cannot hold), which may take two words. */
type Passing = 'word' | 'by-value' | undefined;

function passingOf(t: DeclaredType, table: TypeTable, written: ReadonlyMap<string, DeclaredType>): Passing {
  let cur = t;
  for (let hops = 0; hops < 16; hops++) {
    const [first] = cur.derivations;
    if (first !== undefined) {
      return first.kind === 'array' || first.kind === 'function' || first.kind === 'reference' || isPointer(first)
        ? 'word'
        : undefined;
    }
    if (cur.type.kind === 'tag') {
      const { keyword, tag } = cur.type;
      if (keyword !== 'enum') {
        return 'by-value';
      }
      return tag !== undefined && table.unsizedEnums.has(`enum ${tag}`) ? undefined : 'word';
    }
    const name = nameOf(cur);
    if (name === undefined) {
      return undefined;
    }
    if (table.named.has(name)) {
      return 'by-value';
    }
    if (table.enums.has(name)) {
      return table.unsizedEnums.has(name) ? undefined : 'word';
    }
    const next = table.typedefs.get(name) ?? written.get(name);
    if (next === undefined || nameOf(next) === name) {
      return undefined;
    }
    cur = next;
  }
  return undefined;
}

/** The prototypes a lift of `own` reads when a context is in hand: `stated` — a caller's own
 *  prototypes, which win per name — over the context's declarations less those the symbol map
 *  states better (`contextPrototypesUnder`). `own`'s declaration is left out of the table, as the
 *  map's is (`asIfUndecompiled`): a header's signature for the function being decompiled was written
 *  with no compiler checking it against a definition while the function was still `INCLUDE_ASM`, so
 *  it is not stated, and only what the caller states about it bounds the lift HARD.
 *
 *  IT BOUNDS THE ARGUMENT REGISTERS SOFTLY INSTEAD ({@link ownContextEntry}, pipeline.ts
 *  `liftWithinContextBound`). A hard bound puts the risk on the very functions a user decompiles:
 *  an entry too short turns a real argument into `uninit_<reg>` — wrong C, where every other error
 *  of the bound only keeps a parameter — and sbk2 has 16 `void f(void);` task callbacks whose
 *  bodies read a0. The soft bound drops only the registers past the entry that the finished lift
 *  never reads; one it reads (or one the machine homes to a slot, as IDO -g3 does) stays a
 *  parameter, with an `[own-arity]` note naming the declaration and the register. (On kleod, whose
 *  every header its compiler checked, the entry stated as a hard bound takes the lifts with more
 *  parameters than their header from 52 of 377 to 1 of 373.) Only a typed list the bound can lay
 *  out is handed over; every other shape abstains. A struct the entry returns through memory is
 *  read on the same soft footing (pipeline.ts `returnOwnStruct`): lifted as that struct where the
 *  machine proves the hidden pointer is only its storage, and kept as the pointer function with an
 *  `[own-return]` note where it does not.
 *
 *  The benchmark hands each row the same entry (`withOwnContextMark`, apps/benchmark
 *  context-proto.ts `rowPrototypes`) where its manifest `proto` states none for the row's own
 *  function, as m2c's vendored context already carries it; not every real row restates its own
 *  header entry as `proto`. A user who trusts the entry outright restates it with `--proto`, which
 *  bounds hard.
 *
 *  A stated entry that says nothing of the return (`statesNoReturn`, which counts `returnsVoid:
 *  false` as nothing) keeps the context's return by `contextReturnUnder`'s rule: a struct return
 *  always — it is what says argument 0 may be a hidden pointer, and an entry stating only the arity
 *  would otherwise hand that pointer to the call as its first argument; a register return only
 *  where the stated `params` number as many as the header's parameters. A list is parameters; a
 *  COUNT is argument registers (`FnProto.params`), and it is compared with the header's parameter
 *  count all the same, so under a 64-bit parameter a correct register count keeps no return. That
 *  costs a lift, never a wrong one: a return kept is the header's own, and one dropped declines as
 *  an undeclared callee does. `{ returnsVoid: false }` alone states no count, so it keeps no
 *  register return. */
export function withContextPrototypes(
  stated: Prototypes | undefined,
  context: Prototypes,
  own: string,
  symbols: SymbolMap | undefined,
  target: Pick<TargetDescription, 'doubleArgWords'>,
): Prototypes {
  const { [own]: _own, ...heardCallees } = contextPrototypesUnder(context, symbols, target);
  // a callee's parameter names are read by nothing (`FnProto.paramNames`), so they are not carried
  const callees = Object.fromEntries(
    Object.entries(heardCallees).map(([name, p]): [string, FnProto] => {
      if (p.paramNames === undefined) {
        return [name, p];
      }
      const { paramNames: _names, ...rest } = p;
      return [name, rest];
    }),
  );
  const out: Prototypes = { ...callees, ...stated };
  for (const [name, p] of Object.entries(stated ?? {})) {
    const heard = Object.hasOwn(callees, name) ? callees[name] : undefined;
    if (p && statesNoReturn(p)) {
      // `heard` is the entry as the map left it: its return, where it has one, is either the whole
      // context entry's or one `contextPrototypesUnder` already checked against the map
      out[name] = { ...p, ...contextReturnUnder(heard ?? undefined, p.params, undefined) };
    }
  }
  return out;
}

/** THE CONTEXT'S OWN ENTRY FOR `own`, where it is a TYPED LIST a lift may bound its argument
 *  registers by — the entry `withContextPrototypes` leaves out — and `undefined` everywhere else.
 *
 *  It has two readers, and both are SOFT. The context bound (pipeline.ts `liftWithinContextBound`):
 *  a register past it that the lift goes on to read stays a parameter, so a header entry too short
 *  costs a diagnostic, never `uninit_<reg>`. And the entry's struct return (pipeline.ts
 *  `ownStructReturnThroughMemory`), lifted as that struct only where the machine proves the hidden
 *  pointer is its storage, and kept as the pointer function with an `[own-return]` note where it
 *  does not. An entry whose every parameter the bound can lay out is handed over, and so is one
 *  that returns a struct or union by value whatever its parameters say, since what the return reads
 *  is the return alone — and so is a `()` entry that returns a float (`extern f32 f();`), which binds
 *  no register and states only which home the function returns in (frontend/fpu.ts
 *  `returnHomeRule`): a hidden pointer comes first in every parameter list, `...` or a struct
 *  passed by value included (kleod's `struct Unk_0800BEF0_2 sub_0800BEF0(struct Unk_0800BEF0)`).
 *  The bound reads such an entry through `ownArgumentWordsOn`, which lays out none of those lists
 *  and so bounds nothing. Where the entry returns no struct, every other shape ABSTAINS:
 *   - no entry, or one the context dropped (two declarations that conflict: C++ overloads);
 *   - a variadic declaration (`variadicParams`, no `params`): its arity is each caller's;
 *   - `()` (no `params` at all) returning anything but a float: it states no parameter, and a K&R
 *     definition may take any;
 *   - a struct passed by value, or a spelling nothing here sizes: either may fill any number of
 *     words;
 *   - a mangled C++ symbol (a member or a free function) whose entry carries no
 *     `FnProto.memberThis`, which only an entry found by that symbol carries ({@link
 *     cppOwnPrototypes}, whose key spells the scopes and every parameter type), or whose mark the
 *     symbol contradicts: a constructor or destructor, or `true` on a symbol that cannot name a
 *     member.
 *  A bare count is no context entry (`prototypesFromContext` reads lists), and abstains as well. */
export function ownContextEntry(context: Prototypes, own: string): FnProto | undefined {
  const p = Object.hasOwn(context, own) ? context[own] : undefined;
  if (p === undefined || p === null || typeof p.params === 'number') {
    return undefined;
  }
  const words = implicitArgumentWords(own);
  if (
    (demangledName(own) !== null || words !== 0) &&
    (p.memberThis === undefined || words === undefined || (p.memberThis && words !== 1))
  ) {
    return undefined;
  }
  if (declaresAggregateReturn(p)) {
    return p;
  }
  if (
    p.params === undefined &&
    p.variadicParams === undefined &&
    p.returns !== undefined &&
    isFloatingSpelling(p.returns)
  ) {
    return p;
  }
  if (!Array.isArray(p.params) || p.variadicParams !== undefined) {
    return undefined;
  }
  const params = p.params;
  const laidOut = params.every((_, k) => {
    const cls = paramClassOf(p, params, k);
    return cls === 'word' || cls === 'wide' || cls === 'float';
  });
  return laidOut ? p : undefined;
}

/** A TABLE'S OWN CONTEXT ENTRY, TAKEN OUT OF IT: where `prototypes`' entry for `own` carries the
 *  mark (`FnProto.fromContext`), the table without it, and the entry as the soft bound reads it
 *  ({@link ownContextEntry}, which abstains on any shape it cannot lay out); otherwise the table as
 *  it is. `given` — an entry the caller hands over beside the table — wins over a marked one.
 *
 *  Every entry path asks this before any reader looks at the table, so a marked entry is never
 *  read as a stated one: a stated entry bounds hard, and a context entry a body reads past would
 *  turn a real argument into `uninit_<reg>`. */
export function splitOwnContext(
  prototypes: Prototypes | undefined,
  own: string,
  given?: FnProto,
): { prototypes: Prototypes | undefined; ownContextProto: FnProto | undefined } {
  const p = prototypes !== undefined && Object.hasOwn(prototypes, own) ? prototypes[own] : undefined;
  if (p?.fromContext !== true) {
    return { prototypes, ownContextProto: given };
  }
  const { [own]: _marked, ...rest } = prototypes!;
  const { fromContext: _mark, ...entry } = p;
  return { prototypes: rest, ownContextProto: given ?? ownContextEntry({ [own]: entry }, own) };
}

/** `prototypes` with the context's own entry for `own` carried in it under the mark
 *  ({@link splitOwnContext} reads it back), where the context has one {@link ownContextEntry}
 *  hands over and the table states none: how a benchmark row publishes the entry its lift read, so
 *  that its `--proto` replay lifts as it did. */
export function withOwnContextMark(
  prototypes: Prototypes | undefined,
  own: string,
  context: Prototypes,
): Prototypes | undefined {
  if (prototypes !== undefined && Object.hasOwn(prototypes, own)) {
    return prototypes;
  }
  const entry = ownContextEntry(context, own);
  return entry === undefined ? prototypes : { ...prototypes, [own]: { ...entry, fromContext: true } };
}

/** `prototypes` with the parameter names the context's declaration of `own` gives
 *  (`FnProto.paramNames`) carried on the table's own entry, where the table has one — stated, or
 *  carried under the mark — that names none, and that either states a typed list of as many
 *  parameters, each floating where the declaration's is and nowhere else, or STATES NOTHING OF ITS
 *  PARAMETERS (`{ "returnsVoid": true }`: no list, count, word or by-value key). In the second case the names pair with the lifted parameters by position, so
 *  they are carried only where the declaration itself would hand them over ({@link ownParamNames}
 *  on the context's entry, on `target`: every parameter one word, no variadic list, no struct
 *  returned through memory).
 *  A table without an entry for `own` is returned as it is: the context's own entry reaches the lift
 *  under the mark (`withOwnContextMark`) or beside the table (`ownContextEntry`), and either carries
 *  its names. Names are read for nothing but printing (l3/names.ts), so a stated entry that takes
 *  them still bounds and lifts as it did; this is how a row whose manifest restates its own
 *  function's types, or states only its void return, still prints the header's names. */
export function withOwnParamNames(
  prototypes: Prototypes | undefined,
  own: string,
  context: Prototypes,
  target: TargetDescription,
): Prototypes | undefined {
  const p = prototypes !== undefined && Object.hasOwn(prototypes, own) ? prototypes[own] : undefined;
  const heard = Object.hasOwn(context, own) ? context[own] : undefined;
  const names = heard?.paramNames;
  if (p === undefined || p === null || p.paramNames !== undefined || names === undefined) {
    return prototypes;
  }
  const declared = heard!.params;
  const pairs = Array.isArray(p.params)
    ? p.params.length === names.length &&
      // the same file at every position: the printer checks the lift against the STATED list, so
      // names read off a list that interleaves the integer and float files otherwise would label
      // the wrong registers (stated `(s32, float)` under `float fi(float x, int n)`)
      Array.isArray(declared) &&
      p.params.every((t, k) => isFloatingSpelling(t) === isFloatingSpelling(declared[k]!))
    : statesNoParams(p) &&
      ownParamNames({ [own]: heard! }, own, target) !== undefined &&
      // by position with no list to check the files against: words only
      !(Array.isArray(declared) && declared.some(isFloatingSpelling));
  return pairs ? { ...prototypes, [own]: { ...p, paramNames: names } } : prototypes;
}

/** `prototypes` with `declaredVoid` (`FnProto.declaredVoid`) on the table's own stated entry for
 *  `own`, where the context's declaration of `own` returns void and that entry does not say so
 *  itself; otherwise the table as it is. An entry carried under the mark is the context's own and
 *  states its void already. Read for nothing but the printed names, so the entry lifts as it did. */
export function withOwnDeclaredVoid(
  prototypes: Prototypes | undefined,
  own: string,
  context: Prototypes,
): Prototypes | undefined {
  const p = prototypes !== undefined && Object.hasOwn(prototypes, own) ? prototypes[own] : undefined;
  const heard = Object.hasOwn(context, own) ? context[own] : undefined;
  if (
    p === undefined ||
    p === null ||
    p.fromContext === true ||
    p.declaredVoid === true ||
    declaresVoidReturn(p) ||
    !declaresVoidReturn(heard)
  ) {
    return prototypes;
  }
  return { ...prototypes, [own]: { ...p, declaredVoid: true } };
}

/** Whether `p` says nothing about its parameters: no list or count, and no key that describes one. */
function statesNoParams(p: FnProto): boolean {
  return (
    p.params === undefined &&
    p.wordParams === undefined &&
    p.byValueParams === undefined &&
    p.byValueLayouts === undefined &&
    p.variadicParams === undefined
  );
}

/** The names the function `own` prints its parameters under (l3/names.ts), from the entry that
 *  states them — the table's, stated or marked, else the context's own entry handed beside it — where
 *  that entry's declared parameters pair one to one, in order, with the argument words the lift
 *  numbers its parameters by. Undefined, so every parameter keeps its `aN`, where they may not:
 *   - an entry that names no parameter, or states a count or a variadic list — an entry that
 *     states nothing of its parameters keeps the names `withOwnParamNames` checked against the
 *     declaration's own list before carrying them there;
 *   - a parameter that is not ONE WORD (`paramClassOf`): a 64-bit one takes a register pair, a
 *     floating one travels in the FPU's own registers on IDO, and a struct passed by value fills
 *     any number of words (kleod's `sub_0800BEF0`) — each moves every later parameter off its
 *     position. Except a float where the two files count independently (mwcc), which the lift
 *     places in this declaration's order where the registers agree (`pairedParam`); the printer
 *     checks that it did (l3/names.ts `pairsWithDeclaration`);
 *   - a struct or union returned by value through memory, or where `target`'s rule cannot say
 *     (aggregate.ts `returnsInMemory`), whose hidden pointer takes argument 0 — one it hands back in
 *     registers takes no argument word (agbcc's one-word struct in r0), as
 *     the lift's own bound reads it (`ownArgumentWordsOn`);
 *   - a C++ member function or a mangled free function, whose receiver is no declared parameter.
 *  The lifted parameter count is checked against the list where the names are printed, and a
 *  function lifted with any other count keeps every `aN` (kleod's `sub_0803F68C`, declared with
 *  three and lifted with four). */
export function ownParamNames(
  prototypes: Prototypes | undefined,
  own: string,
  target: TargetDescription,
  ownContextProto?: FnProto,
): readonly string[] | undefined {
  const stated = prototypes !== undefined && Object.hasOwn(prototypes, own) ? prototypes[own] : undefined;
  // the entry that names them: a table entry the symbol map supplied names none, and may stand
  // beside the context's own entry; each entry's names pair with its own list, checked below
  const p = [stated, ownContextProto].find((e) => e?.paramNames !== undefined);
  const names = p?.paramNames;
  if (p === undefined || p === null || names === undefined || !pairsByPosition(p, own, target)) {
    return undefined;
  }
  if (!Array.isArray(p.params)) {
    // an entry that states nothing of its parameters carries names only where the declaration's
    // own list passed this check when they were put there (`withOwnParamNames`)
    return statesNoParams(p) ? names : undefined;
  }
  const params = p.params;
  if (params.length !== names.length) {
    return undefined;
  }
  return params.every((_, k) => pairedParam(p, params, k, target)) ? names : undefined;
}

/** The TYPES the function `own`'s declaration gives its parameters (`SFn.paramTypes`), from the
 *  entry {@link ownParamNames} reads, else the first of the stated and the context's own entry
 *  that states a typed list, under the same refusals. The printer reads them to pair the names
 *  file by file and to spell an integer parameter as declared (l3/names.ts). */
export function ownParamTypes(
  prototypes: Prototypes | undefined,
  own: string,
  target: TargetDescription,
  ownContextProto?: FnProto,
): readonly string[] | undefined {
  const stated = prototypes !== undefined && Object.hasOwn(prototypes, own) ? prototypes[own] : undefined;
  const entries = [stated, ownContextProto];
  const p = entries.find((e) => e?.paramNames !== undefined) ?? entries.find((e) => Array.isArray(e?.params));
  const params = p?.params;
  if (p === undefined || p === null || !Array.isArray(params) || !pairsByPosition(p, own, target)) {
    return undefined;
  }
  return params.every((_, k) => pairedParam(p, params, k, target)) ? params : undefined;
}

/** The RETURN TYPE the function `own`'s declaration spells (`SFn.ownReturnType`): the stated
 *  entry's, else the context's own, as `ownDeclarationOf` (frontend/frontend.ts) picks the entry.
 *  The C printer reads it to spell an integer return as declared (l3/names.ts
 *  `declaredReturnSpelling`). */
export function ownReturnType(
  prototypes: Prototypes | undefined,
  own: string,
  ownContextProto?: FnProto,
): string | undefined {
  const stated = prototypes !== undefined && Object.hasOwn(prototypes, own) ? prototypes[own] : undefined;
  return [stated, ownContextProto].find((e) => e?.returns !== undefined)?.returns;
}

/** Whether the declared parameters of `p` can pair by position with the lifted ones at all: no
 *  variadic list, no hidden struct pointer ahead of them, no receiver they do not list. */
function pairsByPosition(p: FnProto, own: string, target: TargetDescription): boolean {
  return (
    p.variadicParams === undefined &&
    !(declaresAggregateReturn(p) && !returnsAggregateInRegisters(p, target)) &&
    demangledName(own) === null &&
    implicitArgumentWords(own) === 0
  );
}

/** Whether declared parameter `k` keeps its position among the lifted ones: one argument word, or
 *  a float where the two files count independently, whose order the lift takes from this same
 *  declaration (frontend/fpu.ts `fpuArgSlots`) — and which the printer checks it did, file by file
 *  (l3/names.ts `pairsWithDeclaration`). */
function pairedParam(p: FnProto, params: readonly string[], k: number, target: TargetDescription): boolean {
  const cls = paramClassOf(p, params, k);
  return cls === 'word' || (cls === 'float' && target.fpu?.slots === 'separate');
}

/** The caller's stated entry for `own`, with the struct or union its stated `returns` names laid out
 *  by the context — `struct S`, or a typedef of one, `T8` over `typedef struct {u32 a, b;} T8;` —
 *  read as the context reads a declaration's return (`readSignature`, through a declaration of that
 *  return the context is handed for the purpose). A `--proto` table spells a type and lays nothing
 *  out, and `withContextPrototypes` leaves the context's own entry for `own` out, so without this
 *  the lifted function's own struct return is a spelling: `struct S1` sized by nothing, where the
 *  rule that decides whether it comes back through a hidden pointer reads a size
 *  (`returnsInMemory`), and `T8`, which reads as no aggregate at all and lifts as the pointer
 *  function its hidden pointer makes it (pipeline.ts `ownStructReturnThroughMemory`).
 *  A return already laid out, a scalar, a pointer or a floating type is left as stated, and so is
 *  a name the context does not lay out. */
export function withOwnReturnLayout(
  stated: Prototypes | undefined,
  own: string,
  src: string,
  language: Language,
): Prototypes | undefined {
  const p = stated !== undefined && Object.hasOwn(stated, own) ? stated[own] : undefined;
  const r = p?.returns?.trim();
  if (
    p === undefined ||
    p === null ||
    r === undefined ||
    p.returnLayout !== undefined ||
    r === 'void' ||
    r.includes('*') ||
    declaredWidth(r) !== undefined ||
    isFloatingSpelling(r)
  ) {
    return stated;
  }
  const probe = '__asmlift_own_return';
  const layout = prototypesFromContext(`${src}\n${r} ${probe}(void);\n`, language)[probe]?.returnLayout;
  return layout === undefined ? stated : { ...stated, [own]: { ...p, returnLayout: layout } };
}

const same = (a: FnProto | null, b: FnProto): boolean => a !== null && JSON.stringify(a) === JSON.stringify(b);

/** A context's prototypes, less the entries the symbol map states better. `prototypesFromSymbols`
 *  lets any entry it is handed shadow the map's signature for that name, so what reaches it decides
 *  which source wins, per name: a context entry that sizes every parameter wins — it is the
 *  declaration the candidate is compiled against, and its spellings are the ones a C++ call's casts
 *  need; it is taken whole, its return included, and the map is not consulted for it. An entry that
 *  cannot size one yields to a map signature that can be spelled, which sizes by byte count what a
 *  declaration names (a by-value struct of a register's width); and where the map spells nothing
 *  either, the context entry stays.
 *
 *  AN ENTRY THAT YIELDS ITS PARAMETERS KEEPS THE RETURN IT STATES where `contextReturnUnder` says
 *  it may, because the map's signature carries no `returns`. DWARF does say that a pointer, or a
 *  signed or unsigned base type, comes back in a register; `symbolPrototype` chooses not to spell it
 *  (`FnProto.returns`: a header states it and nothing derives it), because a spelled return also
 *  types the call's result and prints in the candidate's declarations, and the map's `void *` is not
 *  the header's `u8 *` — C++ does not convert it implicitly. So a map-only lift (no context) still
 *  declines this shape, and a context entry dropped whole leaves every non-void call to that name
 *  undeclared — and a frame address handed to an undeclared callee may be its hidden struct-return
 *  pointer (`returnsWithoutHiddenPointer`). pokeemerald's `u8 *ConvertIntToDecimalStringN(u8 *,
 *  s32, enum StringConvertMode, u8)` is the case: its enum parameter has no width its SPELLING
 *  states, so the entry yields its parameters and keeps its `u8 *`.
 *
 *  THE QUESTION HERE IS ASKED OF THE SPELLINGS, the context's own reading of the names behind them
 *  (`wordParams`, `byValueParams`) set aside: which source states the declaration better is not
 *  which one a lowering can place. The map sizes an enum or an array typedef by its byte count and
 *  spells it, which the context's reading of the name only classifies; so an entry that sizes such
 *  a parameter through that reading still yields to a map that spells it. Whichever entry wins is the one every reader of it takes. */
function contextPrototypesUnder(
  context: Prototypes,
  symbols: SymbolMap | undefined,
  target: Pick<TargetDescription, 'doubleArgWords'>,
): Prototypes {
  if (symbols === undefined) {
    return context;
  }
  const mapped = new Map<string, { signed: FnProto; returned: SymbolTypeFacts | null }>();
  for (const infos of symbols.values()) {
    for (const info of infos) {
      const signed = symbolPrototype(info);
      if (signed?.params !== undefined && info.signature !== undefined && !mapped.has(info.name)) {
        mapped.set(info.name, { signed, returned: info.signature.returns });
      }
    }
  }
  return Object.fromEntries(
    Object.entries(context).flatMap(([name, p]): [string, FnProto][] => {
      const map = mapped.get(name);
      if (declaredCallArgs({ params: p.params }, target) !== undefined || map === undefined) {
        return [[name, p]];
      }
      const kept = contextReturnUnder(p, map.signed.params, map.returned);
      return kept === undefined ? [] : [[name, { ...map.signed, ...kept }]];
    }),
  );
}

/** The return a context entry `p` keeps under parameters another source states (`under`: the
 *  map's signature, or a stated entry that says nothing of the return) — or `undefined` when it
 *  keeps none. `returned` is the map's DWARF return where the map's signature is the other source,
 *  `null` for a map that says `void`, and `undefined` where the map is not consulted.
 *
 *  A `void` return is not kept: whether the callee returns is the map's to state.
 *
 *  A STRUCT RETURN is kept as stated: DWARF names no struct, so the map states one only by its size
 *  (`symbolPrototype`), and never its members; and keeping it is the safe direction, since it only
 *  says argument 0 may be a hidden pointer.
 *
 *  A REGISTER RETURN says argument 0 is NOT one, so it is the direction that lifts, and it is kept
 *  only where it is the same fact as the parameters it sits under:
 *  - the context states every parameter, and as many as `under` does — a count `under` is read as
 *    a number of parameters here, though it states registers (`withContextPrototypes`). A variadic
 *    declaration, and a K&R one, state none (`readSignature`), and the map's DWARF parameters
 *    leave the `...` out — so `int pr(char *, const char *, ...)` under a two-parameter map
 *    signature would lower `pr(buf, s, a, b)` as `pr(buf, s)`. Dropped whole, the call declines;
 *  - the return has a width (`declaredWidth`). `float` and `double` have none here, cannot say
 *    anything about a hidden pointer the map's word does not, and on a target with an FPU make
 *    call-plan refuse every call to the name (`$f0`, `f1`), whose result is used or not;
 *  - the map, where it is consulted, does not contradict it: a return the map calls `void`, or a
 *    width its byte size disagrees with (`int` declared, `u8` defined). This is a rule of the merged entry only — its parameters are the map's and its
 *    return the header's, and the two are one fact a table must not hold half of. A context entry
 *    taken whole (it sizes every parameter) never meets the map, and keeps its return unchecked.
 *  Each refusal leaves the call undeclared (`FnProto.returns`). */
function contextReturnUnder(
  p: FnProto | undefined,
  under: FnProto['params'],
  returned: SymbolTypeFacts | null | undefined,
): Pick<FnProto, 'returns' | 'returnLayout'> | undefined {
  if (p === undefined || returned === null || statesNoReturn(p) || declaresVoidReturn(p)) {
    return undefined;
  }
  const kept = {
    ...(p.returns !== undefined ? { returns: p.returns } : {}),
    ...(p.returnLayout !== undefined ? { returnLayout: p.returnLayout } : {}),
  };
  if (declaresAggregateReturn(p)) {
    return kept;
  }
  const arity = typeof under === 'number' ? under : under?.length;
  if (!Array.isArray(p.params) || p.params.length !== arity) {
    return undefined;
  }
  const width = p.returns === undefined ? undefined : declaredWidth(p.returns);
  if (width === undefined) {
    return undefined;
  }
  return returned !== undefined && returned.size !== null && returned.size * 8 !== width ? undefined : kept;
}

/** A context's prototypes with its C++ functions under the symbols CodeWarrior gives them
 *  ({@link cppOwnPrototypes}) beside them: the table a lift's OWN entry is looked up in
 *  ({@link ownContextEntry}, `withOwnContextMark`), and never a callee's. An entry the context keys
 *  by the same name as its plain declaration wins, and carries no `memberThis`, so the own lookup
 *  abstains on the name: two declarations for one symbol say nothing about which one it is. */
export function withCppOwnPrototypes(context: Prototypes, src: string, language: Language): Prototypes {
  return language === 'c++' ? { ...cppOwnPrototypes(src, language), ...context } : context;
}

/** A type a C++ context declares in one of its scopes, keyed by its qualified name
 *  (`zen::particleGenerator`, `Mtx`): a class, struct, union or enum by its full scope path, or a
 *  typedef by the type it stands for and the scopes its own names are looked up in. `null` where two
 *  declarations of the name disagree. */
type ScopedType =
  | { readonly kind: 'class'; readonly scopes: readonly string[] }
  | { readonly kind: 'typedef'; readonly type: DeclaredType; readonly scope: readonly string[] }
  /** a class template, by the type names its body declares (`members`, null where they cannot all be
   *  read: a member this cannot read, a member template or `using`, a specialization), the bases its
   *  clause names, and the scopes it is declared in, where those are looked up */
  | {
      readonly kind: 'template';
      readonly members: readonly string[] | null;
      readonly bases: readonly string[];
      readonly scope: readonly string[];
    };

/** THE C++ FUNCTIONS A CONTEXT DECLARES, KEYED BY THE SYMBOL CODEWARRIOR GIVES EACH (`mangle.ts`
 *  `mangleCw`): a member function by its class's scopes, a free function by its namespaces, every
 *  parameter by its type with each typedef resolved — `RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf`
 *  for `namespace zen { class particleGenerator { void RotAxisX(Mtx&, f32&, f32&); }; }` over
 *  `typedef f32 Mtx[3][4]`. Each entry is the declaration as `prototypesFromContext` reads a C one,
 *  with `FnProto.memberThis` saying whether it takes `this`: `true` for a non-static member, `false`
 *  for a static one and a free function. Empty for a C context.
 *
 *  IT IS READ FOR ONE FUNCTION ONLY, the one being lifted (`ownContextEntry`), and never as a
 *  callee's table: a call to a member passes `this` ahead of the declared list, which no call
 *  lowering here reads.
 *
 *  THE KEY IS THE PROOF. CodeWarrior's symbol spells the function's scopes, its name, a member's own
 *  qualifiers and every parameter's type, so a declaration whose symbol is the one being lifted
 *  declares THAT function, and an overload (`Matrix4f::multiply(Matrix4f&)` beside
 *  `Quat::multiply(Quat&)` and `forceFinish()` beside `forceFinish(CallBack1*, CallBack2*)`) never
 *  stands for another. A name is looked up as C++ looks it up — among the declarations ahead of the
 *  function, the innermost enclosing scope that declares it, a class's bases before the scopes
 *  around it, out to the top level, a qualified one (`zen::Foo`) from the innermost scope that holds
 *  its first part ({@link lookupType}), and an elaborated `struct X` no declaration ahead names as the
 *  class it declares in the nearest namespace — and a type this cannot spell (a template, a function
 *  or member pointer, a name no scope declares, a name a base this cannot read may declare) leaves
 *  the function out: no key is better than a guessed one. A member must be declared in its class, so
 *  a misread that still produced another member's symbol would meet that member's own declaration
 *  under the same key, and two declarations of one key that read differently drop it. A free
 *  function has no such backstop, as its definition may be its only declaration: one in a namespace
 *  where the walk skips a name (`namespacesSkippingNames`) looks no name up.
 *
 *  THE ENTRY IS READ AT THE TOP LEVEL, as a C declaration is (`readSignature`), so its widths and
 *  layouts are the top level's types. A parameter or return named by a type a nested scope declares
 *  differently from the top level leaves the function out: read at the top level, the entry would
 *  state a type its own key disproves (`typedef int Real;` beside `zen::Real` a float gives
 *  `g(Real *)` a key of `float *` and a top-level reading of `int *`). Behind a pointer, a reference
 *  or a parameter's array, a name the top level does not read at all stays: it takes one word
 *  either way, and the entry names it as written. Not read: a return laid out in a nested scope, and
 *  a constructor, a destructor or an operator, which `ownContextEntry` never reads either. */
export function cppOwnPrototypes(src: string, language: Language): Prototypes {
  if (language !== 'c++') {
    return {};
  }
  const ctx = parseDeclarations(src, language);
  // a template's declarations are never keyed: its symbol spells its arguments
  const all = scopedDeclarations(ctx);
  const scoped = all.filter((x) => x.template !== true);
  const types = new Map<string, ScopedType | null>();
  // where each type and scope is first declared, by its declaration's place in `all`, which is the
  // context's order: a name is visible from there on
  const at = new Map(all.map((x, i) => [x, i]));
  const typesAt = new Map<string, number>();
  const scopes = new Map<string, number>([['', -1]]);
  const bases = new Map<string, readonly string[]>();
  const declare = (key: string, t: ScopedType, i: number) => {
    const had = types.get(key);
    types.set(key, had === undefined || JSON.stringify(had) === JSON.stringify(t) ? t : null);
    typesAt.set(key, Math.min(typesAt.get(key) ?? i, i));
  };
  // a class where its body is, or a declaration names it alone (`class particleGenerator;`): a tag
  // a declaration only uses (`struct Foo *p;`) may name one an outer scope declares, and a friend
  // (`friend class PSUPtrLink;`) names one the class does not (`append__10PSUPtrListFP10PSUPtrLink`)
  for (const x of scoped) {
    const { scope, declaration: d } = x;
    const path = scope.map((s) => s.name);
    path.forEach((_, i) => {
      const key = path.slice(0, i + 1).join('::');
      scopes.set(key, Math.min(scopes.get(key) ?? at.get(x)!, at.get(x)!));
    });
    const t = d.specifiers.type;
    if (
      t.kind === 'tag' &&
      t.tag !== undefined &&
      WORD.test(t.tag) &&
      (t.body !== undefined ||
        (d.declarators.length === 0 && !d.specifiers.typedef && !d.specifiers.storage.includes('friend')))
    ) {
      declare([...path, t.tag].join('::'), { kind: 'class', scopes: [...path, t.tag] }, at.get(x)!);
    }
    if (t.kind === 'tag' && t.keyword !== 'enum' && t.body !== undefined && t.tag !== undefined) {
      const key = [...path, t.tag].join('::');
      // a class whose body is read twice with two base clauses has no bases this can name
      const had = bases.get(key);
      const own = t.bases ?? [];
      bases.set(key, had === undefined || JSON.stringify(had) === JSON.stringify(own) ? own : ['<']);
    }
  }
  // a class template, by the type names its body declares: a class's base may be one
  // (`class KEffect : public zen::CallBack1<zen::particleGenerator *>`), and C++ looks in it first
  for (const x of all.filter((y) => y.template === true)) {
    const { scope, declaration: d } = x;
    const t = d.specifiers.type;
    if (t.kind === 'tag' && t.keyword !== 'enum' && t.tag !== undefined && t.body !== undefined) {
      const name = t.tag.split('<')[0];
      const path = scope.map((s) => s.name);
      const members = t.tag.includes('<') ? null : templateTypeNames(ctx, t.body);
      declare([...path, name].join('::'), { kind: 'template', members, bases: t.bases ?? [], scope: path }, at.get(x)!);
    }
  }
  for (const y of scoped) {
    const { scope, declaration: d } = y;
    const path = scope.map((s) => s.name);
    const t = d.specifiers.type;
    for (const x of d.specifiers.typedef ? d.declarators : []) {
      if (x.name === undefined || !WORD.test(x.name)) {
        continue;
      }
      const type = declaredType(d.specifiers, x.derivations);
      const bare = x.derivations.length === 0 && d.specifiers.qualifiers.length === 0;
      // `typedef struct { … } Anon;` names the struct by the typedef's name, as the symbol does
      const anonymous = t.kind === 'tag' && t.tag === undefined && bare;
      // `typedef S S;` and `typedef struct S { … } S;` restate a name
      const restates = bare && (t.kind === 'tag' ? t.tag : t.words.length === 1 ? t.words[0] : undefined) === x.name;
      if (!restates) {
        declare(
          [...path, x.name].join('::'),
          anonymous ? { kind: 'class', scopes: [...path, x.name] } : { kind: 'typedef', type, scope: path },
          at.get(y)!,
        );
      }
    }
  }
  const unread = new Set<string>();
  const names: CppNames = {
    types,
    typesAt,
    scopes,
    bases,
    tokens: ctx.tokens,
    before: Infinity,
    blind: false,
    unread,
  };
  // an elaborated `struct X` no declaration ahead of it names declares X where it is, in the nearest
  // namespace around it, for every later lookup: a typedef's (`typedef struct Bank_ Bank_;` ahead of
  // `struct Bank_ { … }`), a parameter's at any depth and a member's (`namespace q { struct A { void
  // m(struct Z *); }; } struct Z { … }; namespace q { void g(Z *); }` is `g__1qFPQ21q1Z`, measured on
  // mwcc 2.3.3, not the `g__1qFP1Z` of `q::g(::Z *)`). Each is declared in the context's order, so a
  // lookup here sees only those ahead of it. One whose lookup cannot say (a base this cannot read)
  // may declare X there or not, so X is unknown there. A friend's declares it too (`friend void
  // h(struct Z *);` and `friend class Z;` in `q::A` are `q::Z`, measured on mwcc 2.3.3, and bind a
  // `Z` already visible as any other does). `walked` counts the elaborated names this reads, by
  // name, for the scan below.
  const walked = new Map<string, number>();
  for (const y of all) {
    const { scope, declaration: d } = y;
    // a template's elaborated name may be its own parameter (`template <class Z> void k(class Z *)`
    // declares no `Z`): it is left unread, so the scan below finds it
    if (y.template === true) {
      continue;
    }
    const friend = d.specifiers.storage.includes('friend');
    const path = scope.map((s) => s.name);
    const home = path.slice(
      0,
      scope.reduce((n, x, i) => (x.kind === 'namespace' ? i + 1 : n), 0),
    );
    const i = at.get(y)!;
    const elaborate = (t: TypeSpecifier) => {
      if (
        t.kind !== 'tag' ||
        t.keyword === 'enum' ||
        t.body !== undefined ||
        t.tag === undefined ||
        !WORD.test(t.tag)
      ) {
        return;
      }
      const found = lookupKey(t.tag, path, { ...names, before: i });
      const key = [...home, t.tag].join('::');
      walked.set(t.tag, (walked.get(t.tag) ?? 0) + 1);
      if (found === null) {
        declare(key, { kind: 'class', scopes: [...home, t.tag] }, i);
      } else if (found === undefined) {
        types.set(key, null);
        typesAt.set(key, Math.min(typesAt.get(key) ?? i, i));
      }
    };
    const inParams = (ds: readonly Derivation[]) => {
      for (const x of ds) {
        for (const p of x.kind === 'function' ? (x.params ?? []) : []) {
          elaborate(p.specifiers.type);
          inParams(p.declarator.derivations);
        }
      }
    };
    // a qualified declarator (`void A::m(struct Z *p)`, `void s::f(struct Z *)`) looks its
    // parameters' names up in the scope it names, which this does not: they are left unread, so the
    // scan below finds them. Its specifier is looked up where it stands (`struct Z *A::f()`).
    if (d.declarators.some((x) => x.name?.includes('::') === true)) {
      elaborate(d.specifiers.type);
      continue;
    }
    // `struct X;` alone declares X in its own scope, as the class pass above reads it; a friend's
    // declares it in the namespace
    const alone = friend && d.declarators.length === 0;
    if (d.declarators.length > 0 || alone) {
      elaborate(d.specifiers.type);
    }
    for (const x of d.declarators) {
      inParams(x.derivations);
    }
  }
  // an elaborated name this walk does not read (a class template's member, an anonymous struct's
  // or union's member, a conversion operator, a statement it cannot read) may declare its class in
  // its namespace as well, and where it stands in the context's order, and so which X every later
  // `X` binds, is not known (`namespace q { typedef struct { struct Z *p; } T; } struct Z { … };
  // namespace q { void g(Z *); }` is `g__1qFPQ21q1Z` on mwcc 2.3.3): each name the tokens write as
  // `struct X` more often than the walk read is looked up nowhere
  for (const [name, n] of elaboratedNames(ctx.tokens, all)) {
    if (n > (walked.get(name) ?? 0)) {
      unread.add(name);
    }
  }
  const skipped = namespacesSkippingNames(ctx.tokens);
  const table = typeTable(ctx);
  const written = typedefTypes(ctx);
  const layoutOf = layoutReader(ctx, table);
  const found = new Map<string, FnProto | null>();
  for (const y of scoped) {
    const { scope, linkage, declaration: d } = y;
    const s = d.specifiers;
    const path = scope.map((x) => x.name);
    const inClass = scope.at(-1)?.kind === 'class';
    // each name is looked up among the declarations ahead of this one: one an inner scope makes
    // after it does not hide the outer one C++ binds (`namespace zen { typedef int T; namespace in {
    // float f(T *); typedef float T; } }` is `f__Q23zen2inFPi`, measured on mwcc 2.3.3). A free
    // function in a namespace where a name is skipped (`namespacesSkippingNames`) looks up none.
    const view: CppNames = {
      ...names,
      before: at.get(y)!,
      home: path.slice(
        0,
        scope.reduce((n, x, i) => (x.kind === 'namespace' ? i + 1 : n), 0),
      ),
      blind: !inClass && skipped.some((p) => p.every((n, i) => path[i] === n)),
    };
    const spell = (t: DeclaredType, from: readonly string[], parameter = false) =>
      cwTypeOf(t, from, view, 0, parameter);
    if (
      s.typedef ||
      s.storage.includes('friend') ||
      (linkage === 'c' && !inClass) ||
      (s.type.kind === 'tag' && s.type.body !== undefined)
    ) {
      continue;
    }
    for (const x of d.declarators) {
      const [fn, ...returns] = x.derivations;
      if (
        fn?.kind !== 'function' ||
        fn.params === undefined ||
        fn.variadic ||
        x.name === undefined ||
        !WORD.test(x.name) ||
        x.name === path.at(-1) ||
        (s.spelling === '' && s.qualifiers.length === 0)
      ) {
        continue;
      }
      const ret = declaredType(s, returns);
      const isVoid = isVoidList(fn, ctx.tokens, table.typedefs);
      const params = isVoid ? [] : fn.params.map((q) => declaredType(q.specifiers, q.declarator.derivations));
      // a parameter's outer array is a pointer too
      const indirect = (t: DeclaredType) =>
        t.derivations[0]?.kind === 'pointer' ||
        t.derivations[0]?.kind === 'reference' ||
        t.derivations[0]?.kind === 'array';
      // a type whose reading here and at the top level differ: read at the top level
      // (`readSignature`) it would be another type. Behind a pointer, a reference or an array, a
      // name the top level does not read at all stays, an opaque word either way
      const sameAtTop = (t: DeclaredType) => {
        const top = spell(t, []);
        return (
          (indirect(t) && top === undefined) ||
          JSON.stringify(spell(t, path) ?? null) === JSON.stringify(top ?? 'unread')
        );
      };
      const cw = params.map((t) => parameterCw(spell(t, path, true)));
      const symbol =
        cw.some((t) => t === undefined) || !params.every(sameAtTop) || !sameAtTop(ret)
          ? undefined
          : mangleCw({
              name: x.name,
              scopes: path,
              const: fn.qualifiers?.includes('const') === true,
              volatile: fn.qualifiers?.includes('volatile') === true,
              params: cw as CwType[],
            });
      if (symbol === undefined) {
        continue;
      }
      const read = readSignature(
        ret,
        fn,
        ctx,
        table.typedefs,
        (t) => layoutOf(t, 0),
        (t) => passingOf(t, table, written),
      );
      const checked = admissible(symbol, read);
      const entry = checked && { ...checked, memberThis: inClass && !s.storage.includes('static') };
      const prior = found.get(symbol);
      found.set(
        symbol,
        entry === undefined || prior === null || (prior !== undefined && !same(prior, entry)) ? null : entry,
      );
    }
  }
  return Object.fromEntries([...found].filter((e): e is [string, FnProto] => e[1] !== null));
}

/** Each elaborated `struct X`, `class X` or `union X` the tokens write outside any function body
 *  `all` reads, counted by its name, a template's type parameter (`template <class T>`) not one: a tag that a body (`{`), a base clause (`:`), template
 *  arguments (`<`) or a qualification (`::`) follows is not one, nor a `struct X;` that is a whole
 *  statement or a template's (`template <class T> class X;`); one `;` ends after any other word is (`friend class Z;`, and `typedef struct Z;` or
 *  `typedef const struct Z;`, which declare Z where they stand on mwcc 2.3.3).
 *  An attribute after the tag's keyword (`struct __declspec(dllexport) X`) is passed over. A count
 *  above what the walk read of the name is a name it did not see. */
function elaboratedNames(tokens: Tokens, all: readonly ScopedDeclaration[]): Map<string, number> {
  const inBody = new Uint8Array(tokens.count + 1);
  for (const { declaration: d } of all) {
    if (d.body !== undefined) {
      inBody.fill(1, d.body.from, d.body.to);
    }
  }
  const counts = new Map<string, number>();
  for (let k = 0; k < tokens.count; k++) {
    const t = tokens.text(k);
    if (
      inBody[k] === 1 ||
      !(t === 'struct' || t === 'class' || t === 'union') ||
      tokens.is(k - 1, 'enum') ||
      templateParameter(tokens, k)
    ) {
      continue;
    }
    let x = k + 1;
    while (['__declspec', '__attribute__', '__attribute'].includes(tokens.text(x)) && tokens.is(x + 1, '(')) {
      const close = tokens.match(x + 1);
      if (close < 0) {
        break;
      }
      x = close + 1;
    }
    if (
      tokens.is(k - 1, '::') ||
      tokens.kind(x) !== 'identifier' ||
      !WORD.test(tokens.text(x)) ||
      ['{', ':', '::', '<'].includes(tokens.text(x + 1)) ||
      (tokens.is(x + 1, ';') && (k === 0 || [';', '{', '}', ':', '>'].includes(tokens.text(k - 1))))
    ) {
      continue;
    }
    counts.set(tokens.text(x), (counts.get(tokens.text(x)) ?? 0) + 1);
  }
  return counts;
}

/** Whether the `class` at `k` declares a template's type parameter (`template <class T, class U>`):
 *  it follows the list's `<` or a `,` in it, read back to an open `<` that `template` precedes with
 *  every `(` and `<` between closed. Any other reading (a `<` this cannot pair, a `(`) says no, so
 *  the name is counted. */
function templateParameter(tokens: Tokens, k: number): boolean {
  if (!tokens.is(k, 'class') || !(tokens.is(k - 1, '<') || tokens.is(k - 1, ','))) {
    return false;
  }
  let parens = 0;
  let angles = 0;
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens.text(j);
    if (t === ')') {
      parens++;
    } else if (t === '(') {
      if (parens === 0) {
        return false;
      }
      parens--;
    } else if (t === '>' && parens === 0) {
      angles++;
    } else if (t === '<' && parens === 0) {
      if (angles === 0) {
        return tokens.is(j - 1, 'template');
      }
      angles--;
    } else if (t === ';' || t === '{' || t === '}' || t === '>>') {
      return false;
    }
  }
  return false;
}

/** THE NAMESPACES WHERE A NAME IS DECLARED THAT THE WALK DOES NOT SEE (`scopedDeclarations`), each
 *  by its path: a `using` declaration or directive, an unnamed namespace (whose names the namespace
 *  around it sees) and a namespace alias. A name looked up in one of them, or in a namespace inside
 *  one, may be that name. A member's misread meets the real member's own declaration in its class,
 *  under the same key ({@link cppOwnPrototypes}); a free function has no such backstop, so one
 *  declared in such a namespace is not keyed. `namespace other { using zen::Foo; float f(Foo *); }`
 *  is `f__5otherFPQ23zen3Foo` on mwcc 2.3.3, and read without the `using` it would be keyed
 *  `f__5otherFP3Foo`, the symbol of `other::f(::Foo *)`. A `using` in a class names a base's
 *  member, which the lookup reads through the base. Read off the tokens, as `templateTypeNames`
 *  reads a template's body: every brace is opened by a namespace, a linkage block or anything else,
 *  and only one at namespace scope counts. */
function namespacesSkippingNames(tokens: Tokens): string[][] {
  // each open brace: a namespace by its name, a linkage block (no scope), or anything else (null)
  const open: Array<string | undefined | null> = [];
  const paths: string[][] = [];
  const atNamespaceScope = () => open.every((o) => o !== null);
  const path = () => open.filter((o): o is string => o !== undefined);
  for (let k = 0; k < tokens.count; k++) {
    const t = tokens.text(k);
    if (t === '{') {
      const named = tokens.is(k - 2, 'namespace') && tokens.kind(k - 1) === 'identifier';
      const linkage = tokens.is(k - 2, 'extern') && tokens.kind(k - 1) === 'string';
      open.push(named ? tokens.text(k - 1) : tokens.is(k - 1, 'namespace') ? '' : linkage ? undefined : null);
    } else if (t === '}') {
      open.pop();
    } else if (
      atNamespaceScope() &&
      (tokens.is(k, 'using') ||
        (tokens.is(k, 'namespace') && (tokens.kind(k + 1) !== 'identifier' || tokens.text(k + 2) !== '{')))
    ) {
      paths.push(path());
    }
  }
  return paths;
}

/** A parameter's type as its symbol spells it: its top-level qualifiers dropped, and an array
 *  adjusted to a pointer to its element. */
function parameterCw(t: CwType | undefined): CwType | undefined {
  const top = t?.kind === 'qualified' ? t.of : t;
  return top?.kind === 'array' ? { kind: 'pointer', to: top.of } : top;
}

/** The builtin a run of C type words spells, by the name `mangle.ts` codes it under. */
function builtinOf(words: readonly string[]): string | undefined {
  const count = (w: string) => words.filter((x) => x === w).length;
  const sign = count('unsigned') > 0 ? 'unsigned ' : '';
  const signed = count('signed') > 0;
  const longs = count('long');
  const known = new Set([
    'unsigned',
    'signed',
    'char',
    'short',
    'int',
    'long',
    'float',
    'double',
    'void',
    'bool',
    'wchar_t',
  ]);
  if (words.length === 0 || !words.every((w) => known.has(w)) || (sign !== '' && signed)) {
    return undefined;
  }
  const lone = ['float', 'double', 'void', 'bool', 'wchar_t', 'char', 'short'].filter((w) => count(w) > 0);
  if (lone.length > 1 || lone.some((w) => count(w) > 1) || longs > 2) {
    return undefined;
  }
  const [only] = lone;
  if (only === 'char') {
    return words.length === 1 + (sign !== '' || signed ? 1 : 0) ? (signed ? 'signed char' : `${sign}char`) : undefined;
  }
  if (only === 'double') {
    return sign === '' && !signed && longs <= 1 && words.length === 1 + longs
      ? longs === 1
        ? 'long double'
        : 'double'
      : undefined;
  }
  if (only !== undefined && only !== 'short') {
    return words.length === 1 ? only : undefined;
  }
  const base = only === 'short' ? 'short' : longs === 2 ? 'long long' : longs === 1 ? 'long' : 'int';
  return `${sign}${base}`;
}

/** `t`, declared in `scope`, as CodeWarrior's symbol spells its type (`mangle.ts` `CwType`), each
 *  name looked up as C++ looks it up and each typedef resolved; undefined for a type this cannot
 *  spell. A `parameter`'s own outer array is a pointer to its element, whatever its size, an unstated
 *  one included (`int a[][4]` is `PA4_i`, measured on mwcc 2.3.3). */
function cwTypeOf(
  t: DeclaredType,
  scope: readonly string[],
  names: CppNames,
  depth: number,
  parameter = false,
): CwType | undefined {
  if (depth > 16 || t.unknownWords.length > 0) {
    return undefined;
  }
  let base: CwType | undefined;
  const name = t.type.kind === 'tag' ? t.type.tag : t.type.words.length === 1 ? t.type.words[0] : undefined;
  const builtin = t.type.kind === 'words' ? builtinOf(t.type.words) : undefined;
  if (builtin !== undefined) {
    base = { kind: 'builtin', name: builtin };
  } else if (name !== undefined) {
    // a tag with a body, as a typedef states one (`typedef struct _GXColor { … } GXColor`), names the
    // class it defines, which is declared in the typedef's own scope
    const key = lookupKey(name, scope, names);
    const found = typeof key === 'string' ? (names.types.get(key) ?? undefined) : undefined;
    if (found?.kind === 'class') {
      base = { kind: 'class', scopes: found.scopes };
    } else if (found?.kind === 'typedef' && t.type.kind === 'words') {
      // its own names are looked up where the typedef is declared, a tag it defines included
      const before = names.typesAt.get(key as string)! + 1;
      base = cwTypeOf(found.type, found.scope, { ...names, before, home: undefined }, depth + 1);
    } else if (
      key === null &&
      t.type.kind === 'tag' &&
      t.type.keyword !== 'enum' &&
      WORD.test(name) &&
      names.home !== undefined
    ) {
      // `struct note_ *` no declaration ahead of it names declares the class in the nearest
      // namespace around the function (`void f(struct note_ *)` ahead of `struct note_ { … }`)
      base = { kind: 'class', scopes: [...names.home, name] };
    }
  }
  let out = qualifiedCw(base, t.qualifiers);
  for (const [k, d] of [...t.derivations.entries()].reverse()) {
    if (out === undefined) {
      return undefined;
    }
    if (parameter && k === 0 && d.kind === 'array') {
      out = { kind: 'pointer', to: out };
    } else if (d.kind === 'pointer') {
      out = d.member !== undefined ? undefined : qualifiedCw({ kind: 'pointer', to: out }, d.qualifiers);
    } else if (d.kind === 'reference') {
      out = { kind: 'reference', to: out };
    } else if (d.kind === 'array') {
      const n = d.size === undefined ? undefined : constantValue(names.tokens, d.size);
      out = n === undefined ? undefined : { kind: 'array', size: n, of: out };
    } else {
      out = undefined;
    }
  }
  return out;
}

/** `t` under `qualifiers`: an array's qualifiers are its element's, and a qualified type's join
 *  them. */
function qualifiedCw(t: CwType | undefined, qualifiers: readonly Qualifier[]): CwType | undefined {
  if (t === undefined || qualifiers.length === 0) {
    return t;
  }
  if (t.kind === 'array') {
    const of = qualifiedCw(t.of, qualifiers);
    return of === undefined ? undefined : { ...t, of };
  }
  const has = (q: Qualifier) => qualifiers.includes(q) || (t.kind === 'qualified' && t[q]);
  return { kind: 'qualified', const: has('const'), volatile: has('volatile'), of: t.kind === 'qualified' ? t.of : t };
}

/** What a C++ context's names are looked up in ({@link lookupType}): its types by qualified name,
 *  the scopes it opens, each class it reads the body of with the bases its clause names, and its
 *  tokens, for an array's size. Each type and scope is keyed to where it is first declared
 *  (`typesAt`, `scopes`), and a lookup sees only those declared ahead of `before`. */
interface CppNames {
  readonly types: ReadonlyMap<string, ScopedType | null>;
  readonly typesAt: ReadonlyMap<string, number>;
  readonly scopes: ReadonlyMap<string, number>;
  readonly bases: ReadonlyMap<string, readonly string[]>;
  readonly tokens: Tokens;
  readonly before: number;
  /** the namespace a class an elaborated `struct X` first names is declared in; undefined where it
   *  is not known, and then such a name spells nothing */
  readonly home?: readonly string[];
  /** a name the walk skipped may be visible (`namespacesSkippingNames`), so no name is looked up */
  readonly blind: boolean;
  /** names an elaborated `struct X` the walk does not read may declare anywhere: never looked up */
  readonly unread: ReadonlySet<string>;
}

/** The type `name` names in `scope`, as C++ looks it up: the innermost enclosing scope that declares
 *  it, out to the top level, and for a qualified name (`zen::Foo`, `::Foo`) its first part so, each
 *  later part in the scope the one before it names. A class's scope holds its own name, and its bases'
 *  members, which C++ looks in before the scopes around the class (`typedef int T; struct B : A {
 *  void f(T); }` means `A::T` where `A` declares one). Undefined where none declares it, the scope that
 *  does declares it twice differently, or a class's base is one this cannot read (a template, or one
 *  whose body is not in the context), whose members may hold the name; a template name is never
 *  looked up. */
function lookupType(name: string, scope: readonly string[], names: CppNames, depth = 0): ScopedType | undefined {
  const key = lookupKey(name, scope, names, depth);
  return typeof key === 'string' ? (names.types.get(key) ?? undefined) : undefined;
}

/** {@link lookupType}'s qualified name for the type it finds: null where no scope declares it,
 *  undefined where it cannot say. */
function lookupKey(name: string, scope: readonly string[], names: CppNames, depth = 0): string | null | undefined {
  if (name.includes('<') || depth > 16 || names.blind) {
    return undefined;
  }
  const absolute = name.startsWith('::');
  const [first, ...rest] = (absolute ? name.slice(2) : name).split('::');
  if (names.unread.has(first) || rest.some((part) => names.unread.has(part))) {
    return undefined;
  }
  for (let i = absolute ? 0 : scope.length; i >= 0; i--) {
    const at = declaredIn(scope.slice(0, i), first, names, depth);
    if (at === null) {
      continue;
    }
    let key = at;
    for (const part of rest) {
      const next =
        key === undefined || !visible(names.scopes, key, names)
          ? undefined
          : declaredIn(key.split('::'), part, names, depth);
      key = next ?? undefined;
    }
    return key;
  }
  return null;
}

/** Where the scope `path` declares the name `id`, as the qualified name it declares: in the scope
 *  itself, or, for a class, as the class's own name or in one of its bases. Null where it surely does
 *  not; undefined where it cannot say (a base this cannot read) or two bases declare it. */
function declaredIn(path: readonly string[], id: string, names: CppNames, depth: number): string | null | undefined {
  const key = [...path, id].join('::');
  if (visible(names.typesAt, key, names) || visible(names.scopes, key, names)) {
    return key;
  }
  const own = path.join('::');
  const bases = names.bases.get(own);
  if (bases === undefined) {
    return null;
  }
  if (path.at(-1) === id) {
    return own;
  }
  const found = new Set<string>();
  for (const b of bases) {
    if (b.includes('<')) {
      // a template's, which this reads no member type of: one it may declare `id` in stops the lookup
      if (!templateLacks(b, path.slice(0, -1), id, names, depth + 1)) {
        return undefined;
      }
      continue;
    }
    const base = lookupType(b, path.slice(0, -1), names, depth + 1);
    if (base?.kind !== 'class' || !names.bases.has(base.scopes.join('::'))) {
      return undefined;
    }
    const at = declaredIn(base.scopes, id, names, depth + 1);
    if (at === undefined) {
      return undefined;
    }
    if (at !== null) {
      found.add(at);
    }
  }
  return found.size > 1 ? undefined : ([...found][0] ?? null);
}

/** Whether `key` is declared in `at` ahead of where `names` looks it up from. */
const visible = (at: ReadonlyMap<string, number>, key: string, names: CppNames): boolean =>
  (at.get(key) ?? Infinity) < names.before;

/** Whether the template class `base` names (`zen::CallBack1<P2DPane *>`, looked up in `scope`)
 *  surely declares no type `id`: neither its body nor, through its own bases, any template it
 *  derives from. False where that cannot be read: a specialization, a base that names a template
 *  parameter or a class, a body this cannot read. */
function templateLacks(base: string, scope: readonly string[], id: string, names: CppNames, depth: number): boolean {
  if (!base.endsWith('>') || depth > 16) {
    return false;
  }
  const t = lookupType(base.slice(0, base.indexOf('<')), scope, names, depth);
  return (
    t?.kind === 'template' &&
    t.members !== null &&
    !t.members.includes(id) &&
    t.bases.every((b) => templateLacks(b, t.scope, id, names, depth + 1))
  );
}

/** The type names a class template's body declares — its typedefs and its classes, structs, unions
 *  and enums — or null where it may declare one this does not see: a member this cannot read, or a
 *  `using` or `template` anywhere in it. */
function templateTypeNames(ctx: ParsedContext, body: Range): string[] | null {
  for (let k = body.from; k < body.to; k++) {
    if (ctx.tokens.is(k, 'using') || ctx.tokens.is(k, 'template')) {
      return null;
    }
  }
  const members = memberDeclarations(ctx, body);
  if (members === undefined) {
    return null;
  }
  return members.flatMap((m) => [
    ...(m.specifiers.type.kind === 'tag' && m.specifiers.type.tag !== undefined ? [m.specifiers.type.tag] : []),
    ...(m.specifiers.typedef ? m.declarators.flatMap((x) => (x.name === undefined ? [] : [x.name])) : []),
  ]);
}
