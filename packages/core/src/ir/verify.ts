// asmlift IR — the verifier. Runs after every pass; a bad edit fails HERE, at its source,
// not three stages later as wrong output. Invariants:
//   1. every block ends in exactly one terminator (and it is the last op)
//   2. operands well-formed: opcode registered, correct arity/attrs
//   3. SSA: each value defined once; every use is defined; def dominates use
//   4. a float value is an operand or result of a float op, a conversion or a compare, or `ret` only
//      — or a `double` operand of a call whose callee declares one there, or the result of a call
//      whose callee is declared to return a `float`, or the result of a `load` or the value of a
//      `store` of a stated precision at its own byte width, through an address not yet recovered or a
//      pointer to that float — and crosses an edge only
//      into a block parameter of its own type; an `fconst` is a double, sixteen hex digits into an f64,
//      or a single, eight hex digits into an f32
//   5. side data: a fn that carries a write-order record carries one for EVERY block, with every
//      ordinal inside that block's own write count (ir/core.ts `WriteOrder`)
import { Block, Fn, Op, Value, dominators, floatOperands, movedValue } from './core';
import { isDoubleBits, isSingleBits } from './float-bits';
import { FLOAT_COMPUTING, FLOAT_OPS, FLOAT_RESIZE, FLOAT_TO_INT, INT_TO_FLOAT, WIDE_BITS, opSig } from './opcodes';
import { type IrType, T, intWidth, typeEquals, typeToString } from './types';

export class VerifyError extends Error {}

/** A call hands a float only to a parameter its callee is declared to take a `double` or a `float`
 *  in — the operands the frontend names in `FLOATS_ATTR`, at that width — and returns one only where
 *  its callee is declared to return a floating type (`floatReturn`), as that float. A float of no
 *  stated precision (`T.fUnstated`), which C spells `float`, crosses as a `float` does: an FPU
 *  frontend reads one where the function's own instructions state no precision
 *  (frontend/call-plan.ts `lower`). */
function floatsDeclared(op: Op): boolean {
  const at = floatOperands(op);
  const is = (t: IrType, width: number) =>
    typeEquals(t, width === 64 ? T.f64() : T.f32()) || (width === 32 && typeEquals(t, T.fUnstated()));
  return (
    op.opcode === 'call' &&
    op.results.every(
      (r) =>
        r.type.kind !== 'float' ||
        (op.attrs.floatReturn === 'float' && is(r.type, 32)) ||
        (op.attrs.floatReturn === 'double' && is(r.type, 64)),
    ) &&
    op.operands.every((o, i) => o.type.kind !== 'float' || (at.has(i) && is(o.type, at.get(i)!)))
  );
}

/** The ops where a float meets an integer or the other precision, each held to the one shape it
 *  has: a conversion takes a float of either stated precision or none and gives an integer, or the
 *  reverse; a resize takes its own source width to its own destination width; a compare takes two
 *  floats of one type and gives a 32-bit integer. The integer side may be narrower than a word once
 *  recovery has typed it (`(float)x` of a `short` parameter), which converts the value it promotes
 *  to; the C spelling casts through `s32`/`s64`. */
function verifyFloatCrossing(op: Op): void {
  const ins = op.operands.map((o) => o.type);
  const out = op.results[0].type;
  const isInt = (t: IrType) => intWidth(t) !== null;
  const resize = FLOAT_RESIZE[op.opcode];
  const ok = FLOAT_TO_INT.has(op.opcode)
    ? ins[0].kind === 'float' && isInt(out)
    : INT_TO_FLOAT.has(op.opcode)
      ? isInt(ins[0]) && out.kind === 'float'
      : resize !== undefined
        ? typeEquals(ins[0], resize.from === 64 ? T.f64() : T.f32()) &&
          typeEquals(out, resize.to === 64 ? T.f64() : T.f32())
        : ins[0].kind === 'float' && typeEquals(ins[0], ins[1]) && intWidth(out) === 32;
  if (!ok) {
    throw new VerifyError(`'${op.opcode}' does not take ${ins.map(typeToString).join(', ')} to ${typeToString(out)}`);
  }
}

