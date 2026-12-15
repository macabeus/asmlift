// asmlift IR — the opcode signature registry.
//
// A closed table of signatures. The verifier and the parser are driven by it, so a mnemonic
// typo or an operand-count mismatch fails at its source instead of surfacing as wrong output
// several stages later.

export interface OpSig {
  /** exact operand count, or "variadic" (e.g. ret takes 0 or 1). */
  operands: number | 'variadic';
  results: number;
  terminator?: boolean;
  /** required successor count (terminators only), or "variadic" (switch_br: N cases + 1 default). */
  successors?: number | 'variadic';
  requiredAttrs?: readonly string[];
  /** observable side effect (memory write / call): never deleted when dead, never hoisted into
   *  an unconditional position. THE one effect vocabulary — every question ir/discipline.ts asks of an
   *  op derives from this flag and the two below. */
  effects?: boolean;
  /** reads memory. Deletable when dead — nothing observes a load nobody reads — but NOT movable:
   *  a load answers whichever stores ran before it, so crossing one changes the value it yields.
   *  The two questions are separate flags because a load answers them differently. */
  reads?: boolean;
  /** may fault on operands the program never actually gave it — the integer divides, on a zero
   *  divisor. Deletable and movable, but not safe to run on a path that did not run it. */
  traps?: boolean;
  /** its two operands may be read in either order: one value however the machine ordered them. The
   *  ordered comparisons are not — `a < b` swapped is `b > a`, another opcode. Read by the pattern
   *  engine, the entry-value congruence (ir/entry.ts) and the device pins' cse key. */
  commutative?: true;
}

