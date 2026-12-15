// asmlift — print a function's parameters and locals under names a reader would give them.
//
// WHAT IT RENAMES. A parameter takes the name the function's own declaration gives it
// (`SFn.paramNames`, from proto-context.ts `ownParamNames`): `s16 F(u8 s, s16 x, s16 y);` in the
// context prints `F(u8 s, s16 x, s16 y)` where the lift alone prints `F(u8 a0, u16 a1, s16 a2)`.
// Where the printer asks for them (`NamePolicy`, from a backend l3/polish/ `polished` made), loop
// counters print as `i`/`j`/`k`, the returned local as `result`, and the other `vN` locals numbered
// densely in the order the body first mentions them.
//
// A NAME IS NO CODEGEN FACT. No compiler this project serves lays out, allocates or schedules by an
// identifier's spelling: a parameter's home is its position, a local's frame slot is its declaration
// RANK (l3/slotorder.ts), and a rename keeps both. Measured on agbcc (`-O2 -mthumb-interwork`): the
// same function with its parameters and locals renamed, two locals in reverse-alphabetical order
// included, compiled to the identical `.s`. What a rename CAN do is change what a name MEANS, and
// that is what every refusal below is about.
//
// WHY `emit` OWNS IT, as it owns the slot order (l3/slotorder.ts says why at length): every L3 pass
// and every respell variation keeps reading the structurer's names (`a0`, `v3`), several of them by
// position in the declaration list, and every `.emit(` call site prints the same names. Run any
// earlier, a variation that appends a local would mint a name beside a renamed one.
//
// REFUSALS. A new name is printed only where it changes no meaning:
//   1. the declaration's parameters pair one to one with the lifted ones: `ownParamNames` hands
//      names over only where each is one argument word, and the lifted count must equal the
//      declared one (kleod's `sub_0803F68C` is declared with three and lifted with four);
//   2. the name is an identifier no compiler of this project defines as a macro (`RESERVED`);
//   3. the name appears NOWHERE in the function as printed — as a global, a callee, a type, a
//      member, a static, another local or parameter, or a label — so it can neither shadow what
//      the body reads nor be shadowed. Read off the printed text, which holds every identifier the
//      printer spells and nothing it does not, rather than off a walk of the tree that a new node
//      kind could slip past. A name the context declares and the function never mentions may be
//      shadowed: a block-scope name hides a file-scope one only where it is spelled. A dense number
//      may take a name another renamed variable gives up, since every rename is made at once;
//   4. no two renamed variables take one name;
//   5. in a unit compiled as C++ (`SFn.dialect`), the name is no C++ keyword (`CXX_KEYWORDS`): a C
//      header may name a parameter `new` or `class`. The receiver and the mangled signature are
//      refused upstream (`ownParamNames`).
//
// Both C-family backends apply these names (backend/cfamily.ts `emitCFamily`). The C++ backend
// names the parameters from its own spec, so it asks only for the locals' role names. The Pascal
// backend applies none: its identifiers are case-insensitive, so the collision check over the
// printed text would not hold.
import type { IrType } from '../ir/types';
import { declaredSigned, declaredWidth, isFloatingSpelling } from '../proto';
import {
  type Expr,
  type Loop,
  type SFn,
  type Stmt,
  calleeOf,
  exprChildren,
  isLoop,
  mentionedName,
  renameVariables,
  stmtExprs,
  stmtLists,
  walkExprs,
} from './ast';

/** Identifiers a compiler this project serves predefines as macros outside the reserved namespace
 *  (`_` + a capital, or `__`), which a parameter or a local must not be spelled as: the host `cpp`
 *  every candidate goes through defines `linux` and `unix`, and IDO's defines `mips`, `sgi` and the
 *  `LANGUAGE_*` set. */
const RESERVED = new Set([
  'linux',
  'unix',
  'i386',
  'mips',
  'host_mips',
  'sgi',
  'sun',
  'sparc',
  'vax',
  'MIPSEB',
  'MIPSEL',
  'LANGUAGE_C',
  'LANGUAGE_ASSEMBLY',
  'LANGUAGE_FORTRAN',
  'LANGUAGE_PASCAL',
]);

