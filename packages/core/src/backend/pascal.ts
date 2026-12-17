// asmlift — the IDO / SGI Pascal backend. Consumes the SAME
// language-neutral L3 AST as the C backend; every divergence lives here: `:=` assignment,
// `if..then..else`, and the neutral "return a value" node lowered to Pascal's name-assignment
// idiom (`FnName := expr`).
//
// DIALECT NOTE (verified against IDO 7.1 `upas`): in SGI Pascal `and`/`or`/`not` are BOOLEAN
// operators — using them on integers is a type error ("operand(s) must be boolean"). Bitwise
// and shift operations are INTRINSIC FUNCTIONS: bitand/bitor/bitxor/bitnot and lshift/rshift.
// (`rshift` is arithmetic on a signed Integer → `sra`.) This is the concrete difference from
// Turbo/Delphi/FreePascal.
import { IrType, typeToString } from '../ir/types';
import { BinOp, Expr, LanguageBackend, SFn, Stmt, isLoop } from '../l3/ast';
import { orderSlotLocals } from '../l3/slotorder';
import { type VarTypes, declaredTypes, derefStrideOk, exprCType, writesNonPointerIntoPointer } from '../l3/typing';
import { append } from './lines';

// Infix operators IDO Pascal spells directly.
const OP: Partial<Record<BinOp, string>> = {
  // NOTE: no `%`. IDO Pascal `mod` is ISO (result in [0, n), sign of the DIVISOR), which does NOT
  // match C's truncated `%` (sign of the DIVIDEND) — verified: `a mod 3` mis-scores against the
  // IDO C `a % 3` codegen. There is no faithful IDO-Pascal spelling of a signed C remainder, so the
  // backend fails LOUD on `%` (below) rather than emit a silently-wrong `mod`. `/`→`div` DOES match.
  //
  // And no `/u`/`%u` either, for the same reason `>>>` is absent from BIT_FN below: `div` over this
  // backend's signed `Integer` is the SIGNED division, so lending it to the unsigned twin would
  // emit `div` where the machine did `divu`. They reach the loud decline instead.
  '+': '+',
  '-': '-',
  '*': '*',
  '/': 'div',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
  '==': '=',
  '!=': '<>',
};
// Bitwise/shift operations that IDO Pascal spells as intrinsic FUNCTION calls `fn(l, r)`.
const BIT_FN: Partial<Record<BinOp, string>> = {
  '&': 'bitand',
  '|': 'bitor',
  '^': 'bitxor',
  '<<': 'lshift',
  // `rshift` over this backend's signed `Integer` reproduces IDO's `sra` — verified byte-exact
  // against upas (pascal-ido.test.ts `asr2`). `>>>`, the LOGICAL shift, has no verified spelling
  // here and is therefore absent: it reaches the loud decline below rather than borrowing this
  // one, which would emit an arithmetic shift where the machine did a logical one.
  '>>': 'rshift',
};

function pasType(t: IrType): string {
  if (t.kind === 'ptr') {
    return '^' + pasType(t.to);
  }
  if (t.kind === 'int') {
    // `Integer`/`Cardinal` are the machine word, and a NARROWER parameter or return fits in one,
    // which is what this backend spells it as (a narrow local is refused where it is declared). A WIDER one does not: upas has no verified 64-bit type,
    // and spelling a 64-bit value `Integer` would silently drop its high half. Loud, like every
    // other unspellable construct in this backend.
    if (t.width > 32) {
      throw new Error(`pascal backend: no spelling for a ${t.width}-bit integer`);
    }
    return t.signed ? 'Integer' : 'Cardinal';
  }
  // `unknown` reaching a backend means recovery's totality contract already failed upstream —
  // spell it Integer (assertTypesRecovered is the real gate). struct/array have NO faithful
  // spelling here yet — fail loud, like every other unspellable construct in this backend. A
  // void RETURN type is deliberately spelled as `procedure` (see emit) and never reaches here.
  if (t.kind === 'unknown') {
    return 'Integer';
  }
  throw new Error(`pascal backend: no faithful spelling for a ${t.kind}-typed value yet`);
}

