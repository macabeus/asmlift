// THE GLOBAL-ACCESS ADDRESS DECOMPOSITION — the pure half of the symbol-map access spellings.
//
// Everything here is a function of an `Expr`, the map's declarations and a width: no structurer
// state, no naming walk, no loop context. It answers three questions the access spellings in
// structure.ts ask over and over — is this address `&gSym` plus something; does that something
// divide into whole elements; and do the terms of it name the DECLARED subscripts of a
// multidimensional array — and it answers them the same way for every caller, which is the point
// of the split: the rank-pinning fallback and the declared-subscript recovery share
// `bareArrayElement`, so the two cannot disagree about what a bare element spelling is. The same
// holds for what the map declares a named member to be (`ptrMemberDecl`), which the access folds
// and the pointer spelling (pointer-spelling.ts) both read.
import { type IrType, T } from '../ir/types';
import type { Expr } from '../l3/ast';
import {
  type DeclaredField,
  type SymbolInfo,
  type SymbolStructField,
  arrayInnerExtents,
  declaredFields,
  isArrayField,
  isBitfieldField,
  isPtrField,
  pointeeFields,
  symbolFieldType,
} from '../symbols';

// `&gSym`, possibly wearing the value-context integer cast the additive lowering adds
// (`(u32)&gSym` — see `ARITH_ROWS` in pointer-spelling.ts): both spell the same link-time
// constant, so the fold rules match through the cast and every access that CAN spell a named
// element still does.
// WIDTH 32 ONLY — a NARROWING cast (`(u8)&gSym`, from a zext/sext lowering) is a different
// VALUE (`addr & 0xFF`), and folding through it would read the named global at a wrong address
// (the adversarial round's probe: `*(u8*)(u8)&gSym` must keep its truncation, never become
// `*(u8*)&gSym` — let alone a confidently-named `gSym.field`).
export function addrIn(e: Expr): Extract<Expr, { k: 'addr' }> | null {
  if (e.k === 'addr') {
    return e;
  }
  if (e.k === 'cast' && e.to.kind === 'int' && e.to.width === 32 && e.e.k === 'addr') {
    return e.e;
  }
  return null;
}

// If `e` is a global address `&gSym` (optionally `+ index`), return the global name and the
// element index (byte residual divided by the access width). `&gSym` alone → idx const 0;
// `&gSym + i` → idx `i / width` (exact division only — a non-multiple residual is a mid-element
// access this whole-global spelling can't express, so it declines to null and the caller casts).
export function globalOf(e: Expr, width: number): { name: string; idx: Expr } | null {
  const gb = globalByteBase(e);
  if (gb === null) {
    return null;
  }
  const idx = elementIndex(gb.residual, width);
  return idx ? { name: gb.name, idx } : null;
}

/** The same split ONE step earlier: `&gSym` and the raw BYTE residual added to it, before the
 *  division into elements throws the individual terms away. The multidimensional recovery needs
 *  the terms — a row index is a term at the row's byte stride. */
export function globalByteBase(e: Expr): { name: string; residual: Expr } | null {
  const top = addrIn(e);
  if (top) {
    return { name: top.name, residual: { k: 'const', value: 0 } };
  }
  if (e.k === 'bin' && e.op === '+') {
    for (const [side, other] of [
      [e.l, e.r],
      [e.r, e.l],
    ] as const) {
      const addrSide = addrIn(side);
      if (addrSide) {
        return { name: addrSide.name, residual: other };
      }
    }
  }
  return null;
}

/** {@link globalOf} with the address any number of `+` down — FOR THE BARE-ARRAY SPELLING ONLY, the
 *  one consumer whose declaration says what the residual indexes. An interior address the lift
 *  rewrote as the object's plus a constant before the index was added (IDO's `addiu t, sp, 0x58`
 *  for the second of two copied arrays reaches the lift as `(u32)sp56 + 32 + v8`) has its object
 *  one `+` further down than globalByteBase looks. The sum's terms are flattened, exactly one of
 *  them an address, and the rest are the residual: its runtime terms in order and its constants
 *  summed into one trailing term (`v8 + 32`). Not for the cast forms, which keep the sum as written
 *  (`*(s8 *)((u32)sp0 + 3 + a0)`). `off` is the access's own displacement, summed into the same
 *  trailing constant. */