/** A FLOAT IN MEMORY: the result of a `load` or the value of a `store`, never its address, of a
 *  STATED precision at its own byte width (a single 4, a double 8) — and through an address that is
 *  either not yet recovered (`unknown`) or a pointer whose pointee IS that float at that offset: the
 *  float itself, or a struct member of that type at `off`. Every other address refuses, and that
 *  refusal is the point. The C backend spells an access its address does not type from the width
 *  alone, so a float read through an integer address prints as `*(s32 *)p`: an integer read
 *  converted to a float, or a float converted to an integer on the store. Recovery types a 4-byte
 *  access's base `s32 *` (raise/recover.ts `scalarTypeForAccess`), and an address a compare seeds an
 *  integer (`p < end`) or a constant one stays an integer; until a pass types the pointee a float,
 *  such an access declines here. A float of no stated precision is no float in memory: the FPU
 *  frontends' load and store (frontend/fpu.ts `fpMemoryOp`) mint only `f32` and `f64`.
 *
 *  The ARRAY forms (`aload`, `astore`: a runtime index the raise folded into the access) take one
 *  only as an element of a float array: at `elemSize` its width, through an address that points at
 *  that float, with no member offset (`fieldOff`, `memberOff`: an element of a struct array, whose
 *  member types recovery builds from widths). Their index is an integer. */
function verifyFloatAccess(op: Op): void {
  const array = op.opcode === 'aload' || op.opcode === 'astore';
  const addr = op.operands[0];
  const float = movedValue(op)!.type;
  const indexFloat = array && op.operands[1].type.kind === 'float';
  if (addr.type.kind === 'float' || indexFloat || float.kind !== 'float') {
    throw new VerifyError(`a float is the address of a '${op.opcode}', not what it moves`);
  }
  if (array) {
    verifyFloatElement(op, addr, float);
    return;
  }
  if (float.width === null) {
    throw new VerifyError(`a '${op.opcode}' moves a ${typeToString(float)}, a float of no stated precision`);
  }
  const bytes = float.width === 64 ? 8 : 4;
  if (op.attrs.width !== bytes) {
    throw new VerifyError(
      `a '${op.opcode}' of ${String(op.attrs.width)} bytes moves a ${typeToString(float)}, which is ${bytes}`,
    );
  }
  if (addr.type.kind === 'unknown') {
    return;
  }
  const to = addr.type.kind === 'ptr' ? addr.type.to : undefined;
  const member = to?.kind === 'struct' ? to.fields.find((f) => f.off === op.attrs.off)?.type : undefined;
  if ((to === undefined || !typeEquals(to, float)) && (member === undefined || !typeEquals(member, float))) {
    throw new VerifyError(
      `a '${op.opcode}' moves a ${typeToString(float)} through a ${typeToString(addr.type)} that holds none at ${String(op.attrs.off)}`,
    );
  }
}

/** `verifyFloatAccess`'s array forms: an element of a float array, at that float's width. */
function verifyFloatElement(op: Op, addr: Value, float: Extract<IrType, { kind: 'float' }>): void {
  if (float.width === null) {
    throw new VerifyError(`a '${op.opcode}' moves a ${typeToString(float)}, a float of no stated precision`);
  }
  const bytes = float.width === 64 ? 8 : 4;
  if (op.attrs.elemSize !== bytes || op.attrs.fieldOff !== undefined || op.attrs.memberOff !== undefined) {
    throw new VerifyError(
      `an '${op.opcode}' moves a ${typeToString(float)} as no element of a ${typeToString(float)} array ` +
        `(element ${String(op.attrs.elemSize)} bytes${op.attrs.fieldOff !== undefined || op.attrs.memberOff !== undefined ? ', at a member offset' : ''})`,
    );
  }
  if (addr.type.kind !== 'unknown' && !(addr.type.kind === 'ptr' && typeEquals(addr.type.to, float))) {
    throw new VerifyError(`an '${op.opcode}' moves a ${typeToString(float)} through a ${typeToString(addr.type)}`);
  }
}