// Pascal precedence is paren-hungry and differs from C; emit parens around every nested
// binary/unary subexpression (always safe). Minimal-paren Pascal is a later refinement.
//
// pe/ps live in a factory closing over `vt` (the declared type of each printed variable) so the
// deref check below can judge the Pascal the reader will see without threading an argument
// through every recursion site.
function makePrinter(vt: VarTypes) {
  function pe(e: Expr): string {
    switch (e.k) {
      case 'var':
        return e.name;
      case 'addr':
        // IDO Pascal address-of has no faithful spelling here yet — loud-decline (agbcc-only
        // globals today; a deref of an addr is simplified away before it reaches this backend).
        throw new Error(`pascal backend: address-of global '${e.name}' has no IDO Pascal spelling yet`);
      case 'const':
        return String(e.value);
      case 'fconst':
        throw new Error('pascal backend: a double or float literal has no IDO Pascal spelling yet');
      case 'call':
        if (typeof e.fn !== 'string') {
          throw new Error('pascal backend: a call through a pointer has no IDO Pascal spelling yet');
        }
        if (e.sret !== undefined) {
          throw new Error(
            `pascal backend: the call to '${e.fn}' returns a struct through memory, which has no spelling here`,
          );
        }
        return `${e.fn}(${e.args.map(pe).join(', ')})`;
      case 'index': {
        // The width-carrying access node (l3/ast.ts): each backend legalizes its own derefs. The
        // C family inserts a reinterpret cast when the base's rendered type does not stride the
        // access width; Pascal HAS no reinterpret cast, so a definite mismatch declines LOUD — a
        // `p^` through the wrong-width pointer would silently read the wrong size. An UNKNOWABLE
        // base (a call — its type lives outside this unit) prints ONLY for a word access, where
        // any plausible `^Integer`-shaped callee agrees with the machine width; a sub-word access
        // through an unknowable base would DISCARD the node's width (upas checks types, not
        // machine widths), so it declines like a definite mismatch.
        // Leading constant subscripts (a multidimensional array global) have no IDO Pascal
        // spelling yet, and dropping them would read a ROW's address as an element — decline
        // LOUD, like the address-of case above. Unreachable today (the symbol map is agbcc-only),
        // but silence here would be the wrong kind of unreachable.
        if (e.lead && e.lead.length > 0) {
          throw new Error(`pascal backend: a multidimensional array access has no IDO Pascal spelling yet`);
        }
        const bt = exprCType(e.base, vt);
        // …and a FLOAT access (`e.float`) through an unknowable base declines at any width: the word
        // shape it would print reads an `Integer`, which Pascal converts.
        if (
          (bt !== undefined && !derefStrideOk(bt, e.width, e.signed, e.float === true)) ||
          (bt === undefined && (e.width !== 4 || e.float === true))
        ) {
          throw new Error(
            `pascal backend: a ${e.width}-byte access through a base of type '${bt ? typeToString(bt) : '<unknowable>'}' has no faithful spelling (no reinterpret cast)`,
          );
        }
        return e.idx.k === 'const' && e.idx.value === 0 ? `${pe(e.base)}^` : `${pe(e.base)}[${pe(e.idx)}]`;
      }
      // Recovered struct field access has no faithful IDO-Pascal spelling yet (records + `.field`
      // are future work) — fail LOUD rather than emit a silently-wrong access, as `%` does above.
      case 'field':
        throw new Error(`pascal backend: struct field access '${e.name}' has no IDO Pascal spelling yet`);
      case 'un':
        if (e.op === 'f-' || e.op === 'fabs') {
          throw new Error(
            `pascal backend: a float ${e.op === 'f-' ? 'negation' : 'absolute value'} has no faithful IDO Pascal spelling`,
          );
        }
        return e.op === '~' ? `bitnot(${pe(e.e)})` : `(${e.op === '!' ? 'not ' : e.op}${pe(e.e)})`;
      // IDO Pascal has no increment operator and no expression with a side effect to put one in,
      // so the update has no place to go — decline LOUD rather than drop it, like the casts below.
      case 'postincr':
        throw new Error(`pascal backend: post-increment of '${e.name}' has no IDO Pascal spelling yet`);
      case 'preupdate':
        throw new Error('pascal backend: a pre-update of a memory cell has no IDO Pascal spelling');
      // Casts have no faithful IDO-Pascal spelling yet — fail LOUD rather than emit silently-wrong
      // source. Tree-level producers reaching here: the width-narrowing idiom casts (agbcc-gated,
      // so never on this path today), structure.ts's STRUCT-pointer casts (unreachable too — the
      // `field` case above throws first), the arithmetic table's `(s32)ptr` legalization (any
      // target), and the byte-pointer walk of a pointer offset by a runtime value (any target,
      // and reachable with no `field` in the tree, where a Pascal spelling would walk ELEMENTS
      // where the asm walked bytes).
      // Scalar deref casts never appear in the tree — the index case above owns that judgment.
      case 'cast':
        throw new Error(`pascal backend: cast has no IDO Pascal spelling yet`);
      // A gap marker: a call to the UNDECLARED function ASMLIFT_ERROR — Pascal has no preprocessor,
      // but an undeclared identifier fails `upas` all the same, so the loud-in-artifact property
      // (the file cannot compile until the user consciously supplies the symbol) is preserved.
      // Single quotes double to escape inside a Pascal string literal.
      case 'marker':
        return `ASMLIFT_ERROR(${[`'${e.reason.replace(/'/g, "''")}'`, ...e.args.map(pe)].join(', ')})`;
      case 'bin': {
        const fn = BIT_FN[e.op];
        if (fn) {
          return `${fn}(${pe(e.l)}, ${pe(e.r)})`;
        }
        const op = OP[e.op];
        // Fail LOUD on an operator this backend cannot faithfully spell (e.g. `%`) rather than emit
        // `(l undefined r)` — a silently-wrong Pascal expression.
        if (!op) {
          throw new Error(`pascal backend: operator '${e.op}' has no faithful IDO Pascal spelling`);
        }
        return `(${pe(e.l)} ${op} ${pe(e.r)})`;
      }
    }
  }

  // `tail` = control falls off the END of the function once this statement (the LAST of its list)
  // completes. Pascal has no early return — `fnName := v` only sets the result — so a `return` is
  // faithful ONLY in tail position (the assignment-then-fall-off-end idiom; a bare tail `return;`
  // simply falls off). A NON-tail return would render as a silent fall-through miscompile, so it
  // fails LOUD, mirroring this file's `%`/`field`/`break` throws.
  function ps(fnName: string, s: Stmt, indent: string, tail = false): string[] {
    // render a statement list: only its LAST statement can inherit tail position
    const list = (stmts: Stmt[], ind: string, tl: boolean): string[] =>
      stmts.flatMap((x, i) => ps(fnName, x, ind, tl && i === stmts.length - 1));
    switch (s.k) {
      case 'assign': {
        // The write-side sibling of the index case's deref discipline. The C family answers the
        // same question (l3/typing.ts writesNonPointerIntoPointer) with a reinterpret cast;
        // Pascal has none, so it declines LOUD here instead of failing three stages later in upas.
        if (writesNonPointerIntoPointer(vt(s.name), s.value, vt)) {
          const ct = exprCType(s.value, vt);
          throw new Error(
            `pascal backend: assigning a ${ct ? typeToString(ct) : '<unknowable>'} value into pointer var '${s.name}' has no faithful spelling (no reinterpret cast)`,
          );
        }
        return [`${indent}${s.name} := ${pe(s.value)};`];
      }
      case 'store':
        return [`${indent}${pe(s.lval)} := ${pe(s.value)};`];
      case 'exprstmt':
        return [`${indent}${pe(s.value)};`];
      case 'return':
        if (!tail) {
          throw new Error('pascal backend: early `return` (not in tail position) has no faithful IDO Pascal spelling');
        }
        return s.value ? [`${indent}${fnName} := ${pe(s.value)};`] : [];
      case 'if': {
        const cond = pe(s.cond);
        // A branch goes bare only where it is ONE Pascal statement that cannot capture what follows.
        // A `for` prints as two (its init, then a `while`), so it always takes begin/end. And with an
        // `else` to come, a then-branch that is itself an `if` or a loop (whose body may end in one)
        // would take that `else` as its own innermost `if`'s — Pascal's dangling else, which C's
        // braces had ruled out: `if (a) { if (b) X; } else Y;` printed bare runs Y when b fails.
        const bare = (stmts: Stmt[], open: boolean) =>
          stmts.length === 1 && stmts[0].k !== 'for' && !(open && (stmts[0].k === 'if' || isLoop(stmts[0])));
        const block = (stmts: Stmt[], ind: string, open = false) =>
          bare(stmts, open)
            ? ps(fnName, stmts[0], ind, tail)
            : [`${ind}begin`, ...list(stmts, ind + '  ', tail), `${ind}end`];
        // Pascal: no `;` before `else`; the branch statements already carry their own.
        const out = [`${indent}if ${cond} then`];
        append(out, block(s.then, indent + '  ', s.else.length > 0));
        if (s.else.length) {
          out.push(`${indent}else`);
          append(out, block(s.else, indent + '  '));
        }
        return out;
      }
      case 'while': {
        // loop bodies are NEVER tail position — control returns to the test
        const body =
          s.body.length === 1 && s.body[0].k !== 'for'
            ? ps(fnName, s.body[0], indent + '  ')
            : [`${indent}begin`, ...s.body.flatMap((x) => ps(fnName, x, indent + '  ')), `${indent}end`];
        return [`${indent}while ${pe(s.cond)} do`, ...body];
      }
      case 'dowhile':
        // IDO/SGI Pascal `repeat S until C` runs the body once then tests — the exit test is the NEGATION
        // of the C loop-continue condition (`do{}while(c)` re-enters while c is TRUE; `repeat until` exits
        // when its test is TRUE). `repeat`/`until` need no begin/end (the keywords bracket the body).
        return [
          `${indent}repeat`,
          ...s.body.flatMap((x) => ps(fnName, x, indent + '  ')),
          `${indent}until ${pe({ k: 'un', op: '!', e: s.cond })};`,
        ];
      case 'for':
        // IDO/SGI Pascal's native `for i := a to b do` is restricted to a unit-stride countable
        // range, so rather than pattern-match that subset, render the ALWAYS-faithful desugaring
        // `init; while cond do begin body; inc end` (reusing the `while` arm). The `for` node
        // exists purely as a C/C++ readability spelling — no silently-wrong `to`-bound. (A native
        // `for` spelling is future work.)
        return [
          ...ps(fnName, s.init, indent),
          ...ps(fnName, { k: 'while', cond: s.cond, body: [...s.body, ...s.inc] }, indent),
        ];
      // SGI/IDO Pascal has no loop `break`/`continue` — loud-fail rather than emit silently-wrong control
      // flow (mirrors the `field`/`cast`/`%` throws). A `goto`-lowered form is future work.
      case 'break':
        throw new Error('pascal backend: `break` has no IDO Pascal spelling');
      case 'continue':
        throw new Error('pascal backend: `continue` has no IDO Pascal spelling');
      // A jump into another arm of a `case-of` has no Pascal spelling: an arm is a statement, and a
      // label may not be entered from outside the statement that holds it.
      case 'goto':
        throw new Error('pascal backend: a `goto` into a case arm has no IDO Pascal spelling');
      // A jump to an arm's end lands on a `break`, which Pascal has none of either.
      case 'caseEndGoto':
        throw new Error('pascal backend: a `goto` to the end of a case arm has no IDO Pascal spelling');
      case 'switch': {
        // IDO/SGI Pascal `case E of L: S; … otherwise S end`. There is NO fall-through in Pascal case-of,
        // so a `fallsThrough` arm has no faithful spelling → loud-fail (mirrors the `field`/`cast`/`%`
        // throws above). Each arm's body is a single statement or a begin/end block.
        const arm = (body: Stmt[], ind: string) =>
          body.length === 1 && body[0].k !== 'for'
            ? ps(fnName, body[0], ind + '  ')
            : [`${ind}  begin`, ...body.flatMap((x) => ps(fnName, x, ind + '  ')), `${ind}  end`];
        // Pascal has no early `return`: a `return v` inside a case renders `fnName := v` and then FALLS
        // THROUGH the case-of into any post-switch code — a silent miscompile for a mixed return/break
        // switch. Loud-fail if a case (or default) body contains a return, rather than emit wrong code.
        const hasReturn = (body: Stmt[]): boolean =>
          body.some(
            (st) =>
              st.k === 'return' ||
              (st.k === 'if' && (hasReturn(st.then) || hasReturn(st.else))) ||
              (isLoop(st) && hasReturn(st.body)) ||
              (st.k === 'switch' && (st.cases.some((c) => hasReturn(c.body)) || hasReturn(st.default ?? []))),
          );
        if (s.cases.some((c) => hasReturn(c.body)) || hasReturn(s.default ?? [])) {
          throw new Error(
            'pascal backend: `return` inside a switch case has no faithful IDO Pascal spelling (no early return)',
          );
        }
        const out = [`${indent}case ${pe(s.scrutinee)} of`];
        for (const c of s.cases) {
          if (c.fallsThrough) {
            throw new Error('pascal backend: switch fall-through has no faithful IDO Pascal case-of spelling');
          }
          out.push(`${indent}  ${c.values.join(', ')}:`);
          append(out, arm(c.body, indent + '  '));
        }
        // A C `switch` with no `default` runs on past a value it does not list; IDO Pascal's
        // `case` raises a run-time `caseerror` there instead. So the clause is always printed, an
        // empty one when the source had no default.
        out.push(`${indent}  otherwise`);
        if (s.default?.length) {
          append(out, arm(s.default, indent + '  '));
        }
        out.push(`${indent}end;`);
        return out;
      }
    }
  }
  return ps;
}

