// asmlift L3 — the C-facing static type of a RENDERED expression.
//
// The IR carries recovered types on VALUES, but structuring renders a value as an EXPRESSION
// (a declared var, an inlined arithmetic tree, a literal), and the C type of that expression is
// what the compiler will actually see — which can disagree with the value's recovered type
// (`recoverTypes` may type an `add` result as a pointer while both its operands render as
// declared-`s32` vars, so the C type of `a0 + a1` is `int`, not `T *`). Every memory access the
// structurer emits derefs a RENDERED base, so its C-validity is decided by THIS type, not the
// value's. `exprCType` computes it bottom-up from the declared variable types.
//
// Contract: POINTER-NESS-accurate, not signedness-accurate. Callers use this to decide whether an
// expression is a C pointer (and of what pointee) — integer results are uniformly reported `s32`
// with NO promotion/unsignedness modeling, so this must never be consulted for signedness or
// width of integer arithmetic. Returns `undefined` when the type is not statically knowable here
// (a call — its C type comes from a prototype outside the emitted function; a gap marker; a var
// missing from the environment; an ill-typed shape like `ptr + ptr` or a deref of a non-pointer).
// Callers choose their conservative direction: the emission guard treats `undefined` as "not
// provably a pointer" (adds a cast — valid C either way); the deref contract treats `undefined`
// as "not provably wrong" (no error).
import { isSingleBits } from '../ir/float-bits';
import { IrType, T, isCastView, memberOf, scalarTypeForAccess, typeEquals } from '../ir/types';
import { declaredArgSpellings } from '../target';
import { type BinOp, type Expr, type SFn, exprChildren, walkExprs } from './ast';

/** The declared type of a printed variable — the env `exprCType` judges rendered C against.
 *  THE one copy of the SFn→env derivation — printers, contracts and L3 respell variations alike: each
 *  consumer judging against anything but the declarations it emits would let them disagree. */
export type VarTypes = (name: string) => IrType | undefined;

export function declaredTypes(fn: SFn): VarTypes {
  const m = new Map<string, IrType>();
  // shape-known project globals first, so a (theoretical) local of the same name wins
  for (const g of fn.globals ?? []) {
    m.set(g.name, g.type);
  }
  for (const st of [...(fn.statics ?? []), ...(fn.images ?? [])]) {
    m.set(st.name, st.type);
  }
  for (const p of fn.params) {
    m.set(p.name, p.type);
  }
  for (const l of fn.locals) {
    m.set(l.name, l.type);
  }
  return (n) => m.get(n);
}

// Byte size of a pointer's element, for C pointer-arithmetic scaling. A scalar (`int`, a `float`
// of stated width) or pointer pointee has an unambiguous size; a struct/array/void pointee, or a
// float of unstated width, returns 0 = "do not scale" (the stride is the aggregate size or unknown —
// left raw rather than guessed). Lives here (not in ir/types.ts) because element scaling is a
// C-semantics fact, not an IR fact. It is a SIZE and nothing more: whether an access may stride the
// element is `derefStrideOk`'s question, which asks the element's kind as well.
export function ptrElemBytes(to: IrType): number {
  if (to.kind === 'int' || to.kind === 'float') {
    return (to.width ?? 0) / 8;
  }
  return to.kind === 'ptr' ? 4 : 0;
}

/** The env a C-family printer judges rendered C against: the declared types, plus which printed
 *  vars render as a pointer to VOLATILE. IrType models no cv-qualifier (see the `cast` node doc in
 *  l3/ast.ts), so a printer that RE-TYPES an access — the deref legalization — has to read the
 *  qualifier from here or the re-typing silently drops it. */