export const OPCODES = {
  // --- pure integer ops ---
  const: { operands: 0, results: 1, requiredAttrs: ['value'] },
  add: { operands: 2, results: 1, commutative: true },
  sub: { operands: 2, results: 1 },
  mul: { operands: 2, results: 1, commutative: true },
  // High word of the 32x32->64 product: `mulh` signed, `mulhu` unsigned. TRANSIENT — emitted by the
  // frontend (MIPS `mfhi` after `mult`/`multu`; PPC `mulhw`/`mulhwu`) and rewritten away by the
  // magic-division recognizer (raise/magicdiv.ts) before recovery. They carry no C spelling: a `mulh`
  // that survives to the structurer hits the `"?"` loud-fail (like a bare `clz`) — never printed.
  // Effect-free (no `effects` flag) so DCE reaps a dead one.
  mulh: { operands: 2, results: 1, commutative: true },
  mulhu: { operands: 2, results: 1, commutative: true },
  neg: { operands: 1, results: 1 }, // the wrapping negation, 0 - x as a 32-bit word
  // The MATHEMATICAL negation: what Thumb's `cmn rA, rB` compares rA against when a signed branch
  // reads it (frontend/thumb.ts `lowerTerminator`). It differs from `neg` at exactly one operand,
  // 0x80000000, where its value (+2^31) is no 32-bit word at all. A separate opcode rather than an
  // attr on `neg` because every word evaluator in core folds `neg` as the wrapping one, and an
  // attr each of them must remember to read fails OPEN: one that does not know `neg_s` falls to
  // its default arm and declines. Only the structurer spells it, as `-(s32)x`.
  neg_s: { operands: 1, results: 1 },
  not: { operands: 1, results: 1 }, // bitwise complement (`mvn`) → ~x
  or: { operands: 2, results: 1, commutative: true },
  and: { operands: 2, results: 1, commutative: true },
  xor: { operands: 2, results: 1, commutative: true },
  // shifts take EITHER 1 operand + `imm` attr (immediate: `lsl rD,rS,#n`) OR 2 operands
  // (register: `lsl rD,rS,rN`). Variadic so both forms verify; the structurer branches on
  // operand count (structure.ts) to print `x << n` vs `x << y`.
  shl: { operands: 'variadic', results: 1 },
  shr_u: { operands: 'variadic', results: 1 },
  shr_s: { operands: 'variadic', results: 1 },
  // Rotates, variadic like the shifts (immediate: PPC `rotlwi`; register: Thumb `ror`, PPC
  // `rotlw`). Lowered by the structurer to the C rotate idiom (`x >> n | x << (32 - n)` /
  // mirrored for rotl), which agbcc AND mwcc compile back to the single rotate instruction —
  // byte-exact round-trip verified both ways before these ops landed.
  rotr: { operands: 'variadic', results: 1 },
  rotl: { operands: 'variadic', results: 1 },
  // Count leading zeros (PPC `cntlzw`). TRANSIENT like mulh: the cntlzw-equality pattern
  // (pattern/engine.ts CNTLZW_EQ0, mwcc-gated) folds `clz(x) >> 5` → `x == 0` (mwcc's spelling
  // of ==0 and `!`); a bare clz that survives has no C spelling → the structurer's loud gap.
  clz: { operands: 1, results: 1 },
  // width-narrowing casts (S4): `zext`/`sext` take one operand and a `width` attr (8/16), and
  // widen back to 32 with zero/sign extension — the recovered form of a compiler's byte/half
  // extend idiom (`(x<<24)>>24` etc.). The backend prints them as a C cast `(u8)x` / `(s8)x`;
  // recompiling the cast reproduces the extend sequence on the compilers that emit it. Produced
  // by the cast idiom patterns (pattern/engine.ts), gated to those compilers.
  zext: { operands: 1, results: 1, requiredAttrs: ['width'] },
  sext: { operands: 1, results: 1, requiredAttrs: ['width'] },
  // Division/remainder. `sdiv` is variadic like the shifts: the immediate form (1 operand +
  // `imm` attr) is the strength-reduced constant divisor an idiom folds to (`sdiv X {imm=2}`),
  // the register form is 2 operands, and the structurer branches on count. `udiv`/`smod`/`umod`
  // are 2-operand only. `sdiv`/`udiv` = quotient, `smod`/`umod` = remainder; signedness lives in
  // the op, and L3 keeps the pair apart (`/`/`%` against `/u`/`%u`) so the C backend can spell
  // both with C's one token over an operand cast that says which.
  //
  // A register form does NOT mean the machine had a divide instruction — never read the ISA off it.
  // Six recognizers at three layers build these ops, and which fires is a fact about the COMPILER's
  // lowering, not the hardware. Quotient AND remainder: frontend/mips.ts (`mfhi` off a real `div`),
  // raise/softdiv.ts (a `bl __modsi3` on an ISA with NO divide, gated `!hwDivide`), and
  // pattern/engine.ts HWMOD_PATTERNS (`divw`+`mullw`+`subf`, where the hardware divides but has no
  // remainder instruction). Quotient ONLY: raise/magicdiv.ts, raise/divpow2.ts, SDIV_POW2_2.
  // KNOWN GAP, by pass ORDER rather than by decision: the quotient-only three run at stage 2.35,
  // AFTER the stage-2 idiom fold, so no remainder fold can ever see the `sdiv` they build, and a
  // remainder over a CONSTANT divisor stays written out on every target — visible in the artifact
  // as `modc`/`umod10`, which recover `%` on agbcc+ido and the decomposition on kmc+mwcc. All four
  // are byte-exact, so it costs 0 points; closing it re-prices those rows and re-derives both of
  // HWMOD_PATTERNS' gates (a constant multiply carries no operand order to read), so it is its own
  // round.
  sdiv: { operands: 'variadic', results: 1, traps: true },
  udiv: { operands: 2, results: 1, traps: true },
  smod: { operands: 2, results: 1, traps: true },
  umod: { operands: 2, results: 1, traps: true },
  // signed/equality comparisons (result is a boolean-valued u32)
  icmp_slt: { operands: 2, results: 1 },
  icmp_sle: { operands: 2, results: 1 },
  icmp_sgt: { operands: 2, results: 1 },
  icmp_sge: { operands: 2, results: 1 },
  // unsigned comparisons (MIPS `sltu`/`sltiu`; the operator is the same `<`, unsignedness lives
  // in the operand TYPES — recover types their operands u32, so the backend emits `sltu`).
  icmp_ult: { operands: 2, results: 1 },
  icmp_ule: { operands: 2, results: 1 },
  icmp_ugt: { operands: 2, results: 1 },
  icmp_uge: { operands: 2, results: 1 },
  icmp_eq: { operands: 2, results: 1, commutative: true },
  icmp_ne: { operands: 2, results: 1, commutative: true },
  // Short-circuit logical connectives (`&&`/`||`), produced by the boolean short-circuit recognizer
  // (raise/shortcircuit.ts) from a value-merge diamond. Both operands are boolean-valued (0/1); the
  // result is the 0/1 connective. Distinct from bitwise `and`/`or` — the backend prints `&&`/`||`,
  // which recompiles to the branch diamond the source emitted.
  logic_and: { operands: 2, results: 1 },
  logic_or: { operands: 2, results: 1 },
  // --- a 64-bit value and its two halves ---
  // A 64-bit integer is ONE value of `{kind:'int'|'unknown', width:64}`, never two results and never
  // a new `IrType` kind. The rule that decides it: for TYPES, widen the number that is already
  // there; for OPERATIONS, add a new opcode. Existing code tests `t.kind === 'int'` and reads
  // `t.width`, so a wider width makes a pass that is wrong about it fail LOUDLY, while a new kind
  // would make the same pass skip SILENTLY. Existing code switches on `op.opcode`, so a new opcode
  // makes an existing pass skip, which is the safe direction there.
  //
  // So the arithmetic opcodes above gain NOTHING: `add`, `sub`, `mul`, the shifts and the `icmp_*`
  // family carry the width in their operand types. Only the three ops that have no 32-bit spelling
  // are new — building a 64-bit value out of two halves, and reading either half back.
  //
  // `concat lo, hi` is TRANSIENT the way `mulh` is: it renders only in the shapes something above
  // it recognises (a widen, a literal, an ABI pair), and one that survives to the structurer is a
  // loud gap. `lo32`/`hi32` invert that property and are PERMANENT, because C spells them exactly —
  // `(u32)v` and `(u32)(v >> 32)`.
  //
  // WHY `hi32` AND NOT `lo32(shr_u v {imm:32})`, which is the same value in two ops rather than
  // three: spelling a projection as a 64-bit SHIFT puts a 64-bit arithmetic op into the IR at every
  // pair site, and hands it to every pass that matches a shift — `raise/divpow2.ts` on
  // `shr_s {imm}`, `raise/extscale.ts` on `shl`, `raise/narrow.ts` on a narrow/re-widen pair. Those
  // passes would then be REACHED by a 64-bit operand instead of skipping it. A third opcode nothing
  // else matches is what buys the isolation.
  concat: { operands: 2, results: 1 }, // concat lo, hi → the 64-bit value whose low half is `lo`
  lo32: { operands: 1, results: 1 },
  hi32: { operands: 1, results: 1 },
  // --- hardware floating point ---
  // IEEE arithmetic on `{kind:'float'}` values, and on nothing else (ir/verify.ts checks both
  // directions). NEW OPCODES rather than `add`/`sub` over a float-typed operand, by the rule the
  // 64-bit section above states for OPERATIONS: every pass that matches `add` is an integer rewrite
  // — a pointer walk, a reassociation, a constant fold, an idiom pattern — and a new opcode is what
  // makes each of them skip. Pure: under the default IEEE environment none of them traps, so a
  // dead one is reaped like any integer op.
  fadd: { operands: 2, results: 1, commutative: true },
  fsub: { operands: 2, results: 1 },
  fmul: { operands: 2, results: 1, commutative: true },
  fdiv: { operands: 2, results: 1 },
  fneg: { operands: 1, results: 1 },
  // The ABSOLUTE VALUE, `|x|`: the sign bit cleared, NaN included (PowerPC `fabs`, MIPS `abs.s`/
  // `abs.d`). C has no operator for it, so it is spelled as the compiler's intrinsic for it, which
  // the frontend that decodes it names from target data (`attrs.fn`, `TargetDescription.fpu`
  // `absoluteValue`): `x < 0 ? -x : x` is no spelling of it, wrong on a negative zero and a NaN, and
  // compiled to a compare and a negation by every compiler here.
  fabs: { operands: 1, results: 1, requiredAttrs: ['fn', 'returns'] },
  // The NEGATED absolute value, `-|x|`: the sign bit set (PowerPC `fnabs`), spelled as `fabs` is,
  // by the intrinsic that compiles to it alone (`TargetDescription.absoluteValue.negated`, mwcc's
  // `__fnabs`), where `-__fabs(x)` compiles to `fabs` and `fneg`.
  fnabs: { operands: 1, results: 1, requiredAttrs: ['fn', 'returns'] },
  // A double LITERAL: `bits` is its IEEE pattern as sixteen hex digits (ir/float-bits.ts). Its own
  // opcode rather than a `const` over a float type for the reason the arithmetic above has its own:
  // every pass that matches `const` is an integer fold.
  fconst: { operands: 0, results: 1, requiredAttrs: ['bits'] },
  // The CROSSINGS between a float and an integer, C's conversions: `fptosi`/`fptoui` truncate toward
  // zero into a signed or unsigned integer of the result's width (32 or 64), `sitofp` converts a
  // signed one and `uitofp` an unsigned word, `fpext`/`fptrunc` move between the precisions. The only
  // ops a float and an integer meet in (ir/verify.ts). No compiler here converts an unsigned word in
  // one step: `uitofp` is agbcc's open-coding around `__floatsisf`, read whole
  // (raise/unsigned-float.ts).
  fptosi: { operands: 1, results: 1 },
  fptoui: { operands: 1, results: 1 },
  sitofp: { operands: 1, results: 1 },
  uitofp: { operands: 1, results: 1 },
  fpext: { operands: 1, results: 1 },
  fptrunc: { operands: 1, results: 1 },
  // The float COMPARES, a 0/1 integer out of two floats of one type. Ten and not six, because
  // NaN makes C's relations a partial order: `!(a > b)` is true on a NaN and `a <= b` is not, and
  // every compiler here compiles the two differently. So each ordered relation (`o`, false on a
  // NaN) has its logical negation as an unordered opcode (`u`, true on a NaN): `fcmp_ule` IS
  // `!(a > b)`. C's `!=` is `fcmp_une`. They stay out of `NEGATED_ICMP`, whose integer negation
  // (`<` ↔ `>=`) would be the wrong program here; `NEGATED_FCMP` below is theirs.
  fcmp_oeq: { operands: 2, results: 1 },
  fcmp_une: { operands: 2, results: 1 },
  fcmp_olt: { operands: 2, results: 1 },
  fcmp_uge: { operands: 2, results: 1 },
  fcmp_ole: { operands: 2, results: 1 },
  fcmp_ugt: { operands: 2, results: 1 },
  fcmp_ogt: { operands: 2, results: 1 },
  fcmp_ule: { operands: 2, results: 1 },
  fcmp_oge: { operands: 2, results: 1 },
  fcmp_ult: { operands: 2, results: 1 },
  // --- memory ---
  load: { operands: 1, results: 1, requiredAttrs: ['off', 'width', 'signed'], reads: true },
  store: { operands: 2, results: 0, requiredAttrs: ['off', 'width'], effects: true },
  // Typed element-scaled array access. Unlike load/store's constant `off`, these carry an
  // explicit runtime `index` operand plus the `elemSize` the index scales by, so the base is a
  // genuine `elem *` and no byte-offset arithmetic leaks into the emitted source. Produced by
  // the array-recognition legalization pass (raise/arrays.ts).
  aload: { operands: 2, results: 1, requiredAttrs: ['elemSize', 'signed'], reads: true }, // aload base, index
  astore: { operands: 3, results: 0, requiredAttrs: ['elemSize'], effects: true }, // astore base, index, value
  // --- call: operands are the argument values (r0..), result is the return value (r0),
  //     `target` attr is the callee symbol — or, with `indirect: true` and no `target`, the
  //     callee is the address in the LAST operand (ir/core.ts `calleeValue`). Exactly one of the
  //     two, which `ir/verify.ts` checks. Caller-saved clobbering is implicit. ---
  call: { operands: 'variadic', results: 1, effects: true },
  // The ADDRESS of a named global (agbcc `ldr rD, .Lpool` where the pool word is `.word gSym`).
  // Pure, 0 operands. Globals come from the project headers, so they are referenced by name, never
  // declared as locals. The structurer lowers it three ways (see scalarGlobals in structure.ts):
  //   - a load/store through an off-0 SCALAR gaddr → a bare global `gSym` / `gSym = v`;
  //   - an indexed or non-zero-offset AGGREGATE access → the address-cast `((T *)&gSym)[i]`;
  //   - any other use (e.g. `&gSym` passed to a call) → the `{k:'addr'}` L3 node, printed `&gSym`.
  // Optional `fromMap: true` marks a name asmlift READ OFF THE SYMBOL MAP (a promoted numeric pool
  // word, an interior attribution, a named walk) rather than one the asm spells by relocation.
  // With it, `mapAddr` is the map address the name was read at: a name the map places at several
  // addresses (a file static per unit) then denotes that one, and two such reads at different
  // addresses, one of them read off the map, are two objects under one spelling, which
  // raise/offsetnames.ts `cellSpelledTwice` declines. Two relocations of one name are the asm's own.
  gaddr: { operands: 0, results: 1, requiredAttrs: ['sym'] },
  // The address of a FRAME-LOCAL object — gaddr's local twin, for the address-taken stack local
  // (`mov rD, sp` feeding a DMA register or a callee). `off` is the byte offset inside the frame's
  // reserved local area; the Thumb frontend's post-lift audit stamps `name`/`width`/`signed` after
  // proving every access agrees, and the structurer declares the local and renders `&name` exactly
  // as it renders a gaddr's `&sym`. Operand-free and pure, so GVN numbers it like gaddr and a dead
  // one is reaped.
  // `width`/`signed`/`count` are stamped by the frontend's frame-object AUDIT — requiring them
  // makes "the audit ran" a verifier-checkable fact instead of a convention: a frontend that emits
  // a laddr and skips the audit fails verify loudly instead of rendering `&undefined`. The SHAPE
  // the three of them encode is checked there too (ir/verify.ts), because the attrs are
  // disjunctive and only `count` tells the two arms apart.
  // The object is `count` elements of `width` bytes, so its storage spans `width * count`. A
  // SCALAR is count 1, typed by the access width and signedness every access agreed on. Count
  // above 1 is STORAGE the audit sized without typing — no access pins an element type, so it is
  // width 1, unsigned, and declares as `u8 name[count]`; nothing else may mint one, because the
  // only thing that licenses an untyped object is the frame accounting the audit solves.
  laddr: { operands: 0, results: 1, requiredAttrs: ['off', 'width', 'signed', 'count'] },
  // An UNDEFINED value: a read of storage that carries no INPUT — nothing was entitled to hand this
  // function a value there, and none of its own stores reached it on this path. Deliberately NOT
  // "storage nobody could have written": a callee-saved register holds the CALLER's value at entry,
  // which is exactly what the prologue pushes it for, and the read is undefined all the same
  // because the ABI gives no caller a way to pass an argument in one. The C declared a local with
  // no initialiser and assigned it only inside some arms of a conditional or `switch` (a `switch`
  // with no `default` being the commonest source), so the read is legal to compile and the compiler
  // emitted the unassigned path faithfully.
  //
  // "No input" is established differently in the two places a local lives, and `frontend/ssa.ts`
  // (LiveInModel) is where each is declared:
  //   • a FRAME SLOT is storage whose only writer is this function's own stores — SOLE WRITER, not
  //     merely "owns the storage", because a frame the function owns can still be written by
  //     someone else once an address into it escapes to a callee, which fills a wider object than
  //     any in-function access reveals. Whoever mints one owes the retraction on escape
  //     (the frame-object audit, frontend/frame-objects.ts).
  //   • a REGISTER the ABI does not pass arguments in AND this function's prologue SAVED cannot
  //     carry a value a caller handed over, and has no address for anything else to reach it by, so
  //     there is nothing to retract. The save is half of the premise, not a corroboration of it:
  //     asm that follows no ABI is handed live values in registers it never saved.
  //
  // An opcode rather than a live-in because Braun's construction resolves a def-less read to a
  // live-in, and a live-in of the entry block is a PARAMETER — right for an argument register, a
  // fabricated argument for anything else.
  //
  // Operand-free and pure like `laddr`, and out of raise/gvn.ts's NUMBERABLE set, which must keep
  // it out: two undefs of one key are a storage's content and a `copied` move of it, and numbering
  // them one value would erase the move.
  //
  // `key` names the storage (`sp@0`, `r4`); the structurer reads it to name the local
  // (`uninit_sp0`) and emits NO assignment — that absence is the recovery, and an edge argument
  // that is one emits no copy either (structure.ts undefCarriesNothing). OPTIONAL `copied: true`:
  // the value another storage's content arrives at a join keyed elsewhere as (`if (c) x = y;` of
  // two uninitialised locals, frontend/ssa.ts `markCopiedUndefs`) — the machine moved it, so that
  // edge copy IS emitted, under the name of the undef its key names.
  undef: { operands: 0, results: 1, requiredAttrs: ['key'] },
  // --- black-box escape hatch (keeps lifting total) ---
  // `effects: true`: an instruction asmlift could not model may do anything — write memory, trap,
  // touch a system register — and `results[0]` is only the part we can name. So a dead `opaque` is
  // no more reapable than a dead `call`.
  opaque: { operands: 'variadic', results: 1, effects: true },
  // --- terminators ---
  // `fallthrough: true` — OPTIONAL, the same fact as on `br`: a `ret` SUNK onto one edge
  // (`raise/retsink.ts`, `raise/tailsink.ts`) replaces that edge's `br` and takes its stamp, so
  // `structure/retspell.ts` can still read how the machine arrived. A `ret` a frontend built carries
  // nothing, and is read by its block's in-edges instead.
  // `viaReturnReg: true` — OPTIONAL, set by a frontend on a `ret` it leaves bare because it branched
  // through the return register (Thumb `pop {r0}; bx r0`), which so holds the return address and no
  // value. A bare `ret` without it is one no path wrote that register for (PowerPC `blr`), which hands
  // back what the caller left there. Read off a frontend's lift (frontend/callee-body.ts
  // `returnsUntouched`). A pass that moves a return onto another edge carries it with the return
  // (ir/core.ts `returnStampsOf`), so the copies still compare equal to the return they came from
  // (raise/reroll.ts `rejoins`).
  ret: { operands: 'variadic', results: 0, terminator: true, successors: 0 },
  // `fallthrough: true` — OPTIONAL, set by a frontend when the block carried NO control-transfer
  // instruction and this `br` stands for the machine simply running into the next block. Its
  // absence therefore means a real branch instruction. The one reader is `structure/retspell.ts`,
  // which needs to tell a `b <label>` (a transfer the source asked for) from layout; a pass that
  // builds a fresh `br` leaves it off and is read as a branch, which is the conservative answer.
  br: { operands: 0, results: 0, terminator: true, successors: 1 },
  cond_br: { operands: 1, results: 0, terminator: true, successors: 2 },
  // Many-way switch dispatch (Regime B, jump table). The single operand is the scrutinee;
  // successors are the N case blocks followed by the default block (the LAST successor);
  // `cases` is the index-aligned list of the first N successors' case values.
  // `exhaustive: true` — OPTIONAL, set by a frontend whose dispatch block is entered only past a
  // bounds test that already sent every value outside `cases` elsewhere, so the default edge is
  // never taken. It still names a block, because the op needs a last successor; the structurer
  // reads the attr to emit no `default:` arm for it. A pass that rebuilds the op leaves it off and
  // gets the default arm back, which is the conservative answer.
  switch_br: { operands: 1, results: 0, terminator: true, successors: 'variadic', requiredAttrs: ['cases'] },
} as const satisfies Record<string, OpSig>;

