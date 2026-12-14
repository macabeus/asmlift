// The candidate-compile command factory (src/compile-command.ts) — the seam a project fills
// with its own toolchain. Offline: the "compilers" here are plain sh commands.
import { CompilerRejection, verdictMessages } from '@asmlift/core/compiler-diagnostics';
import { C_TYPEDEFS } from '@asmlift/core/target';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test } from 'vitest';

import { compileFromCommand, compilersFromCommand, renderCc } from '../../src/compile-command';
import { processScratchDir } from '../../src/scratch';

test("{{cc}} is rendered as the unit's compiler name, which must be a plain word", () => {
  expect(renderCc('wibo compilers/{{cc}}/mwcceppc.exe {{inputPath}}', 'mwcc_247_107')).toBe(
    'wibo compilers/mwcc_247_107/mwcceppc.exe {{inputPath}}',
  );
  expect(() => compileFromCommand('compilers/{{cc}}/cc {{inputPath}} -o {{outputPath}}')).toThrow(
    /takes \{\{cc\}\}, and no compiler was given/,
  );
  expect(() => compileFromCommand('cc {{inputPath}} -o {{outputPath}}', { cc: 'mwcc_242_81' })).toThrow(
    /has no \{\{cc\}\} to take the compiler mwcc_242_81/,
  );
  expect(() => renderCc('{{cc}}', 'a;b')).toThrow(/not a plain word/);
});

test('a command and its flags must agree about {{flags}}', () => {
  expect(() => compileFromCommand('cc {{flags}} {{inputPath}} -o {{outputPath}}')).toThrow(
    /takes \{\{flags\}\}, and no flags were given/,
  );
  expect(() => compileFromCommand('cc {{inputPath}} -o {{outputPath}}', { cflags: ['-O2'] })).toThrow(
    /has no \{\{flags\}\} to take the flags given/,
  );
});

test('the compiler receives the flags word for word', async () => {
  const cflags = ['-pragma', 'cats off', "-DQ='x'", '-O4,p'];
  const obj = await compileFromCommand(`printf '%s\\n' {{flags}} > {{outputPath}} && test -f {{inputPath}}`, {
    cflags,
  })('s32 f(void) { return 0; }\n', 'f', 'c');
  expect(readFileSync(obj, 'utf8')).toBe(`${cflags.join('\n')}\n`);
});

test('missing {{inputPath}}/{{outputPath}} placeholders is a construction-time error', () => {
  expect(() => compileFromCommand('cc -O2 -o out.o')).toThrow(/lacks \{\{inputPath\}\} and \{\{outputPath\}\}/);
  expect(() => compileFromCommand('cc {{inputPath}}')).toThrow(/lacks \{\{outputPath\}\}/);
});

test('an unknown {{...}} placeholder is named loudly, beside every placeholder the command may write', () => {
  expect(() => compileFromCommand('cc {{inputPath}} -o {{outputPath}} -f {{function}}')).toThrow(
    'compile command has an unknown placeholder {{function}} (known: {{inputPath}}, {{outputPath}}, {{symbol}}, {{flags}}, {{cc}}): ' +
      'cc {{inputPath}} -o {{outputPath}} -f {{function}}',
  );
  // every name the list offers is one the runner accepts, once {{cc}} is rendered
  expect(() =>
    compileFromCommand('{{cc}} {{flags}} -D{{symbol}} {{inputPath}} -o {{outputPath}}', { cc: 'cc', cflags: ['-O2'] }),
  ).not.toThrow();
});

test('happy path: command runs via sh, {in} carries the typedef prelude, {out} is returned', async () => {
  const compile = compileFromCommand('cp {{inputPath}} {{outputPath}}');
  const obj = await compile('s32 f(s32 a0) { return a0; }\n', 'f', 'c');
  const written = readFileSync(obj, 'utf8');
  expect(written.startsWith(C_TYPEDEFS)).toBe(true);
  expect(written).toContain('s32 f(s32 a0)');
});

test('the pascal backend writes the raw source (no C prelude, no probe)', async () => {
  const raw = 'function f(a0: Integer): Integer;\n';
  const pascal = await compileFromCommand('cp {{inputPath}} {{outputPath}}')(raw, 'f', 'pascal');
  expect(readFileSync(pascal, 'utf8')).toBe(raw);
});

// The prelude is PROBED, never configured (no `prelude:` flag exists): a template whose injected
// headers already own u8/u16/… rejects the typedef probe, and the prelude is dropped for every
// candidate — the C89-collision behavior gcc-2.9 projects exhibit, simulated here by a template
// that fails on any input containing `typedef`.
test('a typedef-rejecting template (header-injecting project) drops the prelude automatically', async () => {
  const compile = compileFromCommand('! grep -q typedef {{inputPath}} && cp {{inputPath}} {{outputPath}}');
  const obj = await compile('u8 f(void) { return gState.timer; }\n', 'f', 'c');
  const written = readFileSync(obj, 'utf8');
  expect(written).not.toContain('typedef'); // prelude dropped — headers own the types
  expect(written).toContain('gState.timer');
});