/** The keywords C++ reserves that C does not: a name C accepts and a C++ unit cannot declare. */
const CXX_KEYWORDS = new Set([
  'and',
  'and_eq',
  'asm',
  'bitand',
  'bitor',
  'bool',
  'catch',
  'class',
  'compl',
  'const_cast',
  'delete',
  'dynamic_cast',
  'explicit',
  'export',
  'false',
  'friend',
  'inline',
  'mutable',
  'namespace',
  'new',
  'not',
  'not_eq',
  'operator',
  'or',
  'or_eq',
  'private',
  'protected',
  'public',
  'reinterpret_cast',
  'static_cast',
  'template',
  'this',
  'throw',
  'true',
  'try',
  'typeid',
  'typename',
  'using',
  'virtual',
  'wchar_t',
  'xor',
  'xor_eq',
]);

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;

/** Whether `name` may be printed as a variable of `fn` at all, before anything it might collide
 *  with. */
function printable(name: string, fn: SFn): boolean {
  return (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
    !/^_[_A-Z]/.test(name) &&
    !RESERVED.has(name) &&
    (fn.dialect !== 'c++' || !CXX_KEYWORDS.has(name))
  );
}

/** One rename `fn` asks for, before the collision check: the variable, and the names it may take
 *  in order of preference, the first one free winning. */
interface Proposal {
  from: string;
  to: readonly string[];
}

/** The counter names, by how many counted loops enclose the loop: `i`, then `j`, then `k`. */
const COUNTERS = ['i', 'j', 'k'] as const;

/** What a printer asks of this module beyond the declaration's parameter names, which it is
 *  always given: a print policy the caller opts into (l3/polish/ `polished`), off in the core
 *  library's default backends, whose `vN` every test of a lift's shape reads. */
export interface NamePolicy {
  /** each loop counter as `i`/`j`/`k` and the one returned local as `result` */
  readonly roles?: boolean;
  /** the remaining `vN` locals numbered densely in the order the body first mentions them */
  readonly dense?: boolean;
}

/** The renames `fn` asks for: the declaration's parameter names where they pair one to one, then
 *  each loop counter's name, then `result`. */
function proposed(fn: SFn, policy: NamePolicy): Proposal[] {
  const out: Proposal[] = [];
  const names = fn.paramNames;
  if (names !== undefined && names.length === fn.params.length && pairsWithDeclaration(fn)) {
    fn.params.forEach((p, k) => {
      if (names[k] !== p.name) {
        out.push({ from: p.name, to: [names[k]] });
      }
    });
  }
  const roles = policy.roles ? roleNames(fn) : { counters: new Map<string, readonly string[]>() };
  for (const [from, to] of roles.counters) {
    out.push({ from, to });
  }
  if (roles.result !== undefined) {
    out.push({ from: roles.result, to: ['result'] });
  }
  return out;
}

/** Whether the declaration's parameters (`SFn.paramTypes`) pair with the lifted ones one to one, in
 *  order, FILE BY FILE: as many, and each lifted float a declared one and each other lifted
 *  parameter no declared float. Under the EABI the lift takes the declaration's order only where
 *  the registers agree with it (frontend/fpu.ts `fpuArgSlots`), and keeps the integers first
 *  otherwise, so a mixed declaration the lift did not follow pairs a float with an integer here.
 *  True where no types are carried: the names were then checked to be words only upstream
 *  (proto-context.ts `withOwnParamNames`). */
export function pairsWithDeclaration(fn: Pick<SFn, 'params' | 'paramTypes'>): boolean {
  const types = fn.paramTypes;
  return (
    types === undefined ||
    (types.length === fn.params.length &&
      fn.params.every((p, k) => (p.type.kind === 'float') === isFloatingSpelling(types[k])))
  );
}

/** C's own integer spellings, which every unit declares: the only declared types printed in place of
 *  the lifted one, so the signature names nothing the candidate's preamble may not. */