/** The registered opcode vocabulary as a TYPE — `mkOp("add", …)` compiles, `mkOp("addd", …)`
 *  does not. */
export type Opcode = keyof typeof OPCODES;

/** The width of a 64-bit IR value, named once so the three places that build one and the verifier
 *  that checks them cannot come to disagree about it. */
export const WIDE_BITS = 64;

/** The widths a `zext`/`sext` carries — a fact about those two opcodes, so it lives with them
 *  rather than re-declared per consumer (raise/narrow.ts pairs a narrowing op with its re-widening,
 *  raise/paramwidth.ts declares a parameter at one). Every frontend that produces the pair produces
 *  one of these: agbcc's gated shift-pair fold (pattern/engine.ts CAST_PATTERNS) and PPC's
 *  `extsb`/`extsh` (frontend/ppc.ts). A third width would be a C type the backend cannot spell.
 *
 *  32 IS NOT ONE OF THEM, and the widening to 64 does not come here. The machine spells that widen
 *  as a PAIR — agbcc `asr rN,rM,#31` or `mov rN,#0`, PPC `srawi`, MIPS `sra` — so it is a `concat`
 *  shape (`concat(x, shr_s(x,31))` signed, `concat(x, const 0)` unsigned), which is also the only
 *  form that says HOW the half was widened. This set keeps its one job: refuse an extension with no
 *  C spelling. */