export function nestedGlobalOf(e: Expr, width: number, off: number): { name: string; idx: Expr } | null {
  const sum = nestedSum(e, off);
  if (sum === null || sum.bias % width !== 0) {
    return null;
  }
  const idx = sum.runtime === null ? { k: 'const' as const, value: 0 } : elementIndex(sum.runtime, width);
  return idx === null ? null : { name: sum.name, idx: addOffset(idx, sum.bias / width) };
}

/** {@link nestedGlobalOf} before the division into elements: the one address in a `+` sum of any
 *  depth and the BYTE residual beside it — the sum's runtime terms in order, then its constants and
 *  `off` as one trailing term — for {@link subscriptsFromExtents}, which reads a row off the terms.
 *  `(u32)sp0 + 2 + (i << 2)` is `sp0` and `(i << 2) + 2`. */
export function nestedByteBase(e: Expr, off: number): { name: string; residual: Expr } | null {
  const sum = nestedSum(e, off);
  if (sum === null) {
    return null;
  }
  const { name, runtime, bias } = sum;
  const residual: Expr =
    runtime === null
      ? { k: 'const', value: bias }
      : bias === 0
        ? runtime
        : { k: 'bin', op: '+', l: runtime, r: { k: 'const', value: bias } };
  return { name, residual };
}

/** The one flattening both read: the sum's one address, its runtime terms in order (null for
 *  none), and its constants summed with `off`. One copy, so the two cannot come to disagree about
 *  which term is the object. */
function nestedSum(e: Expr, off: number): { name: string; runtime: Expr | null; bias: number } | null {
  const terms: Expr[] = [];
  const flatten = (x: Expr): void => {
    if (x.k === 'bin' && x.op === '+') {
      flatten(x.l);
      flatten(x.r);
    } else {
      terms.push(x);
    }
  };
  flatten(e);
  const at = terms.filter((x) => addrIn(x) !== null);
  if (at.length !== 1) {
    return null;
  }
  const rest = terms.filter((x) => x !== at[0]);
  const bias = rest.reduce((n, x) => (x.k === 'const' ? n + x.value : n), off);
  const runtime = rest
    .filter((x) => x.k !== 'const')
    .reduce<Expr | null>((l, r) => (l === null ? r : { k: 'bin', op: '+', l, r }), null);
  return { name: addrIn(at[0])!.name, runtime, bias };
}

// THE one gate on the BARE-NAME array-global spelling (`gSym[i]` rather than `((T *)&gSym)[i]`),
// shared by the constant-offset and variable-index access paths so the two cannot disagree.
// Returns the `index` node's `lead` fragment when the bare form is spellable, or null to fall
// through to the always-valid `&gSym` cast form.
//
// Two facts are required, not one. The element WIDTH must match, as it always has. And the RANK
// must be SPELLABLE, because one subscript reaches an element only on a rank-1 array: on `u16
// g[4][0x400]`, `g[i]` is a ROW. Against the project's own header that is usually a type error,
// but where the row address flows into an integer context it is merely a warning and the emitted C
// then addresses a different object than the asm did — silently.
//
// A rank > 1 pins the leading dimensions at 0 and puts the whole flat element index in the last
// subscript (`g[0][i]`) — the same address arithmetic, and the idiom decomp sources themselves use
// when the split is not observable in the asm either (`gBgTilemapBufs[0][…]` in kleod,
// `gNatureStatTable[nature][…]` in pokeemerald). A rank the map states but cannot spell (an unknown
// inner extent) gets no bare form at all; `((T *)&gSym)[i]` is byte-identical and valid under ANY
// declaration, which is why it is the safe fallback. See symbols.ts arrayInnerExtents for why an
// ABSENT rank is read as 1 rather than as unknown.
//
// …and a CONSTANT subscript must name an element of the declaration, where it states its extent: a
// subscript past a rank-1 array's end (or before its start) is not an element of it, so it keeps
// the cast form, which states only the address. A runtime subscript is the access's own business —
// for a frame part, the audit that split it bounded the reach (frame-objects.ts `provenParts`).
export function bareArrayLead(si: SymbolInfo, width: number, signed: boolean, idx?: Expr): { lead?: Expr[] } | null {
  if (!bareArrayElement(si, width, signed)) {
    return null;
  }
  const extent = si.dims?.length === 1 ? si.dims[0] : undefined;
  if (idx?.k === 'const' && (idx.value < 0 || (typeof extent === 'number' && idx.value >= extent))) {
    return null;
  }
  const inner = arrayInnerExtents(si);
  return inner === null ? null : inner.length === 0 ? {} : { lead: inner.map((): Expr => ({ k: 'const', value: 0 })) };
}