const KEYWORD_INTEGER = /^(?:(?:signed|unsigned|char|short|int|long)\s+)*(?:signed|unsigned|char|short|int|long)$/;

/** THE DECLARED TYPE parameter `k` prints as, or undefined to print the lifted one. A unit that
 *  declares the function refuses a definition whose parameter is another type, even of one width
 *  and sign: mwcc reads `int` and `long` as two, so where the unit's `s32` is a `long`
 *  (ac-decomp's), `float f(float x, s32 n)` against `float f(float, int);` is a redeclaration.
 *  Spelled as declared only where it is the SAME TYPE TO THE BODY, so no expression over it
 *  changes meaning:
 *   - the declaration pairs file by file (`pairsWithDeclaration`);
 *   - the lifted parameter is an integer, and the declared type a C keyword spelling
 *     (`KEYWORD_INTEGER`, no qualifier) of the same width and signedness — a narrower or
 *     other-signed declared type would make the body read another value, and keeps the lifted type,
 *     which in that unit stays a loud redeclaration;
 *   - the body takes no address of it: `int *` and `long *` are two pointer types. */
export function declaredParamSpelling(fn: SFn, k: number): string | undefined {
  const p = fn.params[k];
  const t = p === undefined || !pairsWithDeclaration(fn) ? undefined : sameIntegerSpelling(fn.paramTypes?.[k], p.type);
  return t === undefined || [...walkExprs(fn.body)].some((e) => e.k === 'addr' && e.name === p.name) ? undefined : t;
}

/** THE DECLARED TYPE THE RETURN prints as (`SFn.ownReturnType`), or undefined to print the lifted
 *  one. The same redeclaration as a parameter's (mwcc refuses `long g(float x)` against
 *  `int g(float x);`), closed under the same rule: a C keyword integer of the lifted width and
 *  signedness, so `return e;` converts `e` to the same value. A return has no address and no
 *  position to pair, so neither of the parameter's other two checks applies. */
export function declaredReturnSpelling(fn: SFn): string | undefined {
  return sameIntegerSpelling(fn.ownReturnType, fn.retType);
}

/** `declared`, normalised, where it is a C keyword integer (`KEYWORD_INTEGER`, no qualifier) of
 *  `lifted`'s width and signedness, else undefined. */
function sameIntegerSpelling(declared: string | undefined, lifted: IrType): string | undefined {
  const t = declared?.trim().replace(/\s+/g, ' ');
  return t === undefined ||
    lifted.kind !== 'int' ||
    !KEYWORD_INTEGER.test(t) ||
    declaredWidth(t) !== lifted.width ||
    declaredSigned(t) !== lifted.signed
    ? undefined
    : t;
}

/** `fn` with its parameters and locals printed under the names this module gives them, or `fn`
 *  itself where it gives none. `printed` is `fn` as the backend prints it, asked for only where a
 *  rename is proposed: every identifier it spells is one no new name may take. */
export function nameVariables(fn: SFn, printed: () => string, policy: NamePolicy = {}): SFn {
  const asked = proposed(fn, policy);
  if (asked.length === 0 && !policy.dense) {
    return fn;
  }
  const spelled = new Set(printed().match(IDENTIFIER) ?? []);
  // a string callee is a name the body spells as a function, whatever it holds
  for (const e of walkExprs(fn.body)) {
    if (e.k === 'call' && typeof e.fn === 'string') {
      spelled.add(e.fn);
    }
  }
  const renames = new Map<string, string>();
  const taken = new Set<string>();
  for (const { from, to } of asked) {
    const free = to.find((n) => printable(n, fn) && !spelled.has(n) && !taken.has(n));
    if (free !== undefined) {
      renames.set(from, free);
      taken.add(free);
    }
  }
  for (const [from, to] of denseNumbers(fn, renames, spelled, taken)) {
    renames.set(from, to);
  }
  return renames.size === 0 ? fn : renamed(fn, renames);
}

