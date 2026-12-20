// asmlift L3 — the language-NEUTRAL structured AST. A LanguageBackend lowers this to a
// concrete language (C / Pascal / C++) and prints it. "Return a value" and binary ops
// are neutral nodes here; each backend owns its own spelling.
import { type IrType, typeEquals } from '../ir/types';
import type { PrintPolish } from './polish';

export type Expr =
  | { k: 'var'; name: string }
  // `hex` is SPELLING, like `index.subscript`: print the literal in hexadecimal. Set only by the
  // readability polish (l3/polish/hex.ts), on a value whose hex and decimal literals have the same
  // C type, so it never changes what the literal is; `exprEquals` ignores it.
  | { k: 'const'; value: number; hex?: true }
  // A `double` or `float` literal, carried as its IEEE bit pattern (ir/float-bits.ts): sixteen hex
  // digits for a double, eight for a single, so the pattern says the width — a kind apart from the
  // integer `const`, so no integer fold, range test or signedness reading ever takes it for one.
  | { k: 'fconst'; bits: string }
  // `unsignedCmp` is EVIDENCE, not spelling: an ordering compare (`<` `<=` `>` `>=`) lowered from an
  // `icmp_u*`, which C spells with the same token as the signed one and decides from the operand
  // types. The printer never reads it; `signedOverUnsignedCompare` (l3/typing.ts) does, over the
  // FINISHED tree, so a pass that substitutes into a compare cannot re-spell it signed unseen.
  // `exprEquals` ignores it, as it ignores `index.operandOff`: two nodes that print alike are
  // alike to a CSE. A merge that keeps one of two equal nodes keeps it through `unionEvidence`, so
  // the evidence of the one it drops is not lost with it.
  //
  // `helperRel` is evidence too: on a float `==`/`!=`, the relation the SOURCE spelled, where the
  // compiler picked a runtime helper by it (runtime-helpers.ts `RuntimeHelper.relation` — agbcc's
  // `__eqsf2` and `__nesf2`). It rides through `negateCond` unchanged, so a node whose `op` is not
  // its `helperRel` is one a negation moved off the helper, and `keepsHelperRel` /
  // `regainsHelperRel` below are what a pass choosing between `if (c) A else B` and
  // `if (!c) B else A` asks. Ignored by `exprEquals` and by the printer, like `unsignedCmp`.
  | { k: 'bin'; op: BinOp; l: Expr; r: Expr; unsignedCmp?: true; helperRel?: BinOp }
  | { k: 'un'; op: '-' | '~' | '!' | 'f-'; e: Expr }
  // A float's ABSOLUTE VALUE or its negation, spelled as a call of the compiler's intrinsic `fn` (the
  // IR's `fabs` and `fnabs`, ir/opcodes.ts), which computes in and returns the precision `returns`:
  // an argument of the other precision converts to it as any C call's does, and the frontend that
  // decoded the op chose `fn` from target data. A `un` rather than a `call` because it is pure and
  // declares nothing: no pass may treat it as a call's effect, and no declarations block prints a
  // prototype for it.
  | { k: 'un'; op: 'fabs'; e: Expr; fn: string; returns: 32 | 64 }
  // A post-increment `name++` (`by` 1) or post-decrement `name--` (`by` -1): the value the local
  // held BEFORE the update, with the update as a side effect. The only expression form here that
  // WRITES anything, so `exprHasEffect` answers for it alongside `call` and `marker` — that is what
  // every pass asking "may I move or duplicate this" already consults. It also NAMES a local, so
  // `mentionedName` answers for it beside `var` and `addr`, and the two walks that classify their
  // own leaves — `l3/mentions.ts` and `contracts.ts`'s `assertLocalsWritten` — count it on both
  // sides, because `v++` reads the name and writes it.
  //
  // The target is a NAME rather than an Expr because its one producer has one: structure.ts's
  // `emitDoWhile`, folding a loop update into a bottom test that reads the variable at its
  // pre-update value (`while (v0 != 0 && v1++ <= 9)`). A general lvalue has no inhabitant.
  //
  // WHERE IT MAY STAND IS THE PRODUCER'S OBLIGATION, not a property of the node: C89 leaves the
  // program undefined when the same object is also read elsewhere between two sequence points, and
  // short-circuit operators decide whether the update happens at all. `PREUPDATE_COND_GATES`
  // (structure/hazards.ts) holds both rules for the one producer.
  | { k: 'postincr'; name: string; by: 1 | -1 }
  // A CELL UPDATE, the pre-increment or pre-decrement of a memory cell: `--lv` / `++lv` (`by` -1 /
  // 1), or `(lv -= k)` / `(lv += k)` for any other step: the cell's NEW value, read back at the
  // cell's own type, with the read and the write of the cell as the effect. Where `postincr`
  // updates a register NAME in a loop test, this updates an lvalue — an `index` or `field` access —
  // in an `if` test, an assignment's value or a `return`, which is how a source writes
  // `if (--g[i].timer == 0)`. Its one producer is the `/preincr` respell variation (l3/preincr.ts),
  // and the module states the compiled pairs that earn it.
  //
  // `lv` IS A CHILD, the access it names, so every walk that reads the address's names or respells
  // the access (`exprChildren`, `mapExprChildren`) reaches it, and a mention of a local in the
  // address is a read like any other. What makes it an lvalue is the PRINTER's to check: the C
  // family refuses one whose `lv` is no longer an access, and a pass that rewrote an access into a
  // value would be refused there rather than printed as an update of a temporary.
  //
  // It WRITES MEMORY, so `exprHasEffect` answers for it beside `call` and `postincr`: every pass
  // asking "may I move or duplicate this" already consults that, and a call is the barrier they
  // already respect for an unseen write. The effect count reads it as a read, a write and a read
  // back of its cell (contracts.ts `effectsInExpr` says why). Never spelled `(lv = lv - k)`
  // (l3/preincr.ts).
  | { k: 'cellupdate'; lv: Expr; by: number }
  // A C-style value cast `(T)e`. Tree-level producers: a width-narrowing cast `(u8)e` (the
  // recovered form of a byte/half extend idiom — zext/sext IR ops), the STRUCT-pointer cast
  // (structure/memory-access.ts memAccess/arrayAccess struct paths — see the note on `field` below), and the
  // integer legalization of a pointer operand under an operator C rejects (the arithmetic table,
  // structure/pointer-spelling.ts: `3 & (s32)p`). Scalar deref casts are backend-owned — the
  // C-family printer synthesizes them from the `index` node's width. Each backend spells the cast
  // in its own syntax (C: `(u8)e`; Pascal: no spelling yet → fails loud).
  //
  // `volatile` qualifies the POINTEE of a pointer cast (`(volatile u16 *)0x4000208`) — the one
  // place asmlift can say "this access is to a volatile object" when there is no declaration to
  // hang it on, which is exactly the raw-address case (l3/inlinebase.ts). IrType models no
  // cv-qualifier, deliberately: volatility is a SPELLING, carried at the declaration or the
  // cast, the same split SFn.locals makes for `volatile`/`pointeeVolatile`.
  | { k: 'cast'; to: IrType; e: Expr; volatile?: true }
  // A call. `wide64` is the INTEGER RANK the callee's return renders with, and it is carried on the
  // node because nothing downstream can derive it: a callee's return type comes from a prototype
  // outside the emitted function, so `exprCType` answers `undefined` for a call and every reader of
  // the rendered rank would otherwise read C's implicit `int`.
  //
  // IT IS TRUE OF THE C THAT IS COMPILED BECAUSE THE SOURCES AGREE, and that agreement is a
  // property of one lookup rather than of two modules happening to match. The width is set where
  // the frontend was TOLD it — a compiler's own runtime-helper signature, whose callee the
  // candidate never declares because the helper table IS the declaration, or a project's
  // `FnProto.returns`, which `proto.ts` `spellableProto` admits only when the same entry can be
  // PRINTED as the callee's own prototype. `prototypesFromSymbols` resolves that table once, so
  // the frontend that stamps this and the collector that prints the declaration read one answer.
  // The filters in `rank-declare.ts` can still withhold a printed declaration (a name the emitted
  // C uses for its own storage, a non-identifier, a reserved name) — every one of them kills the
  // SPELLING or the whole row rather than leaving this stamp standing over an implicitly-`int`
  // callee.
  //
  // `sret` is the type of a struct the callee returns BY VALUE through memory. `args[0]` is then the
  // hidden pointer the frontend read from the first argument register — the address of the struct
  // the call fills — and the rest are the declared arguments. The only C spelling is a statement,
  // `dest = fn(rest)`, so such a call stands alone. `returns` is the type of a struct the callee
  // returns BY VALUE in registers, where the call is that value itself, `return mk(x);`
  // (frontend/register-struct-call.ts); the declarations block prints its prototype by it.
  //
  // `byValue` names the arguments that are a struct passed BY VALUE — a local or a global spelled
  // bare, `take(s)` — by their place in `args` and the declared parameter each is, with the struct
  // the declaration passes
  // (frontend/call-plan.ts `foldByValueArgs`); the declarations block defines each beside the
  // callee's prototype.
  //
  // `fitted` is the declaration a callee nothing declares was FITTED, where a `float` crosses the call
  // (ir/core.ts `FITTED_FLOATS`): each parameter's spelling, `float` where the call hands a float,
  // or `null` where none is a float and only the return is, which `float g1();` declares without a
  // list; and the return's, `float` or C's implicit `int`. The declarations block prints it
  // (l3/symbol-refs.ts).
  //
  // `fn` is the callee's NAME, or for an indirect call the EXPRESSION whose value is the address
  // called (ir/core.ts `calleeValue`) — a child of the node like its arguments, listed first in
  // `exprChildren`. That is no evaluation order: C leaves it unspecified, and agbcc loads the callee
  // after the arguments.
  | {
      k: 'call';
      fn: string | Expr;
      args: Expr[];
      wide64?: true;
      sret?: IrType;
      returns?: IrType;
      byValue?: readonly { readonly at: number; readonly param: number; readonly type: IrType }[];
      fitted?: { readonly params: readonly string[] | null; readonly returns: 'float' | 'int' };
      /** for an indirect call, the declared pointer type it calls through (frontend/call-plan.ts
       *  `IndirectCallee.declared`), which the callee expression is printed cast to */
      pointerType?: string;
      /** …and the parameter types that pointer type declares, which the arguments convert to */
      pointerParams?: readonly string[];
    }
  // The ADDRESS of a named global, `&gSym` (agbcc pool `.word gSym`, frontend `gaddr` op). A
  // DEREF of it collapses to the bare global: memAccess/arrayAccess spell `*(&gSym)` as `gSym`
  // and `(&gSym)[i]` as `gSym[i]` (a global name decays to a pointer). Only a genuinely
  // address-TAKEN global (passed by address, `&gSym` as a call arg) prints the `&` form. The
  // global's type comes from the project headers, so it is never declared as a local.
  //
  // An ARRAY's address is spelled by the bare name, and that is a fact of C's declarator grammar
  // rather than of the address — so the C printer decides it from the name's declared type, and
  // this node carries nothing about it (backend/cfamily.ts, `case 'addr'`).
  | { k: 'addr'; name: string }
  // A memory access `base[idx]` (printed `*base` when idx is the constant 0), CARRYING the
  // access's element width (bytes) and signedness. `idx` counts elements of `width` bytes.
  // Because the node carries the width, EACH BACKEND owns its own legalization: the C family
  // checks whether `base`'s rendered C type strides `width` and inserts the reinterpret cast
  // itself when it does not (`*(u8 *)(a0 + a1)`); Pascal loud-declines a base it cannot spell
  // faithfully (see also cpp.ts's sub-word guard and `field`'s name-encoded offset).
  //
  // Still not fully language-neutral — the idx ≠ 0 form is a known C-idiom:
  //   • C backend: `*base` (idx 0) and `base[idx]` (idx ≠ 0) — both valid.
  //   • Pascal backend: `base^` (idx 0) is valid IDO Pascal, but `base[idx]` (idx ≠ 0) is
  //     REJECTED by `upas` — SGI Pascal has no bare-pointer indexing
  //     (packages/cli/test/matching/mips-memory.test.ts).
  // Variable-index `a[i]` is recovered at the IR level (`aload`/`astore` carry elemSize;
  // raise/arrays.ts) but still LOWERS to this one C-shaped `index` node, so it stays C-only
  // (a Pascal array-access spelling is future work). Treat `index` with idx ≠ 0 as C-shaped.
  // `lead` prefixes the LEADING subscripts before `idx` — `g[0][i]` or `g[r][i]` rather than
  // `g[i]`. It exists for exactly one inhabitant: the bare-name spelling of a MULTIDIMENSIONAL
  // array global, where one subscript reaches a row and the element needs the leading dimensions
  // pinned first. The node still denotes ONE `width`-byte element, so its type, its legalization
  // and its stride contract are unchanged — this is a spelling of the same address, not a new kind
  // of access. Absent for every rank-1 access, which is why it is optional rather than an empty
  // array. A leading subscript is an EXPRESSION because a row index the asm computed is a value,
  // not a literal (`g[gRow][i]`), so every generic walk descends into it: a name mentioned there
  // is a real use, and a rewrite that skipped it would rename half an address. `exprChildren` and
  // `mapExprChildren` below carry it, which is what makes that true for every walk DERIVED from
  // them; the one walk that is not — l3/mentions.ts, which hand-rolls a traversal to tell an
  // `index` BASE from every other position — enumerates the positions itself and has to be
  // extended by hand when one is added here.
  // `operandOff` is the one field here that is EVIDENCE rather than spelling: it is the BYTE
  // DISPLACEMENT this access's constant offset arrived in through the instruction's MEMORY
  // OPERAND (`ldrb [r0, #0x3]` records 3), as opposed to through the address the pool word
  // materialized (`.word gSym+0x3`, which records nothing). Both denote the same cell and print
  // the same subscript, which is why `exprEquals` ignores it — but on a compiler that folds a
  // constant subscript into the literal, only one C spelling could have put it there, so
  // `l3/basecse.ts` reads its PRESENCE as the evidence its `unfoldedOffset` rule is about and
  // `l3/offmember.ts` reads its VALUE as the member offset to re-spell. Absent whenever the
  // offset was 0 or came from the address expression, so absence is never proof of anything — and
  // a displacement can be NEGATIVE, so every reader tests `!== undefined`, never truthiness.
  //
  // THE FIELD IS HALF OF A TWO-PART FACT, and the other half has no field because it needs none.
  // A displacement that reached the instruction says the compiler did not fold it; WHAT TO DO
  // about that depends on the BASE'S KIND, which is read off the base expression at each reader:
  //   • a local (`var`)   — nothing to reassociate into; already right, and no reader fires.
  //   • a plus tree       — the fold pulls the displacement into the tree, costing an `add` and a
  //                         register. The repair is to home the base in a local so it becomes a
  //                         `var`, which is the ADDRESS-HOME variation and lives one level down at L2
  //                         (`structure/analysis.ts`'s `sharedBaseClasses`) because materializing
  //                         a value is a structuring decision, not a spelling.
  //   • a leaf const/addr — the fold bakes the displacement into the literal, changing the `.word`.
  //                         The repair is a spelling: `/basefold`'s named base or
  //                         `/offmember`'s aggregate member, both at L3.
  // The two repairs are deliberately NOT dispatched from one place. They sit at different levels
  // and partition the space by their own pre-existing predicates (a non-const pure def with no
  // gaddr in its cone, versus `l3/offmember.ts`'s leaf base), so a shared dispatch would be
  // scaffolding over two rules that already disagree about what a base is. What the reader needs
  // is the map, which is this paragraph.
  //
  // `baseOrdered` is the SECOND evidence field, and it answers about the base rather than the
  // offset: the input assembly materialized this access's base BEFORE it scaled the index
  // (raise/globalshape.ts `orderLicensedGlobals`, stamped at the structure seam; that module's
  // header carries the compiles saying which source spellings produce which order). It is what
  // says a base may be given a HOME — `l3/basecse.ts`'s `order-licensed`. Absent means "no such
  // evidence", never "the index came first": a scaling in another block is not comparable, and a
  // compiler that has not opted in stamps nothing. `exprEquals` ignores it for `operandOff`'s
  // reason — both spellings denote the same cell — and it is per SYMBOL, so every access of one
  // name carries the same answer, which is right for agbcc because one CSEd pool load serves
  // them all.
  //
  // `baseAdvanced` is the THIRD, and it answers about the ADDRESS COMPUTATION: this access's
  // address was reached by ADDING this many bytes to a register that already held — and had just
  // been used as — another address (`adds r3, #2` between two stores), rather than by a second
  // pool word or a memory-operand displacement. `raise/const.ts` records it on the literal its
  // fold produces, because the fold is what makes the three shapes indistinguishable; the
  // structure seam copies it here. `l3/advance.ts` is what reads it, to offer a pointer local
  // advanced in place. `exprEquals` ignores it for `operandOff`'s reason. Absence is never proof:
  // a target whose frontend does not lift the advance stamps nothing, and the value is a byte
  // count that can be NEGATIVE, so readers test `!== undefined`.
  | {
      k: 'index';
      base: Expr;
      idx: Expr;
      width: number;
      signed: boolean;
      /** The access MOVES A FLOAT of `width` bytes (`f32` at 4, `f64` at 8): a load whose result or a
       *  store whose value is one (frontend/fpu.ts `fpMemoryOp`), stamped at the structure seam. Width
       *  and sign alone name an integer, and every reader that rebuilds the element type from them
       *  (`scalarTypeForAccess`) takes this too, so the C backend reads the cell through `float *`
       *  where its base does not point at that float. Without it the access prints `*(s32 *)p`, which
       *  C converts: an integer compare, a float truncated on the store. `signed` means nothing here. */
      float?: true;
      lead?: Expr[];
      /** The ELEMENT type the base's own DECLARATION gives it, for the one base whose stride the
       *  C type walk cannot reconstruct: a map-declared array MEMBER (`gPtr->arr`), which
       *  `exprCType` types `undefined` because the `field` node hangs off an untyped `var`. Without
       *  it the C backend legalizes the base through a reinterpret cast (`((u8 *)gPtr->arr)[i]`),
       *  which is the CAST form's object again and defeats the whole point of naming the member.
       *
       *  IT IS A PRODUCER INVARIANT: the backend cannot vet a stated type. `derefStrideOk` tests
       *  the STATED type against the access width, never against the base, so it is true by
       *  construction for anything a producer could state AND for a statement gone stale. What
       *  the consumer does guard is PRECEDENCE — this field is consulted only where `exprCType`
       *  answers nothing (cfamily.ts `legalizedIndexBase`), so wherever the walk can read the base
       *  it corrects a stale statement instead of being overridden by it. The first producer,
       *  structure/memory-access.ts `pointeeElement`, sets it from the same `elemSize`/`elemSigned` it
       *  has just passed `spellsAccessType` on — and that predicate IS
       *  `typeEquals(T.int(width*8, elemSigned), scalarTypeForAccess(width, signed))`, so
       *  `derefStrideOk` over the stated pointer is true by construction at every width (4 by
       *  `width === 4`, 1 and 2 by `to.signed === signed`). The obligation is on the PRODUCER:
       *  state the type the access's own width and signedness agree with.
       *
       *  The second, `declaredElementMember` there, states a STRUCT: the element of a
       *  context-declared struct array (`gBgInfo[i]`), whose size it has checked against the
       *  node's stride. Only a dot-form `field` base carries one, which the printer spells
       *  unlegalized, and `exprCType` reads it (l3/typing.ts) so the member under it is typed.
       *  Its precedence is wider by one case: it also wins over a SCALAR pointee the walk reads,
       *  which is the bare-array spelling's note of the same name (`gCells[k] = gCells[j]`
       *  beside `gCells[i].tile`), since the candidate compiles against the declaration it states.
       *
       *  THE ALTERNATIVE REJECTED: teach `exprCType` the pointee layout, the way
       *  `sym.noteGlobal` types the bare-array spelling —
       *  the printer already renders `u8 grid[6][8]` for this member from this same layout. It was
       *  rejected because `SFn.globals` is also the ADDRESSABLE-BASE list, so typing the symbol
       *  there admits it as a `/livebase` base (measured on the probe: 8 extra base locals). Typing
       *  the one node costs no candidates. */
      baseElem?: IrType;
      operandOff?: number;
      baseOrdered?: true;
      baseAdvanced?: number;
      /** Spell element 0 as `base[0]`, never `*base`. The two are one lvalue to C and NOT to
       *  agbcc's alias analysis: `u.half[0]` is an ARRAY_REF of a union member, alias set 0
       *  (c-common.c `c_get_alias_set`), while `*u.half` dereferences the member's decay — an
       *  INDIRECT_REF typed by its pointee, which a compiled `*u.half = 1; *u.word = x; return
       *  *u.half;` returns stale (`mov r0, #0x1`) where the subscript reloads. Set on a view of a
       *  frame union (structure.ts `frameUnionAccess`), the one access that rests on that set,
       *  and on an element of a frame array, where it only keeps the element spelling at index 0
       *  (structure/memory-access.ts `bareArrayIndex`, l3/constinit.ts `asElement`). */
      subscript?: true;
      /** See {@link LoopPinned}. */
      loopPinned?: true;
      /** The element is the whole STRUCT the base points at, read by value: a struct argument
       *  passed as `*p` (frontend/call-plan.ts `foldByValueArgs`). Printed over the base as it is
       *  typed, never through an integer cast (backend/cfamily.ts `legalizedIndexBase`). Its
       *  `width` is 4, a word, which only keeps every scalar-width rule satisfied: the read is the
       *  base's pointee, whatever its size, and only a call argument of a by-value parameter holds
       *  one. */
      whole?: true;
    }
  // A named struct-field access `base->name` (raise/structs.ts recovered `base` as a struct
  // pointer, so the byte offset resolves to a named field instead of a scaled array index).
  // Unlike `index`, this carries the field NAME (which encodes the byte offset, `field_<off>`),
  // not a width-scaled number — the byte-offset-carrying member access cpp.ts's sub-word guard needs.
  | { k: 'field'; base: Expr; name: string; dot?: true; loopPinned?: true }
  // A GAP MARKER — the annotate-mode (`onGap: "annotate"`) spelling of a value asmlift could not
  // faithfully lift (an unmodelled instruction's `opaque` result, an unlowered transient op, a
  // dropped def). Every backend spells it as a call to the UNDEFINED symbol `ASMLIFT_ERROR("reason",
  // args…)` (the m2c `M2C_ERROR` discipline): the surrounding function is complete and readable, but
  // the source does NOT compile until the user consciously defines the macro — loud in the ARTIFACT
  // instead of loud in the process. `args` carry the source operands for context. Strict mode (the
  // default) never produces this node; it keeps the `"?"` sentinel → ContractError behavior.
  | { k: 'marker'; reason: string; args: Expr[] };

