// asmlift — the SHARED C-family spelling. The L3 AST is language-neutral for the C-family:
// expression/statement nodes are neutral, and TYPE SPELLING is a backend decision (`cType`
// here, `pasType` in the Pascal backend). The empirical fact grounding the sharing: a
// CodeWarrior member function's BODY is byte-identical to the same C with `this` as an
// explicit pointer — so the C++ backend reuses this body spelling VERBATIM and owns only its
// DIVERGENT surface (the mangled/scoped signature, references, `this`).
//
// THE SEAM, stated as what it means rather than as a list that rots: a C-family backend owns its
// SIGNATURE LINE and — for C++, whose member access spells differently — a leaf hook. Everything
// below the signature is this file's: declarations, statements, expressions, precedence, the
// legalizing casts, and the recovered-struct declaration spelling (which is why that lives here
// too, shared with the scoring layer's synthesized declarations so the two cannot drift).
import { doubleLiteral, floatLiteral, isSingleBits } from '../ir/float-bits';
import { IrType, T, scalarTypeForAccess, typeEquals, typeToString } from '../ir/types';
import { BinOp, Expr, InitAddress, SFn, SStatic, Stmt, caseGotoViolation, dotBase } from '../l3/ast';
import { foldConstantImages } from '../l3/constinit';
import { nameVariables } from '../l3/names';
import { type PrintPolish, polishTree } from '../l3/polish';
import { compoundSum } from '../l3/polish/compound';
import { legalizePointerCells } from '../l3/ptrcell';
import { orderSlotLocals } from '../l3/slotorder';
import {
  type PrintEnv,
  arithConversionSignedness,
  assertsVolatile,
  declaredTypes,
  derefStrideOk,
  exprCType,
  exprIntWidth,
  printEnv,
  renderedIntSignedness,
  writesNonPointerIntoPointer,
} from '../l3/typing';
import { spellableType } from '../proto';
import { append } from './lines';

// C operator precedence (lower binds tighter). Used to emit MINIMAL parentheses. Shared: C++ has
// the same precedence for these operators.
const PREC: Record<BinOp, number> = {
  'f*': 3,
  'f/': 3,
  'f+': 4,
  'f-': 4,
  'f<': 6,
  'f<=': 6,
  'f>': 6,
  'f>=': 6,
  'f==': 7,
  'f!=': 7,
  '*': 3,
  '/': 3,
  '/u': 3, // the unsigned twins spell as C's `/` and `%` (see C_SPELLING) — same precedence
  '%': 3,
  '%u': 3,
  '+': 4,
  '-': 4,
  '<<': 5,
  '>>': 5,
  '>>>': 5, // spells as C's `>>` — same precedence
  '<': 6,
  '<=': 6,
  '>': 6,
  '>=': 6,
  '==': 7,
  '!=': 7,
  '&': 8,
  '^': 9,
  '|': 10,
  '&&': 11,
  '||': 12,
};

/** The signedness-carrying operator pairs and the ONE C token each pair shares (l3/ast.ts BinOp).
 *  Membership here is what makes an operator's operands get pinned; every other operator prints
 *  its own symbol and needs no cast, because C's own rules for it are sign-blind or already
 *  agree. */
const C_SPELLING: Partial<Record<BinOp, { token: string; signed: boolean }>> = {
  '>>': { token: '>>', signed: true },
  '>>>': { token: '>>', signed: false },
  '/': { token: '/', signed: true },
  '/u': { token: '/', signed: false },
  '%': { token: '%', signed: true },
  '%u': { token: '%', signed: false },
};

/** The float operators (l3/ast.ts BinOp) spell as C's own tokens and take no operand pin: C's
 *  arithmetic over two floats is the IEEE operation the machine did, and its relations over two
 *  floats are the IEEE compares — false on a NaN, `!=` true. */
const FLOAT_TOKEN: Partial<Record<BinOp, string>> = {
  'f+': '+',
  'f-': '-',
  'f*': '*',
  'f/': '/',
  'f<': '<',
  'f<=': '<=',
  'f>': '>',
  'f>=': '>=',
  'f==': '==',
  'f!=': '!=',
};

/** Spell a recovered type in the decomp C-family typedef vocabulary (`s32`/`u32`/`u8`/`T *`). */
export function cType(t: IrType): string {
  if (t.kind === 'ptr') {
    return `${cType(t.to)} *`;
  }
  if (t.kind === 'struct') {
    return t.declared ?? `struct ${t.name}`;
  }
  // Declared inline, where the struct member that holds it is declared (ir/types.ts).
  if (t.kind === 'union') {
    return `union { ${t.members.map((m) => `${cDeclare(m.type, m.name)};`).join(' ')} }`;
  }
  if (t.kind === 'array') {
    return `${cType(t.elem)}[${t.count}]`;
  } // ill-formed as a prefix; use cDeclare
  // The C89 KEYWORDS, not the `f32`/`f64` typedefs a decomp project declares: the candidate prelude
  // (`C_TYPEDEFS`) holds the integer family only, and a keyword needs no declaration in any
  // translation unit — so no project context that already typedefs `f32` can collide with it.
  // A float of no stated precision compiles the same under either keyword; `float` is its spelling.
  if (t.kind === 'float') {
    return t.width === 64 ? 'double' : 'float';
  }
  return typeToString(t); // s32 / u32 / u8 / unk32 (treated as s32 upstream)
}

/** Declare a name of a given type, C declarator rules: an array puts its length AFTER the name
 *  (`u8 _pad[4]`), a pointer binds its `*` to the declarator (`void *p`), everything else is
 *  the prefix `cType name`. A NESTED array spells every extent after the name in declaration
 *  order (`u8 unk8[6][8]`) — one declarator, not an element type that is itself an array, which
 *  C has no syntax for and `cType` marks ill-formed as a prefix. */
export function cDeclare(t: IrType, name: string): string {
  if (t.kind === 'array') {
    const extents: number[] = [];
    let e: IrType = t;
    while (e.kind === 'array') {
      extents.push(e.count);
      e = e.elem;
    }
    return `${cType(e)} ${name}${extents.map((n) => `[${n}]`).join('')}`;
  }
  if (t.kind === 'ptr') {
    return `${cType(t.to)} *${name}`;
  }
  return `${cType(t)} ${name}`;
}

/** One field of a rendered struct declaration — the minimal input shape shared by the two
 *  producers of `struct N { ... };` text: the backend's recovered structs (SFn.structs, whose
 *  StructType fields already carry pads as real `u8[N]` members) and the cli's map-layout
 *  declaration synthesis (declare.ts, which seats fields at exact offsets by interleaving pad
 *  fields itself). `volatile` is the MMIO member idiom (`volatile u16 gain;`) — only the
 *  map-derived synthesis sets it today; recovered structs never do. */
export interface StructFieldDecl {
  name: string;
  type: IrType;
  volatile?: boolean;
  /** bitfield width — spells `u32 name : n;` (the map-layout synthesis is the only producer) */
  bits?: number;
}

/** THE struct-declaration spelling — every `struct N { ... };` asmlift recovers or synthesizes
 *  comes from here, so the backend's recovered-struct decls and the scoring layer's synthesized
 *  decls cannot drift apart. A struct the headers own is transcribed from their declaration
 *  instead (declare.ts `declaredStructDecl`). One line, fields in caller order (the type is
 *  self-describing: padding is the caller's discipline, already present as real fields). */