/** The element half of the bare-name rule: the global is an ARRAY whose declared element the
 *  access reads WHOLE and with the declared extension. Shared by the rank-pinning fallback above
 *  and the declared-subscript recovery below, so the two cannot disagree about what they spell. */
export function bareArrayElement(si: SymbolInfo, width: number, signed: boolean): boolean {
  if (si.shape !== 'array' || si.elemSize !== width) {
    return false;
  }
  // An element the declaration context declares a POINTER (`elemPointer`, structure.ts) is read
  // whole by a word access, and its bare subscript is spelled as the pointer it is: the caller
  // casts a read of it to the integer the assembly reads and a value stored into it to `void *`
  // (structure.ts `pointerElementRead`, `intoPointerElement`), and types the name an array of
  // pointers (`bareElementType`), which the deref contract holds every reader to
  // (contracts.ts `assertDerefsTyped`).
  if (si.elemPointer === true) {
    return true;
  }
  // …and the element must be an INTEGER, `elemSigned` being the witness, as it is for a struct's
  // array member (symbols.ts `symbolFieldType`): DWARF states no signedness for an element that is no
  // base type, and the one such element of an integer's width that compiles bare is a POINTER.
  // `gArr[i] + 8` over `struct E *gArr[4]` adds eight `struct E`s where the asm adds eight bytes,
  // so an element whose kind is unknown keeps the cast, which reads it as the integer it was.
  if (si.elemSigned === undefined) {
    return false;
  }
  // …and the element must EXTEND the way the access does, for the same reason the width must
  // match: the bare spelling carries no cast, so the declared element type is the only thing in
  // the emitted C that says whether a sub-word read sign- or zero-fills. Against the DECLARED
  // signedness, defaulted exactly as the element type registered for the env is (noteGlobal, just
  // below) — a disagreement there makes the deref legalization wrap the base, and a leading
  // subscript has no room for that wrapping.
  //
  // The caller then falls through to `((T *)&gSym)[i]`, byte-identical under any declaration.
  return !(width < 4 && (si.elemSigned ?? false) !== signed);
}

/** The type a bare-array global is registered with for the type walk (`SymRenderCtx.noteGlobal`),
 *  as the pointer its name decays to: to the integer element, the sign defaulted as
 *  `bareArrayElement` reads it, or to a pointer where the element is one (`elemPointer`). `void *`
 *  stands for every pointer element: the walk reads no pointee off it, a read of it is cast to an
 *  integer and a store into it takes `(void *)`. */
export function bareElementType(si: SymbolInfo, width: number): IrType {
  return T.ptr(si.elemPointer === true ? T.ptr(T.void()) : T.int(width * 8, si.elemSigned ?? false));
}