export interface PrintEnv {
  readonly type: VarTypes;
  readonly volatilePointee: (name: string) => boolean;
  /** a callee's declared parameter types, on a function whose compiler refuses C's implicit pointer
   *  conversions: compiled as C++ (`SFn.dialect`), or by a C front end that refuses them too
   *  (`SFn.strictConversions`) (`SFn.declaredArgs`) */
  readonly declaredArgs: (callee: string) => readonly (string | undefined)[] | undefined;
  /** {@link declaredArgs} for a call through a pointer of a declared type: its parameter types,
   *  read off the type's own list (l3/ast.ts `pointerParams`) under the same condition */
  readonly pointerArgs: (params: readonly string[]) => readonly (string | undefined)[] | undefined;
  /** a function-scope static this function defines `const` (`SFn.statics`) */
  readonly constStatic: (name: string) => boolean;
}

export function printEnv(fn: SFn): PrintEnv {
  // both flags, because the C declarator prints ONE `volatile ` prefix for a pointer local and it
  // binds to the pointee either way (the declaration loop in backend/cfamily.ts)
  const vol = new Set(
    fn.locals.filter((l) => l.type.kind === 'ptr' && (l.pointeeVolatile || l.volatile)).map((l) => l.name),
  );
  const constStatics = new Set((fn.statics ?? []).filter((s) => s.const).map((s) => s.name));
  return {
    type: declaredTypes(fn),
    volatilePointee: (n) => vol.has(n),
    declaredArgs: (callee) =>
      (fn.dialect === 'c++' || fn.strictConversions === true) &&
      fn.declaredArgs &&
      Object.hasOwn(fn.declaredArgs, callee)
        ? fn.declaredArgs[callee]
        : undefined,
    pointerArgs: (params) =>
      fn.dialect === 'c++' || fn.strictConversions === true
        ? declaredArgSpellings(params, fn.dialect !== 'c++')
        : undefined,
    constStatic: (n) => constStatics.has(n),
  };
}

/** Does anything under `e` assert a VOLATILE POINTEE? The two spellings that carry the qualifier
 *  into printed C are a `volatile` cast node and a volatile-pointee declaration. The whole subtree
 *  is searched, not the pointer spine: a cast to an integer type between the assertion and the
 *  access — `(u32)p + 4` — renders the qualifier no less dropped, and over-qualifying an access
 *  only restricts the compiler further, where under-qualifying is a lie about MMIO. */
export function assertsVolatile(e: Expr, env: PrintEnv): boolean {
  return (
    (e.k === 'cast' && e.volatile === true) ||
    (e.k === 'var' && env.volatilePointee(e.name)) ||
    exprChildren(e).some((c) => assertsVolatile(c, env))
  );
}

/** May a `width`-byte access of the given signedness dereference a base of rendered C type `rt` AS
 *  SPELLED — i.e. is `rt` a pointer/array whose element size equals the access width, and whose
 *  element extends the way the access does? THE one copy of the stride rule:
 *  the C-family printer decides cast insertion from it, the Pascal backend decides declining from
 *  it, and exprCType types the access result from it. `false` for a non-pointer, an unknowable
 *  base (undefined), or a pointer of the WRONG stride — a wrong-stride deref would make C read
 *  the wrong width and scale the index by the wrong element size. */
export function derefStrideOk(rt: IrType | undefined, width: number, signed: boolean, float = false): boolean {
  // AN ACCESS THAT MOVES A FLOAT (l3/ast.ts `index.float`) strides a base whose element IS that float,
  // and no other: through an integer of its width C converts what it reads or stores. The converse
  // is stated below, in both branches: an integer access strides only an integer or pointer element,
  // never a float one of its width.
  if (float) {
    const want = scalarTypeForAccess(width, signed, true);
    const el = rt?.kind === 'ptr' ? rt.to : rt?.kind === 'array' ? rt.elem : undefined;
    return el !== undefined && typeEquals(el, want);
  }
  // SIGNEDNESS COUNTS WHEREVER THE ACCESS EXTENDS. A sub-word load fills the top bits from either
  // the sign bit or zero, and in the emitted C the pointee type is the ONLY thing that says which —
  // so a base of the wrong signedness has to take the reinterpret cast exactly as a base of the
  // wrong stride does. Read `*(u8 *)p` where the machine did `ldrsb` and `p[9] < 0` is not merely a
  // different value: an `unsigned char` promotes to a non-negative `int`, so the arm goes dead.
  // A word access extends nothing, and a POINTER pointee is a word.
  const extendsOk = (to: IrType) => width === 4 || (to.kind === 'int' && to.signed === signed);
  if (rt?.kind === 'ptr') {
    return (rt.to.kind === 'int' || rt.to.kind === 'ptr') && ptrElemBytes(rt.to) === width && extendsOk(rt.to);
  }
  if (rt?.kind === 'array') {
    return rt.elem.kind === 'int' && rt.elem.width === width * 8 && extendsOk(rt.elem);
  }
  return false;
}

