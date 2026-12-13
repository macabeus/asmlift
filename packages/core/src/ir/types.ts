// asmlift IR — semantic types. NOT language type strings (a hard requirement from
// the language-backend study: each backend picks its own spelling from these).

/** One recovered field of a struct: its byte offset within the struct, its recovered
 *  scalar/pointer type, and its (currently synthetic, offset-derived) name. */
export interface StructField {
  off: number;
  type: IrType;
  name: string;
  /** A cell the function also reads or writes at another width or extension, declared at its
   *  widest view because the union of its views would not fit the compiler's layout
   *  (raise/structs.ts `buildUnionStruct`). An access of any other type is a cast of the base
   *  (structure/memory-access.ts `memAccess`). */
  castViews?: true;
}

export type IrType =
  | { kind: 'unknown'; width: number } // width in bits; type not yet recovered
  | { kind: 'int'; width: number; signed: boolean }
  | { kind: 'ptr'; to: IrType }
  // A recovered aggregate: heterogeneous fields at byte offsets (raise/structs.ts). Distinct
  // from `ptr(int)`+array-index because its access pattern is inconsistent with a homogeneous
  // array (mixed widths / non-uniform offsets). `name` is synthetic today (`Struct0`); a later
  // DWARF pass supplies real names. Fields are sorted by `off`.
  //
  // `declared` is a struct the project's HEADERS own — one a callee is declared to return
  // (aggregate.ts `aggregateType`) — holding the headers' own spelling of it (`struct Blob64`,
  // `BlobT`). No source this lift prints defines it: the declarations block does, which a candidate
  // compiled inside the project's headers drops, since the headers define it there.
  | { kind: 'struct'; name: string; fields: StructField[]; size?: number; declared?: string }
  // A fixed-length array `elem[count]`. Today its sole inhabitant is struct padding (a `u8[N]`
  // pad member seats fields at their exact offsets, raise/struct-arrays.ts) — a REAL type,
  // not a printed string. Array-typed fields declare with the length AFTER the name in C
  // (`u8 _pad[4]`), so the backend routes them through a declarator-aware `cDeclare`, not the
  // prefix `cType`.
  | { kind: 'array'; elem: IrType; count: number }
  // Several VIEWS of one storage cell (raise/structs.ts): a base read or written at more than one
  // width or extension over the same bytes. Every member sits at offset 0. It carries no name
  // because it is only ever declared INLINE, as the type of the struct member that holds it, and its
  // `size` is the one the target's compiler gives it — which is not always its widest view
  // (`T.union` computes it from the compiler's aggregate boundary).
  | { kind: 'union'; members: StructField[]; size: number }
  // An IEEE floating-point value, single (32) or double (64). A KIND and not an `int` width, which is
  // the one exception to the 64-bit rule at `ir/opcodes.ts` `concat` ("widen the number that is already
  // there"): a float is not an integer of any width, so every pass that tests `kind === 'int'` must
  // SKIP it rather than compute on it, and skipping is what a new kind buys. Its values live in the
  // FPU's own register file, or in a soft-float runtime's register pair, and are computed only by
  // the float opcodes (`fadd` …); `docs/floating-point.md` says which frontends mint one and what
  // they still refuse. Two floats of different widths are different types (`typeEquals`), so a
  // float op mixing them fails `ir/verify.ts`. A null width is a float whose code states no precision:
  // a PowerPC FPR holds a double whichever the source declared, and `fneg`/`fmr` are one instruction
  // for both, so `double dneg(double a){ return -a; }` and its `float` twin compile to one object.
  // Either spelling reproduces it, and a declaration the caller supplies decides between them.
  | { kind: 'float'; width: 32 | 64 | null }
  | { kind: 'void' }; // a function that returns nothing

/** The scalar type of a memory access of `width` bytes: word ⇒ the s32 integer default;
 *  narrower widths carry the access's signedness. THE one copy of a match-critical rule (it
 *  decides emitted decl types), consumed by recover.ts, structs.ts, and struct-arrays — a
 *  per-consumer copy would silently diverge struct fields from pointer pointees. */