export function renderStructDecl(name: string, fields: StructFieldDecl[]): string {
  const one = (f: StructFieldDecl) =>
    `${f.volatile ? 'volatile ' : ''}${cDeclare(f.type, f.name)}${f.bits !== undefined ? ` : ${f.bits}` : ''};`;
  return `struct ${name} { ${fields.map(one).join(' ')} };`;
}

// A LEAF hook lets a C-family backend override how a `var` or `index` node spells WITHOUT
// re-implementing precedence, parenthesization, or statement structure. It returns the
// replacement text, or null to fall through to the default C spelling — how the C++ backend
// renders member access (`this->x` as bare `x`, `o->x`) over the exact same printer the C
// backend uses. The default (no hook) is byte-identical C.
export type LeafHook = (e: Expr, rec: (e: Expr, p: number) => string) => string | null;

/** C-FAMILY LEGALIZATION (owned here, per the width-carrying `index` node contract in l3/ast.ts):
 *  the BASE an `index` node prints through — a deref whose base does not render as a pointer/array
 *  STRIDING the access width is spelled through the honest reinterpret cast at that width, the
 *  machine semantics of the access. Materialized as a synthetic cast node so the spelling (text,
 *  precedence, parens) is exactly that of a tree-level cast, and returns the base UNCHANGED (===)
 *  when no cast is needed, which is what the multidimensional guard tests.
 *
 *  AND IT CARRIES THE QUALIFIER. In C the access takes the OUTER type, so a plain cast over a
 *  base the tree declared volatile spells an MMIO access the compiler may CSE, reorder or drop —
 *  `((s32 *)(volatile u16 *)0x4000208)[i]` reads once where `((volatile s32 *)0x4000208)[i]`
 *  reads twice (agbcc 2.9-arm-000512, `-O2 -mthumb-interwork -Wimplicit -fhex-asm
 *  -fprologue-bugfix`), and referring to a volatile object through a non-volatile lvalue is
 *  undefined behaviour (C99 6.7.3p5). */
function legalizedIndexBase(ix: Extract<Expr, { k: 'index' }>, vt: PrintEnv): Expr {
  // `baseElem` states the element type the base's own DECLARATION gives it, where the type walk
  // cannot reconstruct one (a map-declared array MEMBER — see l3/ast.ts). It is a FALLBACK, not an
  // override, and the order is the whole guard: the walk reads the tree in front of it, so
  // wherever it answers at all it is the better answer and the stated one is not consulted.
  // Inverted (`declared ?? walked`), a stale statement would stand — `derefStrideOk` cannot catch
  // one, because it tests the STATED type against the access width and never against the base.
  // No pass carries a statement onto a foreign base today (each refuses a `field` base by its own
  // predicate: basecse `isHoistableBase`, scopebase/argbase `eligible`, nearbase's untouched
  // `field` subtree, reindex's `base.k === 'var'`), but `mapExprChildren` spreads the field across
  // an arbitrary base substitution, so that is five accidents rather than a check. This ordering
  // is the check. Measured: zero test moves either way.
  if (ix.whole === true) {
    return ix.base;
  }
  const declared = ix.baseElem !== undefined ? T.ptr(ix.baseElem) : undefined;
  // …and a base declared with its rows (`u16 sp0[6][2]`, a frame array structure.ts
  // `framePartDecls` declares) strides its element once the leading subscripts take them off.
  // This is the THIRD of `lead`'s routes to a striding base (the `index` case below names all
  // three; structure/memory-access.ts `pointeeElement` says why the other two cannot take it).
  let walked = exprCType(ix.base, vt.type);
  for (const _ of ix.lead ?? []) {
    const row = walked?.kind === 'array' ? walked.elem : walked?.kind === 'ptr' ? walked.to : undefined;
    if (row?.kind !== 'array') {
      break;
    }
    walked = row;
  }
  return derefStrideOk(walked ?? declared, ix.width, ix.signed, ix.float === true)
    ? ix.base
    : {
        k: 'cast',
        to: T.ptr(scalarTypeForAccess(ix.width, ix.signed, ix.float === true)),
        ...(assertsVolatile(ix.base, vt) ? { volatile: true as const } : {}),
        e: ix.base,
      };
}

/** The integer cast that PINS an operand's signedness, AT THE OPERAND'S OWN RANK.
 *
 *  The width is not a constant: `(s32)a / (s32)b` over two `s64`s does not pin a signedness, it
 *  truncates the operation to 32 bits and calls a different helper than the machine did. So the
 *  rank comes from `exprIntWidth`, which is total and answers 64 only where it can prove it.
 *
 *  An existing integer cast AT THE SAME WIDTH is REPLACED rather than wrapped — `(u32)(s32)&g` and
 *  `(u32)&g` are the same bytes, and the arithmetic rules upstream do emit that inner cast
 *  (structure/pointer-spelling.ts ARITH_ROWS). A cast at a DIFFERENT width is a narrowing the
 *  source wrote and must be kept. The replacement CARRIES the qualifier: re-typing a `volatile`
 *  cast without it drops an assertion the differ cannot referee the loss of, which is why
 *  l3/initfirst.ts's `stripWideIntCast` refuses the same peel one pass over. */
function recastInt(x: Expr, signed: boolean, width: 32 | 64): Expr {
  const replaced = x.k === 'cast' && x.to.kind === 'int' && x.to.width === width ? x : undefined;
  return {
    k: 'cast',
    to: T.int(width, signed),
    ...(replaced?.volatile === true ? { volatile: true as const } : {}),
    e: replaced ? replaced.e : x,
  };
}

/** C-FAMILY OPERAND-SIGNEDNESS LEGALIZATION, the same discipline as the deref cast one operator
 *  over. The tower keeps the signedness-carrying pairs apart (`>>>` logical / `>>` arithmetic,
 *  `/u` `%u` unsigned / `/` `%` signed); C spells each pair with ONE token and picks between them
 *  from the operand types. So the operands must be made to carry the choice, or an `shr_u`
 *  recompiles to `asr` where the target has `lsr` AND evaluates differently
 *  (`*(u8 *)&g << 30 >> 30` promotes to `int`, so a 2-bit field holding 2 comes out -1), and a
 *  `udiv` calls `__divsi3` where the target called `__udivsi3`.
 *
 *  (engine.ts's zext fold covers the same hazard for widths C can NAME, by folding the whole
 *  shift pair to a cast op. Every other extract width — every bitfield read — lands here.)
 *
 *  A SHIFT and a DIVIDE read their operands differently, so the pin does too. A SHIFT takes the
 *  type of its left operand alone, and the cast goes on unless that operand PROVABLY renders as
 *  the op needs (renderedIntSignedness's header carries the rule for reading `undefined`).
 *
 *  A DIVIDE takes the usual arithmetic conversions over BOTH operands, where unsigned wins at
 *  equal rank, so the question is what the PAIR renders as. Once the pair renders wrong the two
 *  directions cost differently: unsigned takes ONE cast, which carries the whole operation, while
 *  signed has to pin EVERY operand short of a proof, because one unsigned side is enough to make
 *  the division unsigned. Verified by compiling: `((u32)a / b) / 7` calls `__udivsi3` twice,
 *  `(s32)((u32)a / b) / 7` calls `__udivsi3` then `__divsi3`. */