// ── role names ───────────────────────────────────────────────────────────────────────────────────
//
// A COUNTER is a local a loop's condition reads whose every write is either ONE initialization
// ahead of the loop — the `for`'s own init, or an assignment earlier in the statement list the loop
// sits in — or a step of one inside the loop's own body, not inside a loop nested in it:
// `v = v + 1`, `v = v - 1`, `v = v + -1` (the decrement mwcc, kmc and IDO lifts print; under a
// cast to its own type too), `v++` or `v--`. A counter is an INTEGER: a pointer stepped by one
// is a cursor walking memory (`while (*p != 255) { …; p = p + 1; }`), not an index. A local written
// anywhere else, or initialized twice — the coalescer's one carrier for two loops' counters, which
// is a variable with two roles — is no counter. A loop takes the first counter its condition
// reads, named `i` where no counted loop encloses it, `j` under one, `k` under two; one that cannot
// have that name (taken, or spelled) takes the next free one, and a fourth level takes none.
//
// THE RESULT is the one local every `return` returns, read bare, the last statement of the
// function being one of those returns. It plays no second role: no loop's counter, no pointer
// stepped by a constant inside a loop (a cursor returned where it stopped, ac-decomp's
// `mMck_search_sep`), no integer stepped by a constant inside a loop that tests it — in its
// condition, or in the condition of an `if` in its body that leaves it (`return`, `break`, a
// `goto`): pokeemerald's `AllocOamMatrix` and `CountTrailingZeroBits` exit `for (i = 0; …)` by an
// `if (…) return i;`, and `while (p[r] != 0) r += 2;` walks by two. Such a local is an index; a
// tally its loop does not test stays one. It is assigned on every path into each return
// (`assignedBeforeEveryReturn`) — a local set on one arm only is a register's leftover, not the
// function's value — and read nowhere ahead of its last write but in its own update
// (`readBeforeItsLastWrite`). No local is the result of a function whose own declaration returns
// void (`SFn.declaredVoid`): kleod's `void EepromTimerIntr(void);` lifts returning r0's leftover.
//
// Both are print-only like the parameter names: a local's name is no codegen fact, and the
// collision check is the same.

/** One write of a local: where it sits, and what it is. */
interface Write {
  /** the loops enclosing it, outermost first (a `for`'s own init is outside its loop) */
  loops: readonly Loop[];
  /** a step of the local by one */
  step: boolean;
  /** a step of the local by any constant (`step` is one of these) */
  stride: boolean;
  /** the statement list and index holding it, for an `assign` statement */
  at?: { list: readonly Stmt[]; index: number };
  /** the `for` whose init it is */
  initOf?: Loop;
}

/** The locals a role name may be given: scalar locals with no frame object, no initializer and no
 *  qualifier, whose address nothing takes. */
function candidates(fn: SFn): Set<string> {
  const out = new Set(
    fn.locals
      .filter(
        (l) =>
          (l.type.kind === 'int' || l.type.kind === 'ptr') &&
          l.frame === undefined &&
          l.uninit === undefined &&
          l.volatile === undefined &&
          l.pointeeVolatile === undefined &&
          l.init === undefined,
      )
      .map((l) => l.name),
  );
  for (const e of walkExprs(fn.body)) {
    if (e.k === 'addr') {
      out.delete(e.name);
    }
  }
  return out;
}

/** Whether `value`, assigned to `name`, steps it by one: `name ± 1`, `name ± -1` or `±1 + name`,
 *  under any integer cast. */
function stepsByOne(name: string, value: Expr): boolean {
  const e = value.k === 'cast' && value.to.kind === 'int' ? value.e : value;
  if (e.k !== 'bin' || (e.op !== '+' && e.op !== '-')) {
    return false;
  }
  const isVar = (x: Expr) => x.k === 'var' && x.name === name;
  const isOne = (x: Expr) => x.k === 'const' && (x.value === 1 || x.value === -1);
  return (isVar(e.l) && isOne(e.r)) || (e.op === '+' && isOne(e.l) && isVar(e.r));
}

/** Whether `value`, assigned to `name`, steps it by a nonzero integer constant: `name ± k` or
 *  `k + name`, under any integer cast. */