// THE SIGNEDNESS-CARRYING PAIRS. `>>` is the ARITHMETIC right shift and `>>>` the LOGICAL one;
// `/`/`%` are the SIGNED quotient and remainder and `/u`/`%u` the unsigned ones. C spells each pair
// with one token and picks between them from the operand types, so the C backend synthesizes the
// cast that pins the choice — exactly as it already synthesizes scalar deref casts from an `index`
// node's width. A backend with no spelling for one of them (IDO Pascal) declines LOUDLY on the
// operation itself, rather than on whatever artifact another language's spelling happened to leave
// in the tree.
//
// WHY THESE SPLITS AND NOT THE OTHERS. "The machine distinguishes them" is NOT the rule — the
// machine distinguishes `sltu`/`slt` too, and CMP_TO_BIN deliberately collapses `icmp_u*`→`<` etc.,
// noting that "unsignedness is in the operand types". Taking the machine as the rule would license
// more splits with no inhabitant, which is what "earn the level" forbids. The rule is the repo's
// own: a split is earned by a real, byte-load-bearing divergence WITH inhabitants that no other
// channel can carry. The shifts earned it first (~20 rows, 5 projects, 4 compilers) because the
// operand type could not carry them — a promoted narrow value is signed whatever it was loaded as.
//
// The divides earned it second, on pokeemerald:GetAnchorCoord — `(u32)(coord * a1) / (u32)a0`
// standing beside two arithmetic shifts of the same values. Their only other channel is the operand
// TYPES, reached by flipping a declaration, and there that flip is unreachable and unsound at
// once: the divisor also feeds a signed compare, so the unsigned-compare reconciliation
// (structure.ts unsignedCompareSpelling) correctly refuses it, and forcing it anyway makes agbcc
// delete the comparison as always-false. A per-operand pin is the only spelling that says "this
// division alone is unsigned".
//
// The COMPARISONS stay collapsed, and that asymmetry is the rule applying rather than an omission:
// which side a compare was spelled from genuinely underdetermines — a signed spelling that
// byte-matched was proved non-negative by the compiler — so it is refereed as a variation, while a
// division helper is a pure function of the expression's C type with no such proof available.
//
// THE FLOAT OPERATORS (`f+` `f-` `f*` `f/`) are the third split, and they are earned by what an
// integer operator MEANS to the passes that read one rather than by a spelling: C writes both with
// the same token, but `/` here is the SIGNED divide the C-family backend pins with `(s32)` casts,
// and `+`/`-` are the pointer walks, reassociations and constant folds of a dozen L3 passes. A float
// under any of those is a wrong program, so it gets operators none of them match — the same reason
// the IR has `fadd` rather than a float-typed `add`. The unary minus splits the same way (`f-` on
// `un`). The float COMPARES split for the same reason and one more: NaN makes them a partial order,
// so `negateCond` may flip `f==` and `f!=` into each other and no other — `!(a f> b)` is not
// `a f<= b`, and it prints as the `!` it is.
export type BinOp =
  | 'f+'
  | 'f-'
  | 'f*'
  | 'f/'
  | 'f<'
  | 'f<='
  | 'f>'
  | 'f>='
  | 'f=='
  | 'f!='
  | '+'
  | '-'
  | '*'
  | '/'
  | '/u'
  | '%'
  | '%u'
  | '<'
  | '<='
  | '>'
  | '>='
  | '=='
  | '!='
  | '&'
  | '|'
  | '^'
  | '<<'
  | '>>'
  | '>>>'
  | '&&'
  | '||';