test('a prelude-tolerant template keeps the prelude (probe verdict cached across candidates)', async () => {
  // the counter file records every template execution: 1 probe + 2 candidates = 3, not 4 —
  // the verdict is cached per compiler instance
  // pid-keyed and APPENDED to: pids are reused, so a file left by an earlier run under the same
  // pid would make this count too high and fail a clean tree. Start from empty.
  const counter = `${processScratchDir('asmlift-probe-')}/asmlift-probe-count-${process.pid}`;
  rmSync(counter, { force: true });
  const compile = compileFromCommand(`echo x >> ${counter} && cp {{inputPath}} {{outputPath}}`);
  const first = await compile('s32 f(void) { return 1; }\n', 'f', 'c');
  expect(readFileSync(first, 'utf8').startsWith(C_TYPEDEFS)).toBe(true);
  await compile('s32 g(void) { return 2; }\n', 'g', 'c');
  expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(3);
});

test('a broken template keeps the prelude and fails loudly on the real candidate', async () => {
  // both probe forms fail ⇒ the template itself is broken; the candidate compile must throw
  // the template's own error, never a silent prelude decision
  const compile = compileFromCommand('test -f {{inputPath}} && false && cp {{inputPath}} {{outputPath}}');
  await expect(compile('s32 f(void) { return 1; }\n', 'f', 'c')).rejects.toThrow(/compile command failed/);
});

test('{symbol} substitutes raw; a shell-unsafe symbol REFUSES (injection guard)', async () => {
  const compile = compileFromCommand('echo {{symbol}} > {{outputPath}} && test -f {{inputPath}}');
  const obj = await compile('int x;', 'my_func', 'c');
  expect(readFileSync(obj, 'utf8').trim()).toBe('my_func');
  // detectName-derived labels are unvalidated — a hostile one must never reach sh
  await expect(compile('int x;', 'pwn; rm -rf /', 'c')).rejects.toThrow(/shell-unsafe/);
  await expect(compile('int x;', 'a$(reboot)', 'c')).rejects.toThrow(/shell-unsafe/);
});

test('the template owns quoting: placeholders inside quotes and word-concatenations work', async () => {
  // the kleod-style template shape: {{outputPath}} embedded in a larger double-quoted word
  const compile = compileFromCommand('P="{{outputPath}}.tmp" && cp {{inputPath}} "$P" && mv "$P" {{outputPath}}');
  const obj = await compile('int x;', 'f', 'c');
  expect(readFileSync(obj, 'utf8')).toContain('int x;');
});

test('non-zero exit throws LOUD with the command and its stderr', async () => {
  const compile = compileFromCommand("echo 'version 2.4.2 required' >&2; false # {{inputPath}} {{outputPath}}");
  await expect(compile('int x;', 'f', 'c')).rejects.toThrow(/exit 1[\s\S]*version 2\.4\.2 required/);
});

test('exit 0 without producing {out} throws (a compiler that lies about success)', async () => {
  const compile = compileFromCommand('true # {{inputPath}} {{outputPath}}');
  await expect(compile('int x;', 'f', 'c')).rejects.toThrow(/produced no object/);
});

test('a FAILING middle step aborts even when the last step would succeed (sh -e)', async () => {
  // The gcc-2.9 partial-output hazard: cc1 exits nonzero on a hard error yet still writes a
  // truncated .s, and the assemble step then "succeeds" — scoring a truncated object is the one
  // forbidden outcome, so any failing step must abort the template, not just the last one.
  const compile = compileFromCommand(
    "sh -c 'echo partial > {{outputPath}}.s; echo undeclared >&2; exit 1' ; cp {{outputPath}}.s {{outputPath}}\ntrue # {{inputPath}}",
  );
  await expect(compile('int x;', 'f', 'c')).rejects.toThrow(/exit 1[\s\S]*undeclared/);
});

// ── self-declaring candidates: the generalized world probe (declarations ride the prelude) ──

test('self-declared world: the synthesized declaration block joins the typedef prelude', async () => {
  const compile = compileFromCommand('cp {{inputPath}} {{outputPath}}');
  const decls = 'extern volatile u16 gMmio;\nvoid DoThing(void);\n';
  const obj = await compile('u16 f(void) { return gMmio; }\n', 'f', 'c', decls);
  const written = readFileSync(obj, 'utf8');
  expect(written.startsWith(C_TYPEDEFS)).toBe(true);
  expect(written.indexOf(decls)).toBe(C_TYPEDEFS.length); // prelude first, then the decls
  expect(written).toContain('return gMmio;');
});