function stepsByConstant(name: string, value: Expr): boolean {
  const e = value.k === 'cast' && value.to.kind === 'int' ? value.e : value;
  if (e.k !== 'bin' || (e.op !== '+' && e.op !== '-')) {
    return false;
  }
  const isVar = (x: Expr) => x.k === 'var' && x.name === name;
  const isStep = (x: Expr) => x.k === 'const' && x.value !== 0;
  return (isVar(e.l) && isStep(e.r)) || (e.op === '+' && isStep(e.l) && isVar(e.r));
}

/** Whether `list` leaves the loop around it early: a `return`, a `break` or a `goto` anywhere in it
 *  (read conservatively: a `break` out of a nested loop or switch counts too). */
function leaves(list: readonly Stmt[]): boolean {
  return list.some(
    (s) => s.k === 'return' || s.k === 'break' || s.k === 'goto' || s.k === 'caseEndGoto' || stmtLists(s).some(leaves),
  );
}

/** The counter and result names `fn` asks for (see above). */
function roleNames(fn: SFn): { counters: Map<string, readonly string[]>; result?: string } {
  const eligible = candidates(fn);
  const counters = new Map<string, readonly string[]>();
  if (eligible.size === 0) {
    return { counters };
  }
  const writes = new Map<string, Write[]>();
  const record = (name: string, w: Write) => {
    if (eligible.has(name)) {
      (writes.get(name) ?? writes.set(name, []).get(name)!).push(w);
    }
  };
  const loopsOrder: { loop: Loop; loops: readonly Loop[] }[] = [];
  // the conditions of the `if`s inside each loop's body that leave it (`leaves`), which test it too
  const exitTests = new Map<Loop, Expr[]>();
  const steps = (e: Expr, loops: readonly Loop[]) => {
    const stack = [e];
    while (stack.length > 0) {
      const x = stack.pop()!;
      if (x.k === 'postincr') {
        record(x.name, { loops, step: true, stride: true });
      }
      stack.push(...exprChildren(x));
    }
  };
  const visit = (list: readonly Stmt[], loops: readonly Loop[]) => {
    list.forEach((s, index) => {
      if (s.k === 'for') {
        // the init runs once, outside the loop; the step runs with the body
        const inner = [...loops, s];
        if (s.init.k === 'assign') {
          record(s.init.name, { loops, step: false, stride: false, initOf: s });
          steps(s.init.value, loops);
        } else {
          visit([s.init], loops);
        }
        loopsOrder.push({ loop: s, loops });
        steps(s.cond, inner);
        visit(s.inc, inner);
        visit(s.body, inner);
        return;
      }
      if (s.k === 'assign') {
        record(s.name, {
          loops,
          step: stepsByOne(s.name, s.value),
          stride: stepsByConstant(s.name, s.value),
          at: { list, index },
        });
      }
      if (s.k === 'if' && (leaves(s.then) || leaves(s.else))) {
        for (const l of loops) {
          (exitTests.get(l) ?? exitTests.set(l, []).get(l)!).push(s.cond);
        }
      }
      // every other loop (ast.ts `isLoop`, so a new repeating kind is one too): its condition and
      // body run per iteration
      const repeats = isLoop(s);
      for (const e of stmtExprs(s)) {
        steps(e, repeats ? [...loops, s] : loops);
      }
      if (repeats) {
        loopsOrder.push({ loop: s, loops });
        visit(s.body, [...loops, s]);
        return;
      }
      for (const l of stmtLists(s)) {
        visit(l, loops);
      }
    });
  };
  visit(fn.body, []);

  // the locals each loop's condition reads, in the order it reads them — a step there reads its
  // local too (`while (i++ <= n)`)
  const tested = new Map<Loop, string[]>();
  for (const { loop } of loopsOrder) {
    const read: string[] = [];
    for (const e of walkExprs([{ k: 'exprstmt', value: loop.cond }])) {
      if ((e.k === 'var' || e.k === 'postincr') && !read.includes(e.name)) {
        read.push(e.name);
      }
    }
    tested.set(loop, read);
  }
  const integer = new Set(fn.locals.filter((l) => l.type.kind === 'int').map((l) => l.name));
  // which loop each counted local counts, in the order the loops are written
  const counterOf = new Map<Loop, string>();
  for (const { loop } of loopsOrder) {
    const counter = tested
      .get(loop)!
      .find((v) => integer.has(v) && !counters.has(v) && counts(writes.get(v) ?? [], loop));
    if (counter !== undefined) {
      counterOf.set(loop, counter);
      counters.set(counter, []);
    }
  }
  for (const { loop, loops } of loopsOrder) {
    const v = counterOf.get(loop);
    if (v !== undefined) {
      const depth = loops.filter((l) => counterOf.has(l)).length;
      counters.set(v, COUNTERS.slice(depth));
    }
  }
  // a local stepped inside a loop that is a cursor (any pointer) or an index the loop tests, in its
  // condition or in an `if` that leaves it
  const testsIt = (l: Loop, v: string) =>
    tested.get(l)!.includes(v) ||
    [...walkExprs((exitTests.get(l) ?? []).map((e): Stmt => ({ k: 'exprstmt', value: e })))].some(
      (e) => (e.k === 'var' || e.k === 'postincr') && e.name === v,
    );
  const walks = (v: string) =>
    (writes.get(v) ?? []).some((w) => w.stride && w.loops.some((l) => !integer.has(v) || testsIt(l, v)));
  return { counters, result: resultOf(fn, eligible, (v) => counters.has(v) || walks(v)) };
}