/** `loopPinned` on an `index` or `field` access marks a `volatile` qualifier l3/pollpin.ts put on
 *  an access the IR makes plain — a store's target, or a read of the cell such a store writes — to
 *  hold it in a loop the compiler would move it out of: the effect count reads its qualified render
 *  as that plain access, not as a pinned device access (contracts.ts `effectsInExpr`). Never
 *  printed, and `exprEquals` ignores it: both nodes denote one cell, the contract's cell match
 *  (`mergedWithPlain`) compares a pinned store with a plain read, and a dedup that kept the wrong
 *  one of a pinned and a device access changes the count, which then refuses the tree. */
export type LoopPinned = true;

export type Stmt =
  // `compound` is SPELLING, like `const.hex`: print `x += e` / `x++` for a value that is the
  // target plus or minus `e`. Set by the readability polish (l3/polish/compound.ts), on a local the
  // compilers spell the same either way, and by the `/compound-expr` variation (l3/compoundexpr.ts),
  // a ranked candidate where they do not.
  | { k: 'assign'; name: string; value: Expr; compound?: true }
  // A memory write to an lvalue expression (`index` → `base[idx] = value` / `*base = value`;
  // `field` → `base->name = value`). Carrying the lvalue as an Expr keeps stores symmetric with
  // the load side, so the same leaf-hook / field spelling serves reads and writes alike.
  | { k: 'store'; lval: Expr; value: Expr }
  | { k: 'exprstmt'; value: Expr } // a side-effecting expression (e.g. a void call)
  | { k: 'if'; cond: Expr; then: Stmt[]; else: Stmt[] }
  // `fusedGuard` is set only by the structurer's guard fusion (the un-rotation of a guarded
  // self-loop), and is never printed: see {@link FusedGuard}.
  | { k: 'while'; cond: Expr; body: Stmt[]; fusedGuard?: FusedGuard }
  // A bottom-tested loop `do { body } while (cond);` — the body runs at least once, then the test at
  // the BOTTOM decides re-entry. This is the shape a compiler emits for a loop whose trip count it can
  // prove ≥1 (guard elided) or a source `do-while`. Distinct from `while` (test-at-top, body may run
  // 0 times) — the two are NOT interchangeable for matching.
  | { k: 'dowhile'; cond: Expr; body: Stmt[] }
  // A counted loop `for (init; cond; inc) { body }` — a PURE RE-SPELLING of a test-at-top `while`
  // (quality only). Produced ONLY by recognizing a `while` whose induction variable's init literally
  // precedes it and whose increment is literally the body's last statement, WITHOUT moving any op:
  // `assign(iv,e0); while(c){ …; assign(iv,e1) }` becomes `for(assign(iv,e0); c; assign(iv,e1)){ … }`.
  // Semantically identical to that desugaring — with ONE exception the recognizer guards against: a
  // `continue` in the body RUNS `inc` under `for` but SKIPS it under `while`, so a body containing a
  // same-level `continue` is NOT converted. `init`/`inc` are Stmts (an `assign`); a backend that
  // cannot spell native `for` may always fall back to the `while` desugaring (Pascal does), so this
  // node never forces a loud-fail.
  // `inc` is a LIST, printed as one comma expression (`i++, j = i << 2`): it runs left to right after
  // the body and on every `continue`, so a later step may read a name an earlier one wrote
  // (structure.ts `forPlanAt`, A SECOND COUNTER). It is never empty. `init` stays ONE statement, the
  // counter's (the name `cond` reads): every other stepped name's init is a statement ahead of the
  // loop, `j = lo << 3; for (i = lo; i <= hi; i++, j = i << 2)` where a source may have written
  // `for (i = lo, j = lo << 3; …)`. The two run the same, as the init clause runs right after the
  // statements ahead of it; only the reading differs.
  | { k: 'for'; init: Stmt; cond: Expr; inc: Stmt[]; body: Stmt[]; fusedGuard?: FusedGuard }
  // `break;` / `continue;` — a loop early-exit / next-iteration jump. Emitted ONLY when the target is
  // the innermost enclosing loop (bare C break/continue cannot express a multi-level exit; a deeper
  // target declines). SGI/IDO Pascal has neither, so its backend loud-fails them (like `field`/`cast`).
  //
  // `ofSwitch` makes the `break` the innermost enclosing SWITCH's instead: it leaves the arm it sits
  // in for the code after the switch (`case 1: if (c) break; case 2: …`). Legal only inside a switch
  // arm with no loop or switch between it and that arm — the producer's contract (structure.ts
  // `switchBreakAt`). The C family prints both as `break;`, so its printer refuses each where C
  // would bind it to the other kind — a plain one between `case` labels, this one in a loop body
  // (backend/cfamily.ts `refuseMisboundBreak`). A pass that reads `break` as a loop exit must skip
  // this one (l3/reindex.ts `hasLoopExit`).
  //
  // `label` names a switch-scoped `break` a case-end `goto` lands on (`L: break;`, see `goto`).
  | { k: 'break'; ofSwitch?: true; label?: string }
  | { k: 'continue' }
  // `goto <label>;` — L3 HOLDS TWO GOTOS, both narrow (docs/asmlift-101.md §2.7).
  //
  // A CASE-LABEL goto jumps to a case label of the switch it sits in, written where two or more arms
  // enter one sibling arm's body and only one of them can reach it by falling through (`case 1: if
  // (c) continue; goto L; case 2: … case 3: L: …`). `label` names the target arm's
  // `SwitchCase.label`. It is the LAST statement of a case or default body, at that body's top
  // level, and its label is a case of THAT switch — so no loop or nested switch stands between the
  // jump and its target, and the jump runs exactly what a fall-through into that arm would run.
  //
  // A CASE-END goto is the next kind, `caseEndGoto`. Both are checked by `caseGotoViolation`
  // (contracts.ts `assertCaseGotosNarrow`, which every structured and respelled tree passes). Any
  // other goto is not representable. A goto ends its path like `break` and `continue`. SGI/IDO
  // Pascal has no goto into a `case-of` arm, so its backend loud-fails it.
  | { k: 'goto'; label: string }
  // `goto <label>;` — THE CASE-END GOTO, the second goto L3 holds, a jump to the end of the arm it
  // sits in: `label` names a labelled switch-scoped `break` (`L: break;`) that is an element of a
  // statement list enclosing the goto, later in that list than the statement holding it, with no
  // switch between the two and no loop around the label inside the arm — so the jump leaves every
  // loop it sits in and then the switch, and runs nothing on the way. It is the source's `for (j…)
  // { if (hit) { …; goto L; } } k(i); L: break;`, which agbcc threads past the loop around the
  // switch (jump.c `follow_jumps`). Its own kind, not a flag on `goto`, so every pass that reads a
  // `goto` as the jump into a case arm (`switchArmSuccessors`, `switchJumpsBack`) never meets one,
  // and every exhaustive switch over `Stmt` decides it. It ends its path, and leaves the innermost
  // switch around it. Written only by l3/caseendgoto.ts. SGI/IDO Pascal has no `break`, so its
  // backend loud-fails it.
  | { k: 'caseEndGoto'; label: string }
  // A multi-way `switch` over an integer scrutinee (recovered from a comparison tree — Regime A — or
  // a jump-table `switch_br` — Regime B). `cases` are emitted IN ARRAY ORDER; `default` (if present)
  // is emitted after `defaultAt` of them, or after all of them when that is absent.
  //
  // `defaultAt` exists because C lets `default:` sit BETWEEN case labels and a compiler that lays
  // case bodies out in source order shows where the source put it. It is a COUNT of preceding arms,
  // not an index into an array a later pass may rebuild, and a count past the arms is a producer bug
  // a backend refuses. Setting it is legal only when the arm before the label does not fall through:
  // moving the label in front of a falling arm would divert that arm into the default. The C-family
  // printer terminates a non-final default with `break;` for the mirror-image reason.
  //
  // Unlike `fallsThrough` below, `defaultAt` is a SPELLING: the arm BEFORE the label is closed (the
  // rule above) and so is the default body itself (the C-family printer terminates a non-final one),
  // so a backend with no positional default (Pascal's `otherwise`) may ignore the count and still
  // emit the same program. The arm AFTER the label is under no such rule and MAY fall through — it
  // falls into the arm below it, which the label does not stand between.
  //
  // NON-NEUTRALITY NOTE (like the `index` node above): `fallsThrough` encodes a C/C++ control-flow
  // concept POSITIONALLY — `cases[i].fallsThrough === true` means control continues into
  // `cases[i+1].body`, so the array ORDER is semantically load-bearing (a backend that reorders cases
  // would break fall-through). C/C++ spell it natively; Pascal `case-of` has NO fall-through, so the
  // Pascal backend MUST loud-fail a `fallsThrough` case (it has no faithful spelling), exactly as it
  // loud-fails `field`/`cast`. Recovery must therefore only set `fallsThrough` when the fall-through
  // target is the emission-adjacent case.
  //
  // Recovery COMPUTES this flag rather than spelling it, so a source grep for `fallsThrough: true`
  // finds hand-written fixtures and nothing else, whatever the corpus does — count its inhabitants
  // by instrumenting the printer. Both regimes produce them: the jump table spells `case 4:` of
  // `kleod:UpdateWorldMapNodeAnim`, the comparison tree `synthetic:sw_fallmem:agbcc`.
  | { k: 'switch'; scrutinee: Expr; cases: SwitchCase[]; default?: Stmt[]; defaultAt?: number }
  // `unspelled` — the assembly shows no `return` STATEMENT behind this node: the machine reached
  // the epilogue here by falling into it, or on a conditional branch's own edge, never by the
  // `b <epilogue>` a source `return;` compiles to (structure.ts sets it; the reading is stated
  // there). A void return is then a no-op wherever nothing follows it, and `l3/tailret.ts` drops
  // it — which is not cosmetic: unoptimised code gives every source `return;` a branch of its own,
  // so the redundant spelling costs bytes. Advice about SPELLING; nothing may read it as semantics.
  | { k: 'return'; value?: Expr; unspelled?: true };

/** The guard a top-tested loop's condition stands in for, where the structurer's guard fusion
 *  deleted it. agbcc rotates a test-at-top loop: the exit test is duplicated into a guard ahead of
 *  the loop and a latch at its foot, so the asm tests at both. The fusion turns the pair back into
 *  one `while`, whose condition's first evaluation is the guard's test, so each pinned read that
 *  test made is still made, though the tree renders it once. The effect contract credits the
 *  guard's reads to its dropped rule from `test` (contracts.ts `fusedGuardCredit`).
 *
 *  `test` is the guard's test as the kept form would render it (the `if` around a `do-while`), so
 *  the contract keys its reads as it keys every other render. `site` names the guard: the index of
 *  its block in the function. The asm makes that guard's reads once however many times the tree
 *  holds the loop, so where a copied tail holds it twice the contract credits the guard once for
 *  them all. A `for` carries the field too, as its condition is tested before the first iteration
 *  the same way; a pass that re-spells a credited loop keeps the field, and the contract re-checks
 *  it against whatever condition the new loop has. A pass that re-spells the addresses the
 *  condition renders maps `test` the same way ({@link mapFusedGuardTests}), or the two are keyed
 *  apart and the credit is lost. */
export interface FusedGuard {
  readonly site: number;
  readonly test: Expr;
}

/** One arm of a `switch`. `values` stacks multiple `case K:` labels onto one body (`case 1: case 2:`).
 *  `fallsThrough` true ⇒ the body flows into the NEXT arm (no `break;`); see the non-neutrality note. */
export interface SwitchCase {
  values: number[];
  body: Stmt[];
  fallsThrough: boolean;
  /** The C label printed after this arm's `case` labels, present only where a `goto` of this same
   *  switch names it (see the `goto` statement). A pass that merges, drops or reorders arms keeps it
   *  on the arm it labels. */
  label?: string;
}