/** The INTEGER RANK a rendered expression carries, as a width in bits: 64 only where it can be
 *  PROVEN, 32 everywhere else. The complement of `renderedIntSignedness` — that one models the
 *  signedness `exprCType` reports uniformly as `s32`, this one models the width it reports the same
 *  way — and the two together are what the usual arithmetic conversions need.
 *
 *  THE COMPLEMENT PARTS COMPANY WITH `exprCType` AT ONE NODE, AND IT IS `call`. There `exprCType`
 *  is UNINFORMED by design and answers `undefined`, while this reads the `wide64` stamp the
 *  structurer put on the node and can answer 64. A reader who reaches for `exprCType` on a call
 *  will be told the information does not exist; it does, and it is here.
 *
 *  ITS SOUNDNESS IS AN ENUMERATION OF THE PRODUCERS, so here is the enumeration. A 64-bit value
 *  reaches a rendered expression in exactly four ways:
 *    1. a `var`/`postincr` whose DECLARED type is 64 bits wide — read off `varType`;
 *    2. a `cast` to a 64-bit type — read off the node;
 *    3. a `call` the structurer STAMPED `wide64` — read off the node, and it is the one case where
 *       the rank cannot be derived from anything visible here: a callee's return type comes from a
 *       prototype outside the emitted function, which is why `exprCType` answers `undefined` for a
 *       call and why the stamp exists (l3/ast.ts carries what it means);
 *    4. an arithmetic node over one of those — the recursion below.
 *  It does NOT arrive through MEMORY, because `contracts.ts` `SCALAR_WIDTHS` is {1,2,4} and there
 *  is no 64-bit global; nor through a `const`, because a 64-bit literal only folds inside C `int`
 *  range, where 32 is the right answer for the literal's own type.
 *
 *  AN UNSTAMPED CALL IS 32 AND THAT IS THE SAFE ANSWER, not a claim: it is what C makes of a callee
 *  nobody declared, and every consumer of this rank takes a cast on a 32 it doubts and takes none on
 *  a 64 — so the direction that would be wrong silently is the one this never guesses.
 *
 *  A SHIFT takes the rank of its left operand alone; every other ARITHMETIC node takes the wider of
 *  the two. That is C, and it is also why this is not simply `exprCType(e).width`.
 *
 *  THE NODES THAT ARE NOT ARITHMETIC ONES are the same list `renderedIntSignedness` enumerates, and
 *  they yield `int` however wide their operands: a comparison, a logical connective, and `!`. `-`
 *  and `~` are not in it, because each carries the promoted type of its operand. */
export function exprIntWidth(e: Expr, varType: VarTypes): 32 | 64 {
  const wide = (t: IrType | undefined): boolean => t?.kind === 'int' && t.width === 64;
  switch (e.k) {
    case 'var':
    case 'postincr':
    case 'cast':
    case 'index':
    case 'field':
    case 'cellupdate':
      return wide(exprCType(e, varType)) ? 64 : 32;
    case 'call':
      return e.wide64 === true ? 64 : 32;
    case 'un':
      return e.op === '!' ? 32 : exprIntWidth(e.e, varType);
    case 'bin':
      if (INT_RESULT_BINOPS.has(e.op)) {
        return 32;
      }
      if (e.op === '<<' || e.op === '>>' || e.op === '>>>') {
        return exprIntWidth(e.l, varType);
      }
      return exprIntWidth(e.l, varType) === 64 || exprIntWidth(e.r, varType) === 64 ? 64 : 32;
    default:
      return 32;
  }
}