test('self-declared world: a struct the command already defines drops from the block, and only it', async () => {
  // a C++ context accepts the prelude (an identical typedef may be repeated), so the world probe
  // says self-declared; the command injects `struct R`, and any second definition of it fails, as
  // `struct/union/enum/class tag 'R' redefined` does on mwcc -lang=c++
  const compile = compileFromCommand(
    `test "$( { echo 'struct R { int a; };'; cat {{inputPath}}; } | grep -c '^struct R {')" -le 1 && cp {{inputPath}} {{outputPath}}`,
  );
  const decls = 'struct R { s32 a; };\ntypedef struct R R;\nstruct S { s32 b; };\n';
  const obj = await compile('R f(void) { R r; r.a = 1; return r; }\n', 'f', 'c', decls);
  const written = readFileSync(obj, 'utf8');
  expect(written).not.toContain('struct R { s32 a; };');
  expect(written).toContain('typedef struct R R;');
  expect(written).toContain('struct S { s32 b; };');
});

test('headers world: the declaration block drops WITH the prelude (headers own everything)', async () => {
  // the typedef-rejecting template simulates a header-injecting project (C89 duplicate-typedef
  // collision); the synthesized decls would equally collide (duplicate struct/extern), so both go
  const compile = compileFromCommand('! grep -q typedef {{inputPath}} && cp {{inputPath}} {{outputPath}}');
  const obj = await compile('u16 f(void) { return gMmio; }\n', 'f', 'c', 'extern volatile u16 gMmio;\n');
  const written = readFileSync(obj, 'utf8');
  expect(written).not.toContain('typedef');
  expect(written).not.toContain('extern volatile u16 gMmio;');
  expect(written).toContain('return gMmio;');
});

test('the probed WORLD is reported, so the caller can say what a score rested on', async () => {
  // A ranked run publishes declarations it SYNTHESIZED (a name-only global whose width came out
  // of the target asm) — but only in the self-declared world; in the headers world the block is
  // dropped and the project's own declarations did the work. Only the probe knows which, and
  // main.ts's `[declared]` line asks it. Undefined before the first compile: the probe has not
  // run, and guessing a world would be the same claim the probe exists to stop.
  const self = compilersFromCommand('cp {{inputPath}} {{outputPath}}');
  expect(self.selfDeclared()).toBeUndefined();
  await self.worker()('int f(void) { return 0; }\n', 'f', 'c');
  expect(self.selfDeclared()).toBe(true);

  const headers = compilersFromCommand('! grep -q typedef {{inputPath}} && cp {{inputPath}} {{outputPath}}');
  await headers.worker()('int f(void) { return 0; }\n', 'f', 'c');
  expect(headers.selfDeclared()).toBe(false);
});

test('the probe itself carries a representative decl block (struct/volatile/const/prototype vocabulary)', async () => {
  // capture every input the template sees: the probe must exercise the same declaration
  // vocabulary synthesis emits, so a world that accepts the probe accepts any real block —
  // and it IS synthesis output (renderDeclarations over a fixed synthetic ref set), so the
  // vocabulary below is pinned as rendered: signed narrow member, interior/tail pads,
  // volatile member, pointer member, volatile scalar, const array, void prototype
  const log = `${processScratchDir('asmlift-probe-')}/asmlift-probe-decls-${process.pid}`;
  const compile = compileFromCommand(`cat {{inputPath}} >> ${log} && cp {{inputPath}} {{outputPath}}`);
  await compile('s32 f(void) { return 1; }\n', 'f', 'c');
  const seen = readFileSync(log, 'utf8');
  expect(seen).toContain(
    'struct AsmliftProbeShape { s8 lvl; u8 asmlift_pad_0[1]; volatile u16 gain; void *next; u8 asmlift_pad_1[4]; };',
  );
  expect(seen).toContain('extern volatile struct AsmliftProbeShape gAsmliftProbeShape;');
  expect(seen).toContain('extern volatile u16 gAsmliftProbeMmio;');
  expect(seen).toContain('extern const u16 gAsmliftProbeTable[];');
  expect(seen).toContain('void AsmliftProbeFn(void);');
});

test('no declarations argument ⇒ exactly the historical prelude behavior', async () => {
  const compile = compileFromCommand('cp {{inputPath}} {{outputPath}}');
  const obj = await compile('s32 f(void) { return 1; }\n', 'f', 'c');
  const written = readFileSync(obj, 'utf8');
  expect(written).toBe(C_TYPEDEFS + 's32 f(void) { return 1; }\n');
});

// ── the pooled flavour: `worker()` mints an independent async compiler per pool worker ──

