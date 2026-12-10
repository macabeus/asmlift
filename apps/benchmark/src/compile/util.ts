// Shared helpers for the per-toolchain compile modules.
import { processScratchDir } from '@asmlift/cli/scratch';
import { CompilerRejection, errorsFirst } from '@asmlift/core/compiler-diagnostics';
import { PRELUDE_TYPEDEFS } from '@asmlift/core/proto';
import { spawnFailure } from '@asmlift/toolchains';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Throws the named setup error when the binary itself couldn't spawn (ENOENT/timeout) —
 *  otherwise `status: null` reaches callers as e.g. "agbcc failed: null". Compile failures
 *  (nonzero status, real stderr) still return for the caller to diagnose. */
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    timeout: 120_000,
  });
  if (r.error) {
    throw new Error(spawnFailure(cmd, r.error));
  }
  return r;
}

/** The flags the three cpp-preprocessing rungs (`ido`, `kmc`, `gcc272`) pass to `CPP` for a
 *  CANDIDATE translation unit, and the same flags `run/preflight.ts` probes `cpp` with at run
 *  start. One constant rather than four copies: the preflight's claim to be "the failure itself"
 *  holds only while its argv is the rung's argv, and a copy that drifts degrades the probe into
 *  "some cpp somewhere honours -o" without anything going red. (`preprocess()` for a real project
 *  adds the project's own -I/-D and deliberately drops -nostdinc, so it is NOT this list.) */
export const CPP_PREPROCESS_FLAGS = ['-P', '-nostdinc'] as const;

/** Select the diagnostic lines of a compiler's output. `file:line:` prefixes count — pre-3.0 gcc
 *  writes errors without the word "error" (`` c.i:12: `x' undeclared ``), and keyword matching
 *  alone would surface only the `In function` banner. The word "failed" deliberately does NOT
 *  count: it selects harness wrapper banners (`agbcc failed:`), not compiler output. An mwcc
 *  caret line (`#   Error:    ^`) carries no message itself — the explanation is the NEXT line,
 *  so that line is kept too. The caret line is matched wherever it sits IN the line, because the
 *  first line of a captured message also carries the harness's own wrapper (`mwcceppc failed: `):
 *  anchoring at the start dropped the explanation exactly when the diagnostic block opened on a
 *  caret, and the row then published a bare `^` as its cause. Returns [] when nothing looks like
 *  a diagnostic. */
export function pickDiagnostics(lines: string[]): string[] {
  const picked = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!(/:\d+:/.test(l) || /\berror\b/i.test(l))) {
      continue;
    }
    picked.add(l);
    if (/#\s*Error:[\s^~]*$/i.test(l) && lines[i + 1]) {
      picked.add(lines[i + 1]);
    }
  }
  return [...picked];
}

/** An ABSOLUTE path in a diagnostic, collapsed to its basename. Every file a compile module names
 *  is an mkdtemp scratch file, so the directory is a machine- AND run-local accident: two runs of
 *  the identical failure print different text, which lands verbatim in the artifact and churns the
 *  committed artifact on every regeneration (and across machines). The basename is the part that
 *  carries information — `c.c:1076:` says which candidate file and line. Stops at `:` so the
 *  line/column suffix survives, and the leading `/` must open a TOKEN so that prose like
 *  `struct/union/class` is not mistaken for one. A relative path has no leading `/` and is
 *  untouched. */