// Opcodes admitting EITHER a 2-operand register form OR a 1-operand + `imm` attr form.
const TWO_OR_IMM = new Set(['sdiv', 'shl', 'shr_u', 'shr_s']);

// ── 64 DOES NOT MIX ────────────────────────────────────────────────────────────────────────────
// A 64-bit value is one `Value` whose type carries width 64 (ir/opcodes.ts, `concat`), so every
// pass that reads `t.width` and is wrong about it is wrong HERE rather than three stages later. The
// rule below is a QUARANTINE and not full width agreement, and the difference is measured rather
// than stylistic: full agreement is already false on 32-bit IR, because `raise/paramwidth.ts`
// narrows a parameter to 8 or 16 bits and `add(p_u8, x_s32)` is an ordinary correct shape. What
// must hold is that a 64-bit operand never meets a 32-bit one in an op that computes on both.
//
// `unknown` PARTICIPATES, and that is the whole point: at L1 every value is `unknown`, so a rule
// that skipped it would be vacuous exactly where this is meant to be red. The shifts count only
// their SHIFTED operand — a 64-bit shift by a 32-bit count is what the machine does.
const WIDTH_UNIFORM = new Set([
  'add',
  'sub',
  'mul',
  'and',
  'or',
  'xor',
  'neg',
  'neg_s',
  'not',
  'sdiv',
  'udiv',
  'smod',
  'umod',
]);
// The shifts count only their SHIFTED operand: a 64-bit value shifted by a 32-bit count is what
// every one of these machines does. The comparisons count only their OPERANDS: the result of a C
// comparison is an `int` whatever it compared, which is what `raise/recover.ts` already types it.
const SHIFTS = new Set(['shl', 'shr_u', 'shr_s']);
const COMPARES = new Set([
  'icmp_slt',
  'icmp_sle',
  'icmp_sgt',
  'icmp_sge',
  'icmp_ult',
  'icmp_ule',
  'icmp_ugt',
  'icmp_uge',
  'icmp_eq',
  'icmp_ne',
]);
/** Whether `t` takes part in the width rule at all: it does exactly when it carries an integer
 *  width. `ir/types.ts` owns that question — `raise/widehelpers.ts` asks it too, of the same kinds,
 *  and reads the null with the opposite polarity. */
const widthOf = intWidth;
/** The types an op's width rule quantifies over. */
const widthParticipants = (op: Op): IrType[] => {
  const operands = op.operands.map((o) => o.type);
  if (COMPARES.has(op.opcode)) {
    return operands;
  }
  const results = op.results.map((r) => r.type);
  return SHIFTS.has(op.opcode) ? [...results, ...operands.slice(0, 1)] : [...results, ...operands];
};