/** The float operators (l3/ast.ts BinOp): their result is the float their operands are, never an
 *  integer, so none of the integer conversion rules below applies to one. */
export const FLOAT_BINOPS: ReadonlySet<BinOp> = new Set<BinOp>(['f+', 'f-', 'f*', 'f/']);

/** The binary operators whose RESULT is a C `int` whatever their operands are — read by both
 *  halves of the conversion model, which is the point of naming them once. A float compare is one:
 *  its operands are floats and its result is C's `int`. */
export const INT_RESULT_BINOPS: ReadonlySet<BinOp> = new Set<BinOp>([
  '<',
  '<=',
  '>',
  '>=',
  '==',
  '!=',
  '&&',
  '||',
  'f<',
  'f<=',
  'f>',
  'f>=',
  'f==',
  'f!=',
]);

/** The USUAL ARITHMETIC CONVERSIONS over two rendered operands.
 *
 *  AT EQUAL RANK, unsigned wins, and either side unknown leaves the result unknown — EXCEPT when
 *  the known side is unsigned, which already decides it. AT UNEQUAL RANK C converts to the wider
 *  type first, so the WIDER side's signedness decides outright: `unsigned int / long long` is
 *  SIGNED, and taking the equal-rank shortcut there would spell an unsigned divide over a signed
 *  one. `exprIntWidth` is what tells the two cases apart, and it is TOTAL, so the rank is always
 *  known and only the signedness can be undetermined.
 *
 *  Exported because two consumers ask it about an operator whose own rendering they are deciding,
 *  so they cannot ask `renderedIntSignedness` about the node: the C-family backend's operand pin,
 *  and initfirst's compare-meaning gate over a substitution not yet made. */
export function arithConversionSignedness(l: Expr, r: Expr, varType: VarTypes): boolean | undefined {
  const ls = renderedIntSignedness(l, varType);
  const rs = renderedIntSignedness(r, varType);
  const lw = exprIntWidth(l, varType);
  const rw = exprIntWidth(r, varType);
  if (lw !== rw) {
    return lw > rw ? ls : rs;
  }
  if (ls === false || rs === false) {
    return false;
  }
  return ls === true && rs === true ? true : undefined;
}

/**
 * The C SIGNEDNESS a rendered integer expression actually has — `true`/`false`, or `undefined`
 * when it is not determinable here. The deliberate complement to `exprCType`, which is
 * pointer-ness-accurate and reports every integer as `s32` by contract; this models the two C
 * rules that contract omits, integer PROMOTION and the usual arithmetic CONVERSIONS.
 *
 * THE one rendered-signedness judgment, and it lives beside the declarations it judges against
 * because every consumer shares it: the C-family backend's operand pin, structure.ts's
 * unsigned-compare gate (unsignedCompareSpelling) and its signed-compare pin, and — through
 * `arithConversionSignedness` above — initfirst's compare-meaning gate. Two of those models
 * disagreeing about one expression is the drift this placement prevents.
 *
 * The question is byte-load-bearing: C spells both `>>>` and `>>` as `>>` and chooses between them
 * from the left operand's type, so a logical shift rendered over a signed expression recompiles to
 * `asr` where the target has `lsr` and evaluates to a different value.
 *
 * `undefined` means the model did not reach, never "possibly signed": what a `call` renders as is
 * decided by the prototype in scope, and the prototypes in scope are the PROJECT's — the scoring
 * context prepends its headers, and those do declare unsigned-returning callees. So every consumer
 * whose operator needs a definite signedness takes a cast on `undefined` exactly as on the wrong
 * definite answer. A redundant cast is codegen-identical (`(s32)f() / a` and `f() / a` assemble
 * instruction-for-instruction the same where `f` really returns `int`); a missing one is a
 * miscompile — with `u32 f(void);` in scope `f() / a` calls `__udivsi3` where the machine called
 * `__divsi3`, and `if (f() >= 0)` compiles to `bl f; mov r0, #0`, comparison and both arms gone.
 * The one consumer that reads `undefined` the other way is the unsigned-compare spelling's own
 * gate, which is asking whether an operand is ALREADY unsigned.
 *
 * Anything narrower than 32 bits promotes to `int` and is therefore SIGNED, whatever it was
 * declared. Pointers, calls and markers are `undefined`.
 */