/** Whether `ws`, every write of one local, makes it `loop`'s counter (see above). */
function counts(ws: readonly Write[], loop: Loop): boolean {
  const inside = ws.filter((w) => w.loops.includes(loop));
  const outside = ws.filter((w) => !w.loops.includes(loop));
  if (inside.length === 0 || !inside.every((w) => w.step && w.loops[w.loops.length - 1] === loop)) {
    return false;
  }
  if (outside.length !== 1 || outside[0].step) {
    return false;
  }
  const [init] = outside;
  if (init.initOf !== undefined) {
    return init.initOf === loop;
  }
  // an assignment earlier in the list the loop sits in, no `for` init of its own beside it
  return (
    init.at !== undefined &&
    (loop.k !== 'for' || loop.init.k !== 'assign') &&
    init.at.list.indexOf(loop) > init.at.index
  );
}

/** The local every `return` of `fn` returns, bare, where the last statement is one of them, it
 *  plays no other role (`otherRole`) and the function's own declaration is not void. */
function resultOf(fn: SFn, eligible: ReadonlySet<string>, otherRole: (v: string) => boolean): string | undefined {
  const last = fn.body[fn.body.length - 1];
  if (fn.declaredVoid || last?.k !== 'return' || last.value?.k !== 'var') {
    return undefined;
  }
  const r = last.value.name;
  if (!eligible.has(r) || otherRole(r)) {
    return undefined;
  }
  const visit = (list: readonly Stmt[]): boolean =>
    list.every(
      (s) =>
        (s.k !== 'return' || (s.value?.k === 'var' && s.value.name === r)) &&
        (s.k !== 'for' || visit([s.init, ...s.inc])) &&
        stmtLists(s).every(visit),
    );
  return visit(fn.body) && assignedBeforeEveryReturn(fn.body, r) && !readBeforeItsLastWrite(fn.body, r) ? r : undefined;
}

/** Whether `r` is assigned on every path into each `return` of `body`. Read conservatively, as a
 *  forward walk that may answer "unset" for a path that sets it: an `if` sets it only where both
 *  arms do, a `while` or `for` body may run no times, a `do`-`while` body counts only where nothing
 *  in it jumps out early (`break`, `continue`, a `goto`), and a `switch` sets nothing. Each body is
 *  walked from the state its statement was entered with, for the returns inside it. */