// ── the DECLARED subscripts, recovered from the address arithmetic ───────────────────────────
//
// A rank-2 access the source wrote as `g[r][i]` reaches the element through `&g + r*rowBytes +
// i*elemSize`, and agbcc leaves those two terms SEPARATE (`lsl #0xb` and `lsl #0x1`, added). The
// flat spelling `((u16 *)&g)[r*1024 + i]` does not: it scales once (`lsl #0xa` then `lsl #0x1`),
// so the two are distinguishable in the asm and the term at the declared ROW stride is the
// evidence that the source named the row. bareArrayLead cannot use it — one subscript is all it
// spells, so a residual with a row term falls through to `*(T *)(… + (u32)&g)` — and that cast
// form is what this recovers the subscripts out of.
//
// THE EVIDENCE IS THE BYTE RESIDUAL, AND ONLY THE BYTE RESIDUAL — the refusal that keeps the
// paragraph above from being read backwards. An index ALREADY DIVIDED into elements (what
// arrayAccess holds, when the asm scaled the whole sum once at the end) is what BOTH spellings
// reduce to: `(r<<11) + (i<<1)` and `((r<<10) + i) << 1` differ only in where the element scale
// sits, which is exactly what the division removes. So this runs on the byte residual and
// arrayAccess does not call it — see the note at that site for what the two spellings measure.
// `packages/cli/test/matching/array-rank-variation.test.ts` compiles both halves of that.
//
// The recovered address is the SAME address either way (C scales `[r]` by the declared row size,
// which is the constant the arithmetic multiplied by), so this is a spelling, not a re-addressing.
//
// AND IT IS A VARIATION, NOT A DEFAULT — the evidence above says the residual carries a ROW, and it
// does not say which of the two spellings that reach it wrote one. The cast form this replaces
// (`*(T *)((r<<11) + (i<<1) + (u32)&g)`) compiles to the SAME shift structure and differs only in
// scheduling on agbcc, kmc and mwcc, and is byte-identical on IDO — where the flat sum is
// distributed into those same separate scales, so the premise above is a per-compiler fact and not
// a universal one. `spellDeclaredSubscripts` is the switch and `/flat-rank` the arm; see that
// option for the compiled table.

/** `residual` as a list of additively combined terms with their sign — `a + (b - c)` is
 *  `[+a, +b, -c]`. Only `+`/`-` are opened; anything else is one opaque term. */
function addTerms(e: Expr, sign: 1 | -1, into: { e: Expr; sign: 1 | -1 }[]): void {
  if (e.k === 'bin' && (e.op === '+' || e.op === '-')) {
    addTerms(e.l, sign, into);
    addTerms(e.r, e.op === '+' ? sign : (-sign as 1 | -1), into);
    return;
  }
  into.push({ e, sign });
}

/** `x` when `t` is the NON-CONSTANT value `x` scaled by exactly `stride` (`x * stride` or
 *  `x << log2(stride)`), else null. A constant term is never a recovered subscript: both
 *  spellings of a constant row index compile identically, so nothing referees the question. */
function scaledBy(t: Expr, stride: number): Expr | null {
  if (t.k !== 'bin') {
    return null;
  }
  if (t.op === '<<' && t.r.k === 'const' && t.r.value < 31 && 1 << t.r.value === stride && t.l.k !== 'const') {
    return t.l;
  }
  if (t.op === '*' && t.r.k === 'const' && t.r.value === stride && t.l.k !== 'const') {
    return t.l;
  }
  return null;
}

/** The leading subscripts of `si` recovered from the BYTE `residual`, plus what is left for the
 *  last one. The parameter is a byte residual by contract, not by convention: a residual already
 *  divided into elements carries no evidence about the row (see the header), so there is no unit
 *  to pass and no caller that could pass one.
 *
 *  REFUSES (falling back to the caller's existing spelling, which is byte-identical) when: the
 *  symbol is not an array of exactly this element; the declared rank is 1 or unspellable; any
 *  leading stride is not strictly larger than the one below it (an extent of 1 makes two
 *  positions indistinguishable, so the split would be a guess); NO term is a non-constant
 *  multiple of a leading stride (there is nothing to recover and today's answer already spells
 *  the same address) — unless `needRecovered` is false, as for a frame array declared by its rows
 *  (structure.ts `framePartDecls`), whose flat `sp0[i]` would be a row, exactly the array MEMBER's
 *  case in {@link subscriptsFromExtents}; or what remains does not divide into whole elements.
 *
 *  It does NOT refuse an unknown OUTERMOST extent (`dims: [null, 0x400]` — 8 symbols across the
 *  six vendored maps), and that is deliberate rather than an omission: only the INNER extents
 *  enter a stride, and declare.ts leaves the outermost dimension unsized in the emitted
 *  declaration either way (`extern u16 gRows[][1024];` for `[4,1024]` and for `[null,1024]`
 *  alike), so the recovered subscripts and the declaration they are read against agree and stride
 *  identically. There is therefore no guard on the outermost extent anywhere below, and its
 *  absence is the rule rather than a gap in it. */
export function declaredSubscripts(
  si: SymbolInfo,
  residual: Expr,
  width: number,
  signed: boolean,
  needRecovered = true,
): { lead: Expr[]; idx: Expr } | null {
  if (!bareArrayElement(si, width, signed)) {
    return null;
  }
  const inner = arrayInnerExtents(si);
  if (inner === null || inner.length === 0) {
    return null;
  }
  return subscriptsFromExtents(inner, residual, width, needRecovered);
}