export function renderedIntSignedness(e: Expr, varType: VarTypes): boolean | undefined {
  const rec = (x: Expr): boolean | undefined => renderedIntSignedness(x, varType);
  // an lvalue-ish leaf: its C type is a declaration / an explicit cast / a carried access width
  // Anything narrower than `int` promotes and comes out SIGNED whatever it was declared. `int` and
  // `long long` keep their own signedness, because no promotion applies to either. A width that is
  // NEITHER is not a C type at all — an `index` node carries a struct STRIDE as its width — and
  // stays undetermined, which is what every consumer already takes a cast on.
  const promoted = (t: IrType | undefined): boolean | undefined =>
    t?.kind !== 'int' ? undefined : t.width < 32 ? true : t.width === 32 || t.width === 64 ? t.signed : undefined;
  switch (e.k) {
    case 'var':
    // `v++` renders the value the local held, so it promotes exactly as the bare name does.
    case 'postincr':
    case 'cast':
    case 'index':
    case 'field':
    // `--lv` is the cell's new value at the cell's own type, so it promotes as the cell does.
    case 'cellupdate':
      return promoted(exprCType(e, varType));
    // A decimal literal is `int` when it fits in one, and C89 gives a larger one an UNSIGNED type
    // — agbcc says so itself ("decimal constant is so large that it is unsigned"). INT_MIN is in
    // that class despite fitting: the backend prints it as `-2147483648`, which C lexes as unary
    // minus applied to `2147483648`. Definite, not undetermined, and it drags the whole
    // expression with it: `a / -2147483648` compiles to `lsr r0, r0, #0x1f` — an unsigned divide
    // folded to a shift — where `a / (s32)-2147483648` calls `__divsi3`.
    case 'const':
      return e.value > -2147483648 && e.value <= 2147483647;
    case 'fconst':
      return undefined;
    // `-x` / `~x` carry the PROMOTED type of the operand; `!x` is `int`. A float has no integer
    // signedness at all.
    case 'un':
      return e.op === 'f-' || e.op === 'fabs' ? undefined : e.op === '!' ? true : rec(e.e);
    case 'bin': {
      if (FLOAT_BINOPS.has(e.op)) {
        return undefined;
      }
      // The SIGNEDNESS-CARRYING pairs — the ops the tower keeps apart because C spells each pair
      // with one token and picks between them from the operand types (l3/ast.ts BinOp). The
      // C-family backend PINS their operands, so what gets printed renders as the op says
      // whatever the operands would have rendered as on their own. Reporting the operands here
      // instead would answer about an expression nobody prints: a `>>` over a u32 var prints
      // `(s32)v >> 3` and is signed, and a consumer told otherwise omits its own cast.
      if (e.op === '>>' || e.op === '/' || e.op === '%') {
        return true;
      }
      if (e.op === '>>>' || e.op === '/u' || e.op === '%u') {
        return false;
      }
      // `<<` is sign-blind, so it keeps its left operand's type — nothing pins it.
      if (e.op === '<<') {
        return rec(e.l);
      }
      // Comparisons and the logical connectives yield `int`, which is signed.
      if (INT_RESULT_BINOPS.has(e.op)) {
        return true;
      }
      return arithConversionSignedness(e.l, e.r, varType);
    }
    case 'call':
    case 'marker':
    case 'addr':
      return undefined;
  }
}