export const CAST_WIDTHS: ReadonlySet<number> = new Set([8, 16]);

/** The float opcodes: the only ops a `{kind:'float'}` value may be an operand or a result of,
 *  besides `ret` (ir/verify.ts). Authored beside the registry because no signature field says what
 *  an op computes ON. */
export const FLOAT_OPS: ReadonlySet<string> = new Set([
  'fadd',
  'fsub',
  'fmul',
  'fdiv',
  'fneg',
  'fabs',
  'fnabs',
  'fconst',
]);

/** The conversions out of a float into an integer, and into a float out of an integer. */
export const FLOAT_TO_INT: ReadonlySet<string> = new Set(['fptosi', 'fptoui']);
export const INT_TO_FLOAT: ReadonlySet<string> = new Set(['sitofp', 'uitofp']);
/** The conversions between the two precisions, each named by the width it converts from and to. */
export const FLOAT_RESIZE: Readonly<Record<string, { from: 32 | 64; to: 32 | 64 }>> = {
  fpext: { from: 32, to: 64 },
  fptrunc: { from: 64, to: 32 },
};

/** The logical negation of each float compare, NaN included (the registry's note on `fcmp_*`):
 *  expanded both ways from the pairs, as `NEGATED_ICMP` is. */
const FCMP_NEGATION_PAIRS: readonly (readonly [Opcode, Opcode])[] = [
  ['fcmp_oeq', 'fcmp_une'],
  ['fcmp_olt', 'fcmp_uge'],
  ['fcmp_ole', 'fcmp_ugt'],
  ['fcmp_ogt', 'fcmp_ule'],
  ['fcmp_oge', 'fcmp_ult'],
];
export const NEGATED_FCMP: Readonly<Record<string, Opcode>> = Object.fromEntries(
  FCMP_NEGATION_PAIRS.flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]),
);