function pinnedOperands(e0: Extract<Expr, { k: 'bin' }>, wantSigned: boolean, vt: PrintEnv): [Expr, Expr] {
  // A shift reads its LEFT operand's rank; a divide reads the wider of the two, which is what the
  // usual arithmetic conversions make the operation's own rank.
  if (e0.op === '>>' || e0.op === '>>>') {
    const w = exprIntWidth(e0.l, vt.type);
    return [renderedIntSignedness(e0.l, vt.type) === wantSigned ? e0.l : recastInt(e0.l, wantSigned, w), e0.r];
  }
  if (arithConversionSignedness(e0.l, e0.r, vt.type) === wantSigned) {
    return [e0.l, e0.r];
  }
  const w = exprIntWidth(e0.l, vt.type) === 64 || exprIntWidth(e0.r, vt.type) === 64 ? 64 : 32;
  const pinSigned = (x: Expr): Expr => (renderedIntSignedness(x, vt.type) === true ? x : recastInt(x, true, w));
  return wantSigned ? [pinSigned(e0.l), pinSigned(e0.r)] : [recastInt(e0.l, false, w), e0.r];
}

/** Does passing `a` to a parameter declared `to` take a conversion C++ will not make implicitly?
 *  Three do, and C makes each of them implicitly, so the cast spells the conversion C would have
 *  made and the compiled code is C's: an object pointer to a pointer of another pointee (a conversion
 *  to `void *`, or one that only adds a qualifier, is implicit in C++ too), an integer to a pointer
 *  (the literal `0` is the one integer that converts), and a pointer (an address or an array too)
 *  to an integer. Only reached on a function compiled as C++ (`SFn.dialect`), or by a C front end
 *  that refuses the same three (`SFn.strictConversions` — mwcc). */