/** THE split of a BYTE residual into a multidimensional array's subscripts, shared by the two
 *  declarations that can state a rank: a GLOBAL's ({@link declaredSubscripts}) and an array
 *  MEMBER's (memory-access.ts `pointeeElement`). One copy, because the two must not come to disagree
 *  about which term is a row.
 *
 *  `needRecovered` is the one place they legitimately differ, and it is a fact about the
 *  FALLBACK rather than about the arithmetic. For a global, a residual holding no term at a
 *  leading stride means there is nothing to recover, and today's flat `gSym[i]` already spells
 *  the very same address — so the split is refused and nothing is lost. An array MEMBER of a rank
 *  the project's own header declares has NO such fallback: `->x[i]` on a `u8 x[6][8]` is a ROW,
 *  which does not type-check, so the leading subscripts have to be spelled even when every one of
 *  them comes out the literal 0 (`->x[0][i]`, the same address the byte arithmetic reached).
 *
 *  REFUSES (null) when: any leading stride is not strictly larger than the one below it (an
 *  extent of 1 makes two positions indistinguishable, so the split would be a guess); a stride is
 *  not a safe integer; `needRecovered` and no term is a non-constant multiple of a leading stride;
 *  or what remains does not divide into whole elements. */
export function subscriptsFromExtents(
  inner: number[],
  residual: Expr,
  width: number,
  needRecovered: boolean,
): { lead: Expr[]; idx: Expr } | null {
  const strides: number[] = [];
  for (let p = 0; p < inner.length; p++) {
    strides.push(inner.slice(p).reduce((a, b) => a * b, width));
  }
  for (let p = 0; p < strides.length; p++) {
    if (!Number.isSafeInteger(strides[p]) || strides[p] <= (p + 1 < strides.length ? strides[p + 1] : width)) {
      return null;
    }
  }
  const terms: { e: Expr; sign: 1 | -1 }[] = [];
  addTerms(residual, 1, terms);
  const taken = new Set<number>();
  const free: boolean[] = [];
  const lead = strides.map((stride): Expr => {
    for (let i = 0; i < terms.length; i++) {
      const x = taken.has(i) || terms[i].sign !== 1 ? null : scaledBy(terms[i].e, stride);
      if (x) {
        taken.add(i);
        free.push(false);
        return x;
      }
    }
    free.push(true);
    return { k: 'const', value: 0 };
  });
  if (needRecovered && taken.size === 0) {
    return null;
  }
  // A residual left wholly CONSTANT is one address however it is split, so it is spelled inside the
  // declared extents where it fits: down through the leading subscripts no term rode, each in its
  // own extent, the column last (`[i][1][3]` for `i * 12 + 7` on a `[2][3][4]`, not `[i][0][7]`).
  // A constant that cannot fit, as past a row a term holds (`[i][15]` on an `[6][8]`), stays the
  // column it was: a row carried there is another object on agbcc.
  const rest = terms.every((t, i) => taken.has(i) || t.e.k === 'const')
    ? terms.reduce((a, t, i) => (taken.has(i) || t.e.k !== 'const' ? a : a + t.sign * t.e.value), 0)
    : 0;
  if (rest > 0 && Number.isSafeInteger(rest)) {
    let left = rest;
    const rows = lead.map((e, p): Expr | null => {
      if (!free[p]) {
        return e;
      }
      const q = Math.floor(left / strides[p]);
      left -= q * strides[p];
      return p === 0 || q < inner[p - 1] ? { k: 'const', value: q } : null;
    });
    const col = left / width;
    if (left !== rest && rows.every((r) => r !== null) && Number.isInteger(col) && col < inner[inner.length - 1]) {
      return { lead: rows as Expr[], idx: { k: 'const', value: col } };
    }
  }
  let sum: Expr = { k: 'const', value: 0 };
  for (const [i, t] of terms.entries()) {
    sum = taken.has(i)
      ? sum
      : sum.k === 'const' && sum.value === 0 && t.sign === 1
        ? t.e
        : { k: 'bin', op: t.sign === 1 ? '+' : '-', l: sum, r: t.e };
  }
  const idx = elementIndex(sum, width);
  return idx === null ? null : { lead, idx };
}