function assignedBeforeEveryReturn(body: readonly Stmt[], r: string): boolean {
  type Reach = 'set' | 'unset' | 'gone';
  const join = (a: Reach, b: Reach): Reach =>
    a === 'gone' ? b : b === 'gone' ? a : a === 'set' && b === 'set' ? 'set' : 'unset';
  const jumpsOut = (list: readonly Stmt[]): boolean =>
    list.some(
      (s) =>
        s.k === 'break' || s.k === 'continue' || s.k === 'goto' || s.k === 'caseEndGoto' || stmtLists(s).some(jumpsOut),
    );
  let ok = true;
  const run = (list: readonly Stmt[], entered: Reach): Reach => {
    let at = entered;
    for (const s of list) {
      if (at === 'gone') {
        return at;
      }
      if (s.k === 'assign' && s.name === r) {
        at = 'set';
      } else if (s.k === 'return') {
        ok &&= at === 'set';
        at = 'gone';
      } else if (s.k === 'break' || s.k === 'continue' || s.k === 'goto' || s.k === 'caseEndGoto') {
        at = 'gone';
      } else if (s.k === 'if') {
        at = join(run(s.then, at), run(s.else, at));
      } else if (s.k === 'for') {
        at = run([s.init], at);
        run([...s.body, ...s.inc], at);
      } else if (s.k === 'dowhile') {
        const end = run(s.body, at);
        at = jumpsOut(s.body) ? at : end;
      } else {
        // a `while`, a `switch` or any other statement holding lists: each is walked for its
        // returns, and none is read as setting the local
        for (const l of stmtLists(s)) {
          run(l, at);
        }
      }
    }
    return at;
  };
  run(body, 'unset');
  return ok;
}

/** Whether `r` is read ahead of its last write, in the order the statements are written: anywhere
 *  but a `return` or the value of an assignment to `r` itself (`r = r + x`, an accumulator), and
 *  outside every loop that also writes it. Such a read is a second role: the coalescer's one
 *  carrier for a value tested or copied before the result is computed (pokeemerald's
 *  `GetImprisonedMovesCount`: `v0 = 0; if (v0 < gBattlersCount) { v3 = v0; …; v0 = v3; } return
 *  v0;`, and the `v0 = a * b; w0 = v0; …; v0 = w0 >> 8;` of `MathUtil_Mul16`). A read after the
 *  last write reads the result itself, and one inside a loop that writes it reads the value that
 *  loop is computing (sa3's `sa2__sub_8085654`, `do { v1 = … (v2 - a1) …; v2 = v2 - v1; } while
 *  (…);`). */
function readBeforeItsLastWrite(body: readonly Stmt[], r: string): boolean {
  type Loops = readonly Stmt[];
  let order = 0;
  let lastWrite = -1;
  const writtenIn = new Set<Stmt>();
  const readAt: { order: number; loops: Loops }[] = [];
  const wrote = (loops: Loops) => {
    lastWrite = order;
    for (const l of loops) {
      writtenIn.add(l);
    }
  };
  // a step of `r` (`r++`) is a write that reads only itself, as an accumulator's assignment is
  const reads = (e: Expr, loops: Loops) => {
    for (const x of walkExprs([{ k: 'exprstmt', value: e }])) {
      if (x.k === 'var' && x.name === r) {
        readAt.push({ order, loops });
      } else if (x.k === 'postincr' && x.name === r) {
        wrote(loops);
      }
    }
  };
  const visit = (list: readonly Stmt[], loops: Loops) => {
    for (const s of list) {
      order++;
      if (s.k === 'assign' && s.name === r) {
        wrote(loops);
      } else if (s.k === 'for') {
        // the init runs once, outside the loop; the condition and the step run with the body
        visit([s.init], loops);
        const inner = [...loops, s];
        reads(s.cond, inner);
        visit([...s.body, ...s.inc], inner);
      } else if (s.k === 'dowhile') {
        // written `do { … } while (c);`: the condition comes after the body
        const inner = [...loops, s];
        visit(s.body, inner);
        order++;
        reads(s.cond, inner);
      } else {
        const inner = isLoop(s) ? [...loops, s] : loops;
        if (s.k !== 'return') {
          for (const e of stmtExprs(s)) {
            reads(e, inner);
          }
        }
        for (const l of stmtLists(s)) {
          visit(l, inner);
        }
      }
    }
  };
  visit(body, []);
  return readAt.some((x) => x.order < lastWrite && !x.loops.some((l) => writtenIn.has(l)));
}