/** Is the rendered expression provably in [0, 2^31) — the range where a signed and an unsigned
 *  compare agree on every input? Narrow unsigned values are the everyday case: a `(u8)x` cast or a
 *  `u8`/`u16` deref promotes to a non-negative `int`, and so is a mask, `x & 0xFFFF`, whose result
 *  has no bit its non-negative side lacks; `|` and `^` set a bit only where a side has it, so they
 *  are non-negative when both sides are. Conservative false elsewhere. A VALUE fact: it says the
 *  two compares mean the same, not that they compile the same (`spelledNonNegative`). */
export function provablyNonNegative(e: Expr, varType: VarTypes): boolean {
  return nonNegative(e, varType, true);
}

/** The subset of `provablyNonNegative` over which the DEFAULT leaves an unsigned compare uncast
 *  (structure.ts): everything but an `|`/`^`. Those are non-negative too, so their uncast
 *  spelling owes no proof, but the pin stays in the default because it is codegen-visible where
 *  the compiler does not track the bits: mwcc_242_81 compiles
 *  `if ((unsigned)((a & 0xf0) | (b & 3)) < 0x31u)` beside a `!= 0` test to `cmplwi`, and the lift
 *  scores 9/15 cast against 13/16 uncast over `s32` parameters (10/15 for the `u32` twin). Without
 *  the pin in the default that spelling is in no candidate at all, since `/signed-cmp` is the
 *  uncast one. A mask alone (gcc's own pick of the unsigned branch, kmc `selconst`) keeps the
 *  uncast default. */
export function spelledNonNegative(e: Expr, varType: VarTypes): boolean {
  return nonNegative(e, varType, false);
}

function nonNegative(e: Expr, varType: VarTypes, orXor: boolean): boolean {
  switch (e.k) {
    case 'const':
      return e.value >= 0 && e.value < 0x80000000;
    case 'un':
      return e.op === '!';
    case 'bin':
      if (e.op === '&') {
        return nonNegative(e.l, varType, orXor) || nonNegative(e.r, varType, orXor);
      }
      if (orXor && (e.op === '|' || e.op === '^')) {
        return nonNegative(e.l, varType, orXor) && nonNegative(e.r, varType, orXor);
      }
      return ['<', '<=', '>', '>=', '==', '!=', '&&', '||'].includes(e.op);
    case 'cast':
      return e.to.kind === 'int' && e.to.width < 32 && !e.to.signed;
    default: {
      const t = exprCType(e, varType);
      return t?.kind === 'int' && t.width < 32 && !t.signed;
    }
  }
}

/** Would C evaluate `l OP r` SIGNED, for an ordering compare the machine did unsigned? Both sides
 *  render as signed-promoting C (or as a type this env cannot see, which may be), neither is a
 *  pointer (C compares an address unsigned), and they are not both `nonNeg`. With the default,
 *  `provablyNonNegative`, a true answer means the C compares DIFFERENT values from the machine:
 *  the proof obligation, which `signedOverUnsignedCompare` asks of the finished tree.
 *  structure.ts also asks it with `spelledNonNegative` to place the `(u32)` pin. */
export function rendersSignedOverUnsigned(
  l: Expr,
  r: Expr,
  varType: VarTypes,
  nonNeg: (e: Expr, varType: VarTypes) => boolean = provablyNonNegative,
): boolean {
  const ptrSide = (x: Expr): boolean => {
    const t = exprCType(x, varType);
    return t?.kind === 'ptr' || t?.kind === 'array';
  };
  return (
    !ptrSide(l) &&
    !ptrSide(r) &&
    renderedIntSignedness(l, varType) !== false &&
    renderedIntSignedness(r, varType) !== false &&
    !(nonNeg(l, varType) && nonNeg(r, varType))
  );
}