export const pascalBackend: LanguageBackend = {
  id: 'pascal',
  // `case-of` has no fall-through, and this file's `switch` printing loud-fails a `fallsThrough`
  // arm. Declared so RECOVERY never mints one for this backend: a comparison-tree switch also
  // spells as plain if-nesting, which Pascal prints, so the choice is between a decompiled
  // function and a stub.
  spellsSwitchFallthrough: false,
  // Nor has Pascal a `break`, so recovery must not mint a switch's mid-arm one either: a closed arm
  // that leaves early spells as nested `if`s that copy the arm's tail into each path.
  spellsSwitchBreak: false,
  // Nor an early `return` (the `return` case below loud-fails one not in tail position), so
  // structuring reads the return-tail copies rather than the join past early returns.
  spellsEarlyReturn: false,
  emit(fn0: SFn): string {
    // The declaration list is put into the target's own frame order HERE, as the C family does it
    // in its shared assembler — owned by `emit`, never by a `.emit(` call site (l3/slotorder.ts).
    const fn = orderSlotLocals(fn0);
    // A function-scope static is a definition the MIPS frontends never recover, and IDO Pascal's
    // spelling of one (a typed constant, or a unit-level var) has not been measured — loud. So is
    // the compiler's anonymous constant a local's initializer is copied from (l3/constinit.ts).
    if (fn.statics?.length) {
      throw new Error(
        `pascal backend: the function-scope static '${fn.statics[0].name}' has no IDO Pascal spelling yet`,
      );
    }
    if (fn.images?.length) {
      throw new Error(
        `pascal backend: the compiler's anonymous constant '${fn.images[0].name}' a local is initialized from has no IDO Pascal spelling yet`,
      );
    }
    // Same env discipline as the C family (cfamily.ts cFamilyBody): the printer judges derefs
    // against the exact declarations it emits.
    const ps = makePrinter(declaredTypes(fn));
    const params = fn.params.map((p) => `${p.name}: ${pasType(p.type)}`).join('; ');
    // A void return is a PROCEDURE — the honest Pascal spelling (the annotate-mode stub's SFn is
    // void-typed by design); a valued function keeps the `function … : T` form.
    const lines = [
      fn.retType.kind === 'void'
        ? `procedure ${fn.name}(${params});`
        : `function ${fn.name}(${params}): ${pasType(fn.retType)};`,
    ];
    if (fn.locals.length) {
      // A narrow LOCAL truncates every value assigned to it, and `Integer`/`Cardinal` would not: the
      // width is the declaration's whole meaning, so it has no spelling here. A narrow parameter
      // arrives already narrowed and keeps the word spelling.
      for (const l of fn.locals) {
        if (l.type.kind === 'int' && l.type.width < 32) {
          throw new Error(`pascal backend: no spelling for a narrow local (${l.type.width} bits)`);
        }
      }
      lines.push('var', ...fn.locals.map((l) => `  ${l.name}: ${pasType(l.type)};`));
    }
    lines.push('begin');
    fn.body.forEach((s, i) => append(lines, ps(fn.name, s, '  ', i === fn.body.length - 1)));
    lines.push('end;');
    return lines.join('\n') + '\n';
  },
  // ISO/IDO Pascal comment; `*)` inside the text would terminate it early — split it.
  comment(text: string): string {
    return `(* ${text.replace(/\*\)/g, '* )')} *)`;
  },
};