function argConversion(a: Expr, to: string, vt: PrintEnv): boolean {
  const from = exprCType(a, vt.type);
  // qualifiers never decide it: a `T * const` parameter is a pointer parameter
  const bare = to
    .replace(/\b(?:const|volatile)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (bare.endsWith('*')) {
    if (a.k === 'const' && a.value === 0) {
      return false;
    }
    if (from?.kind !== 'ptr') {
      return true;
    }
    return bare !== 'void *' && bare !== cType(from).replace(/\s+/g, ' ').trim();
  }
  // an address is a pointer, and so is an array, which decays: mwcc refuses `f(sp8)` of a `u8 sp8[8]`
  // into an `s32` parameter, an "illegal implicit conversion" of `unsigned char[8]` to `int` (compiled)
  return a.k === 'addr' || from?.kind === 'ptr' || from?.kind === 'array';
}

/** The unqualified pointer a `const` static's address is spelled as where it reaches a place that
 *  converts it implicitly — an argument, an assigned or stored value, a returned one — or null for
 *  any other expression. The static is `const` because the target holds it in read-only data, not
 *  because the source's pointer types say so: mwcc rejects the implicit `const u8[4]` → `u8 *` a
 *  bare `g(tbl)` makes (compiled), and a pointer cast changes no instruction. */
function constEscape(e: Expr, vt: PrintEnv): IrType | null {
  if (e.k === 'addr' && vt.constStatic(e.name)) {
    const t = vt.type(e.name);
    return t === undefined ? null : T.ptr(t.kind === 'array' ? t.elem : t);
  }
  if (e.k === 'bin' && (e.op === '+' || e.op === '-')) {
    return constEscape(e.l, vt) ?? (e.op === '+' ? constEscape(e.r, vt) : null);
  }
  return null;
}

/** `e` printed where C converts it implicitly, with a `const` static's address cast (constEscape). */
function printConverted(e: Expr, vt: PrintEnv, leaf?: LeafHook): string {
  const to = constEscape(e, vt);
  return to === null ? printExpr(e, 99, vt, leaf) : `(${cType(to)})${printExpr(e, 2, vt, leaf)}`;
}

function printExpr(e: Expr, parentPrec: number, vt: PrintEnv, leaf?: LeafHook): string {
  const rec = (x: Expr, p: number) => printExpr(x, p, vt, leaf);
  if (leaf) {
    const s = leaf(e, rec);
    if (s !== null) {
      return s;
    }
  }
  switch (e.k) {
    case 'var':
      return e.name;
    case 'const':
      return e.hex === true ? `0x${e.value.toString(16)}` : String(e.value);
    // a negative literal is a prefix `-`, and parenthesizes where one would (`un` below)
    case 'fconst': {
      const s = isSingleBits(e.bits) ? floatLiteral(e.bits) : doubleLiteral(e.bits);
      return parentPrec < 2 && s.startsWith('-') ? `(${s})` : s;
    }
    case 'addr': {
      // `&gSym` — the address of a named global or of a frame-local object. A prefix operator;
      // parenthesizes under a POSTFIX parent like the other prefix forms.
      //
      // AN ARRAY DECAYS INSTEAD, and the declared type is what says so, which is why the decision
      // is here rather than on the node: `&` on `u8 sp0[16]` spells a `u8 (*)[16]` — a different
      // type for the same byte, which every typed pointer parameter rejects (`passing arg 1 from
      // incompatible pointer type`) — where the bare name is the `u8 *` the machine produced.
      // Compiled both ways, the object is identical, so the `&` buys a diagnostic and nothing
      // else. An identifier binds tighter than every parent, so the decayed form never
      // parenthesizes. A name this env cannot type keeps the `&`: an unknown shape is not an
      // array, and dropping the operator on a scalar would spell its value.
      if (vt.type(e.name)?.kind === 'array') {
        return e.name;
      }
      const g = `&${e.name}`;
      return parentPrec < 2 ? `(${g})` : g;
    }
    case 'call': {
      // Through the pointer type the address is declared with, where one is proven: the arguments
      // convert as that prototype says, as a named callee's declaration converts them.
      const through = typeof e.fn !== 'string' && e.pointerType !== undefined ? e.pointerType : undefined;
      if (typeof e.fn !== 'string' && through === undefined) {
        // An unprototyped pointer to a function returning the call's own rank: C passes each
        // argument as its promoted self, which is what a call with no declaration passes.
        const ret = cType(T.int(e.wide64 ? 64 : 32, true));
        return `((${ret} (*)())${rec(e.fn, 2)})(${e.args.map((a) => printConverted(a, vt, leaf)).join(', ')})`;
      }
      if (e.sret !== undefined) {
        throw new Error(`the call to '${e.fn}' returns a struct through memory and is spelled only as a statement`);
      }
      const declared = typeof e.fn === 'string' ? vt.declaredArgs(e.fn) : vt.pointerArgs(e.pointerParams ?? []);
      const fn = typeof e.fn === 'string' ? e.fn : `((${through})${rec(e.fn, 2)})`;
      return `${fn}(${e.args
        .map((a, i) => {
          const to = declared?.[i];
          // A parameter type this cannot spell is an object pointer (target.ts `declaredArgTypes`),
          // reached through `void *` from an argument whose own type is known to differ — a value
          // this function types, or the address of an object it declares (a static) — never from
          // `&gW` of a global only the project declares, which may already be the parameter's type.
          const opaque = to !== undefined && !spellableType(to);
          const typed = exprCType(a, vt.type) !== undefined || (a.k === 'addr' && vt.type(a.name) !== undefined);
          return to !== undefined && (!opaque || typed) && argConversion(a, to, vt)
            ? `(${opaque ? 'void *' : to})${rec(a, 2)}`
            : printConverted(a, vt, leaf);
        })
        .join(', ')})`;
    }
    // `v++` / `v--`. Postfix over a bare identifier, so it binds tighter than every parent and
    // never self-parenthesizes.
    case 'postincr':
      return `${e.name}${e.by === 1 ? '++' : '--'}`;
    // `--lv` / `++lv`, or `(lv -= k)` / `(lv += k)` for any other step (l3/preincr.ts says why never
    // `lv = lv - k`). The operand is a memory access, printed as a store's target is; a node whose
    // `lv` a pass turned into anything else has no lvalue to update, and is refused rather than
    // printed as an update of a value.
    case 'cellupdate': {
      if (e.lv.k !== 'index' && e.lv.k !== 'field') {
        throw new Error(`c backend: a cell update of a '${e.lv.k}', which is no memory access`);
      }
      if (e.by === 1 || e.by === -1) {
        const s = `${e.by === 1 ? '++' : '--'}${rec(e.lv, 2)}`;
        return parentPrec < 2 ? `(${s})` : s;
      }
      if (!Number.isInteger(e.by) || e.by === 0) {
        throw new Error(`c backend: a cell update by ${e.by}`);
      }
      return `(${rec(e.lv, 2)} ${e.by > 0 ? '+=' : '-='} ${Math.abs(e.by)})`;
    }
    case 'index': {
      // `*base` for the zero offset (a PREFIX operator, so a prefix-shaped base like a cast needs
      // no parens: `*(u8 *)p` — but the whole form must self-parenthesize under a POSTFIX parent:
      // `(*p)[1]`, never `*p[1]` which C groups as `*(p[1])`), `base[idx]` otherwise (POSTFIX —
      // binds tighter than any prefix operator, so a cast/unary/deref base is printed at prec 1
      // and parenthesizes itself: `((u8 *)p)[1]`). The postfix form needs no outer parentheses.
      const base = legalizedIndexBase(e, vt);
      // Leading constant subscripts (a multidimensional array global's bare spelling) keep the
      // postfix form whatever `idx` is: `g[0][0]` is the element, `*g[0]` would be its ROW.
      //
      // `lead` implies the base already strides the access width, and its producers reach that by
      // THREE different mechanisms. The two GLOBAL ones register a matching element type for the
      // global (structure/globalaccess.ts `bareArrayLead` and `declaredSubscripts`, both through
      // structure.ts's `noteGlobal`, so the type walk finds it); the MEMBER one
      // (structure/memory-access.ts `pointeeElement`, `gPtr->grid[0][i]`) has no global to register and states
      // the element type on the node instead (`baseElem`); the FRAME one (memory-access.ts's rows
      // split, `sp0[i][k]`) leaves the declared `T sp0[R][C]` in the print env, whose array levels
      // `legalizedIndexBase` peels per leading subscript. Nothing else enforced any, and the
      // failure would be quiet-ish: legalization would wrap the base, spelling `((u16 *)g)[0][i]`,
      // which subscripts a `u16` twice. Check it rather than assume.
      //
      // This throw covers rank >= 2 ONLY, because only a rank >= 2 access carries `lead`. A rank-1
      // member (the large majority of the corpus's dims-carrying members) has no guard here: a
      // missing or stale `baseElem` there degrades silently to the cast form the rule replaces,
      // which is a lost spelling rather than a wrong address.
      if (e.lead && e.lead.length > 0) {
        if (base !== e.base) {
          throw new Error(
            `c backend: a multidimensional array access needs a base that strides ${e.width} bytes as spelled`,
          );
        }
        return `${rec(base, 1)}${e.lead.map((l) => `[${rec(l, 99)}]`).join('')}[${rec(e.idx, 99)}]`;
      }
      if (e.idx.k === 'const' && e.idx.value === 0 && e.subscript !== true) {
        const s = `*${rec(base, 2)}`;
        return parentPrec < 2 ? `(${s})` : s;
      }
      return `${rec(base, 1)}[${rec(e.idx, 99)}]`;
    }
    case 'field': {
      // `base->name`, or `base.name` when the base is itself an array element (a struct VALUE, not
      // a pointer) — an array-of-struct access `arr[i].field` (fieldSpellsDot, the shared rule).
      // Postfix (base at prec 1, exactly like `[]` above), no outer parens.
      //
      // The dot form's base index node is printed WITHOUT legalization: a struct-array element's
      // base is legalized at the TREE level (arrayAccess casts to the recovered struct pointer;
      // carrying the struct identity ON the node — like width — is the named follow-up), and the
      // width-cast legalization above must not double-wrap it. The leaf hook still sees the base
      // first (the C++ member-access rewrite).
      const ix = dotBase(e);
      if (ix) {
        // This path spells the index node from parts, so a `lead` would be DROPPED — an element
        // access silently becoming a row's. Unreachable today (arrayAccess's lead branch requires
        // `fieldOff === undefined`, which is exclusive with the dot form), but this is a
        // text-returning path with no other guard, so it refuses rather than assumes.
        if (ix.lead && ix.lead.length > 0) {
          throw new Error(`c backend: a multidimensional array element has no struct-field spelling yet`);
        }
        const hooked = leaf?.(ix, rec);
        const baseTxt = hooked ?? `${rec(ix.base, 1)}[${rec(ix.idx, 99)}]`;
        return `${baseTxt}.${e.name}`;
      }
      // explicit dot: a struct-VALUE global's field (`gSym.field`, symbol-map layout spelling)
      if (e.dot) {
        return `${rec(e.base, 1)}.${e.name}`;
      }
      return `${rec(e.base, 1)}->${e.name}`;
    }
    case 'un': {
      // an absolute value is a call of its intrinsic, postfix-shaped like any call
      if (e.op === 'fabs') {
        return `${e.fn}(${rec(e.e, 99)})`;
      }
      // A prefix operator: parenthesize under a POSTFIX parent (`(-a)[1]`), and parenthesize a
      // same-op nested `-` (`-(-a)`, never `--a` — C lexes that as predecrement).
      const inner = rec(e.e, 2);
      const op = e.op === 'f-' ? '-' : e.op;
      const s = `${op}${op === '-' && inner.startsWith('-') ? `(${inner})` : inner}`;
      return parentPrec < 2 ? `(${s})` : s;
    }
    // A gap marker spells as a call to the UNDEFINED macro ASMLIFT_ERROR("reason", args…) — the
    // m2c M2C_ERROR discipline: the function is complete and readable, but a compile fails until
    // the user consciously defines the macro. Postfix/call-shaped, so no outer parens needed.
    case 'marker':
      return `ASMLIFT_ERROR(${[JSON.stringify(e.reason), ...e.args.map((a) => rec(a, 99))].join(', ')})`;
    // A C cast binds as a prefix operator (like unary), tighter than any binary op: the operand is
    // printed at prec 2, so `(u8)a & 1` needs no parens but `(u8)(a & 1)` gets them from the inner
    // op. Under a POSTFIX parent ([]/->) the cast itself must parenthesize — `((struct S *)p)->f`,
    // NOT `(struct S *)p->f` (which C parses as a cast OF the member access).
    case 'cast': {
      // `volatile` binds to the POINTEE (`(volatile u16 *)a`), which is where the qualifier goes
      // on a raw-address access — the same prefix position the declaration printer uses for a
      // pointer local's `pointeeVolatile`.
      const s = `(${e.volatile ? 'volatile ' : ''}${cType(e.to)})${rec(e.e, 2)}`;
      return parentPrec < 2 ? `(${s})` : s;
    }
    case 'bin': {
      const p = PREC[e.op];
      // Each signedness-carrying pair spells with ONE C token; `pinnedOperands` supplies the
      // operand cast that says which of the pair it is.
      const pair = C_SPELLING[e.op];
      const [l, r] = pair ? pinnedOperands(e, pair.signed, vt) : [e.l, e.r];
      const s = `${rec(l, p)} ${pair ? pair.token : (FLOAT_TOKEN[e.op] ?? e.op)} ${rec(r, p - 1)}`;
      return p > parentPrec ? `(${s})` : s;
    }
  }
}

/** What follows the target of a statement marked `compound` (the polish, l3/polish/compound.ts, or
 *  the `/compound-expr` variation, l3/compoundexpr.ts):
 *  `++`, `--`, ` += e` or ` -= e`. Null — print the plain assignment — unless the value is still
 *  the target plus or minus something and no `const` static's address in it takes a cast
 *  (`printConverted`), which the plain spelling would have added around the whole sum. */
function compoundSpelling(target: Expr, value: Expr, vt: PrintEnv, pe: (e: Expr, p: number) => string): string | null {
  const sum = compoundSum(target, value);
  if (sum === null || constEscape(value, vt) !== null) {
    return null;
  }
  if (sum.rhs.k === 'const' && (sum.rhs.value === 1 || sum.rhs.value === -1)) {
    return (sum.op === '+') === (sum.rhs.value === 1) ? '++' : '--';
  }
  return ` ${sum.op}= ${pe(sum.rhs, 99)}`;
}

/** `dest = fn(args)` for a call whose `args[0]` is the address of the struct it returns: a local
 *  declared with that struct type, named by its address. Any other destination has no spelling
 *  that hands the callee the same pointer — compiled, `*(struct Blob64 *)&gDst = makeblob(gBlob);`
 *  is a frame temp and a `memcpy`, where `gDst = makeblob(gBlob);` hands over `&gDst` itself. */
function structReturnCall(call: Extract<Expr, { k: 'call' }>, vt: PrintEnv, leaf?: LeafHook): string {
  const [dest, ...rest] = call.args;
  const declared = dest?.k === 'addr' ? vt.type(dest.name) : undefined;
  if (dest?.k !== 'addr' || declared === undefined || !typeEquals(declared, call.sret!)) {
    throw new Error(`the call to '${call.fn}' returns a struct into something other than a local of its type`);
  }
  return `${dest.name} = ${printExpr({ k: 'call', fn: call.fn, args: rest }, 99, vt, leaf)}`;
}

function printStmt(s: Stmt, indent: string, vt: PrintEnv, leaf?: LeafHook): string[] {
  const pe = (e: Expr, p: number) => printExpr(e, p, vt, leaf);
  switch (s.k) {
    case 'assign': {
      const lhs = s.name;
      const op = s.compound ? compoundSpelling({ k: 'var', name: s.name }, s.value, vt, pe) : null;
      return [`${indent}${op === null ? `${lhs} = ${printConverted(s.value, vt, leaf)}` : `${lhs}${op}`};`];
    }
    case 'store':
      // The lvalue is a full Expr (`index` or `field`), so the leaf hook spells a member write
      // (`this->x = …`) exactly as it spells a member read.
      return [`${indent}${pe(s.lval, 2)} = ${printConverted(s.value, vt, leaf)};`];
    case 'exprstmt':
      if (s.value.k === 'call' && s.value.sret !== undefined) {
        return [`${indent}${structReturnCall(s.value, vt, leaf)};`];
      }
      return [`${indent}${pe(s.value, 99)};`];
    case 'return':
      return [`${indent}return${s.value ? ' ' + printConverted(s.value, vt, leaf) : ''};`];
    case 'if': {
      const cond = pe(s.cond, 99);
      if (s.then.length === 1 && s.else.length === 0 && s.then[0].k !== 'if') {
        // Inline `if (c) stmt;` ONLY when the statement prints as a single line — a multi-line
        // then (a do-while/while/for/switch) taking just `[0]` here silently truncated the body.
        const inner = printStmt(s.then[0], '', vt, leaf);
        if (inner.length === 1) {
          return [`${indent}if (${cond}) ${inner[0].trim()}`];
        }
      }
      const out = [`${indent}if (${cond}) {`];
      for (const t of s.then) {
        append(out, printStmt(t, indent + '    ', vt, leaf));
      }
      if (s.else.length) {
        out.push(`${indent}} else {`);
        for (const e of s.else) {
          append(out, printStmt(e, indent + '    ', vt, leaf));
        }
      }
      out.push(`${indent}}`);
      return out;
    }
    case 'while': {
      refuseMisboundBreak(s.body, 'loop');
      const out = [`${indent}while (${pe(s.cond, 99)}) {`];
      for (const t of s.body) {
        append(out, printStmt(t, indent + '    ', vt, leaf));
      }
      out.push(`${indent}}`);
      return out;
    }
    case 'dowhile': {
      refuseMisboundBreak(s.body, 'loop');
      const out = [`${indent}do {`];
      for (const t of s.body) {
        append(out, printStmt(t, indent + '    ', vt, leaf));
      }
      out.push(`${indent}} while (${pe(s.cond, 99)});`);
      return out;
    }
    case 'for': {
      // `for (init; cond; inc) { body }`. PRECONDITION (guaranteed by both producers — structure.ts
      // `recognizeForLoops` and l3/reindex.ts): init and each inc are a SINGLE-LINE `assign` statement. `clause` renders one
      // and strips its trailing `;` so it sits inside the header (`i = 0; c; i = i + 1`). A multi-line
      // statement (an `if`/nested loop) would render mangled — but the recognizer never builds one here.
      // Several incs are one comma expression, run left to right (`i = i + 1, j = i << 2`): an
      // assignment binds tighter than the comma, so no clause needs parentheses.
      refuseMisboundBreak(s.body, 'loop');
      // An identity init (`i = i`, structure.ts `forPlanAt`: the name already holds the entry value)
      // is the empty clause.
      const clause = (st: Stmt) => printStmt(st, '', vt, leaf).join(' ').replace(/;\s*$/, '').trim();
      const identity = s.init.k === 'assign' && s.init.value.k === 'var' && s.init.value.name === s.init.name;
      const out = [
        `${indent}for (${identity ? '' : clause(s.init)}; ${pe(s.cond, 99)}; ${s.inc.map(clause).join(', ')}) {`,
      ];
      for (const t of s.body) {
        append(out, printStmt(t, indent + '    ', vt, leaf));
      }
      out.push(`${indent}}`);
      return out;
    }
    // A labelled `break` is the end of a switch arm a case-end `goto` lands on (l3/ast.ts).
    case 'break':
      return s.label === undefined ? [`${indent}break;`] : [`${indent}${s.label}:`, `${indent}break;`];
    case 'continue':
      return [`${indent}continue;`];
    // Where it may sit is the tree's contract (l3/ast.ts `caseGotoViolation`), which `emitCFamily`
    // asks of the whole function before printing any of it.
    case 'goto':
    case 'caseEndGoto':
      return [`${indent}goto ${s.label};`];
    case 'switch':
      return printSwitchStmt(s, indent, vt, leaf);
  }
}

/** A C `switch`: the arm bodies, the `default:` label's position among them, and the three
 *  producer-contract refusals that stand between an L3 `switch` node and valid C. Its own function
 *  because it is the one statement kind whose printing is a program of its own; `printStmt`'s arm
 *  is one call. */
function printSwitchStmt(s: Extract<Stmt, { k: 'switch' }>, indent: string, vt: PrintEnv, leaf?: LeafHook): string[] {
  const pe = (e: Expr, p: number) => printExpr(e, p, vt, leaf);
  // A plain `break;` in an arm BODY is the innermost LOOP's in L3 (l3/ast.ts) and the SWITCH's in
  // C, so printing one between `case` labels rebinds it — a changed program that reads as ordinary
  // C. Refused HERE because the rebinding is the printer's, for every producer rather than for
  // the two switch regimes (`refuseMisboundBreak`, which checks a loop body the same way for a
  // `break` marked `ofSwitch`). The structurer spells a loop exit inside an arm as the switch's
  // own `break` or refuses it, so no recovery reaches either today: a contract on the next one.
  //
  // `continue;` is deliberately NOT refused: C binds it to the smallest enclosing ITERATION
  // statement, which a `switch` is not, so it already means what L3 means. What a pass that re-spells
  // a loop must preserve is exactly that — the three that can re-spell a loop into one whose
  // `continue` would run a different increment (`recognizeForLoops` in structure/ast-rewrites.ts,
  // `respellCountdown` in l3/reindex.ts, and l3/unreduce.ts) each scan switch arms for the node
  // before firing, and a fourth must too.
  for (const body of [...s.cases.map((c) => c.body), s.default ?? []]) {
    refuseMisboundBreak(body, 'switch');
  }
  const out = [`${indent}switch (${pe(s.scrutinee, 99)}) {`];
  const ci = indent + '    '; // case-label indent
  const bi = indent + '        '; // case-body indent
  // `?.length`, not just presence: a label with no statement under it is not valid C89, and an
  // L3 pass (dce, reindex) may empty a default that arrived with statements — the structurer's
  // own "don't attach an empty default" rule cannot see that.
  const hasDefault = !!s.default?.length;
  // Where the `default:` label goes, as a COUNT of case arms before it (l3/ast.ts): absent ⇒
  // after all of them. A count past the arms matches no position at all and the label would
  // simply not be printed — the default arm vanishing from a switch that has one — so a
  // producer that hands one over fails loud, like the falling-arm placement below.
  const defAt = hasDefault ? (s.defaultAt ?? s.cases.length) : -1;
  if (hasDefault && (defAt < 0 || defAt > s.cases.length)) {
    throw new Error(`c backend: a switch places its default at arm ${defAt} of ${s.cases.length}`);
  }
  const printDefault = (): void => {
    out.push(`${ci}default:`);
    for (const t of s.default!) {
      append(out, printStmt(t, bi, vt, leaf));
    }
    // A default that is NOT last would otherwise fall into the case below it — the mirror of the
    // rule for cases. The last one needs no `break;` because there is nothing under it.
    if (defAt < s.cases.length && !endsTerminated(s.default!)) {
      out.push(`${bi}break;`);
    }
  };
  s.cases.forEach((c, i) => {
    if (i === defAt) {
      // Moving the label in FRONT of a falling arm would divert that arm into the default —
      // a silent control-flow change. Recovery only positions a default among closed arms, so
      // this is a producer bug rather than an input shape: fail loud.
      if (i > 0 && s.cases[i - 1].fallsThrough) {
        throw new Error(
          `c backend: a switch places its default after a case that falls through, which would divert it`,
        );
      }
      printDefault();
    }
    for (const v of c.values) {
      out.push(`${ci}case ${v}:`);
    }
    // The label a `goto` of this switch lands on, after the arm's case labels: entering it there
    // runs exactly what falling into the arm runs.
    if (c.label !== undefined) {
      out.push(`${ci}${c.label}:`);
    }
    for (const t of c.body) {
      append(out, printStmt(t, bi, vt, leaf));
    }
    // A case whose body ends in `return`/`break` (a terminated arm) needs no `break;`; only an
    // open non-fall-through arm gets one. `fallsThrough` omits it so control drops to the next case.
    if (!c.fallsThrough && !endsTerminated(c.body)) {
      out.push(`${bi}break;`);
    }
  });
  if (defAt === s.cases.length) {
    printDefault();
  }
  out.push(`${indent}}`);
  return out;
}

/** L3 has two `break`s (l3/ast.ts) and C one: C binds `break;` to the innermost enclosing loop OR
 *  switch, so a `break` prints as what L3 meant only where its own kind is that innermost
 *  statement. `body` is a loop body or a switch arm (`owner`); a loop or switch opened inside it
 *  captures its own breaks and is checked when it is printed, so it is not walked. Refused loud on
 *  either mismatch — a plain (loop) `break` in an arm, a switch's `break` in a loop body — since
 *  each prints as ordinary C that leaves a different statement. */
function refuseMisboundBreak(body: Stmt[], owner: 'loop' | 'switch'): void {
  const misbound = (ss: Stmt[]): boolean =>
    ss.some(
      (s) =>
        (s.k === 'break' && (s.ofSwitch === true) !== (owner === 'switch')) ||
        (s.k === 'if' && (misbound(s.then) || misbound(s.else))),
    );
  if (misbound(body)) {
    throw new Error(
      owner === 'switch'
        ? 'c backend: a switch arm carries a loop-scoped `break;`, which C would bind to the switch'
        : 'c backend: a loop body carries a switch-scoped `break;`, which C would bind to the loop',
    );
  }
}

// Does a statement list end in a control-flow terminator (so a trailing `break;` would be dead)?
function endsTerminated(body: Stmt[]): boolean {
  const last = body[body.length - 1];
  return (
    !!last &&
    (last.k === 'return' ||
      last.k === 'break' ||
      last.k === 'continue' ||
      last.k === 'goto' ||
      last.k === 'caseEndGoto' ||
      (last.k === 'if' && endsTerminated(last.then) && last.else.length > 0 && endsTerminated(last.else)))
  );
}

/** Is `e` a pointer to another pointee than the pointer slot `t` declares, as rendered? Its pointer
 *  type is its C type, or, for the address of a declared object (which `exprCType` leaves
 *  unknown), a pointer to that object or to an array's element, the way it decays. A `void *` slot
 *  takes every object pointer implicitly. A `void *` value converts into any pointer slot in C
 *  (mwcc's C takes `gp = (void *)x` into an `s32 *gp`, compiled) but not in C++ (`cxx`). An unknown
 *  type is no opinion. */
function otherPointee(t: IrType | undefined, e: Expr, vt: (name: string) => IrType | undefined, cxx: boolean): boolean {
  if (t?.kind !== 'ptr' || t.to.kind === 'void') {
    return false;
  }
  const of = e.k === 'addr' ? vt(e.name) : undefined;
  const ct = of !== undefined ? T.ptr(of.kind === 'array' ? of.elem : of) : exprCType(e, vt);
  const p = ct?.kind === 'array' ? T.ptr(ct.elem) : ct;
  return p?.kind === 'ptr' && (cxx || p.to.kind !== 'void') && !typeEquals(p, t);
}

// C-FAMILY WRITE LEGALIZATION (the assign-side sibling of the deref legalization in printExpr):
// the C family's answer to `writesNonPointerIntoPointer` is the reinterpret cast to the DECLARED
// type — exactly what the machine's register move does — where Pascal, having no such cast,
// declines. (A rebuilding transform with per-kind semantics — its own switch, per the l3/ast.ts
// traversal-vocabulary exemption.)
function legalizePointerWrites(fn: SFn): SFn {
  const vt = declaredTypes(fn);
  // …and the mirror: a rendered pointer into an INTEGER slot takes the slot's type. A cast keeps
  // the sum it wraps, so the bytes are the uncast write's; CodeWarrior rejects that write outright.
  //
  // …and, where the compiler refuses the third implicit conversion too (C++, or mwcc's C:
  // `SFn.strictConversions`), a pointer of ANOTHER pointee into a pointer slot: mwcc rejects
  // `return t;` from an `s32 *` function when `t` is a `const u32[2]` static (mwcc: "illegal implicit
  // conversion" of an `unsigned int *` to an `int *`, compiled), and takes it cast (`otherPointee`
  // says which `void *` converts implicitly).
  //
  // A strict front end also refuses an ADDRESS or an ARRAY into an integer slot, which `exprCType`
  // does not type as a pointer: mwcc rejects `p0[53] = &gA;` into a `volatile s32 *p0` of an
  // `extern u32 gA[]`, an "illegal implicit conversion" of `unsigned int *` to `volatile int`
  // (compiled), as `argConversion` says for an argument.
  const strict = fn.dialect === 'c++' || fn.strictConversions === true;
  const intoInt = (t: IrType | undefined, e: Expr): boolean => {
    if (t?.kind !== 'int') {
      return false;
    }
    const ct = exprCType(e, vt);
    return ct?.kind === 'ptr' || (strict && (e.k === 'addr' || ct?.kind === 'array'));
  };
  const castTo = (t: IrType | undefined, e: Expr): Expr =>
    writesNonPointerIntoPointer(t, e, vt) || intoInt(t, e) || (strict && otherPointee(t, e, vt, fn.dialect === 'c++'))
      ? { k: 'cast', to: t!, e }
      : e;
  const fix = (s: Stmt): Stmt => {
    switch (s.k) {
      case 'assign':
        return { ...s, value: castTo(vt(s.name), s.value) };
      case 'store': {
        // the slot's type is the lvalue's C element type (a pointer-element slot needs the cast)
        const slot = exprCType(s.lval, vt);
        return { ...s, value: castTo(slot, s.value) };
      }
      case 'return':
        return s.value ? { ...s, value: castTo(fn.retType, s.value) } : s;
      case 'if':
        return { ...s, then: s.then.map(fix), else: s.else.map(fix) };
      case 'while':
      case 'dowhile':
        return { ...s, body: s.body.map(fix) };
      case 'for':
        return { ...s, init: fix(s.init), inc: s.inc.map(fix), body: s.body.map(fix) };
      case 'switch':
        return {
          ...s,
          cases: s.cases.map((c) => ({ ...c, body: c.body.map(fix) })),
          default: s.default ? s.default.map(fix) : undefined,
        };
      default:
        return s;
    }
  };
  return { ...fn, body: fn.body.map(fix) };
}

/** A CALL TO THE FUNCTION ITSELF IS DECLARED BY THE DEFINITION BEING PRINTED. Where nothing else
 *  declares it, its parameters are the ones this function prints, so a compiler that refuses C's
 *  implicit pointer conversions (`PrintEnv.declaredArgs`) needs each argument converted to them as
 *  it would be for a declared callee: mwcc refuses `f(sp8)` into its own `s32 *a0` given a `u8
 *  sp8[20]`, an "illegal implicit conversion" of `unsigned char[20]` to `int *` (compiled). Only
 *  where the printer converts for a declaration at all, and only for a callee none names. */
function ownCallArgs(fn: SFn, vt: PrintEnv): PrintEnv {
  const declaresOwn = fn.declaredArgs !== undefined && Object.hasOwn(fn.declaredArgs, fn.name);
  if (declaresOwn || (fn.dialect !== 'c++' && fn.strictConversions !== true)) {
    return vt;
  }
  const own = fn.params.map((p) => cType(p.type));
  return { ...vt, declaredArgs: (callee) => (callee === fn.name ? own : vt.declaredArgs(callee)) };
}

/** The body of a C-family function: local declarations + statements, one string per line. The
 *  SIGNATURE (return type + name + params, plus any C++ scope/`this`/mangling) is the caller's —
 *  that is the language-divergent part each backend owns. */
function cFamilyBody(fn0: SFn, leaf: LeafHook | undefined, designators: boolean, polish?: PrintPolish): string[] {
  // The readability polish (l3/polish/) runs last, over the legalized tree, so it sees every cast
  // the reader will. A pass that throws throws out of `emit`, as any refusal of the printer does:
  // the polish only re-spells a tree the printer accepts, so a throw there is a bug to see.
  const legal = legalizePointerWrites(fn0);
  const fn = polish && !polish.draft ? polishTree(legal, polish.facts) : legal;
  // The legalization env: every printed var's declared type and pointee volatility, from the SAME
  // params/locals the emitted declarations come from — so the printer judges exactly the C the
  // reader will see.
  const vt: PrintEnv = ownCallArgs(fn, printEnv(fn));
  const lines: string[] = [];
  for (const st of fn.statics ?? []) {
    append(lines, staticDefinition(st));
  }
  for (const l of fn.locals) {
    // Both facts render at the PREFIX position, where C's declarator grammar reads them
    // differently: on a scalar the qualifier binds to the object (`volatile u16 sp0`), on a
    // pointer declarator to the pointee — the INNERMOST one for a multi-level pointer
    // (`volatile u16 **p`). An object-volatile POINTER (`u16 *volatile p`) has no inhabitant —
    // no variation or recognizer produces one. The NAME is placed by `cDeclare`, the one
    // placement every declaration position in this backend uses: a local can carry an array type
    // — the storage extent a frame object pins — and C puts those extents after the name.
    const head = `    ${l.volatile || l.pointeeVolatile ? 'volatile ' : ''}${cDeclare(l.type, l.name)}`;
    lines.push(
      ...(l.init === undefined ? [`${head};`] : initialized(head, l.type, l.init, l.initString === true, designators)),
    );
  }
  for (const s of fn.body) {
    append(lines, printStmt(s, '    ', vt, leaf));
  }
  return lines;
}

/** One initial number: hex from 10 up, a negative one with its sign, so a byte table reads as the
 *  bytes and a signed one as its values. */
const initNumber = (v: number): string =>
  Math.abs(v) < 10 ? `${v}` : `${v < 0 ? '-' : ''}0x${Math.abs(v).toString(16)}`;

/** One initial element of type `elem`: a number, or the address constant a relocated one holds,
 *  converted to the element's integer type — `(u32)&sym`, and with an addend `(u32)((u8 *)&sym + k)`:
 *  the offset in bytes, as the relocation counts it. Not `(u32)&sym + k`, which agbcc folds alike but
 *  mwcc refuses as an illegal constant expression (compiled); through a byte pointer both write the
 *  pointer-typed source's word and relocation (`&garr[2]`, `&garr[-1]`, compiled on both). */
function initElement(v: number | InitAddress, elem: IrType): string {
  if (typeof v === 'number') {
    return initNumber(v);
  }
  const t = cType(elem);
  return v.addend === 0
    ? `(${t})&${v.symbol}`
    : `(${t})((u8 *)&${v.symbol} ${v.addend < 0 ? '-' : '+'} ${initNumber(Math.abs(v.addend))})`;
}

/** A byte array's initial elements as a string literal: printable characters as themselves, every
 *  other byte in three-digit octal (which no following digit can extend), and a `?` after a `?`
 *  escaped so no trigraph forms. The trailing zeros are left to the declared size, which C fills
 *  with zeros. */
function stringLiteral(init: readonly number[]): string {
  let end = init.length;
  while (end > 0 && (init[end - 1] & 0xff) === 0) {
    end--;
  }
  let out = '';
  for (const v of init.slice(0, end)) {
    const b = v & 0xff;
    const c = String.fromCharCode(b);
    out +=
      b < 0x20 || b > 0x7e || c === '"' || c === '\\' || (c === '?' && out.endsWith('?'))
        ? `\\${b.toString(8).padStart(3, '0')}`
        : c;
  }
  return `"${out}"`;
}

/** A function-scope static's definition, as the first lines of the body. An array's elements are
 *  laid out eight to a line; an alignment the type does not give is an attribute, which gcc and
 *  mwcc both read after the declarator. */
function staticDefinition(st: SStatic): string[] {
  const aligned = st.align === undefined ? '' : ` __attribute__((aligned(${st.align})))`;
  const head = `    static ${st.const ? 'const ' : ''}${cDeclare(st.type, st.name)}${aligned}`;
  return st.init === undefined ? [`${head};`] : initialized(head, st.type, st.init, st.string === true, false);
}

/** A declaration `head` of `type` with its initializer: a string literal, one scalar, or an
 *  array's elements laid out eight to a line. An element left out (null) is skipped and the next
 *  one spelled by designator, `[k] = v` — or, where the compiler cannot parse one (`SFn.designators`
 *  absent: IDO, mwcc) or the language has none (C++), spelled as the zero it is. */
function initialized(
  head: string,
  type: IrType,
  init: readonly (number | InitAddress | null)[],
  string: boolean,
  designators: boolean,
): string[] {
  const whole = init.map((v) => v ?? 0);
  if (string) {
    // a string's elements are bytes, and no byte holds an address (structure/local-statics.ts)
    const bytes = whole.filter((v): v is number => typeof v === 'number');
    if (bytes.length !== whole.length) {
      throw new Error(`internal: a string initializer of '${head.trim()}' holds an address`);
    }
    return [`${head} = ${stringLiteral(bytes)};`];
  }
  if (type.kind !== 'array') {
    return [`${head} = ${initElement(whole[0], type)};`];
  }
  const items: string[] = [];
  init.forEach((v, i) => {
    if (v !== null || !designators) {
      const e = initElement(v ?? 0, type.elem);
      items.push(init[i - 1] === null && designators ? `[${i}] = ${e}` : e);
    }
  });
  if (items.length <= 8) {
    return [`${head} = { ${items.join(', ')} };`];
  }
  const rows: string[] = [];
  for (let i = 0; i < items.length; i += 8) {
    rows.push(`        ${items.slice(i, i + 8).join(', ')},`);
  }
  return [`${head} = {`, ...rows, '    };'];
}

/** Struct declarations this function references, one `struct N { ... };` per recovered aggregate.
 *  The struct type is SELF-DESCRIBING: any padding needed to seat fields at their exact offsets is
 *  already present as real `u8[N]` pad fields — both raise/struct-arrays.ts (element strides) and
 *  raise/structs.ts (unaccessed leading/interior gaps) interleave them where natural C alignment
 *  does not already cover the offset. This just declares each field in order.
 *
 *  Only a struct the printed function (`printed`) names is declared, or one a declared struct's
 *  field names: `SFn.structs` is what the graph mentioned when structuring ran (raise/structs.ts
 *  `collectStructs`), and an access spelled through a context-declared array
 *  (structure/memory-access.ts `declaredElementMember`) leaves its recovered element unnamed. */
function structDecls(fn: SFn, printed: string): string[] {
  const decls = (fn.structs ?? []).map((s) => ({ name: s.name, text: renderStructDecl(s.name, s.fields) }));
  const names = (text: string, name: string) => new RegExp(`\\b${name}\\b`).test(text);
  const kept = new Set<string>();
  for (let reach = printed, grew = true; grew;) {
    grew = false;
    for (const d of decls) {
      if (!kept.has(d.name) && names(reach, d.name)) {
        kept.add(d.name);
        reach += `\n${d.text}`;
        grew = true;
      }
    }
  }
  return decls.filter((d) => kept.has(d.name)).map((d) => d.text);
}

/** Assemble a full C-family function from a caller-supplied signature line and the shared body.
 *  `designators`: the LANGUAGE spells an array element by index in an initializer (C, not C++).
 *  Whether the compiler's dialect parses one is the function's own fact (`SFn.designators`); an
 *  initializer is spelled by index only where both say yes. `polish`: print through the readability
 *  polish (l3/polish/) — given only by a backend's `polishedEmit`.
 *
 *  The names a reader would give the parameters and locals (l3/names.ts) are applied HERE too, for
 *  the reason the slot order is: both C-family backends print them, and the collision check reads
 *  the function as THIS backend prints it — its signature, its leaf spellings — under the
 *  structurer's own names. `signature` is a line, or the line spelled over the renamed function
 *  (the C backend's, whose parameters the declaration may name). */
export function emitCFamily(
  signature: string | ((fn: SFn) => string),
  fn0: SFn,
  leaf?: LeafHook,
  designators = true,
  polish?: PrintPolish,
): string {
  const print = (fn: SFn) =>
    assembleCFamily(typeof signature === 'string' ? signature : signature(fn), fn, leaf, designators, polish);
  let plain: string | undefined;
  const policy = { roles: polish !== undefined, dense: polish !== undefined && !polish.draft };
  const fn = nameVariables(fn0, () => (plain ??= print(fn0)), policy);
  return fn === fn0 ? (plain ?? print(fn0)) : print(fn);
}

function assembleCFamily(
  signature: string,
  fn0: SFn,
  leaf: LeafHook | undefined,
  designators: boolean,
  polish: PrintPolish | undefined,
): string {
  // The declaration list is put into the target's own frame order, and a pointer cell's integer
  // uses converted (l3/ptrcell.ts), HERE — in the shared C-family assembler, reached only from
  // `cBackend.emit` and `cppBackend(...).emit`, so both C-family backends print them and no `.emit(`
  // call site does (l3/slotorder.ts says why `emit` owns it).
  // …and the compiler's anonymous constant images folded into the initializers of the locals
  // their copies fill, or kept as the statics those copies read (l3/constinit.ts), which the tree
  // keeps as copies until here.
  const fn = orderSlotLocals(legalizePointerCells(foldConstantImages(fn0)));
  const stray = caseGotoViolation(fn.body);
  if (stray !== null) {
    throw new Error(`c backend: ${stray}`);
  }
  const printed = [
    `${signature} {`,
    ...cFamilyBody(fn, leaf, designators && fn.designators === true, polish),
    '}',
  ].join('\n');
  const decls = structDecls(fn, printed);
  const preamble = decls.length ? decls.join('\n') + '\n' : '';
  return preamble + printed + '\n';
}

// One C-family comment spelling, shared by the C and C++ backends. A `*` followed by `/`
// inside the text would terminate the comment early — split it.
export function cComment(text: string): string {
  return `/* ${text.replace(/\*\//g, '* /')} */`;
}