test('the world is probed ONCE across every worker, not once per worker', async () => {
  // N workers starting together each see an unset probe verdict; without a shared in-flight
  // promise they all probe, and a slow template pays for it N times
  const counter = `${processScratchDir('asmlift-probe-')}/asmlift-worker-probe-${process.pid}`;
  rmSync(counter, { force: true }); // appended to, and pids are reused — see the single-compiler case above
  const { worker } = compilersFromCommand(`echo x >> ${counter} && cp {{inputPath}} {{outputPath}}`);
  const workers = [worker(), worker(), worker(), worker()];
  await Promise.all(workers.map((w, i) => w(`s32 f${i}(void) { return ${i}; }\n`, `f${i}`, 'c')));
  // 1 probe + 4 candidates, not 4 probes + 4 candidates
  expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(5);
});

test('each worker gets its OWN scratch slot, so concurrent compiles cannot clobber each other', async () => {
  const { worker } = compilersFromCommand('cp {{inputPath}} {{outputPath}}');
  const a = worker(),
    b = worker();
  const [oa, ob] = await Promise.all([
    a('s32 f(void) { return 1; }\n', 'f', 'c'),
    b('s32 g(void) { return 2; }\n', 'g', 'c'),
  ]);
  expect(dirname(oa)).not.toBe(dirname(ob));
  expect(readFileSync(oa, 'utf8')).toContain('return 1;');
  expect(readFileSync(ob, 'utf8')).toContain('return 2;');
});

test('a candidate never inherits a sibling, and never inherits a PATH either', async () => {
  const { worker } = compilersFromCommand('test ! -e {{outputPath}} && cp {{inputPath}} {{outputPath}}');
  const w = worker();
  const first = await w('s32 f(void) { return 1; }\n', 'f', 'c');
  const second = await w('s32 g(void) { return 2; }\n', 'g', 'c');
  // The `test ! -e` only passes against an EMPTY scratch, which is what keeps "exited 0 but
  // produced no object" reachable: a surviving sibling would let a compiler that wrote nothing
  // look like one that succeeded.
  expect(readFileSync(second, 'utf8')).toContain('return 2;');
  // Emptiness is the contract; the PATH must change to get it. Recycling one name is what a
  // `docker run` template cannot survive — it bind-mounts the directory and the host's sharing
  // layer keeps resolving the mount to the inode it first saw, so a recreated directory is a
  // stale one and the output write fails with `Invalid argument` (2 of 3 under macOS's `$TMPDIR`,
  // 0 of 3 under `/tmp`, so a different base directory only moves it).
  expect(dirname(second)).not.toBe(dirname(first));
  // Still bounded to one live directory per worker, as recycling was.
  expect(existsSync(dirname(first))).toBe(false);
  expect(existsSync(dirname(second))).toBe(true);
});

// The branch the emptying used to protect, pinned DIRECTLY rather than as a side effect of a
// reused directory. With a fresh scratch per candidate the old spelling (`test ! -e` against a
// recycled path) can no longer fail for any reason, so it stopped being a pin — and this is the
// only assertion in the repo on "exited 0 but produced no object", the verdict that stands
// between a compiler which wrote nothing and a silent pass.
test('a command that exits 0 without writing its object fails LOUD, not silently', async () => {
  const compile = compileFromCommand('true {{inputPath}} {{outputPath}}');
  await expect(compile('s32 f(void) { return 1; }\n', 'f', 'c')).rejects.toThrow(
    /compile command exited 0 but produced no object/,
  );
});

// The stillborn rule (core stillborn.ts) keys a rejection by its DIAGNOSTIC, and a `decomp.yaml`
// template is text this process wrote, not the compiler: what it says is not the verdict.
test("a rejection's diagnostic is the compiler's output alone, never the command that ran it", async () => {
  const compile = compileFromCommand('echo "{{inputPath}}:1: error: boom" >&2; false; cp {{inputPath}} {{outputPath}}');
  const thrown = await compile('int x;', 'f', 'c').catch((e: unknown) => e);
  expect(thrown).toBeInstanceOf(CompilerRejection);
  const e = thrown as CompilerRejection;
  expect(e.message).toMatch(/exit 1[\s\S]*error: boom/);
  expect(e.diagnostic).toBe('<compile-dir>/cand.c:1: error: boom');
  // a compiler that said nothing is read as nothing, whatever the template's own text spells
  const silent = compileFromCommand('false # x.c:1: error: not the compiler ; {{inputPath}} {{outputPath}}');
  try {
    await silent('int x;', 'f', 'c');
    throw new Error('compiled?');
  } catch (e2) {
    expect(e2).toBeInstanceOf(CompilerRejection);
    expect((e2 as CompilerRejection).diagnostic).toBe('');
    expect(verdictMessages((e2 as CompilerRejection).diagnostic)).toBeNull();
    expect(verdictMessages((e2 as CompilerRejection).message)).not.toBeNull();
  }
});