/** Does the finished tree spell some unsigned compare (`Expr.unsignedCmp`) so that C evaluates it
 *  signed? Judged over the tree's own declarations, AFTER every pass that rewrites it: emission
 *  pins each compare it lowers, but a respell that substitutes an arm's value into an emitted
 *  compare (l3/unmerge.ts puts an `s16` global where a `u32` local stood) re-renders it without
 *  asking. A name the declarations do not hold — a global the symbol declarations type outside
 *  the tree — is not provably unsigned, so it counts: this errs toward withholding. */
export function signedOverUnsignedCompare(sfn: SFn): boolean {
  const env = declaredTypes(sfn);
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'bin' && e.unsignedCmp === true && rendersSignedOverUnsigned(e.l, e.r, env)) {
      return true;
    }
  }
  return false;
}

/** Does this write put a value that renders as a DEFINITELY-NON-POINTER C expression into a
 *  pointer-declared slot? — `v2 = a1 + v0` with `v2: u8 *`, a `return a0 + v0` from a
 *  pointer-returning function, a store through a pointer-element lvalue. The machine's register
 *  move says nothing about types; C does, and mwcc makes it an ERROR (gcc merely warns).
 *
 *  ONE question, TWO answers: the C family legalizes it with the reinterpret cast to the declared
 *  type (backend/cfamily.ts), Pascal has no reinterpret cast and declines LOUD (backend/pascal.ts).
 *  The question is shared so the two backends cannot come to disagree about WHICH writes are the
 *  hazard while still disagreeing about what to do with one.
 *
 *  A rendering the model cannot reach (a call, whose C type comes from a prototype outside the
 *  emitted function) is NOT the hazard: the answer has to be definite in the non-pointer
 *  direction. A type predicate so the cast site keeps its narrowing on the declared type. */
export function writesNonPointerIntoPointer(
  declared: IrType | undefined,
  value: Expr,
  varType: VarTypes,
): declared is Extract<IrType, { kind: 'ptr' }> {
  if (declared?.kind !== 'ptr') {
    return false;
  }
  const ct = exprCType(value, varType);
  return ct !== undefined && ct.kind !== 'ptr' && ct.kind !== 'array';
}