export function scalarTypeForAccess(width: number, signed: boolean, float = false): IrType {
  if (float) {
    // An access that MOVES A FLOAT (l3/ast.ts `index.float`) reads the float of its width: a single
    // at 4 bytes, a double at 8. Read as the integer of its width, C converts it.
    return width === 8 ? T.f64() : T.f32();
  }
  return width === 4 ? T.s(32) : T.int(width * 8, signed);
}

/** The width in bits of the integer a type carries, or null where a type carries no integer. A
 *  pointer's own width is the machine's and says nothing about what it addresses; an aggregate and
 *  `void` have no single width at all. `unknown` DOES carry one, which is the point — before type
 *  recovery every value is `unknown`, so a rule that skipped that kind would be vacuous exactly
 *  where the frontends build these.
 *
 *  THE one copy, for the reason `scalarTypeForAccess` above is: its two consumers read the same
 *  question under OPPOSITE policies, and a per-consumer copy is how they drift apart. `ir/verify.ts`
 *  reads null as "this type does not take part in the width rule, so pass"; `runtime-helpers.ts`
 *  reads null as "this operand carries no integer width, so refuse to fold a 64-bit operation over
 *  it". Both want exactly this predicate — a pointer handed to `__muldi3` has no width either of
 *  them may claim — so an `IrType` kind added here reaches the verifier and the recogniser together
 *  or neither. */
export function intWidth(t: IrType): number | null {
  return t.kind === 'int' || t.kind === 'unknown' ? t.width : null;
}

export const T = {
  unk: (width = 32): IrType => ({ kind: 'unknown', width }),
  int: (width: number, signed: boolean): IrType => ({ kind: 'int', width, signed }),
  s: (width = 32): IrType => ({ kind: 'int', width, signed: true }),
  u: (width = 32): IrType => ({ kind: 'int', width, signed: false }),
  ptr: (to: IrType): IrType => ({ kind: 'ptr', to }),
  struct: (name: string, fields: StructField[], size?: number): IrType => ({ kind: 'struct', name, fields, size }),
  array: (elem: IrType, count: number): IrType => ({ kind: 'array', elem, count }),
  // Its size is its widest view rounded up to the compiler's aggregate boundary (target.ts).
  union: (members: StructField[], boundary: number): IrType => {
    const extent = Math.max(...members.map((m) => (m.type.kind === 'array' ? m.type.count : 1) * viewBytes(m.type)));
    return { kind: 'union', members, size: Math.ceil(extent / boundary) * boundary };
  },
  f32: (): IrType => ({ kind: 'float', width: 32 }),
  f64: (): IrType => ({ kind: 'float', width: 64 }),
  fUnstated: (): IrType => ({ kind: 'float', width: null }),
  void: (): IrType => ({ kind: 'void' }),
};

/** The member name of each view a union holds, by access width. A width with no entry has no view
 *  (the deref contract admits no other scalar width either), and its overlap still declines. A
 *  narrow width loaded with both extensions has a view per extension, `u`/`s` prefixed. */
export const UNION_VIEW_NAMES: Readonly<Record<number, string>> = { 1: 'byte', 2: 'half', 4: 'word' };

/** The extensions a union declares a view of `width` bytes in, from the accesses of that width:
 *  THE one rule raise/structs.ts `buildUnionStruct` and the frame audit (frontend/frame-objects.ts
 *  `unionViews`) both declare by, so a struct member's union and a frame object's cannot disagree
 *  on their views. A word has one view whatever its loads say (`scalarTypeForAccess`); a narrower
 *  width a view per extension it is LOADED with, unsigned first; a width only stored the signed
 *  view where a stamped store says signed (raise/storesign.ts) and the unsigned one otherwise. */
export function unionViewSigns(
  width: number,
  accesses: readonly { readonly isLoad: boolean; readonly signed: boolean; readonly stamped: boolean }[],
): boolean[] {
  if (width === 4) {
    return [true];
  }
  const loaded = new Set(accesses.filter((a) => a.isLoad).map((a) => a.signed));
  if (loaded.size === 0) {
    return [accesses.some((a) => a.stamped && a.signed)];
  }
  return [false, true].filter((sg) => loaded.has(sg));
}

/** The byte width of a union view's element (an array view's element, or the scalar itself). */
function viewBytes(t: IrType): number {
  const e = t.kind === 'array' ? t.elem : t;
  if (e.kind !== 'int') {
    throw new Error(`a union view is an integer or an array of one, not '${typeToString(t)}'`);
  }
  return e.width / 8;
}