// A BYTE residual read as an ELEMENT index of `elemSize`-wide elements, or null when it is not one
// — the residual then addresses mid-element and no whole-element spelling can express it, so the
// caller falls through to the honest cast forms. THE one copy of the rule, indexing the
// `&gSym`-based array spelling: width 1 → the byte residual IS the index; wider → a constant
// residual must divide exactly, and a non-constant one must already be element-scaled
// (`i * elemSize` / `i << log2(elemSize)`), which is exactly what the asm's own index scaling
// produced.
export function elementIndex(residual: Expr, elemSize: number): Expr | null {
  if (elemSize === 1) {
    return residual;
  }
  if (residual.k === 'const') {
    return residual.value % elemSize === 0 ? { k: 'const', value: residual.value / elemSize } : null;
  }
  if (residual.k === 'bin' && (residual.op === '*' || residual.op === '<<')) {
    const factor =
      residual.op === '<<'
        ? residual.r.k === 'const'
          ? 1 << residual.r.value
          : 0
        : residual.r.k === 'const'
          ? residual.r.value
          : 0;
    if (factor === elemSize) {
      return residual.l;
    }
  }
  return null;
}

/** `idx + n` with a constant fold, `idx` itself for n 0 — the one place an access's memory-operand
 *  displacement joins the subscript it was always part of. */
export function addOffset(idx: Expr, n: number): Expr {
  if (n === 0) {
    return idx;
  }
  return idx.k === 'const'
    ? { k: 'const', value: idx.value + n }
    : { k: 'bin', op: '+', l: idx, r: { k: 'const', value: n } };
}

/** May a member be NAMED by an access of this direction, given the qualifiers on its declaration?
 *  The named spelling REPLACES a cast through `(u8 *)`, which carries no qualifier at all, so a
 *  qualifier the name reintroduces changes what the compiler emits:
 *    • `volatile` makes the access observable — the load may no longer be folded or reordered,
 *      which is a different instruction sequence (measured: 6 insns where the cast form was 5);
 *    • `const` under a STORE is a hard error, where the cast form merely cast the qualifier away.
 *  Either way the honest spelling is the cast form, so the member simply is not nameable here. */
export function memberQualsAllow(f: SymbolStructField, containerConst: boolean | undefined, isStore: boolean): boolean {
  if (f.volatile) {
    return false;
  }
  return !(isStore && (f.const || containerConst));
}

/** The member a `width`-byte access at byte `byte` of a struct global names, `gSym.member`: one at
 *  that offset and of that size, no array or bitfield, whose qualifiers allow the access, and, for
 *  a SIGNED narrow load, whose declared type is signed. An ARRAY member would match a byte access by
 *  (offset, size) and spell `.x`, which is not an lvalue of that width; a plain read of a
 *  BITFIELD's bytes is not a read of its bits; a signed narrow load (agbcc's `ldrsh r0,[r0,r1]`
 *  for `(s16)gS.m`) named as a `u16` member reads another value, which no operator says to cast
 *  back. An UNSIGNED narrow load of a signed member is the member under a cast to the load's type
 *  (`structMemberRead`), which every compiler here reads with the unsigned load. A word load
 *  carries no extension, and the C type walk casts a member of the other signedness where an
 *  operator needs one (`(s32)gS.w >> 3`). */
export function structMemberAt(
  si: SymbolInfo,
  byte: number,
  width: number,
  isStore: boolean,
  signed: boolean,
): DeclaredField | undefined {
  if (si.shape !== 'struct') {
    return undefined;
  }
  const extendsAs = (x: DeclaredField): boolean => {
    const t = symbolFieldType(x);
    return isStore || width >= 4 || !signed || (t.kind === 'int' && t.signed);
  };
  const f = declaredFields(si.layout)?.find(
    (x) => x.offset === byte && x.size === width && !isArrayField(x) && !isBitfieldField(x) && extendsAs(x),
  );
  return f !== undefined && memberQualsAllow(f, si.const, isStore) ? f : undefined;
}