/** What each float compare answers when its first operand is LESS than, EQUAL to or GREATER than
 *  its second, and when the two are UNORDERED (either is a NaN): the definition of the ten, from
 *  which a compare a runtime computes some other way is read (raise/floathelpers.ts). */
export const FCMP_TRUTH: Readonly<Record<string, readonly [lt: boolean, eq: boolean, gt: boolean, un: boolean]>> = {
  fcmp_olt: [true, false, false, false],
  fcmp_ole: [true, true, false, false],
  fcmp_ogt: [false, false, true, false],
  fcmp_oge: [false, true, true, false],
  fcmp_oeq: [false, true, false, false],
  fcmp_une: [true, false, true, true],
  fcmp_uge: [false, true, true, true],
  fcmp_ugt: [false, false, true, true],
  fcmp_ule: [true, true, false, true],
  fcmp_ult: [true, false, false, true],
};

/** The float compare whose truth table (`FCMP_TRUTH`'s order: less, equal, greater, unordered) is
 *  `truth`, or undefined where none is — always true, say. The one reader of the table backwards,
 *  for every place that computes a compare's answers some other way (agbcc's helper tests,
 *  raise/floathelpers.ts; PowerPC's `cror` of two bits, frontend/ppc.ts). */
export function fcmpOfTruth(truth: readonly boolean[]): Opcode | undefined {
  return Object.keys(FCMP_TRUTH).find((k) => FCMP_TRUTH[k].every((t, i) => t === truth[i])) as Opcode | undefined;
}

