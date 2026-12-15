// CLI surface tests — offline (no toolchain: decompile-only via runCli, no compile/score).
// The corpus fixtures live in @asmlift/core's test dir; read cross-package by path.
import { TOOLCHAIN_TARGETS } from '@asmlift/core/target';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

import { detectName, runCli, scoreOf } from '../../src/main';
import { processScratchDir } from '../../src/scratch';

const corpus = (f: string) => readFileSync(join(import.meta.dirname, '../../../core/test/corpus', f), 'utf8');
const run = (file: string, ...flags: string[]) => runCli([file, ...flags], corpus);

/** The one stderr line of a plain decompile with no flags and no decomp.yaml. */
const assumed = (id: 'agbcc' | 'ido7.1') =>
  `asmlift: [flags] none given: decompiling at ${id}'s canonical flags ${TOOLCHAIN_TARGETS[id].canonicalFlags.join(' ')}; ` +
  'pass --cflags if your build differs\n';

test('decompiles an objdump corpus file end-to-end (name auto-detected)', async () => {
  const r = await run('ido-add1.asm', '--target', 'ido7.1');
  expect(r.code).toBe(0);
  expect(r.stderr).toBe(assumed('ido7.1'));
  expect(r.stdout).toBe('s32 add1(s32 a0) {\n    return a0 + 1;\n}\n');
});

test('decompiles agbcc .s text (name from .globl)', async () => {
  const r = await run('agbcc-clamp0.s', '--target', 'agbcc');
  expect(r.code).toBe(0);
  expect(r.stdout).toBe('s32 clamp0(s32 a0) {\n    if (a0 < 0) a0 = 0;\n    return a0;\n}\n');
});

test('name detection covers objdump headers, Splat glabel, .globl, and bare labels', async () => {
  expect(detectName('00000000 <add1>:\n   0:\tjr\tra\n')).toBe('add1');
  expect(detectName(corpus('agbcc-clamp0.s'))).toBe('clamp0');
  expect(detectName('foo:\n\tnop\n')).toBe('foo');
  expect(detectName('\t.text\n')).toBeUndefined();
  // Splat `.s`: the `glabel` marker names the function (no --name needed for single-function files)
  expect(detectName('glabel func_80022198_22D98\n    /* 100 80000100 03E00008 */  jr $ra\n')).toBe(
    'func_80022198_22D98',
  );
});

test('usage errors: unknown target, missing input, missing flag value', async () => {
  expect((await run('ido-add1.asm', '--target', 'nope')).code).toBe(64);
  expect((await runCli([], corpus)).code).toBe(64);
  expect((await run('ido-add1.asm', '--target')).code).toBe(64);
});

test('--help and --version answer on stdout with exit 0, whatever else the line holds', async () => {
  for (const argv of [['--help'], ['-h'], ['f.s', '--nmae', 'x', '--help']]) {
    const r = await runCli(argv, corpus);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toMatch(/^usage: asmlift /);
  }
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'));
  expect(await runCli(['--version'], corpus)).toEqual({ code: 0, stdout: `asmlift ${version}\n`, stderr: '' });
});

test('an unknown flag is a usage error, never silently ignored', async () => {
  const r = await run('ido-add1.asm', '--target', 'ido7.1', '--nmae', 'foo');
  expect(r.code).toBe(64);
  expect(r.stderr).toContain('unknown flag --nmae');
  expect((await run('ido-add1.asm', '--target', 'ido7.1', '--backned', 'pascal')).code).toBe(64);
});

test('--flag=value form works; --strict=x rejected', async () => {
  const r = await run('ido-add1.asm', '--target=ido7.1');
  expect(r.code).toBe(0);
  expect(r.stdout).toContain('add1');
  expect((await run('ido-add1.asm', '--target=ido7.1', '--strict=yes')).code).toBe(64);
});

test('an unreadable input is exit 66 with a clean message, not a stack trace', async () => {
  const r = await runCli(['/nonexistent/nope.s', '--target', 'ido7.1'], () => {
    throw new Error('ENOENT: no such file');
  });
  expect(r.code).toBe(66);
  expect(r.stderr).toContain('cannot read /nonexistent/nope.s');
  expect(r.stdout).toBe('');
});