export function exprCType(e: Expr, varType: (name: string) => IrType | undefined): IrType | undefined {
  const rec = (x: Expr): IrType | undefined => exprCType(x, varType);
  switch (e.k) {
    case 'var':
    case 'postincr':
      return varType(e.name);
    // the value of an assignment expression has the type of its left operand (C89 3.3.16)
    case 'cellupdate':
      return rec(e.lv);
    // An integer literal spells as a plain C `int` — NEVER a pointer, whatever the value's
    // recovered type was. This is the exact gap the emission guard exists to bridge.
    case 'const':
      return T.s(32);
    case 'fconst':
      return isSingleBits(e.bits) ? T.f32() : T.f64();
    case 'cast':
      return e.to;
    // `-`/`~` yield the promoted integer; `!` yields int. None yields a pointer. A float negation
    // yields the float it negates, and an absolute value the precision its intrinsic returns.
    case 'un':
      return e.op === 'fabs' ? (e.returns === 64 ? T.f64() : T.f32()) : e.op === 'f-' ? rec(e.e) : T.s(32);
    case 'bin': {
      // Both operands are one float type (ir/verify.ts holds the IR op to that), so the left names it.
      if (FLOAT_BINOPS.has(e.op)) {
        return rec(e.l);
      }
      if (e.op === '+' || e.op === '-') {
        const l = rec(e.l);
        const r = rec(e.r);
        // C pointer arithmetic: ptr ± int is that pointer type; int + ptr commutes; ptr - ptr is
        // an integer; ptr + ptr is not C at all (unknowable — the emitter legalizes it away).
        // Anything else is the usual arithmetic int.
        const lp = l?.kind === 'ptr';
        const rp = r?.kind === 'ptr';
        if (lp && rp) {
          return e.op === '-' ? T.s(32) : undefined;
        }
        if (lp) {
          return l;
        }
        if (rp && e.op === '+') {
          return r;
        }
        return T.s(32);
      }
      // comparisons/logic yield int; *,/,%,&,|,^,<<,>> yield the arithmetic int.
      return T.s(32);
    }
    // A callee's C return type comes from a prototype OUTSIDE the emitted function (the
    // project ctx / C89 implicit int) — not derivable from the tree here.
    //
    // THE NODE MAY STILL CARRY ITS RANK, and that is a different question from its TYPE:
    // `exprIntWidth` reads the `wide64` stamp and answers 64 for a call whose callee the frontend
    // was told returns a pair. Nothing is read off it here, because the stamp is a width and this
    // owes its callers a full `IrType` — signedness included, which no source states. Widening
    // this to answer `s64` from the stamp would be a signedness claim nobody made, over the one
    // node every rendered function has; the rank-only reader is the honest half.
    case 'call':
      return undefined;
    case 'index': {
      // `base[idx]` / `*base`: the element type of the base's pointer/array type when the base
      // strides the access width AS RENDERED — otherwise the backend legalizes with a reinterpret
      // cast at the access width, so the access reads exactly the node's scalar type. TOTAL: an
      // index node always has a C type, because the carried width always yields a legal spelling.
      //
      // A STRUCT pointee is the dot-form exception: `arr[i]` on a `struct S *` base is a struct
      // VALUE (the array element under a `.field` access; its width is the struct STRIDE, its
      // legalization the tree-level struct cast) — falling through to the scalar default here
      // would type it `s96`-style garbage and make the field contract reject valid trees. The
      // node width must AGREE with the element size (when the struct declares one): a mismatch
      // means the stride channel is corrupt, so it types scalar and the field contract flags it.
      // A recovered struct declares no size, so the one other index on its pointer — a CAST VIEW of
      // a `castViews` field, `((u8 *)p)[1]` (structure/memory-access.ts `memAccess`) — is told apart by the
      // same rule that minted it, and reads its scalar.
      const bt = rec(e.base);
      // The element of a context-declared struct array (`gBgInfo[i]` under `.hOfs`). It also wins
      // over a SCALAR pointee, the bare-array spelling's note of the same name in `SFn.globals`,
      // since the candidate compiles against the declaration; a struct pointee still wins (l3/ast.ts
      // `baseElem` on precedence).
      if (e.float === true) {
        // a float access reads the float its base points at, or through the cast to one
        return scalarTypeForAccess(e.width, e.signed, true);
      }
      if (
        e.baseElem?.kind === 'struct' &&
        e.baseElem.size === e.width &&
        (bt === undefined ||
          (bt.kind === 'ptr' && bt.to.kind === 'int') ||
          (bt.kind === 'array' && bt.elem.kind === 'int'))
      ) {
        return e.baseElem;
      }
      if (
        bt?.kind === 'ptr' &&
        bt.to.kind === 'struct' &&
        (bt.to.size === undefined || bt.to.size === e.width) &&
        !(e.idx.k === 'const' && isCastView(bt.to, e.idx.value * e.width, e.width, e.signed, false))
      ) {
        return bt.to;
      }
      if (bt?.kind === 'ptr' && derefStrideOk(bt, e.width, e.signed)) {
        return bt.to;
      }
      if (bt?.kind === 'array' && derefStrideOk(bt, e.width, e.signed)) {
        return bt.elem;
      }
      return scalarTypeForAccess(e.width, e.signed);
    }
    case 'field': {
      // `base->name` (base: ptr-to-struct) or `base.name` (base: struct value, an array element,
      // or a union member's view).
      const bt = rec(e.base);
      return memberOf(bt?.kind === 'ptr' ? bt.to : bt, e.name)?.type;
    }
    case 'marker':
      return undefined;
    // `&gSym` is a pointer, but the global's type comes from the project headers — not knowable
    // here. Callers treat undefined conservatively (the deref of an addr is simplified away in
    // structure.ts before it reaches a legalization decision).
    case 'addr':
      return undefined;
  }
}