const ABSOLUTE_PATH = /(^|[\s("'`<])\/(?:[^\s:]+\/)+([^\s:/]+)/g;

/** The diagnostic lines of a compiler's output as one string (errors first, capped at 5×240
 *  chars, newline-joined), falling back to the first non-empty lines. Embedded in the compile modules'
 *  thrown Error messages, which the evaluator turns into row error markers. */
export function compilerDiagnostics(s: string): string {
  const lines = (s ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const diags = errorsFirst(pickDiagnostics(lines));
  return (diags.length > 0 ? diags : lines)
    .slice(0, 5)
    .map((l) => l.replace(ABSOLUTE_PATH, '$1$2').slice(0, 240))
    .join('\n');
}

/** The files that word a compile's rejection message: this one and core's `errorsFirst`. A candidate
 *  store serves the message it kept, so its namespace hashes both. */
export const DIAGNOSTIC_SOURCES = [
  fileURLToPath(import.meta.url),
  join(dirname(fileURLToPath(import.meta.url)), '../../../../packages/core/src/compiler-diagnostics.ts'),
];

/** The module that decides which compiled answers a candidate store may keep. A store that decides
 *  after compiling hashes it, so an answer a looser version kept is never served under a stricter one. */
export const READS_SOURCE = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/cli/src/candcache-reads.ts',
);

/** A toolchain seam's throw, restated with the bounded diagnostic the evaluator publishes and
 *  still the KIND it was: a `CompilerRejection` stays one, its whole diagnostic with it, so the
 *  ranking driver's stillborn rule can read the verdict; anything else stays the transient it was. */
export function restated(tool: string, e: unknown): Error {
  const message = `${tool} failed: ${compilerDiagnostics(e instanceof Error ? e.message : String(e))}`;
  return e instanceof CompilerRejection ? new CompilerRejection(message, e.diagnostic) : new Error(message);
}

/** A content-keyed scratch dir for a reference build: same flags and TU ⇒ same path, every run. The
 *  scratch path leaks into the object (preprocessor linemarkers / file symbols), so a random mkdtemp
 *  path would make the object bytes differ run-to-run and churn the m2c cache key (object sha,
 *  cache.ts). Under /tmp so the docker pool can reach it; distinct TUs and distinct flag sets never
 *  collide (sha-keyed), and cases that share both rebuild byte-identical content, so a cross-shard
 *  rebuild race is benign. */
export function contentDir(tag: string, cflags: readonly string[], tu: string): string {
  const key = createHash('sha256')
    .update(JSON.stringify([cflags, tu]))
    .digest('hex')
    .slice(0, 16);
  const d = join('/tmp', `bench-real-${tag}-${key}`);
  mkdirSync(d, { recursive: true });
  return d;
}

/** A scratch directory REUSED across calls: made once, EMPTIED before each use, and removed when the
 *  process exits (cli scratch.ts `processScratchDir`). A per-compile directory costs a mkdir and a
 *  removal per candidate; this costs one of each per process.
 *  Emptied rather than reused in place, so a step that exits 0 without writing its output still
 *  fails LOUD on the missing file instead of silently reading the previous candidate's.
 *
 *  NOT for a directory the DOCKERIZED toolchains compile in. Those reach their scratch through a
 *  bind mount of the host `/tmp`, and reusing one path there fails ~30% of compiles with
 *  `c.o: No such file or directory` — measured, 4 concurrent workers × 40 compiles: 50/160
 *  failures reusing the path, 0/160 with a fresh mkdtemp each time (emptying the CONTENTS and
 *  keeping the inode fails identically, so it is the shared mount's view of the path, not the
 *  inode). gcc272.ts, kmc.ts and mwcc.ts therefore keep a directory per candidate, which its reader
 *  releases (cli scratch.ts `scratchDir`). */
export function scratchSlot(prefix: string): () => string {
  let dir: string | undefined;
  return () => {
    if (dir === undefined) {
      dir = processScratchDir(prefix);
      return dir;
    }
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    return dir;
  };
}

export const shq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** What a VENDORED context declares of asmlift's typedef family (`PRELUDE_TYPEDEFS`), one entry
 *  per name, in the prelude's order: whether it declares the name at all (`owned`), and the
 *  spelling of its first declaration made only of C keywords (`keywords`, null where it has none).
 *
 *  Both preludes built from it (`ctxTypedefPrelude`, `bareTypedefs`) read this one parse, so they
 *  cannot disagree about what the context declares. */
function contextTypedefs(ctxI: string): { name: string; base: string; owned: boolean; keywords: string | null }[] {
  const keyword = '(?:signed|unsigned|char|short|int|long)';
  return [...PRELUDE_TYPEDEFS].map(([name, base]) => {
    const own = new RegExp(`typedef\\s+(${keyword}(?:\\s+${keyword})*)\\s+${name}\\s*;`).exec(ctxI);
    return {
      name,
      base,
      owned: new RegExp(`typedef\\s+[^;]*\\b${name}\\s*;`).test(ctxI),
      keywords: own === null ? null : own[1].replace(/\s+/g, ' '),
    };
  });
}

/** asmlift's typedef prelude, reduced to the names a VENDORED context does not already define.
 *
 *  Per-NAME, not all-or-nothing: a context can own SOME of the family (af's header-less
 *  manifests vendor just `typedef short s16;`). Adding the whole prelude then re-typedefs that
 *  name — a C89 hard error that makes every candidate noncompile — while adding none leaves
 *  the rest of the family (u8/u32/…) undeclared, which is the same noncompile from the other
 *  side. So keep exactly the ones the context lacks.
 *
 *  ONE definition, deliberately: both the scoring path (compile/real.ts's richest strategy) and
 *  the reproduction path (decomp-config.ts's materialized ctx.i) build the same prelude, and a
 *  drift between them means the published script grades in a different world than the harness
 *  did. Returns '' when the context already owns the whole family. */
export function ctxTypedefPrelude(ctxI: string): string {
  const kept = contextTypedefs(ctxI)
    .filter((t) => !t.owned)
    .map((t) => `typedef ${t.base} ${t.name};`);
  return kept.length > 0 ? `${kept.join('')}\n` : '';
}

/** asmlift's typedef prelude, each name SPELLED THE WAY THE VENDORED CONTEXT SPELLS IT — the
 *  typedefs of the ladder's rungs that do not carry the context itself (compile/real.ts).
 *
 *  `int` and `long` are both 32 bits on every target here, and still not one type: with `unsigned
 *  short b, c`, mwcc_242_81 compiles `*a = *a & ~b; *a = *a | c;` over a `long *a` to `not; and` and
 *  over an `int *a` to `andc`, at its canonical `-O4,p` and at Mario Party 4's unit flags (the
 *  one-statement `*a &= ~b` splits that way only at the unit's trailing `-O0,p`). Mario Party 4,
 *  Mario Party 3, Pikmin, Animal Crossing and Snowboard Kids 2 declare `s32` as a `long`, so where
 *  this rung said `int` it scored a byte-identical spelling of the game's source as a miss.
 *
 *  A name takes the context's spelling only when that spelling is made of C keywords (`signed long`,
 *  `unsigned short int`): such a rung carries no other line of the context, so a typedef over a
 *  project type (`typedef uint8_t u8;`) would name a type the rung never declares — that name keeps
 *  the prelude's spelling. Where a context repeats a name, its first keyword-only declaration wins.
 *  With no context, or one that declares none of the family, this is `C_TYPEDEFS` byte for byte. */
export function bareTypedefs(ctxI: string): string {
  return `${contextTypedefs(ctxI)
    .map((t) => `typedef ${t.keywords ?? t.base} ${t.name};`)
    .join('')}\n`;
}