export interface SFn {
  name: string;
  params: { name: string; type: IrType }[];
  /** Recovered locals, declared at function top. Two INDEPENDENT volatility facts, mirroring
   *  symbols.ts's cell-vs-pointee split: `volatile` = the local OBJECT is volatile (the
   *  address-escaped frame scratch; dce.ts treats reads of it as observable), `pointeeVolatile`
   *  = the local is a pointer TO volatile data (the l3/volatileptr.ts variation; a declaration
   *  spelling only — nothing about the local itself is observable).
   *
   *  `frame` is present on a local the structurer recovered from an `laddr` — the asm
   *  MATERIALIZED the slot's address into a register, so the object provably lives in memory —
   *  and carries the machine's static access counts for it. Under Thumb that envelope is a
   *  SUB-WORD frame object: `strh/ldrh/strb/ldrb` have no `[sp,#imm]` form, so a compiler must
   *  copy `sp` first, while a word spill goes straight to `[sp,#imm]` and is recovered as an
   *  SSA value with no local of its own. So `frame` is NOT the set of every value the machine
   *  slotted. `loads`/`stores` are the yardstick a qualifier variation must match before it may
   *  declare every access to the object observable: the readability passes between here and L3
   *  may drop a store or render one machine load as two reads, and `volatile` over an access
   *  set asmlift did not preserve is a source that contradicts itself. ABSENT where the counts
   *  would be a floor rather than the set: an address reaching anything but a direct load/store
   *  leaves accesses the count cannot see.
   *
   *  ORDER MATTERS, and it means two different things at two different times. As the structurer
   *  builds it and as every L3 pass sees it, this is the RECOVERED DECLARATION ORDER — the naming
   *  walk's order — and passes reason about it as such: `l3/coalesce.ts` picks the arm-disjoint
   *  survivor by position in THIS list, so the earlier declaration wins the way a shared source
   *  local reads. The EMITTED order is this list re-sorted by `l3/slotorder.ts` inside `emit`,
   *  which happens after every pass and returns a copy. A pass that sorted the list any earlier
   *  would silently change which local survives every arm-disjoint merge.
   *
   *  ONE COMMENT, DELIBERATELY. Five sites tell a reader to consult "the SFn.locals doc"
   *  (structure/structure.ts, l3/inlinebase.ts, l3/volatileval.ts, l3/reindex.ts, l3/unreduce.ts),
   *  and TypeScript attaches only the LAST doc block before a declaration — so a second block
   *  added in front of this one would silently orphan everything above and those five references
   *  would point at half a paragraph. Append here; do not add a neighbour. */
  locals: {
    name: string;
    type: IrType;
    volatile?: true;
    pointeeVolatile?: true;
    frame?: { loads: number; stores: number };
    /** the local stands on an `undef` — storage the asm reads without ever writing it, where the
     *  MISSING assignment is the recovery. Marked because a local read and never assigned is
     *  otherwise a dropped statement (contracts.ts assertLocalsWritten). */
    uninit?: true;
    /** every `[sp,#k]` the machine homed this local at, when the asm spilled it — ascending, and
     *  usually one. Several when the naming walk put several spilled values under this one name,
     *  or a coalesce absorbed a second homed local into it; the list is the UNION and picks
     *  nothing, because which offset is the earlier DECLARATION RANK depends on the frame's
     *  direction and only `l3/slotorder.ts` holds it (ir/core.ts `SlotHomes`).
     *
     *  Present ONLY on a local recovered from word-spill VALUES. A `frame` local and a `uninit`
     *  one are deliberately left unstamped even where the offset is in hand — see the refusal at
     *  the structurer's build site for the measurement that decided it. */
    slots?: number[];
    /** The declaration's initializer, element by element, null where the source left one out
     *  (`SImage.init`) — present only on the copy the C-family emitter prints, where
     *  l3/constinit.ts folded the block copy of the compiler's anonymous constant image into it
     *  (`u8 sp0[16] = { … };`). Never on a tree a pass sees. */
    init?: (number | InitAddress | null)[];
    /** that initializer is spelled as a string literal — the image was written as one */
    initString?: true;
  }[];
  /** project globals referenced with a known declaration shape (symbol map) — typed for the
   *  legalization env (exprCType) but NEVER declared by a backend: the project's own headers
   *  declare them, exactly like every other global name asmlift emits. */
  globals?: { name: string; type: IrType }[];
  /** The globals this function names that the declaration context declares with no volatile byte
   *  — in the object, and in what it points at where it is a pointer — and that the symbol map
   *  does not qualify either (symbols.ts `declaredPlainThroughout`): the declarations add no
   *  qualifier to a read of one, or through one, beyond what the expression spells. The source may
   *  still have read through a cast of one as volatile (`((volatile struct T *)gT)->n` over
   *  `extern void *gT;`), so a reader that merges two reads asks the expressions too
   *  (`exprReadsVolatile`): two printed with no qualifier are one read in C.
   *  Absent with no context: a global no declaration covers may be volatile in a header this lift
   *  never read. Sorted by name. */
  plainGlobals?: string[];
  /** The function-scope statics this function DEFINES (structure/local-statics.ts), declared at
   *  the top of its body ahead of the locals. Unlike `globals`, the backend declares these: no
   *  header does, because the source defined them here. */
  statics?: SStatic[];
  /** The compiler's own constant images this function copies a local's initializer from
   *  (structure/local-statics.ts), under labels the source never wrote. Not statics yet: the
   *  C-family emitter folds each into the initializer of the local its copy fills, or, where that
   *  is not sound, makes it the `static const` the copy reads (l3/constinit.ts), and a backend
   *  that cannot refuses. */
  images?: SImage[];
  retType: IrType;
  body: Stmt[];
  /** Struct types this function's fields reference, declared above it by the backend. Empty
   *  unless raise/structs.ts recovered a struct. Sorted by name for deterministic output. */
  structs?: StructType[];
  /** Which way this compiler hands out frame slots against DECLARATION RANK, when it is known:
   *
   *  THE ONE COMPILER DATUM ON THE NEUTRAL TREE, and it is here rather than in a backend on
   *  purpose: `LanguageBackend.emit(fn: SFn): string` is the only seam a backend has, and widening
   *  it to `emit(fn, opts)` would hand the datum back to the seven `.emit(` CALL SITES this design
   *  exists to keep it out of. So the tree is neutral in its NODES — every node still spells the
   *  same thing in C, C++ and Pascal — and not in its emission policy, which this field is.
   *  `ascending` = the earlier-declared spilled local takes the LOWER `[sp,#k]`. Set by the
   *  structurer from `StructureOptions.spillSlotOrder`, itself a compiler behavior declared in
   *  `TargetDescription.compilerBehaviors`. ABSENT means the direction is unknown for this target
   *  and `l3/slotorder.ts` is the identity — never "ascending by default". */
  slotOrder?: 'ascending' | 'descending';
  /** Each declared callee's parameter types (an entry the printer cannot spell is `undefined`):
   *  what an argument converts to. Read by the C-family printer where `dialect` says C++ or
   *  `strictConversions` is set, either of which refuses three conversions C makes implicitly
   *  (backend/cfamily.ts `argConversion`), and by the pointer-cell conversions in every dialect
   *  (l3/ptrcell.ts). */
  declaredArgs?: Readonly<Record<string, readonly (string | undefined)[]>>;
  /** Each declared callee's return type as the project spells it, never printed: whether a call a
   *  pointer cell is compared with returns a pointer (l3/ptrcell.ts). */
  declaredReturns?: Readonly<Record<string, string>>;
  /** The names the function's own declaration gives its parameters, in order (proto-context.ts
   *  `ownParamNames`), set by the structurer from `StructureOptions.paramNames`. An emission
   *  policy like `slotOrder`: no pass reads it, and the C-family printer prints the parameters
   *  under these names where they pair one to one with `params` and collide with nothing
   *  (l3/names.ts). Every pass keeps naming the parameters `aN` in the tree. */
  paramNames?: readonly string[];
  /** The types the same declaration gives its parameters, in order (proto-context.ts
   *  `ownParamTypes`), set by the structurer from `StructureOptions.paramTypes`. An emission policy:
   *  the names print only where these pair with `params` file by file (l3/names.ts
   *  `pairsWithDeclaration`), and the C printer spells an integer parameter by its declared type
   *  where that is the same type to the body (`declaredParamSpelling`). */
  paramTypes?: readonly string[];
  /** The return type the same function's own declaration spells (proto-context.ts
   *  `ownReturnType`), set by the structurer from `StructureOptions.ownReturnType`. An emission
   *  policy: the C printer spells an integer return by it where that is the same type
   *  (l3/names.ts `declaredReturnSpelling`). */
  ownReturnType?: string;
  /** The function's own declaration — the caller's stated entry or the context's own — returns
   *  void, set by the structurer from `StructureOptions.declaredVoid`. The lift
   *  may still return a value (the context's own entry does not bound the lift's return), and
   *  l3/names.ts then names no local `result`: that name would say the function returns what its
   *  own declaration says it does not. */
  declaredVoid?: true;
  /** The emitted C is compiled AS C++. An emission policy like `slotOrder`. */
  dialect?: 'c++';
  /** The compiler parses a designated element in an initializer (`[8] = 2`) — a fact of its
   *  dialect, carried from `compilerBehaviors.designatedInitializers`. An emission policy: the
   *  C-family printer spells an initializer's left-out run by index where present, as zeros where
   *  not. */
  designators?: true;
  /** The compiler refuses C's implicit pointer conversions in C as well, as C++ does — carried from
   *  `compilerBehaviors.strictPointerConversions`. An emission policy: the C-family printer casts an
   *  argument to its declared parameter (`declaredArgs`), and a pointer of another pointee written
   *  into a pointer slot, wherever it would for C++. */
  strictConversions?: true;
}

/** An initial element that is an ADDRESS CONSTANT (ir/core.ts `LocalObject.relocs`): `symbol`'s
 *  address plus `addend` bytes, held in the element's integer type — a global's, which a
 *  declaration outside the function names. */
export interface InitAddress {
  symbol: string;
  addend: number;
}

/** One function-scope static's definition: `static [const] T name[count] = { init };`. `init` is
 *  the initial elements in order, absent for a static with no initializer (the target's bss); an
 *  element the target relocates is the {@link InitAddress} it holds. `align` is an alignment in
 *  bytes wider than the type's own, which the definition must state. */
export interface SStatic {
  name: string;
  type: IrType;
  const?: true;
  align?: number;
  init?: (number | InitAddress)[];
  /** the initializer is spelled as a string literal — a byte array the compiler aligns as a
   *  string (structure/local-statics.ts) */
  string?: true;
}

/** One constant image of the compiler's own (ir/core.ts `LocalObject.anonymous`), named by its
 *  label: an integer array typed by the directives that wrote it, and its initializer element by
 *  element — null where the source left one out (padding in the image, which C supplies as zero),
 *  the {@link InitAddress} an element the target relocates holds, and ending at the last one it
 *  spelled, so it may be shorter than `type`. */
export interface SImage {
  name: string;
  type: IrType;
  init: (number | InitAddress | null)[];
  /** the image was written as a string literal (`.ascii`) */
  string?: true;
  /** its directives write several widths (a struct's), so `type` is its bytes alone: no local's
   *  initializer, only the byte static its copies read (l3/constinit.ts) */
  bytesOnly?: true;
  /** the alignment in bytes the target shows for it where that is wider than `type`'s own, which
   *  the static it is kept as must state ({@link SStatic.align}) */
  align?: number;
}

/** A struct declaration surfaced to the backend (name + field list). Mirrors the IR struct
 *  type but lives in the neutral AST so a backend can print `struct N { ... };`. */
export interface StructType {
  name: string;
  fields: { off: number; type: IrType; name: string }[];
  size?: number;
}

/** A language backend: emits one L3 AST as concrete-language source, plus the language's
 *  comment spelling. */
export interface LanguageBackend {
  readonly id: 'c' | 'cpp' | 'pascal';
  /** Can this language spell a `switch` arm that RUNS ON into the next one (`fallsThrough`)?
   *  C and C++ can; Pascal's `case-of` cannot, and its backend loud-fails the node (see the
   *  non-neutrality note on `Stmt`'s `switch`). Declared here rather than inferred from `id`
   *  because it is what RECOVERY must ask: a comparison-tree switch has a second, behaviourally
   *  identical recovery (plain if-nesting), so minting a `fallsThrough` arm for a backend that
   *  cannot print it turns a whole function that used to decompile into a loud stub. The
   *  structurer reads it through `StructureOptions.spellSwitchFallthrough`. */
  readonly spellsSwitchFallthrough: boolean;
  /** Can this language spell a `break` that leaves a `switch` arm before its end
   *  (`{ k: 'break', ofSwitch: true }`)? C and C++ can; Pascal has no `break` at all, and its
   *  backend loud-fails the node. Asked for the same reason as `spellsSwitchFallthrough`: a
   *  closed arm with a mid-arm exit (`case 10: if (a) { if (b) break; g(1); } h(2); break;`) also
   *  spells without one, by copying the code the arm meets at into each path, which Pascal prints.
   *  The structurer reads it through `StructureOptions.spellSwitchBreak`. */
  readonly spellsSwitchBreak: boolean;
  /** Can this language spell a `return` before the end of the function? C and C++ can; Pascal
   *  cannot, and its backend loud-fails one. Asked for the same reason again: the join past early
   *  returns ends each arm that leaves early in a `return`, and the same branch also spells by
   *  copying the code below it into each arm (the return-tail copies), which Pascal prints. The
   *  structurer reads it through `StructureOptions.spellEarlyReturns`. */
  readonly spellsEarlyReturn: boolean;
  emit(fn: SFn): string;
  /** The text `emit` printed BEFORE its readability polish (l3/polish/), on a backend `polished`
   *  made: the published names, and no other re-spelling. The polish only re-spells, and the bytes
   *  are the draft's; but two decisions that read PRINTED TEXT — the return-tail reading's size
   *  bound (pipeline.ts `structureReturnTailReading`) and rank's duplicate-source collapse (rank.ts)
   *  — read this, so a polish that drops a line or prints two trees as one text moves no reading and
   *  merges no candidates. Read it through {@link emitDraft}; absent ⇒ `emit` has no polish. */
  draft?(fn: SFn): string;
  /** `emit` through the readability polish, or its draft, where the backend has one (the C family).
   *  Callers do not call it: `polished` (l3/polish/) builds a backend from it. */
  polishedEmit?(fn: SFn, polish: PrintPolish): string;
  // Spell ONE LINE of text as a comment in this language (C block comments, Pascal `(* … *)`).
  // Used by the annotate-mode stub path to carry the failure reason + the original asm
  // alongside the emitted marker, so a human/LLM has the raw material to finish by hand.
  comment(text: string): string;
}