/** The INTEGER FIELD of a struct at exactly `[off, off + width)` bytes, or undefined. A struct has
 *  one field at an offset, and a union of integers typed as the struct kind sets every member at
 *  0 (aggregate.ts `integerUnionType`) with no two of one width, so the width picks at most one. */
export function intFieldAt(
  st: Extract<IrType, { kind: 'struct' }>,
  off: number,
  width: number,
): StructField | undefined {
  return st.fields.find((m) => m.off === off && m.type.kind === 'int' && m.type.width === width * 8);
}

/** A struct as its declaration spells it (`declared`), else by its tag; any other type as printed. */
export function structSpelling(t: IrType): string {
  return t.kind === 'struct' ? (t.declared ?? `struct ${t.name}`) : typeToString(t);
}

/** The member `name` of an aggregate — a struct's field or a union's view — or undefined when `t`
 *  is not an aggregate or declares no such member. THE one lookup the typing walk and the deref
 *  contract share, so the two cannot disagree on which member access is well-typed. */
export function memberOf(t: IrType | undefined, name: string): StructField | undefined {
  if (t?.kind === 'struct') {
    return t.fields.find((f) => f.name === name);
  }
  if (t?.kind === 'union') {
    return t.members.find((m) => m.name === name);
  }
  return undefined;
}

/** The union member of a struct that holds byte `off`, and the view of it an access of `width`
 *  bytes reads — the view of that width and, for a narrow LOAD, of that extension; a store, which
 *  carries none, takes the width's only view or the unsigned one of two — with the element index
 *  inside an ARRAY view (null for a scalar one). Undefined when no union member holds `off`; `view`
 *  undefined when the member has no view for the access. */
export function unionViewAt(
  st: Extract<IrType, { kind: 'struct' }>,
  off: number,
  width: number,
  signed: boolean,
  isStore: boolean,
): { member: StructField; view: StructField | undefined; index: number | null } | undefined {
  const member = st.fields.find((f) => f.type.kind === 'union' && f.off <= off && off < f.off + f.type.size);
  if (member === undefined || member.type.kind !== 'union') {
    return undefined;
  }
  return { member, ...unionView(member.type, off - member.off, width, signed, isStore) };
}

/** Does a member declared at signedness `declared` read as EXACTLY the type the cast spelling this
 *  replaces would have produced — `scalarTypeForAccess(width, signed)`? That is the whole
 *  byte-exactness argument for naming a member instead of casting: same address, same read width,
 *  same C type, so every operator downstream compiles identically. A 4-byte access renders s32
 *  whatever the load said (the ISA has one word load), so only a SIGNED member may take its place;
 *  narrower accesses carry their own signedness and must match it. An undeclared signedness (the
 *  member is not a base type — a nested struct, an enum, a pointer) is never assumed to match.
 *  THE one copy of "an access names the member": structure.ts's member spellings and `isCastView`
 *  below all ask it, so they cannot drift apart. */
export function spellsAccessType(declared: boolean | undefined, width: number, signed: boolean): boolean {
  if (declared === undefined) {
    return false;
  }
  return typeEquals(T.int(width * 8, declared), scalarTypeForAccess(width, signed));
}

/** Does an access of `width` bytes at byte `off`, inside a `castViews` field of the struct, read it
 *  at a view other than the field's own type — another width or offset, or a load whose type the
 *  field does not spell (`spellsAccessType`)? A store carries no extension (it truncates to the
 *  field's bytes whatever their type), so one of the field's width at its offset is the field. */
export function isCastView(
  st: Extract<IrType, { kind: 'struct' }>,
  off: number,
  width: number,
  signed: boolean,
  isStore: boolean,
): boolean {
  const f = st.fields.find(
    (m) => m.castViews === true && m.off <= off && off + width <= m.off + (intWidth(m.type) ?? 0) / 8,
  );
  if (f === undefined || f.type.kind !== 'int') {
    return false;
  }
  return off !== f.off || f.type.width !== width * 8 || (!isStore && !spellsAccessType(f.type.signed, width, signed));
}