/** Every op that computes on a float: the arithmetic, the conversions and the compares. A runtime
 *  helper whose op is one of these is a float helper (runtime-helpers.ts `isFloatHelper`). */
export const FLOAT_COMPUTING: ReadonlySet<string> = new Set([
  ...FLOAT_OPS,
  ...FLOAT_TO_INT,
  ...INT_TO_FLOAT,
  ...Object.keys(FLOAT_RESIZE),
  ...Object.keys(NEGATED_FCMP),
]);

/** Signature lookup by RUNTIME opcode string (Op.opcode is a plain string — IR consumers switch
 *  on it); undefined for an unregistered opcode. */
export function opSig(opcode: string): OpSig | undefined {
  return (OPCODES as Record<string, OpSig | undefined>)[opcode];
}

/** The comparison whose result is the logical NEGATION of each `icmp_*` — `!(a < b)` is `a >= b`.
 *
 *  AUTHORED data seated beside the registry, not a view derived from it: nothing in `OPCODES`
 *  states which comparison opposes which. What is
 *  derived is its SYMMETRY — the five involutive pairs are expanded both ways, so `neg(neg(c)) === c`
 *  holds by construction (a hand-written map is one typo away from breaking it, and the symptom is a
 *  plainly inverted condition in the emitted C). Completeness against the icmp family is the part
 *  construction cannot give, so a test asserts it (test/pattern.test.ts) — an eleventh comparison
 *  added to `OPCODES` would otherwise degrade its consumers several different ways.
 *
 *  It lives here so that every consumer that has to say "the opposite of this compare" reads THIS
 *  one, and they cannot drift apart the way inline copies did. Two adjacent facts worth knowing: raise/
 *  shortcircuit.ts derives its `BOOL_OPS` from these keys and `NEGATED_FCMP`'s (asserting
 *  negatable compare == boolean-op, true today), and l3/ast.ts `NEGATE_REL` is the SAME relation
 *  over the neutral L3 operator vocabulary — deliberately separate, because signedness lives in the
 *  operand types there, so the two tables are not candidates for further consolidation. */