/** The backend's text before its polish (`LanguageBackend.draft`), or its emitted text where it has
 *  none: what every decision that reads printed text measures. */
export function emitDraft(backend: LanguageBackend, fn: SFn): string {
  return backend.draft ? backend.draft(fn) : backend.emit(fn);
}

/** The dot-form base of a `field` node — the array-element `index` node under an
 *  `arr[i].field` access — or undefined for the arrow form. THE one copy of the dot-vs-arrow
 *  rule, as a NARROWING accessor (no bare `as` at the consumers): the C-family printer spells
 *  from it and the deref contract (assertDerefsTyped) type-checks against it; a per-consumer
 *  copy would let the two silently disagree on the same AST. */
export function dotBase(f: Extract<Expr, { k: 'field' }>): Extract<Expr, { k: 'index' }> | undefined {
  return f.base.k === 'index' ? f.base : undefined;
}

/** Boolean projection of `dotBase` for conditions that need no narrowing. */
export function fieldSpellsDot(f: Extract<Expr, { k: 'field' }>): boolean {
  // dot also spells a STRUCT-VALUE global's field (`gSym.field`, the symbol-map layout path) —
  // marked explicitly by the structurer via `dot: true` since the base is a `var`, not an index.
  return dotBase(f) !== undefined || f.dot === true;
}

/** The value of `e` where it is integer arithmetic on constants alone (`+ - * << |`, under casts that
 *  do not narrow), or null. The EXACT evaluator of a constant the machine built in several
 *  instructions: agbcc spells 256 and up as an 8-bit immediate shifted (`mov r2,#0x80; lsl r2,r2,#1`),
 *  which the tree keeps as `128 << 1` — a copy's count (l3/constinit.ts), or the byte of a declared
 *  element past the immediate range (structure/memory-access.ts `globalConstByte`). A cast to fewer
 *  than 32 bits would wrap the value, so it is none; so is a result past a safe integer, where a
 *  count or a byte offset has no meaning. Its one sibling is l3/regspell.ts `constValue`, which
 *  wraps at 32 bits as the compilers fold and reads unary `-`/`~`, `&` and `^`: the value a
 *  compare's operand has at run time, which is the question `/bound-local` asks there. The two are
 *  kept apart because they answer different questions: an address or a count that wrapped is not
 *  the byte the code reaches, so this one declines where that one wraps. */
export function constantValue(e: Expr): number | null {
  if (e.k === 'cast') {
    return e.to.kind === 'int' && e.to.width < 32 ? null : constantValue(e.e);
  }
  if (e.k === 'const') {
    return e.value;
  }
  if (e.k !== 'bin') {
    return null;
  }
  const l = constantValue(e.l);
  const r = constantValue(e.r);
  if (l === null || r === null) {
    return null;
  }
  const v =
    e.op === '+'
      ? l + r
      : e.op === '-'
        ? l - r
        : e.op === '*'
          ? l * r
          : e.op === '<<'
            ? r >= 0 && r < 32
              ? l * 2 ** r
              : null
            : e.op === '|'
              ? l >= 0 && r >= 0 && l < 2 ** 31 && r < 2 ** 31
                ? l | r
                : null
              : null;
  return v !== null && Number.isSafeInteger(v) ? v : null;
}

/** Structural equality of two expression trees. THE one copy of Expr deep-equal (like
 *  fieldSpellsDot/derefStrideOk), exhaustive under noImplicitReturns like the walkers below.
 *
 *  Key-order-independent for every EXPR field — a switch, not a stringify. NOT for the `cast`
 *  arm's TARGET TYPE, which is compared by serialization and so is order-sensitive: two `IrType`
 *  objects with the same fields written in a different order compare UNEQUAL. That is why the
 *  inline `IrType` literals elsewhere in the codebase are written in `T.int`/`T.ptr` key order —
 *  matching the constructors keeps them comparable against constructed types.
 *
 *  `typeEquals` (ir/types.ts) is NOT the fix: it ignores `struct.size`, so it is strictly more
 *  permissive, and swapping it in here would let a CSE collapse two accesses whose struct stride
 *  differs. */
export function exprEquals(a: Expr, b: Expr): boolean {
  if (a.k !== b.k) {
    return false;
  }
  switch (a.k) {
    case 'var':
      return a.name === (b as typeof a).name;
    case 'addr':
      return a.name === (b as typeof a).name;
    case 'const':
      return a.value === (b as typeof a).value;
    case 'fconst':
      return a.bits === (b as typeof a).bits;
    case 'bin': {
      const bb = b as typeof a;
      return a.op === bb.op && exprEquals(a.l, bb.l) && exprEquals(a.r, bb.r);
    }
    case 'un': {
      const bb = b as typeof a;
      return (
        a.op === bb.op &&
        (a.op !== 'fabs' || (bb.op === 'fabs' && a.fn === bb.fn && a.returns === bb.returns)) &&
        exprEquals(a.e, bb.e)
      );
    }
    case 'postincr': {
      const bb = b as typeof a;
      return a.name === bb.name && a.by === bb.by;
    }
    case 'cellupdate': {
      const bb = b as typeof a;
      return a.by === bb.by && exprEquals(a.lv, bb.lv);
    }
    case 'cast': {
      const bb = b as typeof a;
      // `volatile` is part of the SPELLING, compared for the same reason `lead` and `dot` are: a
      // CSE or dedup that treats these as equal keeps one node and drops the other, silently
      // rewriting a volatile access as a plain one.
      return (
        JSON.stringify(a.to) === JSON.stringify(bb.to) &&
        (a.volatile ?? false) === (bb.volatile ?? false) &&
        exprEquals(a.e, bb.e)
      );
    }
    case 'call': {
      const bb = b as typeof a;
      // `wide64` is part of the node's IDENTITY, compared for the same reason `volatile` is one
      // cast up: it decides the rank every operand pin is taken at, so two calls that differ in it
      // are two different expressions and a dedup that kept one would respell the other's
      // arithmetic.
      //
      // NO PIPELINE INPUT REACHES THIS TERM TODAY, and saying so is cheaper than a witness that
      // cannot exist: the stamp is a pure function of the callee name (`structure.ts` reads the
      // call result's IR width, which the frontend set from the callee's declared return), so two
      // `call` nodes sharing `fn` and `args` always share `wide64` and deleting the term leaves
      // the whole core suite green. What pins it is a direct test of THIS function's contract in
      // test/int64-repr.test.ts, over two nodes built by hand — which is the honest bar, because
      // the claim being made is about `exprEquals` and not about a path through the pipeline.
      return (
        (typeof a.fn === 'string' || typeof bb.fn === 'string' ? a.fn === bb.fn : exprEquals(a.fn, bb.fn)) &&
        (a.wide64 ?? false) === (bb.wide64 ?? false) &&
        (a.sret === undefined ? bb.sret === undefined : bb.sret !== undefined && typeEquals(a.sret, bb.sret)) &&
        (a.returns === undefined
          ? bb.returns === undefined
          : bb.returns !== undefined && typeEquals(a.returns, bb.returns)) &&
        (a.byValue ?? []).map((x) => x.at).join() === (bb.byValue ?? []).map((x) => x.at).join() &&
        a.args.length === bb.args.length &&
        a.args.every((x, i) => exprEquals(x, bb.args[i]))
      );
    }
    case 'index': {
      const bb = b as typeof a;
      // `lead` is part of the ADDRESS (`g[0][i]` and `g[1][i]` are different elements), so it
      // must be compared — an omission here would let CSE/dedup collapse two distinct accesses.
      // The EVIDENCE fields (`operandOff`, `baseOrdered`, `baseAdvanced`) deliberately are NOT:
      // two accesses agreeing on everything else denote the same cell and print the same subscript
      // however the machine spelled the offset, so a CSE that collapses them respells nothing.
      const lead = a.lead ?? [];
      const bLead = bb.lead ?? [];
      return (
        a.width === bb.width &&
        a.signed === bb.signed &&
        a.float === bb.float &&
        lead.length === bLead.length &&
        lead.every((v, i) => exprEquals(v, bLead[i])) &&
        // `baseElem` is part of the SPELLING for the same reason `lead` is: it decides whether the
        // base takes the reinterpret cast, so two otherwise-equal nodes disagreeing about it print
        // two different expressions. (Its one producer derives it from the base and the width, so
        // nodes that agree on those agree here too — this cannot reject a real CSE.)
        (a.baseElem === undefined
          ? bb.baseElem === undefined
          : bb.baseElem !== undefined && typeEquals(a.baseElem, bb.baseElem)) &&
        exprEquals(a.base, bb.base) &&
        exprEquals(a.idx, bb.idx)
      );
    }
    case 'field': {
      const bb = b as typeof a;
      // `dot` is part of the SPELLING, and for the same reason `lead` is compared above: a CSE or
      // dedup that treats these as equal keeps one node and discards the other, silently rewriting
      // `p->field_4` as `p.field_4` (or the reverse). Both compile only for the base type each
      // belongs to, so collapsing them is how a valid access becomes an invalid one — or worse, a
      // valid one against a different object.
      return a.name === bb.name && (a.dot ?? false) === (bb.dot ?? false) && exprEquals(a.base, bb.base);
    }
    case 'marker': {
      const bb = b as typeof a;
      return (
        a.reason === bb.reason && a.args.length === bb.args.length && a.args.every((x, i) => exprEquals(x, bb.args[i]))
      );
    }
  }
}

/** Do two statements print the same C? The leaf statements compare through {@link exprEquals},
 *  and an `if` arm by arm; every other kind answers no, which can only keep apart two statements a
 *  caller might have merged. */
export function stmtEquals(a: Stmt, b: Stmt): boolean {
  switch (a.k) {
    case 'assign':
      return b.k === 'assign' && a.name === b.name && exprEquals(a.value, b.value);
    case 'store':
      return b.k === 'store' && exprEquals(a.lval, b.lval) && exprEquals(a.value, b.value);
    case 'exprstmt':
      return b.k === 'exprstmt' && exprEquals(a.value, b.value);
    case 'return':
      return (
        b.k === 'return' &&
        (a.unspelled ?? false) === (b.unspelled ?? false) &&
        (a.value === undefined ? b.value === undefined : b.value !== undefined && exprEquals(a.value, b.value))
      );
    case 'if':
      return b.k === 'if' && exprEquals(a.cond, b.cond) && stmtsEqual(a.then, b.then) && stmtsEqual(a.else, b.else);
    default:
      return false;
  }
}

/** {@link stmtEquals} over two lists, in order. */
export function stmtsEqual(a: readonly Stmt[], b: readonly Stmt[]): boolean {
  return a.length === b.length && a.every((s, i) => stmtEquals(s, b[i]));
}

/** The node a merge KEEPS when it found `a` and `b` equal ({@link exprEquals}) and drops one: `a`,
 *  with every compare carrying `unsignedCmp` if it did in EITHER. Equality ignores the evidence
 *  because two compares that print alike are one expression to C; but when one of them was lowered
 *  from an `icmp_u` and the other from a signed compare, the kept node now stands for both paths,
 *  and the finished-tree judgment (l3/typing.ts `signedOverUnsignedCompare`) can only see the
 *  unsigned one's obligation if the node still says so. Keeping `a` bare would publish a signed
 *  `x < y` on the path that compared unsigned (an slt arm and an sltu arm merged by l3/tailmerge.ts
 *  under `/signed-cmp`). Precondition: `exprEquals(a, b)`, so the two trees walk in step. */
export function unionEvidence(a: Expr, b: Expr): Expr {
  // `mapExprChildren` calls `f` in `exprChildren` order (an object literal evaluates its
  // properties in source order), so the i-th call pairs with b's i-th child. Not by identity: one
  // child object may sit in two positions, each with its own counterpart in `b`.
  const bs = exprChildren(b);
  let i = 0;
  const out = mapExprChildren(a, (c) => unionEvidence(c, bs[i++]));
  return out.k === 'bin' && b.k === 'bin' && b.unsignedCmp === true && out.unsignedCmp !== true
    ? { ...out, unsignedCmp: true }
    : out;
}