/** The view of a union an access of `width` bytes at byte `at` of it reads — the rule
 *  `unionViewAt` states, asked of a union that is not a struct's member (a frame object declared
 *  as one, structure/memory-access.ts `laddrType`). */
export function unionView(
  u: Extract<IrType, { kind: 'union' }>,
  at: number,
  width: number,
  signed: boolean,
  isStore: boolean,
): { view: StructField | undefined; index: number | null } {
  const elemOf = (t: IrType): IrType => (t.kind === 'array' ? t.elem : t);
  const wide = u.members.filter((m) => intWidth(elemOf(m.type)) === width * 8);
  const signOf = (m: StructField): boolean | undefined => {
    const e = elemOf(m.type);
    return e.kind === 'int' ? e.signed : undefined;
  };
  const view = width === 4 ? wide[0] : isStore ? storeView(wide, signOf) : wide.find((m) => signOf(m) === signed);
  return { view, index: view?.type.kind === 'array' ? at / width : null };
}

/** Which of the union views of a store's width the store names: the only one, else the first
 *  unsigned one, else none. A narrow store carries no extension — it truncates to whichever view
 *  it names — so every one of them is the same object, and the rule only has to be ONE rule: a
 *  raised union's view (`unionView`) and a declared union's arm (structure/memory-access.ts
 *  `declaredMemberPath`) both ask it. */
export function storeView<V>(wide: readonly V[], signOf: (v: V) => boolean | undefined): V | undefined {
  return wide.length === 1 ? wide[0] : wide.find((v) => signOf(v) === false);
}

export function typeToString(t: IrType): string {
  switch (t.kind) {
    case 'unknown':
      return `unk${t.width}`;
    case 'int':
      return `${t.signed ? 's' : 'u'}${t.width}`;
    case 'ptr':
      return `${typeToString(t.to)}*`;
    case 'struct':
      return t.name;
    case 'array':
      return `${typeToString(t.elem)}[${t.count}]`;
    case 'union':
      return `union{${t.members.map((m) => `${typeToString(m.type)} ${m.name}`).join(';')}}`;
    case 'float':
      return `f${t.width ?? '?'}`;
    case 'void':
      return 'void';
  }
}

export function parseType(s: string): IrType {
  s = s.trim();
  if (s.endsWith('*')) {
    return T.ptr(parseType(s.slice(0, -1)));
  }
  if (s === 'f32' || s === 'f64' || s === 'f?') {
    return s === 'f32' ? T.f32() : s === 'f64' ? T.f64() : T.fUnstated();
  }
  const m = s.match(/^(unk|s|u)(\d+)$/);
  if (!m) {
    throw new Error(`bad type '${s}'`);
  }
  const width = parseInt(m[2], 10);
  if (m[1] === 'unk') {
    return T.unk(width);
  }
  return T.int(width, m[1] === 's');
}

export function typeEquals(a: IrType, b: IrType): boolean {
  if (a.kind === 'ptr' && b.kind === 'ptr') {
    return typeEquals(a.to, b.to);
  }
  if (a.kind === 'int' && b.kind === 'int') {
    return a.width === b.width && a.signed === b.signed;
  }
  if (a.kind === 'void' && b.kind === 'void') {
    return true;
  }
  if ((a.kind === 'unknown' && b.kind === 'unknown') || (a.kind === 'float' && b.kind === 'float')) {
    return a.width === b.width;
  }
  if (a.kind === 'array' && b.kind === 'array') {
    return a.count === b.count && typeEquals(a.elem, b.elem);
  }
  if (a.kind === 'union' && b.kind === 'union') {
    return (
      a.size === b.size &&
      a.members.length === b.members.length &&
      a.members.every((m, i) => m.name === b.members[i].name && typeEquals(m.type, b.members[i].type))
    );
  }
  // Two structs are equal when their name + field layout match (recovered structs are named
  // by layout-discovery order, so equal name ⇒ equal layout in practice).
  if (a.kind === 'struct' && b.kind === 'struct') {
    return (
      a.name === b.name &&
      a.fields.length === b.fields.length &&
      a.fields.every(
        (f, i) => f.off === b.fields[i].off && f.name === b.fields[i].name && typeEquals(f.type, b.fields[i].type),
      )
    );
  }
  return false;
}