// ── dense numbers ────────────────────────────────────────────────────────────────────────────────
//
// The `vN` locals no other name took, numbered as a reader meets them: `v0`, `v1`, `v2` in the order
// the body first mentions them, with no gaps; a declared local the body never mentions takes the
// next number after the mentioned ones. Only a local named `vN` is numbered: one that carries
// another name (a counter's `i`, a frame object's `sp<N>`) was named on purpose.
//
// A RENAME, NOT A REORDER. The declarations keep their positions, because a position is no spelling:
// agbcc hands spilled locals their frame slots by declaration rank (l3/slotorder.ts). A local the body
// never mentions is kept, not dropped: at a level that compiles each statement as written it still
// takes a frame slot and moves every other slot's offset (`sub sp, #16` against `#12` on agbcc at
// -O0, and the same on IDO 7.1 at -O0 and -O1 and on gcc 2.7.2 and KMC gcc at -O0, compiled).
//
// The numbering is all or nothing: it is skipped whole where any new name is spelled in the function
// other than as one of the locals being numbered, or is a name another rename took. The variation
// names a candidate is published under (`coalesce-v4-v0`) keep the names the tree had when the
// variation ran.

const GENERIC = /^v\d+$/;

/** Every variable and callee the body mentions, in the order the printer prints them. */
function mentionOrder(fn: SFn): string[] {
  const out = new Set<string>();
  const expr = (e: Expr): void => {
    const n = mentionedName(e) ?? (e.k === 'call' ? calleeOf(e) : undefined);
    if (n !== undefined) {
      out.add(n);
    }
    exprChildren(e).forEach(expr);
  };
  const stmt = (s: Stmt): void => {
    switch (s.k) {
      case 'assign':
        out.add(s.name);
        expr(s.value);
        return;
      case 'dowhile':
        s.body.forEach(stmt);
        expr(s.cond);
        return;
      case 'for':
        stmt(s.init);
        expr(s.cond);
        s.inc.forEach(stmt);
        s.body.forEach(stmt);
        return;
      case 'switch': {
        expr(s.scrutinee);
        const arms = s.cases.map((c) => c.body);
        arms.splice(s.defaultAt ?? s.cases.length, 0, s.default ?? []);
        arms.forEach((a) => a.forEach(stmt));
        return;
      }
      default:
        stmtExprs(s).forEach(expr);
        stmtLists(s).forEach((l) => l.forEach(stmt));
    }
  };
  fn.body.forEach(stmt);
  return [...out];
}

/** The dense numbers of the `vN` locals `renames` leaves alone, or none where one would collide
 *  with a name `spelled` holds outside those locals, or one `taken` by another rename. */
function denseNumbers(
  fn: SFn,
  renames: ReadonlyMap<string, string>,
  spelled: ReadonlySet<string>,
  taken: ReadonlySet<string>,
): Map<string, string> {
  const generic = new Set(fn.locals.map((l) => l.name).filter((n) => GENERIC.test(n) && !renames.has(n)));
  const ranked = new Set([...mentionOrder(fn).filter((n) => generic.has(n)), ...generic]);
  const to = new Map([...ranked].map((n, i) => [n, `v${i}`]));
  const freed = (n: string) => generic.has(n) || renames.has(n);
  const clash = [...to.values()].some((n) => taken.has(n) || (spelled.has(n) && !freed(n)));
  return clash || [...to].every(([a, b]) => a === b) ? new Map() : to;
}

/** `fn` with every variable `renames` names spelled under its new name: its declaration and each
 *  read, write, step and address of it (ast.ts `renameVariables`). */
function renamed(fn: SFn, renames: ReadonlyMap<string, string>): SFn {
  const to = (n: string): string => renames.get(n) ?? n;
  return {
    ...fn,
    params: fn.params.map((p) => ({ ...p, name: to(p.name) })),
    locals: fn.locals.map((l) => ({ ...l, name: to(l.name) })),
    body: renameVariables(fn.body, renames),
  };
}