test('--name must be a valid identifier (empty and hostile names are usage errors)', async () => {
  expect((await run('ido-add1.asm', '--target', 'ido7.1', '--name', '')).code).toBe(64);
  expect((await run('ido-add1.asm', '--target', 'ido7.1', '--name', 'a; rm -rf /')).code).toBe(64);
});

test('gaps exit 1 with markers; strict declines are tagged, not internal', async () => {
  const swi = '\t.code\t16\n\t.globl\tf\n\t.thumb_func\nf:\n\tswi\t5\n\tbx\tlr\n';
  const gap = await runCli(['x.s', '--target', 'agbcc'], () => swi);
  expect(gap.code).toBe(1);
  expect(gap.stdout).toContain('ASMLIFT_ERROR');
  const strict = await runCli(['x.s', '--target', 'agbcc', '--strict'], () => swi);
  expect(strict.code).toBe(1);
  expect(strict.stderr).toContain('[declined]');
  expect(strict.stderr).not.toContain('[internal error]');
});

// --proto validation, at the CLI surface: which exit code each malformed table earns, and that an
// unreadable file stays distinguishable from an unusable one. Why the refusals exist at all is
// validatePrototypes' own contract (core/proto.ts) and is pinned there.
const protoFile = (table: unknown) => {
  const dir = processScratchDir('asmlift-proto-');
  const p = join(dir, 'p.json');
  writeFileSync(p, typeof table === 'string' ? table : JSON.stringify(table));
  return p;
};

test('--proto: a well-formed table is accepted in both param spellings', async () => {
  for (const params of [1, ['u8']]) {
    const r = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', protoFile({ callee: { params } }));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe(assumed('agbcc'));
  }
});

test('--proto: a mistyped params is REFUSED, not silently ignored', async () => {
  const r = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', protoFile({ callee: { params: '1' } }));
  expect(r.code).toBe(64);
  expect(r.stderr).toContain('callee: "params" must be a non-negative integer');
  expect(r.stdout).toBe('');
});

test('--proto: a misspelled key is REFUSED — it would otherwise do nothing at all', async () => {
  const r = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', protoFile({ callee: { paramz: 1 } }));
  expect(r.code).toBe(64);
  expect(r.stderr).toContain('unknown key "paramz"');
});

test('--proto: every bad entry is named, and the file path is in the message', async () => {
  const p = protoFile({ a: { params: -1 }, b: { returnsVoid: 'yes' } });
  const r = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', p);
  expect(r.stderr).toContain(p);
  expect(r.stderr).toContain('a: "params"');
  expect(r.stderr).toContain('b: "returnsVoid"');
});

test('--proto: unreadable file and non-object JSON stay distinguishable (66 vs 64)', async () => {
  const missing = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', join(tmpdir(), 'nope-asmlift.json'));
  expect(missing.code).toBe(66);
  const scalar = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', protoFile('42'));
  expect(scalar.code).toBe(64);
  expect(scalar.stderr).toContain('must be an object mapping a symbol name to its prototype');
});

test('--context: a header declaration decides a call as the same --proto entry does', async () => {
  // `callee`'s argument is the incoming a0, which the call's own block never set: the register scan
  // cannot tell it from no argument, and a declaration keeps it
  const asm =
    '\t.text\n\t.align\t2\n\t.globl\tf\n\t.type\t f,function\n\t.thumb_func\nf:\n\tpush\t{lr}\n\tmov\tr1, #3\n\tbl\tcallee\n\tpop\t{r1}\n\tbx\tr1\n';
  const f = (...flags: string[]) => runCli(['f.s', '--target', 'agbcc', ...flags], () => asm);
  const ctx = join(processScratchDir('asmlift-ctx-'), 'ctx.h');
  writeFileSync(ctx, '# 1 "ctx.h"\nint callee(int v);\n');
  const viaContext = await f('--context', ctx);
  expect(viaContext.code).toBe(0);
  expect(viaContext.stdout).toContain('return callee(a0);');
  expect(viaContext.stdout).toBe(
    (await f('--proto', JSON.stringify({ callee: { params: ['int'], returns: 'int' } }))).stdout,
  );
  // …and with neither, r1 holds a constant only the call reads, past the a0 nothing set: the guess
  // passes both (frontend/call-plan.ts `decideGap`) rather than drop the argument
  expect((await f()).stdout).toContain('return callee(a0, 3);');
  // --proto wins over the header per symbol
  expect((await f('--context', ctx, '--proto', JSON.stringify({ callee: { params: 0 } }))).stdout).toContain(
    'return callee();',
  );
  expect((await f('--context', join(tmpdir(), 'nope-asmlift.h'))).code).toBe(66);
});