export function verify(fn: Fn): void {
  if (fn.blocks.length === 0) {
    throw new VerifyError(`fn '${fn.name}' has no blocks`);
  }

  // --- collect definitions; reject double-definition ---
  const defined = new Set<Value>();
  const defBlock = new Map<Value, Block>();
  const defIndex = new Map<Value, number>(); // -1 for block params
  const define = (v: Value, b: Block, idx: number, what: string) => {
    if (defined.has(v)) {
      throw new VerifyError(`value defined twice (${what})`);
    }
    defined.add(v);
    defBlock.set(v, b);
    defIndex.set(v, idx);
  };
  for (const b of fn.blocks) {
    for (const p of b.params) {
      define(p, b, -1, 'block param');
    }
    b.ops.forEach((op, idx) => op.results.forEach((r) => define(r, b, idx, `result of '${op.opcode}'`)));
  }

  // --- per-op structural + arity + level checks ---
  const at = (b: Block, idx: number) => `(fn '${fn.name}', block ^bb${fn.blocks.indexOf(b)}, op ${idx})`;
  for (const b of fn.blocks) {
    if (b.ops.length === 0) {
      throw new VerifyError(`empty block ^bb${fn.blocks.indexOf(b)} in '${fn.name}'`);
    }
    b.ops.forEach((op, idx) =>
      locate(
        () => {
          const sig = opSig(op.opcode);
          if (!sig) {
            throw new VerifyError(`unknown opcode '${op.opcode}'`);
          }
          if (sig.operands !== 'variadic' && op.operands.length !== sig.operands) {
            throw new VerifyError(`'${op.opcode}' expects ${sig.operands} operands, got ${op.operands.length}`);
          }
          if (op.results.length !== sig.results) {
            throw new VerifyError(`'${op.opcode}' expects ${sig.results} results, got ${op.results.length}`);
          }
          // `sdiv` and the shifts are variadic to admit BOTH forms (2-operand register form, or
          // 1-operand + `imm`), so the generic arity check can't guard them. Enforce the real
          // invariant here — otherwise a malformed op (0 operands, or 1 with no `imm`) would slip
          // through and render `/ undefined` / `<< undefined` downstream instead of failing at its
          // source.
          if (
            TWO_OR_IMM.has(op.opcode) &&
            !(op.operands.length === 2 || (op.operands.length === 1 && 'imm' in op.attrs))
          ) {
            throw new VerifyError(
              `'${op.opcode}' must be 2 operands OR 1 operand with an 'imm' attr, got ${op.operands.length} operands`,
            );
          }
          // `ret` is variadic to admit the void form; anything past one returned value is malformed.
          if (op.opcode === 'ret' && op.operands.length > 1) {
            throw new VerifyError(`'ret' takes at most 1 operand, got ${op.operands.length}`);
          }
          const isTerm = !!sig.terminator;
          const isLast = idx === b.ops.length - 1;
          if (isTerm && !isLast) {
            throw new VerifyError(`terminator '${op.opcode}' is not the last op in its block`);
          }
          if (!isTerm && isLast) {
            throw new VerifyError(`block does not end in a terminator (ends with '${op.opcode}')`);
          }
          if (typeof sig.successors === 'number' && op.successors.length !== sig.successors) {
            throw new VerifyError(`'${op.opcode}' expects ${sig.successors} successors, got ${op.successors.length}`);
          }
          // `switch_br` has variadic successors (N cases + 1 default). Enforce its real invariants here (as
          // the generic count check can't): ≥2 successors, a `cases` list index-aligned with the first N,
          // and DISTINCT case values (a duplicate would only surface as a `duplicate case` error at recompile).
          if (op.opcode === 'switch_br') {
            if (op.successors.length < 2) {
              throw new VerifyError(`'switch_br' needs ≥2 successors (cases + default), got ${op.successors.length}`);
            }
            const cases = op.attrs.cases;
            if (!Array.isArray(cases) || cases.length !== op.successors.length - 1) {
              throw new VerifyError(
                `'switch_br' 'cases' must have (successors - 1) = ${op.successors.length - 1} entries`,
              );
            }
            if (new Set(cases as number[]).size !== cases.length) {
              throw new VerifyError(`'switch_br' has duplicate case values`);
            }
          }
          if (!isTerm && op.successors.length) {
            throw new VerifyError(`non-terminator '${op.opcode}' has successors`);
          }
          // `laddr` carries two shapes in one set of attrs and `count` is the only thing telling
          // them apart: one element is a SCALAR typed by the accesses the frame-object audit read
          // off the machine, and more than one is STORAGE that audit sized without typing, whose
          // width and signedness are therefore not an access at all. The structurer declares the
          // second as `u8 name[count]`, so a typed element there would be a type nothing pinned —
          // the exact answer the audit refuses to invent. (One BYTE encodes like a real `u8`
          // scalar either way; the declaration is the same one, so nothing has to tell them apart.)
          // A part's element, where its own accesses pin one, rides beside them as `elem` below.
          if (op.opcode === 'laddr') {
            const count = op.attrs.count;
            if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
              throw new VerifyError(`'laddr' count must be a positive integer, got ${String(count)}`);
            }
            if (count > 1 && (op.attrs.width !== 1 || op.attrs.signed !== false)) {
              throw new VerifyError(
                `'laddr' of ${count} elements is storage no access typed, so it must be unsigned bytes — ` +
                  `got width ${String(op.attrs.width)}, signed ${String(op.attrs.signed)}`,
              );
            }
            // …and a PART of the one object (frame-objects.ts `provenParts`) is such storage too
            if (op.attrs.part !== undefined && op.attrs.part !== true) {
              throw new VerifyError(`'laddr' part must be true, got ${String(op.attrs.part)}`);
            }
            if (op.attrs.part === true && count < 2) {
              throw new VerifyError(`'laddr' part must be storage of two or more bytes, got ${count}`);
            }
            // …whose ELEMENT its accesses may agree on (frame-objects.ts `stampPartElements`): a
            // width that tiles the part, negative for a signed narrow one, never the default `u8`
            const elem = op.attrs.elem;
            // …or a lone object's ROWS (frame-objects.ts `stampRows`): `cols` elements of at least
            // two per row, the rows tiling it, never a part's or a union's
            const cols = op.attrs.cols;
            if (
              cols !== undefined &&
              (op.attrs.part === true ||
                op.attrs.views !== undefined ||
                typeof cols !== 'number' ||
                !Number.isInteger(cols) ||
                cols < 2 ||
                (count / Math.abs((elem as number | undefined) ?? 1)) % cols !== 0)
            ) {
              throw new VerifyError(
                `'laddr' cols is a lone object's row of two or more elements tiling its ${count} bytes, got ${String(cols)}`,
              );
            }
            if (
              elem !== undefined &&
              ((op.attrs.part !== true && cols === undefined) ||
                op.attrs.views !== undefined ||
                ![2, 4, -1, -2].includes(elem as number) ||
                count % Math.abs(elem as number) !== 0)
            ) {
              throw new VerifyError(
                `'laddr' elem is a part's element width (2, 4; -1, -2 signed) tiling its ${count} bytes, ` +
                  `got ${String(elem)}${op.attrs.part === true || cols !== undefined ? '' : ' on storage that is no part'}`,
              );
            }
            // …and storage accessed at two widths over one byte names the VIEWS a union of it
            // declares (frame-objects.ts `unionViews`): one per element width in bytes, negative
            // for a signed narrow one, each tiling the storage — so at least two, distinct, of a
            // width a view is named for, and a word never signed-marked (it has one view).
            const views = op.attrs.views;
            if (views !== undefined) {
              const ok =
                Array.isArray(views) &&
                count > 1 &&
                views.length >= 2 &&
                new Set(views).size === views.length &&
                views.every((v) => [1, 2, 4, -1, -2].includes(v) && count % Math.abs(v) === 0);
              if (!ok) {
                throw new VerifyError(
                  `'laddr' views must be two or more distinct element widths (1, 2, 4; negative for a signed ` +
                    `narrow view) tiling its ${String(count)} bytes, got ${JSON.stringify(views)}`,
                );
              }
            }
          }
          // A 64-bit value is BUILT and TAKEN APART by exactly these three, so their shape is
          // checked here rather than left to whoever reads a half. `concat` is the only producer.
          if (op.opcode === 'concat' || op.opcode === 'lo32' || op.opcode === 'hi32') {
            const wide = op.opcode === 'concat' ? op.results[0].type : op.operands[0].type;
            const narrow = op.opcode === 'concat' ? op.operands.map((o) => o.type) : op.results.map((r) => r.type);
            const wideW = widthOf(wide);
            if (wideW !== WIDE_BITS) {
              throw new VerifyError(
                `'${op.opcode}' ${op.opcode === 'concat' ? 'result' : 'operand'} must be an integer of ` +
                  `width ${WIDE_BITS}, got ${String(wideW ?? wide.kind)}`,
              );
            }
            for (const t of narrow) {
              if (widthOf(t) !== 32) {
                throw new VerifyError(
                  `'${op.opcode}' half must be an integer of width 32, got ${String(widthOf(t) ?? t.kind)}`,
                );
              }
            }
          }
          // …and everywhere else, 64 does not mix (see the header above this file's checks).
          if (WIDTH_UNIFORM.has(op.opcode) || SHIFTS.has(op.opcode) || COMPARES.has(op.opcode)) {
            const ws = widthParticipants(op)
              .map(widthOf)
              .filter((w): w is number => w !== null);
            if (ws.some((w) => w === WIDE_BITS) && ws.some((w) => w !== WIDE_BITS)) {
              throw new VerifyError(
                `'${op.opcode}' mixes a ${WIDE_BITS}-bit operand with a narrower one (widths ${ws.join(', ')})`,
              );
            }
          }
          // A FLOAT IS COMPUTED ON BY THE FLOAT OPS AND RETURNED, AND NOTHING ELSE TOUCHES IT. Both
          // halves are checked, because each is a silent wrong the other cannot see: a float op over
          // an integer is a frontend that lost track of a register file, and an integer op over a
          // float is a pass that matched an opcode without asking what it computes on.
          const floats = [...op.operands, ...op.results].map((v) => v.type).filter((t) => t.kind === 'float');
          if (FLOAT_OPS.has(op.opcode)) {
            const all = [...op.operands, ...op.results].map((v) => v.type);
            if (floats.length !== all.length || all.some((t) => !typeEquals(t, all[0]))) {
              throw new VerifyError(`'${op.opcode}' computes on floats only, got ${all.map(typeToString).join(', ')}`);
            }
          } else if (FLOAT_COMPUTING.has(op.opcode)) {
            verifyFloatCrossing(op);
          } else if (
            floats.length > 0 &&
            (op.opcode === 'load' || op.opcode === 'store' || op.opcode === 'aload' || op.opcode === 'astore')
          ) {
            verifyFloatAccess(op);
          } else if (floats.length > 0 && op.opcode !== 'ret' && !floatsDeclared(op)) {
            throw new VerifyError(`a float value reaches '${op.opcode}', which does not compute on floats`);
          }
          // A literal's width is its pattern's, so the pattern and the result must name one width:
          // a single's eight digits read as a double name another number, and the reverse too.
          if (
            op.opcode === 'fconst' &&
            !(isDoubleBits(op.attrs.bits) && typeEquals(op.results[0].type, T.f64())) &&
            !(isSingleBits(op.attrs.bits) && typeEquals(op.results[0].type, T.f32()))
          ) {
            throw new VerifyError(
              `'fconst' is a double or a single literal: bits ${JSON.stringify(op.attrs.bits)} into ${typeToString(op.results[0].type)}`,
            );
          }
          for (const k of sig.requiredAttrs ?? []) {
            if (!(k in op.attrs)) {
              throw new VerifyError(`'${op.opcode}' missing required attr '${k}'`);
            }
          }
          if (op.opcode === 'call') {
            const named = typeof op.attrs.target === 'string';
            const indirect = op.attrs.indirect === true;
            if (named === indirect || 'target' in op.attrs !== named || (indirect && op.operands.length === 0)) {
              throw new VerifyError(
                "'call' names its callee in a string 'target' or calls the value in its last operand under " +
                  "'indirect', and does exactly one of the two",
              );
            }
          }
          for (const u of op.operands) {
            if (!defined.has(u)) {
              throw new VerifyError(`use of undefined value in '${op.opcode}'`);
            }
          }
          for (const s of op.successors) {
            if (!fn.blocks.includes(s.block)) {
              throw new VerifyError(`successor of '${op.opcode}' is not a block of this fn`);
            }
            if (s.args.length !== s.block.params.length) {
              throw new VerifyError(
                `successor of '${op.opcode}' passes ${s.args.length} args to a block with ${s.block.params.length} params`,
              );
            }
            for (const u of s.args) {
              if (!defined.has(u)) {
                throw new VerifyError(`use of undefined value in successor args of '${op.opcode}'`);
              }
            }
            // …and a float crosses an edge only into a block parameter of its own type.
            s.args.forEach((u, i) => {
              const p = s.block.params[i].type;
              if ((u.type.kind === 'float' || p.kind === 'float') && !typeEquals(u.type, p)) {
                throw new VerifyError(
                  `successor of '${op.opcode}' passes a ${typeToString(u.type)} to a ${typeToString(p)} block parameter`,
                );
              }
            });
          }
        },
        () => at(b, idx),
      ),
    );
  }

  // --- dominance: def must dominate every use (ir/core.ts owns the analysis) ---
  const dom = dominators(fn);
  const dominates = (a: Block, b: Block) => dom.get(b)!.has(a);

  for (const b of fn.blocks) {
    b.ops.forEach((op, idx) =>
      locate(
        () => {
          const checkUse = (u: Value) => {
            const db = defBlock.get(u)!;
            if (db === b) {
              const di = defIndex.get(u)!;
              if (di >= 0 && di >= idx) {
                throw new VerifyError(`use before def in '${op.opcode}'`);
              }
            } else if (!dominates(db, b)) {
              throw new VerifyError(`def does not dominate use in '${op.opcode}'`);
            }
          };
          op.operands.forEach(checkUse);
          op.successors.forEach((s) => s.args.forEach(checkUse));
        },
        () => at(b, idx),
      ),
    );
  }

  checkWriteOrder(fn);
}