const ICMP_NEGATION_PAIRS: readonly (readonly [Opcode, Opcode])[] = [
  ['icmp_eq', 'icmp_ne'],
  ['icmp_slt', 'icmp_sge'],
  ['icmp_sgt', 'icmp_sle'],
  ['icmp_ult', 'icmp_uge'],
  ['icmp_ugt', 'icmp_ule'],
];
export const NEGATED_ICMP: Readonly<Record<string, Opcode>> = Object.fromEntries(
  ICMP_NEGATION_PAIRS.flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]),
);

/** The comparison each `icmp_*` is with its operands SWAPPED — `a < b` is `b > a`; `==` and `!=`
 *  are their own. Not a negation: `NEGATED_ICMP` keeps the operands and flips the answer, this
 *  keeps the answer and flips the operands. Seated here for the reason `NEGATED_ICMP` is, and
 *  expanded both ways from its pairs the same way, so `swap(swap(c)) === c` by construction; a test
 *  asserts it covers the icmp family (test/pattern.test.ts). */
const ICMP_SWAP_PAIRS: readonly (readonly [Opcode, Opcode])[] = [
  ['icmp_slt', 'icmp_sgt'],
  ['icmp_sle', 'icmp_sge'],
  ['icmp_ult', 'icmp_ugt'],
  ['icmp_ule', 'icmp_uge'],
];
export const SWAPPED_ICMP: Readonly<Record<string, Opcode>> = {
  icmp_eq: 'icmp_eq',
  icmp_ne: 'icmp_ne',
  ...Object.fromEntries(
    ICMP_SWAP_PAIRS.flatMap(([a, b]) => [
      [a, b],
      [b, a],
    ]),
  ),
};