// The header's OWN entry for the function bounds its argument registers softly: a register the
// lift never reads past it is no parameter, and one it reads stays a parameter, said on stderr.
test("--context: the function's own entry keeps a register the body reads past it, and says so", async () => {
  // `f` hands r0 to `callee` and reads r2: (int) leaves r1..r3 to no caller, and the body reads r2
  const asm =
    '\t.text\n\t.align\t2\n\t.globl\tf\n\t.type\t f,function\n\t.thumb_func\nf:\n\tpush\t{lr}\n\tadd\tr0, r0, r2\n' +
    '\tbl\tcallee\n\tpop\t{r1}\n\tbx\tr1\n';
  const f = (...flags: string[]) => runCli(['f.s', '--target', 'agbcc', ...flags], () => asm);
  const dir = processScratchDir('asmlift-ctx-');
  const ctx = (own: string) => {
    const path = join(dir, `${own.length}.h`);
    writeFileSync(path, `# 1 "ctx.h"\nint callee(int v);\n${own}\n`);
    return path;
  };
  const read = await f('--context', ctx('int f(int);'));
  expect(read.code).toBe(0);
  expect(read.stdout).toMatch(/^int f\(s32 a0, s32 a1, s32 a2\) \{/m);
  expect(read.stderr).toContain(
    'asmlift: [own-arity] f: its context declaration `int f(int)` fills 1 argument word, and the body reads r2 past ' +
      'it — kept as a parameter, which the header contradicts',
  );
  // a three-parameter header covers r2, and the bound drops nothing the body reads; its `int`s now
  // pair with the lifted words, and print as declared
  const covered = await f('--context', ctx('int f(int, int, int);'));
  expect(covered.stdout).toBe(read.stdout.replace('f(s32 a0, s32 a1, s32 a2)', 'f(int a0, int a1, int a2)'));
  expect(covered.stderr).not.toContain('[own-arity]');
  // stated, the same entry is the caller's word, and r2 is an uninitialised local
  const stated = await f(
    '--context',
    ctx('int f(int);'),
    '--proto',
    JSON.stringify({ f: { params: ['int'], returns: 'int' } }),
  );
  expect(stated.stdout).toContain('uninit_r2');
  expect(stated.stderr).not.toContain('[own-arity]');
  // marked `fromContext`, a --proto own entry is the header's, which is how a benchmark row's
  // replay hands the CLI the entry its lift read
  const marked = await f(
    '--context',
    ctx(''),
    '--proto',
    JSON.stringify({ f: { params: ['int'], returns: 'int', fromContext: true } }),
  );
  expect(marked.stdout).toBe(read.stdout);
  expect(marked.stderr).toContain('asmlift: [own-arity] f: its context declaration `int f(int)`');
});

// docs/ranked-repro.md's project-checkout command passes the table INLINE, and so does the
// `[proto]` note's own printed remedy — but the flag used to resolve every value as a path, so
// following either exited 66 on a missing file literally named `{"thunk_HeapFree":{"params":1}}`.
// Three separate scratch proto.json files got invented around that, carrying two different tables
// for one command.
test('--proto: an inline table is read as JSON, and means exactly what the file means', async () => {
  const table = { callee: { params: 1 } };
  const inline = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', JSON.stringify(table));
  expect(inline.code).toBe(0);
  expect(inline.stderr).toBe(assumed('agbcc'));
  const viaFile = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', protoFile(table));
  expect(inline.stdout).toBe(viaFile.stdout);
  // leading whitespace is still inline, not a path
  expect((await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', ' {"callee":{"params":1}}')).code).toBe(0);
});

test('--proto: a malformed inline table says JSON, a missing path says file — both 66', async () => {
  const bad = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', '{"callee":');
  expect(bad.code).toBe(66);
  expect(bad.stderr).toContain('cannot parse --proto JSON');
  const missing = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', join(tmpdir(), 'nope-asmlift.json'));
  expect(missing.code).toBe(66);
  expect(missing.stderr).toContain('cannot read --proto file');
  // an inline table that parses but is unusable is still the entry-level refusal, not 66
  expect((await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', '{"callee":{"params":"1"}}')).code).toBe(64);
});

test('--jobs/--progress belong to the ranked path and are refused elsewhere, not ignored', async () => {
  for (const flag of [['--jobs', '4'], ['--progress']]) {
    const r = await run('agbcc-clamp0.s', '--target', 'agbcc', ...flag);
    expect(r.code).toBe(64);
    expect(r.stderr).toBe('asmlift: --jobs/--progress apply to --score-against runs only\n');
  }
});

test('--jobs must be a positive integer', async () => {
  for (const bad of ['0', '-2', '2.5', 'six', '']) {
    const r = await run('agbcc-clamp0.s', '--target', 'agbcc', '--score-against', '/nonexistent.o', '--jobs', bad);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain('--jobs must be a positive integer');
  }
});

// docs/ranked-repro.md documents TWO vehicles, and this pins the first one: the project-checkout
// command, for a target that is not a benchmark row. Nothing else re-runs that page, so a claim
// about the flag can sit there being false for as long as nobody types it.
// The command BLOCK is checked, not the prose around it: the block is what gets copied. A page
// that quotes the inline form only to call it broken passes a prose-wide check.
// Requiring THIS block's `--proto` to be inline is deliberate, not incidental — the checkout
// command is hand-composed per run, and a path in it means a scratch file, so scratch files
// carrying different tables for "the run I did" is the drift that page opens by describing. The
// OTHER vehicle spells `--proto` as a path on purpose: `bench repro` generates it into a
// `proto.json` and nobody hand-edits it. That vehicle is pinned as BEHAVIOUR, in
// `apps/benchmark/test/repro.test.ts`, rather than by a regex over rendered Markdown — which is
// what this test can only be, and the reason it must never be the whole guard on the page.
test("docs/ranked-repro.md's project-checkout command spells --proto a way the CLI accepts", async () => {
  const doc = readFileSync(join(import.meta.dirname, '../../../../docs/ranked-repro.md'), 'utf8');
  const block = doc.match(/```sh\n([\s\S]*?)```/)?.[1];
  const spelled = block?.match(/--proto\s+(\S+)/)?.[1];
  expect(spelled, 'the canonical command block still passes --proto').toBeTruthy();
  // the block writes the callee and the arity as placeholders; make them concrete, spelling intact
  const concrete = spelled!.replace(/^'|'$/g, '').replace('<callee>', 'callee').replace(/\bN\b/, '1');
  const r = await run('agbcc-clamp0.s', '--target', 'agbcc', '--proto', concrete);
  expect(r.code, `docs/ranked-repro.md's command spells --proto ${spelled}`).toBe(0);
});

test('a bare array subscript is published WITH the declaration it assumes', async () => {
  // Every other spelling asmlift emits for a named global — `((T *)&gSym)[i]` — reproduces the
  // target's bytes under ANY declaration of that name, so the source alone is the whole answer.
  // The bare `gSym[i]` is not: it means what the declaration of `gSym` says it means, and this
  // path (no `--score-against`) prints no declarations at all. Compiled through the benchmark's
  // own agbcc command, `(u16)gS[i]` over `extern const s16 gS[]` and `gS[i]` over
  // `extern const u16 gS[]` are the SAME object — so the element signedness below is asmlift's
  // pick, and a user pasting the subscript into a project whose header disagrees would otherwise
  // be told nothing.
  const asm =
    '\t.code\t16\n.text\n\t.align\t2, 0\n\t.globl\tharr\n\t.thumb_func\nharr:\n' +
    '\tldr\tr1, .L3\n\tlsl\tr0, r0, #0x1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n\tbx\tlr\n' +
    '.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgTbl\n';
  const r = await runCli(['harr.s', '--target', 'agbcc'], () => asm);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain('return gTbl[a0];');
  expect(r.stderr).toContain('[assumed] 1 array shape(s) derived from this assembly');
  expect(r.stderr).toContain('extern u16 gTbl[];');
});

test('a float handed to an undeclared callee is published WITH the declaration it was fitted', async () => {
  // `void g1(float); void fcallv(float a, float b){ g1(a * b); }` at agbcc -O2: no `__extendsfdf2`
  // before `bl g1`, so the product crosses as a float, which an implicit declaration of `g1` would
  // promote to a double. This path prints no declarations, so it names the one the source needs.
  const asm =
    '\t.code\t16\n.text\n\t.align\t2, 0\n\t.globl\tfcallv\n\t.thumb_func\nfcallv:\n' +
    '\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\tg1\n\tpop\t{r0}\n\tbx\tr0\n';
  const r = await runCli(['fcallv.s', '--target', 'agbcc'], () => asm);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain('g1(a0 * a1);');
  expect(r.stderr).toContain('[fitted] 1 callee declaration(s) a float crossing the call needs');
  expect(r.stderr).toContain('asmlift:   int g1(float);');
  // …and a source that fitted nothing says nothing
  expect((await run('agbcc-clamp0.s', '--target', 'agbcc')).stderr).not.toContain('[fitted]');
});

test('a source that assumes no derived shape prints no `[assumed]` line', async () => {
  // The absence is the assertion: a line that is always there says nothing.
  const r = await run('agbcc-clamp0.s', '--target', 'agbcc');
  expect(r.stderr).not.toContain('[assumed]');
});

test('a DERIVED shape the source never spells prints no `[assumed]` line either', async () => {
  // The line's own sentence — "the source spells them BARE, so it is about these declarations" —
  // is a claim about the SOURCE, not about the derivation, and the two part company. Here the
  // element derives (4 bytes, read off the outer `lsl #0x2`) and `recognizeStructArrays` then
  // rewrites the access into a 28-byte element with a field offset, which has no bare spelling.
  // `kleod:SetupBG3WindowOverlay` is this shape on the real corpus.
  const asm =
    '\t.code\t16\n.text\n\t.align\t2, 0\n\t.globl\tf\n\t.thumb_func\nf:\n' +
    '\tldr\tr2, .L3\n\tlsl\tr1, r0, #0x3\n\tsub\tr1, r1, r0\n\tlsl\tr1, r1, #0x2\n' +
    '\tadd\tr1, r1, r2\n\tldr\tr0, [r1]\n\tbx\tlr\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgBgInfo\n';
  const r = await runCli(['f.s', '--target', 'agbcc'], () => asm);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain('((struct Elem0 *)&gBgInfo)[a0].field_0');
  expect(r.stderr).not.toContain('[assumed]');
});

// THE `[score]`/`[ranked]` LINES CARRY THEIR DENOMINATOR.
//
// `rows` is objdiff's total row count for THIS candidate's alignment, so it is a property of the
// candidate, not of the target: a different spelling aligns differently and is scored against a
// different scale. `docs/ranked-repro.md` makes two runs' `[score]` lines the project's standard
// before/after comparison and `/match-function` makes the `[ranked]` line the number every claim
// is measured against — printed as a bare numerator, both read as a subtraction on a fixed scale
// that in fact moved (290/404 → 171/387 on one row of two committed artifacts).
test('a score is rendered over the row count it was measured against', () => {
  expect(scoreOf({ score: 290, rows: 404, match: false })).toBe('290/404');
  expect(scoreOf({ score: 171, rows: 387, match: false })).toBe('171/387');
});

test('a match still says so, and still shows the scale it matched on', () => {
  expect(scoreOf({ score: 0, rows: 387, match: true })).toBe('0/387 (match)');
});

// ONE RENDERER FOR ALL FOUR LINES: `scoreOf` also spells the `[withheld]` and `[progress]` scores.
// A withheld candidate's `rows` is optional at the type level (core `WithheldCandidate`) because
// the scorer that produced it need not supply one, and `match` is absent there entirely.
test('an absent row count prints the numerator alone, never against an invented scale', () => {
  expect(scoreOf({ score: 35 })).toBe('35');
  expect(scoreOf({ score: 35, rows: 47 })).toBe('35/47');
});

test('nothing is claimed about matching when the caller does not know', () => {
  expect(scoreOf({ score: 0, rows: 47 })).toBe('0/47');
  expect(scoreOf({ score: 0, rows: 47, match: false })).toBe('0/47');
});