/** THE WRITE-ORDER RECORD'S CROSS-PASS OBLIGATION, checked rather than trusted (ir/core.ts
 *  `WriteOrder`, `foldWriteOrder`), because the consequence of missing it is silent: an unmeasured
 *  block's edge copies sort with no records at all, changing the order the structurer emits them in
 *  and, on a cycle, which register it spills. No decline, no marker.
 *
 *  WHAT IT CATCHES: a pass that MINTS a block into a measured fn, or drops a block's entry, leaving
 *  a hole indistinguishable from a fn nobody measured. Also an ordinal outside its block's own
 *  write count — a `foldWriteOrder` that moved records without growing the count. WHAT IT CANNOT:
 *  ops moved from one MEASURED block into another with the fold forgotten, since both blocks still
 *  have entries and no snapshot of the IR shows the move. That half stays a review obligation until
 *  the record hangs on `Successor` itself.
 *
 *  A fn is "measured" iff it has any entry at all; one with none is parsed or hand-built IR, whose
 *  edges take the def-position proxy by design. */
function checkWriteOrder(fn: Fn): void {
  const order = fn.writeOrder;
  if (order === undefined || order.writes.size === 0) {
    return;
  }
  for (const b of fn.blocks) {
    const writes = order.writes.get(b);
    if (writes === undefined) {
      throw new VerifyError(
        `fn '${fn.name}': block ^bb${fn.blocks.indexOf(b)} carries no write-order entry, but the fn is measured`,
      );
    }
    for (const at of order.lastWrite.get(b)?.values() ?? []) {
      if (at < 0 || at >= writes) {
        throw new VerifyError(
          `fn '${fn.name}': write-order ordinal ${at} on block ^bb${fn.blocks.indexOf(b)} is outside its ${writes} writes`,
        );
      }
    }
  }
}

/** Run a check body; a VerifyError it throws is re-thrown with the op's location appended —
 *  "value defined twice" is unactionable without WHICH block/op. */
function locate(body: () => void, where: () => string): void {
  try {
    body();
  } catch (e) {
    if (e instanceof VerifyError) {
      throw new VerifyError(`${e.message} ${where()}`);
    }
    throw e;
  }
}