/** The ops whose `operands[0]` is a memory-access BASE: `load base`, `store base, value`,
 *  `aload base, index`, `astore base, index, value` (the operand roles are in the registry above).
 *  Authored rather than derived — no registry field records the operand ROLE, and the only other
 *  memory-touching opcode is `call`, whose variadic operands are arguments and not a base.
 *
 *  Three consumers ask three different questions of it and all need the same answer, which is why
 *  it is here and not next to any: `structure/analysis.ts` uses it for the address-home variation's
 *  slot model, `raise/const.ts` to recognise a folded literal that IS an address, and
 *  `ir/discipline.ts` to tell a device access's `volatile` from a frame object's. */
export const MEM_BASE_OPS: ReadonlySet<string> = new Set(['load', 'store', 'aload', 'astore']);

/** Ops that MATERIALIZE a value out of nothing: no operands, no state read, no effect, no trap, no
 *  control flow — so where one sits in a block says nothing about what ran before it. Derived, so a
 *  future pure nullary opcode joins without a second edit. Consumed by raise/paramwidth.ts, whose
 *  prologue scan steps over them; the effect flags are what keep the EFFECTFUL nullary ops (a
 *  zero-argument `call`, an `opaque` with no sources) out, and an extension behind a call is body
 *  code rather than a prologue. */
export const MATERIALIZING_OPS: ReadonlySet<string> = new Set(
  (Object.keys(OPCODES) as Opcode[]).filter((k) => {
    const sig = OPCODES[k] as OpSig;
    return sig.operands === 0 && !sig.terminator && !sig.effects && !sig.reads && !sig.traps;
  }),
);