/** {@link unionEvidence} over two statements {@link stmtEquals} found equal. */
export function unionStmtEvidence(a: Stmt, b: Stmt): Stmt {
  switch (a.k) {
    case 'assign':
      return b.k === 'assign' ? { ...a, value: unionEvidence(a.value, b.value) } : a;
    case 'store':
      return b.k === 'store'
        ? { ...a, lval: unionEvidence(a.lval, b.lval), value: unionEvidence(a.value, b.value) }
        : a;
    case 'exprstmt':
      return b.k === 'exprstmt' ? { ...a, value: unionEvidence(a.value, b.value) } : a;
    case 'return':
      return b.k === 'return' && a.value !== undefined && b.value !== undefined
        ? { ...a, value: unionEvidence(a.value, b.value) }
        : a;
    case 'if':
      return b.k === 'if'
        ? {
            ...a,
            cond: unionEvidence(a.cond, b.cond),
            then: unionStmtsEvidence(a.then, b.then),
            else: unionStmtsEvidence(a.else, b.else),
          }
        : a;
    default:
      return a;
  }
}

/** {@link unionStmtEvidence} over two lists {@link stmtsEqual} found equal. */
export function unionStmtsEvidence(a: readonly Stmt[], b: readonly Stmt[]): Stmt[] {
  return a.map((s, i) => unionStmtEvidence(s, b[i]));
}

/** THE spelling of an `opaque`'s gap reason, in one place: `structure.ts` writes it into the
 *  marker, `contracts.ts` matches on it to prove the gap was not dropped, and the benchmark
 *  classifies declines by it. Two spellings make that contract silently vacuous — enforced-looking
 *  and never firing, since it is an EQUALITY between what the IR carries and what the output shows.
 *
 *  TWO PRODUCERS, TWO SENTENCES, and they name different capabilities: an INSTRUCTION no frontend
 *  decodes (`adc`), and a call into the compiler's own RUNTIME that no recogniser folded
 *  (`__div2i`). The attrs decide which, so a producer chooses by what it stamps rather than by
 *  spelling a string. `?` when a frontend stamps neither. */
export function gapReasonFor(attrs: { mnemonic?: unknown; helper?: unknown }): string {
  if (typeof attrs.helper === 'string') {
    return `no model for the runtime helper '${attrs.helper}'`;
  }
  return `unmodelled instruction '${typeof attrs.mnemonic === 'string' ? attrs.mnemonic : '?'}'`;
}

// ── the ONE traversal vocabulary ───────────────────────────────────────────────────────────────
// Every generic walker derives from these helpers, so a NEW node kind is a compile error in
// exactly one place per union (the switches are exhaustive under noImplicitReturns) — a
// hand-rolled walker that misses a node kind is a silent bug. Specialized walkers with per-kind
// SEMANTICS (loop-boundary scans like hasEnclosingContinue, rebuilding transforms like
// recognizeForLoops) rightly keep their own switches.

/** The direct sub-expressions of `e`, in syntactic order. */
export function exprChildren(e: Expr): Expr[] {
  switch (e.k) {
    case 'var':
    case 'const':
    case 'fconst':
    case 'addr':
    case 'postincr':
      return [];
    case 'bin':
      return [e.l, e.r];
    case 'un':
    case 'cast':
      return [e.e];
    case 'cellupdate':
      return [e.lv];
    case 'call':
      return typeof e.fn === 'string' ? e.args : [e.fn, ...e.args];
    case 'index':
      return [e.base, ...(e.lead ?? []), e.idx];
    case 'field':
      return [e.base];
    case 'marker':
      return e.args;
  }
}

/** Rebuild `e` with each direct sub-expression mapped through `f` (shallow; recurse in `f`). */
export function mapExprChildren(e: Expr, f: (c: Expr) => Expr): Expr {
  switch (e.k) {
    case 'var':
    case 'const':
    case 'fconst':
    case 'addr':
    case 'postincr':
      return e;
    case 'bin':
      return { ...e, l: f(e.l), r: f(e.r) };
    case 'un':
    case 'cast':
      return { ...e, e: f(e.e) };
    case 'cellupdate':
      return { ...e, lv: f(e.lv) };
    case 'call':
      return { ...e, ...(typeof e.fn === 'string' ? {} : { fn: f(e.fn) }), args: e.args.map(f) };
    case 'index':
      return { ...e, base: f(e.base), ...(e.lead ? { lead: e.lead.map(f) } : {}), idx: f(e.idx) };
    case 'field':
      return { ...e, base: f(e.base) };
    case 'marker':
      return { ...e, args: e.args.map(f) };
  }
}

/** The expressions a statement DIRECTLY contains, in syntactic order. */
export function stmtExprs(s: Stmt): Expr[] {
  switch (s.k) {
    case 'assign':
      return [s.value];
    case 'store':
      return [s.lval, s.value];
    case 'exprstmt':
      return [s.value];
    case 'return':
      return s.value ? [s.value] : [];
    case 'if':
    case 'while':
    case 'dowhile':
      return [s.cond];
    case 'for':
      return [s.cond];
    case 'switch':
      return [s.scrutinee];
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return [];
  }
}

/** Rebuild `s` with EVERY expression position mapped through `f` — store lvalues and loop/switch
 *  heads included, nested statements recursively. The rewrite dual of stmtExprs/stmtChildren, for
 *  the PURE 1:1 case: one expression in, one expression out, every statement kept.
 *
 *  A PASS THAT HAND-ROLLS ITS OWN MAPPER IS NOT A MISSED MIGRATION. Several do, because their
 *  contract is not this one — a rewrite that may DECLINE, one that INSERTS statements, one that
 *  rewrites assign TARGETS as well as expressions, one that turns a statement into a list. Check
 *  the contract before pointing one of them here. */
export function mapStmtExprs(s: Stmt, f: (e: Expr) => Expr): Stmt {
  const mapS = (x: Stmt): Stmt => mapStmtExprs(x, f);
  switch (s.k) {
    case 'assign':
      return { ...s, value: f(s.value) };
    case 'store':
      return { ...s, lval: f(s.lval), value: f(s.value) };
    case 'exprstmt':
      return { ...s, value: f(s.value) };
    case 'return':
      return s.value ? { ...s, value: f(s.value) } : s;
    case 'if':
      return { ...s, cond: f(s.cond), then: s.then.map(mapS), else: s.else.map(mapS) };
    case 'while':
    case 'dowhile':
      return { ...s, cond: f(s.cond), body: s.body.map(mapS) };
    case 'for':
      return { ...s, init: mapS(s.init), cond: f(s.cond), inc: s.inc.map(mapS), body: s.body.map(mapS) };
    case 'switch':
      return {
        ...s,
        scrutinee: f(s.scrutinee),
        cases: s.cases.map((c) => ({ ...c, body: c.body.map(mapS) })),
        default: s.default?.map(mapS),
      };
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return s;
  }
}

/** An address the target can REMATERIALIZE: a constant expression, reading no variable and no
 *  memory. Which ENCODING the compiler picked for it is not a property of the source — agbcc
 *  spells a pool word `(s32 *)33569456` but a shift-encodable one `(s32 *)(128 << 18)`, and every
 *  GBA hardware region (EWRAM 0x2000000, I/O 0x4000000, VRAM 0x6000000 …) takes the second form —
 *  so both must reach the same admission or the whole MMIO/VRAM fill family declines on its
 *  address. A bare `(T *)0` is excluded — a null base is not a walk — but the test is on the
 *  LITERALS the expression mentions, not on the value they fold to, so `(T *)(5 - 5)` passes.
 *  Folding would need a constant evaluator no consumer has another use for, and both consumers
 *  keep the expression verbatim, so no decision downstream reads the value.
 *
 *  Two ask it: the walk re-index (l3/reindex.ts) about a walk base, and the `volatile` qualifier
 *  (l3/volatileptr.ts) about what feeds a pointer local. They must agree — a MMIO fill whose base
 *  one admits and the other refuses can be re-indexed but never qualified, so the paired
 *  `/indexed/volatile` spelling is unreachable at exactly the hardware addresses it is for.
 *
 *  Two respell variations reading the same initializers are deliberately NOT here: l3/inlinebase.ts
 *  substitutes the address at each use, l3/nearbase.ts clusters neighbours by distance, and both
 *  need the VALUE, which is the evaluator above. Declining a shift-encoded base there costs a
 *  variation that does not fire, and the population is small: over klonoa's 531 lifting functions,
 *  one inlinebase-shaped local with no symbol map and none with it; a folded nearbase would form
 *  a new cluster in 4 functions mapless and 1 with the map. Both counts were zero over the agbcc
 *  benchmark rows that lifted when the variations landed — a MEASUREMENT over a corpus that grows, so
 *  re-take it rather than quoting it: a new row falsifies the number, not the argument. */
export function rematerializableAddress(e: Expr): boolean {
  let nonZero = false;
  let ok = true;
  const visit = (x: Expr): void => {
    switch (x.k) {
      case 'const':
        nonZero ||= x.value !== 0;
        break;
      case 'cast':
      case 'bin':
      case 'un':
        break;
      default:
        ok = false; // var, addr, postincr, index, field, call, marker
        return;
    }
    for (const c of exprChildren(x)) {
      visit(c);
    }
  };
  visit(e);
  return ok && nonZero;
}

/** The local or global a node NAMES, or undefined for one that names none — the whole Expr
 *  vocabulary a "which names does this tree mention" walk has to know about, in one place, because
 *  a collector that misses a kind reports a SHORT live range and a short range is a clobber where a
 *  long one is only a missed merge.
 *
 *  `call`'s `fn` is not one of them: it names a function, and the walks that care about that ask
 *  for it beside this (l3/hoist.ts). A walk that must tell the kinds APART — `&v` is a write where
 *  a bare `v` is a read — keeps its own arms; this answers the name, not what is done to it. */
export function mentionedName(e: Expr): string | undefined {
  return e.k === 'var' || e.k === 'addr' || e.k === 'postincr' ? e.name : undefined;
}

/** The callee a call names, or undefined for an indirect one. */
export function calleeOf(e: Extract<Expr, { k: 'call' }>): string | undefined {
  return typeof e.fn === 'string' ? e.fn : undefined;
}

/** Whether the tree contains a node with an EFFECT no re-ordering may move: a call, a marker
 *  standing in for an unmodelled instruction (annotate mode), or a pre- or post-increment's write. */
export function exprHasEffect(e: Expr): boolean {
  return (
    e.k === 'call' ||
    e.k === 'marker' ||
    e.k === 'postincr' ||
    e.k === 'cellupdate' ||
    exprChildren(e).some(exprHasEffect)
  );
}

/** Whether the tree performs an access to a `volatile` object — the OTHER thing no re-ordering may
 *  move, and the one `exprHasEffect` deliberately does not answer: that one is about a call, this
 *  about a QUALIFIER, and a pass that asks the first where it means the second reorders device
 *  accesses while its gate reports clean.
 *
 *  Three spellings assert one thing, and all three are here because a pass that knew only the cast
 *  would miss the two a later variation writes: a `volatile` cast (where a raw address carries it), a
 *  read through a pointer local declared to point at volatile data (l3/volatileptr.ts), and a read
 *  of a `volatile` local object (l3/volatileval.ts). A bare cast counts even with no deref under it
 *  — the qualifier is on the ACCESS the cast exists to spell, and every caller so far is asking
 *  whether it may move the expression rather than how many accesses it holds. */
export function exprReadsVolatile(e: Expr, sfn: SFn): boolean {
  const pointee = new Set(sfn.locals.filter((l) => l.pointeeVolatile).map((l) => l.name));
  const object = new Set(sfn.locals.filter((l) => l.volatile).map((l) => l.name));
  const namesUnder = (x: Expr): string[] =>
    [...subterms(x)].filter((y): y is Extract<Expr, { k: 'var' }> => y.k === 'var').map((y) => y.name);
  return [...subterms(e)].some(
    (x) =>
      (x.k === 'cast' && x.volatile === true) ||
      (x.k === 'var' && object.has(x.name)) ||
      ((x.k === 'index' || x.k === 'field') && namesUnder(x).some((n) => pointee.has(n))),
  );
}

/** every node of an expression tree, itself included */
function* subterms(e: Expr): Generator<Expr> {
  yield e;
  for (const c of exprChildren(e)) {
    yield* subterms(c);
  }
}

export type Assign = Extract<Stmt, { k: 'assign' }>;

/** Every `assign` in the tree, at any nesting. ORDER-FREE: its callers ask what a name is ever
 *  assigned, never which assignment comes first, so a switch default's position does not matter. */
export function assignsIn(body: readonly Stmt[]): Assign[] {
  const out: Assign[] = [];
  const visit = (s: Stmt): void => {
    if (s.k === 'assign') {
      out.push(s);
    }
    stmtChildren(s).forEach(visit);
  };
  body.forEach(visit);
  return out;
}

/** Grow `seed` over assignments to a fixpoint: an assignment adds its target when `propagates`
 *  says its value carries what the set holds so far. A FLOW-INSENSITIVE taint, which is what each
 *  caller wants — the question is what a name may EVER hold, so one assignment anywhere is
 *  enough. Callers own the seed and the rule; this owns only the iteration. */
export function taintOverAssigns(
  assigns: readonly Assign[],
  seed: Iterable<string>,
  propagates: (a: Assign, tainted: ReadonlySet<string>) => boolean,
): Set<string> {
  const tainted = new Set(seed);
  for (let grew = true; grew;) {
    grew = false;
    for (const a of assigns) {
      if (!tainted.has(a.name) && propagates(a, tainted)) {
        tainted.add(a.name);
        grew = true;
      }
    }
  }
  return tainted;
}