/** A load or store of `width` bytes at byte `byte` of the struct global `name`, spelled as the
 *  member `structMemberAt` finds: `gS.m`, or `(u8)gS.c` where an unsigned narrow load reads a
 *  signed member. The bare member there would sign-extend (`return gS.c;` for agbcc's `ldrb`
 *  alone), and the byte's own cast folds into a pool word of its own (`.word gS+0x5`) where
 *  agbcc reads `(u8)gS.c` and `gS.c` alike against the bare `gS`. */
export function structMemberRead(
  si: SymbolInfo,
  name: string,
  byte: number,
  width: number,
  isStore: boolean,
  signed: boolean,
): Expr | undefined {
  const f = structMemberAt(si, byte, width, isStore, signed);
  if (f === undefined) {
    return undefined;
  }
  const field: Expr = { k: 'field', base: { k: 'var', name }, name: f.name, dot: true };
  const t = symbolFieldType(f);
  return !isStore && width < 4 && !signed && t.kind === 'int' && t.signed
    ? { k: 'cast', to: T.u(width * 8), e: field }
    : field;
}

/** The members a symbol's declaration seats: a struct global's own, or a pointer global's
 *  pointee's. */
export interface MemberLookup {
  fieldsOf(name: string): DeclaredField[] | null;
}

/** {@link MemberLookup.fieldsOf} over `info`, MEMOIZED per symbol. `declaredFields` validates every
 *  member and returns a fresh sorted copy on every call, and pointer-spelling.ts's `roleOf`
 *  asks it for every member operand of every arithmetic op lowered, so an uncached lookup is an
 *  O(n log n) allocation on a hot path — inside a `structure()` a ranked run repeats once per
 *  candidate, 17,856 times on the largest fan. */
export function memoFieldsOf(info: (name: string) => SymbolInfo | undefined): MemberLookup['fieldsOf'] {
  const cache = new Map<string, DeclaredField[] | null>();
  return (name) => {
    const hit = cache.get(name);
    if (hit !== undefined) {
      return hit;
    }
    const si = info(name);
    const fields =
      si?.shape === 'struct' ? declaredFields(si.layout) : si?.shape === 'pointer' ? pointeeFields(si.pointee) : null;
    cache.set(name, fields);
    return fields;
  };
}

/** The map member a `field` node NAMES, or null when it names none — THE one resolver for "what
 *  does the declaration say about this member", for rules that must reason about a member's type
 *  after the access rules have already spelled it. Both named spellings resolve, through the same
 *  shared gate their spelling passed: `gSym.member` off a struct global's {@link declaredFields},
 *  `gPtr->member` off the pointee's ({@link pointeeFields}). A synthesized `field_K` — the
 *  recovered-struct spelling, which no map declares — resolves to null, and so does any base that
 *  is not a map-shaped global, which is what makes every caller refuse rather than guess.
 *
 *  The pointee arm reaches only what the MAP lets it: `pointeeAccess` gates every `gPtr->member`
 *  spelling on `spellsAccessType(f.signed, …)`, so a pointer field declaring no signedness — which
 *  is every one in the corpus's vendored maps — is never named, and a pointer read one indirection
 *  down spells `((s32 *)gQ)[1]`. That is a fact about those maps, not about this code: `SymbolMap`
 *  is a caller-supplied input, and one field flips it (`signed: true` on a 4-byte pointer member
 *  of a pointee yields `(u8 *)gQ->pInner`, cast and all, pinned in pointer-members.test.ts). So
 *  the arm is live and tested, and the byte-arithmetic rule that reads this answer is correct for
 *  it — where resolving a pointee member to null would reopen the double-scaling hole silently. */
export function declaredMemberOf(x: Expr, sym: MemberLookup | undefined): DeclaredField | null {
  if (x.k !== 'field' || x.base.k !== 'var' || sym === undefined) {
    return null;
  }
  return sym.fieldsOf(x.base.name)?.find((f) => f.name === x.name) ?? null;
}

/** The map member a `field` node names when the declaration makes it a POINTER — {@link
 *  isPtrField} being the shared two-fact test, so this and the synthesized declaration cannot
 *  disagree about what a member is. */
export function ptrMemberDecl(x: Expr, sym: MemberLookup | undefined): DeclaredField | null {
  const f = declaredMemberOf(x, sym);
  return f !== null && isPtrField(f) ? f : null;
}