/** The statements a statement DIRECTLY contains, in the order a backend prints them — a `switch`
 *  splices its default in at `defaultAt` for that reason. NOTE for document-order walks: a `for`'s
 *  init/inc are listed here while its cond is in stmtExprs — a walker visiting exprs-then-stmts
 *  sees the cond before the init. */
export function stmtChildren(s: Stmt): Stmt[] {
  switch (s.k) {
    case 'assign':
    case 'store':
    case 'exprstmt':
    case 'return':
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return [];
    case 'if':
      return [...s.then, ...s.else];
    case 'while':
    case 'dowhile':
      return s.body;
    case 'for':
      return [s.init, ...s.inc, ...s.body];
    case 'switch': {
      const arms = s.cases.map((c) => c.body);
      arms.splice(s.defaultAt ?? s.cases.length, 0, s.default ?? []);
      return arms.flat();
    }
  }
}

/** Every statement under `body`, nested ones included, each before the statements it contains
 *  (`stmtChildren` order). The one statement walk, as `walkExprs` is the one expression walk. */
export function* walkStmts(body: readonly Stmt[]): Generator<Stmt> {
  for (const s of body) {
    yield s;
    yield* walkStmts(stmtChildren(s));
  }
}

/** A statement that REPEATS what it contains — what {@link isLoop} narrows to.
 *
 *  Derived STRUCTURALLY, not from a second list of kinds: a repeating statement is exactly one that
 *  carries both a `cond` and a `body`, and no other `Stmt` carries both (`if` has `cond` without
 *  `body`, `switch` has neither). A new repeating kind therefore joins this type by construction,
 *  where a hand-written kind list falls out of step SILENTLY — TypeScript does not check a
 *  predicate's body against the type it asserts. */
export type Loop = Extract<Stmt, { cond: Expr; body: Stmt[] }>;

/** Does this statement REPEAT what it contains? Its body and its own condition run once per
 *  iteration, which is the fact half of `l3/` asks about: a hoist out of one is loop-invariant
 *  code motion, a copy inside one re-runs, and a live range that crosses one is under pressure.
 *
 *  It lives here, exhaustive and with no `default`, for the reason {@link stmtLists} does: a new
 *  `Stmt` kind that repeats is then a compile error at ONE site rather than a silent `false` in
 *  each caller's own hand-spelled kind test. It NARROWS to {@link Loop} rather than returning
 *  `boolean`, because a caller that reaches `body` afterwards cannot use a `boolean` one and spells
 *  the kind test out again instead. `backend/pascal.ts` is where that costs correctness: its
 *  `hasReturn` walk decides a LOUD failure — Pascal's `case-of` cannot spell an early `return` — so
 *  a repeating kind read as a non-loop turns the refusal into an emitted miscompile. */
export function isLoop(s: Stmt): s is Loop {
  switch (s.k) {
    case 'while':
    case 'dowhile':
    case 'for':
      return true;
    case 'if':
    case 'switch':
    case 'assign':
    case 'store':
    case 'exprstmt':
    case 'return':
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return false;
  }
}

/** Why `body` breaks the two forms a `goto` may take in L3 (the `goto` statement's contract), or
 *  null when every `goto` in it keeps one. A case-label goto is the LAST statement of a case or
 *  default body, at that body's top level, naming a label one case of THAT switch carries. A
 *  case-end goto (`caseEndGoto`) names a labelled switch-scoped `break` later in a statement list that
 *  encloses it, inside the same switch arm, with no switch between them; ifs and loops may stand
 *  between, but no loop may stand between the labelled `break` and its arm. Labels are unique
 *  across the function, case labels and `break` labels together. Any other placement is refused:
 *  a case-label goto under an `if`, in a loop body, in a nested switch's arm aimed at the outer
 *  switch or before another statement; a case-end goto in a nested switch, in another arm, outside
 *  the switch, or after its label; a labelled `break` that is not the switch's or sits in a loop.
 *
 *  Shared by contracts.ts `assertCaseGotosNarrow`, which every structured and respelled tree
 *  passes, and the C-family printer, which asks it of every function it prints: a pass that moves
 *  a statement across an arm boundary is caught at the one place the program is spelled. */
export function caseGotoViolation(body: readonly Stmt[]): string | null {
  const seen = new Set<string>();
  const claim = (label: string): string | null => {
    if (seen.has(label)) {
      return `the label \`${label}\` is carried by two switch arms`;
    }
    seen.add(label);
    return null;
  };
  /** `labels`: the case labels a case-label goto here may name (null outside an arm's top level's
   *  reach); `ends`: the `break` labels a case-end goto here may name; `inArm`: inside a switch arm
   *  with no loop entered since it began, where a labelled `break` may sit. */
  type Scope = { labels: ReadonlySet<string> | null; armTop: boolean; ends: ReadonlySet<string>; inArm: boolean };
  const walk = (list: readonly Stmt[], scope: Scope): string | null => {
    // `after[i]`: the `break` labels later in this list than `i`, beside the enclosing ones — built
    // only for a list holding one, so the walk allocates nothing per statement on a goto-free tree
    const after = endsAfter(list, scope.ends);
    for (const [i, s] of list.entries()) {
      if (s.k === 'caseEndGoto') {
        if (!scope.ends.has(s.label)) {
          return `\`goto ${s.label};\` names no labelled \`break;\` that ends the switch arm it sits in`;
        }
        continue;
      }
      if (s.k === 'goto') {
        if (scope.labels === null || !scope.armTop || i !== list.length - 1) {
          return `\`goto ${s.label};\` is not the last statement of a switch arm's own body`;
        }
        if (!scope.labels.has(s.label)) {
          return `\`goto ${s.label};\` names no case label of the switch it sits in`;
        }
        continue;
      }
      if (s.k === 'break' && s.label !== undefined) {
        if (s.ofSwitch !== true || !scope.inArm) {
          return `the label \`${s.label}\` is not on a \`break;\` that leaves a switch arm`;
        }
        const why = claim(s.label);
        if (why !== null) {
          return why;
        }
        continue;
      }
      if (s.k === 'switch') {
        const own = new Set<string>();
        for (const c of s.cases) {
          if (c.label !== undefined) {
            const why = claim(c.label);
            if (why !== null) {
              return why;
            }
            own.add(c.label);
          }
        }
        for (const arm of [...s.cases.map((c) => c.body), s.default ?? []]) {
          const why = walk(arm, { labels: own, armTop: true, ends: NO_ENDS, inArm: true });
          if (why !== null) {
            return why;
          }
        }
        continue;
      }
      // The `break` labels later in this list are the ends a goto inside `s` may reach. Inside a
      // loop the switch's case labels are out of reach (a case-label goto there would leave the
      // loop) and no `break;` leaves the arm.
      const ends = after?.[i] ?? scope.ends;
      const loop = isLoop(s);
      for (const inner of stmtLists(s)) {
        const why = walk(inner, {
          labels: loop ? null : scope.labels,
          armTop: false,
          ends,
          inArm: scope.inArm && !loop,
        });
        if (why !== null) {
          return why;
        }
      }
      if (s.k === 'for') {
        const why = walk([s.init, ...s.inc], { labels: null, armTop: false, ends: NO_ENDS, inArm: false });
        if (why !== null) {
          return why;
        }
      }
    }
    return null;
  };
  return walk(body, { labels: null, armTop: false, ends: NO_ENDS, inArm: false });
}

const NO_ENDS: ReadonlySet<string> = new Set();

/** For each index of `list`, `outer` and the labels of the labelled `break`s that are elements of
 *  `list` after it; undefined where `list` holds none, so every index reads `outer`. */
function endsAfter(list: readonly Stmt[], outer: ReadonlySet<string>): ReadonlySet<string>[] | undefined {
  if (!list.some((s) => s.k === 'break' && s.label !== undefined)) {
    return undefined;
  }
  const out: ReadonlySet<string>[] = new Array(list.length);
  let later: ReadonlySet<string> = outer;
  for (let i = list.length - 1; i >= 0; i--) {
    out[i] = later;
    const s = list[i];
    if (s.k === 'break' && s.label !== undefined) {
      later = new Set([...later, s.label]);
    }
  }
  return out;
}

/** Does a case-end `goto` in `list`, at any depth, name a labelled `break` that `list` does not
 *  hold — so the jump leaves `list`, and every loop of it the goto sits in? A pass asking whether a
 *  loop body leaves its loop asks this beside its `break`s (l3/reindex.ts `hasLoopExit`). */
export function caseEndGotoLeaves(list: readonly Stmt[]): boolean {
  const held = new Set<string>();
  const named: string[] = [];
  const visit = (s: Stmt): void => {
    if (s.k === 'break' && s.label !== undefined) {
      held.add(s.label);
    } else if (s.k === 'caseEndGoto') {
      named.push(s.label);
    }
    stmtChildren(s).forEach(visit);
  };
  list.forEach(visit);
  return named.some((l) => !held.has(l));
}

/** Can control fall off the END of `list`? False only where every path through it is provably
 *  left first — by `return`, `continue`, a loop's `break`, a `goto`, a switch-scoped `break` or a
 *  case-end `goto` (which leave the arm they sit in), or an `if` or `switch` none of whose paths
 *  reaches its own end. A loop is read as reaching its end (a decided exit is not looked for), so
 *  the answer errs toward "reaches", which is the side a caller appending a jump after the list
 *  can afford: the jump it then writes is one no path runs, dead code and never a path cut. */
export function reachesEnd(list: readonly Stmt[]): boolean {
  // `end`: some path falls off the list's last statement; `leaves`: some path takes a
  // switch-scoped `break` out of it, which ends the innermost switch around it.
  const flow = (ss: readonly Stmt[]): { end: boolean; leaves: boolean } => {
    let leaves = false;
    for (const s of ss) {
      switch (s.k) {
        case 'return':
        case 'continue':
        case 'goto':
          return { end: false, leaves };
        // a case-end goto leaves the innermost switch around it, as its labelled `break;` does
        case 'caseEndGoto':
          return { end: false, leaves: true };
        case 'break':
          return { end: false, leaves: leaves || s.ofSwitch === true };
        case 'if': {
          const t = flow(s.then);
          const e = flow(s.else);
          leaves ||= t.leaves || e.leaves;
          if (!t.end && !e.end) {
            return { end: false, leaves };
          }
          break;
        }
        case 'switch': {
          // Its end is reached by a `break` out of an arm, by an arm that neither falls nor jumps
          // on and reaches its own end, or — with no `default` — by a value no case names.
          const next = switchArmSuccessors(s);
          const ends =
            s.default === undefined ||
            [...s.cases.map((c) => c.body), s.default].some((body, i) => {
              const f = flow(body);
              return f.leaves || (f.end && next[i] === undefined);
            });
          if (!ends) {
            return { end: false, leaves };
          }
          break;
        }
        case 'while':
        case 'dowhile':
        case 'for':
        case 'assign':
        case 'store':
        case 'exprstmt':
          break;
      }
    }
    return { end: true, leaves };
  };
  return flow(list).end;
}

/** For each arm of a `switch` — its cases in order, then its `default` at index `cases.length` —
 *  the arm control runs on into from that arm's end, or undefined where it leaves the switch: the
 *  arm a trailing `goto` names (its last top-level statement, `caseGotoViolation`), else the next
 *  arm where the case falls through (the last case into the `default`, or out where there is
 *  none). The one reading of "arm `i` runs on into arm `j`" that contracts.ts's effect count and
 *  l3/coalesce.ts's arm-disjointness both follow, transitively. */
export function switchArmSuccessors(sw: Extract<Stmt, { k: 'switch' }>): (number | undefined)[] {
  const labelled = new Map(sw.cases.flatMap((c, i) => (c.label === undefined ? [] : [[c.label, i] as const])));
  const jumpOf = (body: readonly Stmt[]): number | undefined => {
    const last = body[body.length - 1];
    return last?.k === 'goto' ? labelled.get(last.label) : undefined;
  };
  const last = sw.cases.length;
  return [
    ...sw.cases.map(
      (c, i) => jumpOf(c.body) ?? (c.fallsThrough && (i + 1 < last || sw.default !== undefined) ? i + 1 : undefined),
    ),
    sw.default === undefined ? undefined : jumpOf(sw.default),
  ];
}

/** Does a case-label `goto` of this switch land on an arm LAID OUT AT OR ABOVE the arm it ends —
 *  a BACK EDGE with no loop statement around it? Then the arm it lands on runs AFTER the jumping
 *  arm, so preorder stops being execution order inside the switch's own range, exactly as it does
 *  inside a loop body; a pass that reads preorder as liveness must count such a switch with the
 *  loops (l3/coalesce.ts `spans`). Positions are the layout {@link stmtChildren} walks: the
 *  `default` sits at `defaultAt`. A fall-through only ever runs on DOWNWARD, so only the jumps are
 *  asked. */
export function switchJumpsBack(sw: Extract<Stmt, { k: 'switch' }>): boolean {
  const at = sw.defaultAt ?? sw.cases.length;
  const laidOut = (arm: number): number => (arm === sw.cases.length ? at : arm < at ? arm : arm + 1);
  const labelled = new Map(sw.cases.flatMap((c, i) => (c.label === undefined ? [] : [[c.label, i] as const])));
  const bodies = [...sw.cases.map((c) => c.body), sw.default ?? []];
  return bodies.some((body, i) => {
    const last = body[body.length - 1];
    const to = last?.k === 'goto' ? labelled.get(last.label) : undefined;
    return to !== undefined && laidOut(to) <= laidOut(i);
  });
}

/** The nested statement LISTS of a statement — the SCOPES it opens.
 *
 *  Deliberately not `stmtChildren`, which flattens a `for`'s `init`/`inc` in with its body: those
 *  are single statements, not lists. A `for`'s body is the only list here, which is what a caller
 *  that PLACES into a list wants (`l3/scopebase.ts` — before the loop changes when a statement
 *  runs, inside the body repeats it) and not what a caller that reads the init as a DEF wants
 *  (`contracts.ts`'s dominance walk, which descends into the loop's parts itself).
 *
 *  It lives here so a new `Stmt` kind carrying a list is one compile error rather than a silent
 *  miss in each caller's own recursion. Exhaustive on purpose: no `default`.
 */
export function stmtLists(s: Stmt): Stmt[][] {
  switch (s.k) {
    case 'if':
      return [s.then, s.else];
    case 'while':
    case 'dowhile':
    case 'for':
      return [s.body];
    case 'switch':
      return [...s.cases.map((c) => c.body), ...(s.default ? [s.default] : [])];
    case 'assign':
    case 'store':
    case 'exprstmt':
    case 'return':
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return [];
  }
}

/** How a rename treats an ADDRESS of a renamed name (`&v`). The printed names rename it with the
 *  rest. The coalescer and the register spelling keep it as it was: the coalescer's `addr` gap is
 *  pinned in coalesce.test.ts ("KNOWN GAP, PINNED RATHER THAN FIXED"), because closing it changes
 *  which candidates compile — a measured change, not this walk's to make. */
export interface RenameOptions {
  /** rename `addr` nodes too (default true) */
  addresses?: boolean;
}

/** `e` with every mention of a variable `renames` names ({@link mentionedName}: a read, an
 *  address, a step) spelled under its new name; an address only under `opts.addresses`. */
export function renameInExpr(e: Expr, renames: ReadonlyMap<string, string>, opts: RenameOptions = {}): Expr {
  const m = mapExprChildren(e, (c) => renameInExpr(c, renames, opts));
  const name = m.k === 'addr' && opts.addresses === false ? undefined : mentionedName(m);
  const to = name === undefined ? undefined : renames.get(name);
  return to === undefined ? m : ({ ...m, name: to } as Expr);
}

/** `body` with every variable `renames` names spelled under its new name: each mention of it
 *  ({@link renameInExpr}) and each assignment to it, at any depth, a `for`'s init and step
 *  included. THE ONE RENAME WALK of L3: the coalescer's merge, the register spelling's phi split
 *  and the printed names (l3/names.ts) all go through it, so a node kind that comes to name a
 *  variable is one edit to `mentionedName`, never a declared name its use was not renamed to. */
export function renameVariables(
  body: readonly Stmt[],
  renames: ReadonlyMap<string, string>,
  opts: RenameOptions = {},
): Stmt[] {
  const target = (s: Stmt): Stmt => {
    if (s.k === 'assign') {
      const to = renames.get(s.name);
      return to === undefined ? s : { ...s, name: to };
    }
    const m = mapStmtLists(s, (l) => l.map(target));
    return m.k === 'for' ? { ...m, init: target(m.init), inc: m.inc.map(target) } : m;
  };
  return body.map((s) => target(mapStmtExprs(s, (e) => renameInExpr(e, renames, opts))));
}

/** `s` with the test of every fused guard under it ({@link FusedGuard}) mapped through `f`, nested
 *  statements recursively, and nothing else changed. {@link mapStmtExprs} leaves the test alone, as
 *  it is no expression the tree prints and some of its callers collect what they visit; a pass that
 *  re-spells an address the loop's condition renders runs its rewrite here too, so the contract keys
 *  the guard's reads as it keys the condition's. */
export function mapFusedGuardTests(s: Stmt, f: (e: Expr) => Expr): Stmt {
  const inner = mapStmtLists(s, (list) => list.map((x) => mapFusedGuardTests(x, f)));
  if ((inner.k === 'while' || inner.k === 'for') && inner.fusedGuard !== undefined) {
    return { ...inner, fusedGuard: { ...inner.fusedGuard, test: f(inner.fusedGuard.test) } };
  }
  return inner;
}

/** The SETTER half of {@link stmtLists}: `s` with each of its nested lists replaced by `f` applied
 *  to it, in the same order `stmtLists` yields them. A caller that rebuilds a tree around one
 *  nested list therefore writes no `Stmt`-kind switch of its own — the pair lives here so a new
 *  kind carrying a list is a compile error in both halves rather than a silent miss in a caller's
 *  hand-rolled recursion. Exhaustive on purpose: no `default`. */
export function mapStmtLists(s: Stmt, f: (list: Stmt[]) => Stmt[]): Stmt {
  switch (s.k) {
    case 'if':
      return { ...s, then: f(s.then), else: f(s.else) };
    case 'while':
    case 'dowhile':
    case 'for':
      return { ...s, body: f(s.body) };
    case 'switch':
      return {
        ...s,
        cases: s.cases.map((c) => ({ ...c, body: f(c.body) })),
        ...(s.default ? { default: f(s.default) } : {}),
      };
    case 'assign':
    case 'store':
    case 'exprstmt':
    case 'return':
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return s;
  }
}

/** Every expression node in a body, statements nested and children included — the whole-tree walk
 *  `stmtChildren`, `stmtExprs` and `exprChildren` compose into, kept here so a new node kind is a
 *  compile error in one of them rather than a silent miss in each caller's own recursion.
 *
 *  An EXPLICIT stack, not `yield*` recursion. A delegated generator costs a frame per nesting
 *  level on every value it forwards, so an expression ten levels down was handed off ten times; this
 *  walk runs over a whole function body once per emitted candidate. The stack
 *  holds either a statement list still to expand or an expression still to visit — `Expr` is
 *  never an array, so the two are told apart without a tag — and both are pushed in reverse so
 *  they pop in document order, which is the order the recursion produced. */
export function* walkExprs(body: Stmt[]): Generator<Expr> {
  const stack: (Expr | Stmt[])[] = [body];
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (Array.isArray(top)) {
      for (let i = top.length - 1; i >= 0; i--) {
        const s = top[i];
        const children = stmtChildren(s);
        if (children.length > 0) {
          stack.push(children);
        }
        const exprs = stmtExprs(s);
        for (let j = exprs.length - 1; j >= 0; j--) {
          stack.push(exprs[j]);
        }
      }
      continue;
    }
    yield top;
    const children = exprChildren(top);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
}

// THE negation of a CONDITION — the one implementation, shared by every L3 pass that flips one.
//
// WHY IT IS SHARED RATHER THAN COPIED PER PASS: the passes that flip a condition do not run at one
// time. The structurer's empty-then peephole flips one, and `eliminateDeadStores` flips another
// AFTER structuring — so a copy that lacked a rule the other had would re-introduce the exact
// spelling the earlier pass just removed, and nothing downstream could tell that apart from a
// spelling the input really had. The negation therefore lives with the AST vocabulary.
//
// Three rules, in order:
//   1. a relational operator flips directly (`!=` → `==`, `<` → `>=`, …), exact over C's total
//      integer order;
//   2. DE MORGAN — `!(a && b)` becomes `!a || !b`. Sound including EVALUATION ORDER: `a && b` runs
//      `b` only when `a` holds, and `!a || !b` runs `!b` only when `!a` is false, i.e. when `a`
//      holds. Same operands, same inputs — which is what makes it safe over a `b` that loads. It
//      matters because a source `&&` and its dual `||` compile to the SAME branch graph, so the
//      recognizers in raise/shortcircuit.ts can only pick whichever the asm's branch senses spell;
//      distributing is what lets the other one be spelled at all;
//   3. `!!x` collapses to `x`, reachable only from a double flip that rule 2 now produces.
//
// CONTEXT REQUIREMENT, and it is the reason this is `negateCond` and not `negate`: rule 3 is valid
// only in a TRUTH-VALUE context, where `x` and `!!x` are interchangeable. `!!5` is 1 and `5` is 5,
// so this must never be used to negate a general integer expression — only an `if`/loop test or an
// operand of one of the connectives above.
//
// SCOPE of rule 2: it fires wherever a branch-sense variation negates the condition, which is both `if`
// classes — `preserveDivergentBranchSense` on divergent ifs, `negateJoinedBranchSense` on
// reconverging ones — and on the joined class it is a DEFAULT emission, not a differ-only
// alternative, so a source `&&` can come out as its `||` dual with no variation asked for
// (`synthetic:ifand_far`, where the branch range put the fold on the other arm). Neither
// variation reaches a LOOP test, so a connective that ended up as one has no dual candidate at all —
// the differ never sees the other form, and on such a row this rule changes how the code READS and
// nothing else. Widening a branch-sense variation to loop tests is what would make it a matching variation
// there, and that is a separate change.
export const NEGATE_REL: Partial<Record<BinOp, BinOp>> = {
  '<': '>=',
  '>=': '<',
  '>': '<=',
  '<=': '>',
  '==': '!=',
  '!=': '==',
  // C's float `==` is false on a NaN and `!=` true, so these two are each other's negation; the
  // ordered four have none in the operator vocabulary (the BinOp note).
  'f==': 'f!=',
  'f!=': 'f==',
};

/** The compares under `e`'s connectives whose runtime helper names the relation the source spelled
 *  (`helperRel`), each answering whether it spells that relation now. `negateCond` flips every one
 *  of them at once, through De Morgan. */
function helperRelLeaves(e: Expr, out: boolean[] = []): boolean[] {
  if (e.k === 'bin' && (e.op === '&&' || e.op === '||')) {
    helperRelLeaves(e.l, out);
    helperRelLeaves(e.r, out);
  } else if (e.k === 'bin' && e.helperRel !== undefined) {
    out.push(e.op === e.helperRel);
  }
  return out;
}

/** Whether `e` spells, at every compare of it whose runtime helper names the relation the source
 *  spelled, that relation — so that negating `e` recompiles to the other helper at each of them:
 *  the relation's twin and its `!` alike, since gcc folds `!(a == b)` into `a != b`. An arm swap
 *  that would negate it keeps `e` and its arm order instead. */
export function keepsHelperRel(e: Expr): boolean {
  const leaves = helperRelLeaves(e);
  return leaves.length > 0 && leaves.every((own) => own);
}

/** Whether negating `e` puts every such compare back on its helper's relation: the swap a pass
 *  would otherwise leave alone is the one that spells the helpers. A condition mixing the two has
 *  neither answer, and no arm order spells it. */
export function regainsHelperRel(e: Expr): boolean {
  const leaves = helperRelLeaves(e);
  return leaves.length > 0 && leaves.every((own) => !own);
}

/** A loop's stay condition `P && S` whose compares under `S` are all negated off their helper's
 *  relation, and whose `P` negates none: `{ head: P, guard: !S }`, which the loop spells
 *  `while (P) { if (!S) break; … }` — the same tests in the same order, calling the helpers the
 *  source called. `while (P && S)` has no spelling of that `S` that calls the helper (gcc folds
 *  `!(a == b)` into `a != b`); the break guard is how the source wrote it before the branch fold
 *  joined the two tests. Null when the condition already spells every helper's relation, or when no
 *  split of its `&&` chain separates the two kinds of compare. */
export function splitHelperBreak(cond: Expr): { head: Expr; guard: Expr } | null {
  if (keepsHelperRel(cond) || helperRelLeaves(cond).length === 0) {
    return null;
  }
  const conj: Expr[] = [];
  const flatten = (e: Expr): void => {
    if (e.k === 'bin' && e.op === '&&') {
      flatten(e.l);
      flatten(e.r);
    } else {
      conj.push(e);
    }
  };
  flatten(cond);
  const and = (xs: Expr[]): Expr => xs.reduce((l, r) => ({ k: 'bin', op: '&&', l, r }));
  // The longest prefix that negates no helper leaf; the rest must negate every one it holds.
  let k = 0;
  while (k < conj.length && helperRelLeaves(conj[k]).every((own) => own)) {
    k++;
  }
  if (k === 0 || k === conj.length) {
    return null;
  }
  const rest = and(conj.slice(k));
  return regainsHelperRel(rest) ? { head: and(conj.slice(0, k)), guard: negateCond(rest) } : null;
}

export function negateCond(e: Expr): Expr {
  if (e.k === 'bin') {
    const flipped = NEGATE_REL[e.op];
    if (flipped) {
      return { ...e, op: flipped };
    }
    if (e.op === '&&' || e.op === '||') {
      return { ...e, op: e.op === '&&' ? '||' : '&&', l: negateCond(e.l), r: negateCond(e.r) };
    }
  }
  if (e.k === 'un' && e.op === '!') {
    return e.e;
  }
  return { k: 'un', op: '!', e };
}
