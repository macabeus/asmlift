// asmlift — the command-line entry point. Decompile one function's assembly to source:
//
//   asmlift <file.s|file.asm|file.o|-> --target <agbcc|ido7.1|gcc2.7.2kmc|gcc2.7.2|mwcc_242_81|
//                                                mwcc_233_163n|mwcc_247_107> [options]
//
// Reads GNU-as text (agbcc), objdump -d text (IDO/KMC-GCC/mwcc), or an ELF OBJECT FILE — an
// object is disassembled with the target's own objdump (objfile.ts), and its jump-table
// side-table is extracted automatically. Prints the decompiled source to stdout and any gap
// diagnostics to stderr. Multi-function input is fine: the requested symbol is selected (an
// absent symbol declines loud). Scoring (--score-against) compiles candidates with the
// project's own decomp.yaml `compiler` command — never with a bundled toolchain.
//
// Exit codes: `EXIT` below.
import { cBackend } from '@asmlift/core/backend/c';
import { pascalBackend } from '@asmlift/core/backend/pascal';
import { errorsFirst } from '@asmlift/core/compiler-diagnostics';
import { detectName } from '@asmlift/core/detect';
import { type AsmData, parseAsmData } from '@asmlift/core/frontend/asmdata';
import { type CalleeBodies, type CalleeBody, definesLabel } from '@asmlift/core/frontend/callee-body';
import type { LanguageBackend } from '@asmlift/core/l3/ast';
import { polishFactsOf, polished } from '@asmlift/core/l3/polish/index';
import { type CalleeBodyFact, type OnGap, calleeBodyNotesOf, decompile, ownArityNotesOf } from '@asmlift/core/pipeline';
import { type FnProto, type Prototypes, validatePrototypes } from '@asmlift/core/proto';
import {
  type ContextGlobals,
  globalsFromContext,
  ownContextEntry,
  prototypesFromContext,
  withContextPrototypes,
  withCppOwnPrototypes,
  withOwnDeclaredVoid,
  withOwnParamNames,
  withOwnReturnLayout,
} from '@asmlift/core/proto-context';
import { type SymbolMap, asIfUndecompiled } from '@asmlift/core/symbols';
import { TOOLCHAIN_TARGETS, type TargetDescription, isToolchainId } from '@asmlift/core/target';
import { joinVariations } from '@asmlift/core/variation-tokens';
import { loadDecompYaml, searchDecompYaml } from '@match-kit/decomp-yaml/files';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readAsmIncludes } from './asm-includes';
import { guessedArityCallees, guessedArityNote } from './callees';
import { type CommandCompilers, compilersFromCommand } from './compile-command';
import { type AsmliftToolConfig, type UnitCompiler, asmliftBlock, resolveTarget } from './config';
import { declaredBlock, indentedDeclarations } from './declare';
import { isDecline } from './decline';
import { moduleHasUnits, objdiffAbove, readObjdiffUnits, unitDefining } from './dtk-unit';
import { type RangeDisasm, calleeBodiesFromElf, elfBodyCallees, readElfImage } from './elf-bodies';
import { type FlagsInput, resolveFlags } from './flags';
import { moduleElfPath } from './module-elf';
import {
  ObjectInputUnsupportedError,
  SymbolRequiredError,
  asmDataForObject,
  disasmObject,
  disasmRange,
  isElfObject,
} from './objfile';
import { PhaseClock } from './phase';
import { bakedBuild, sampleSourceTree, sourceStamp } from './provenance';
// TYPE-ONLY, and it must stay that way: `./rank` pulls in the objdiff engine (through `./score`),
// which this module loads through a dynamic `import()` on the ranked path alone so a plain
// decompile stays toolchain-light.
// An `import type` is erased outright and adds no runtime edge.
import type { RankedResult } from './rank';
// Re-exported rather than defined here: `scoreOf` is the one renderer for every score any asmlift
// command prints, and the benchmark's `bench fan` prints the same four lines. A second consumer
// must be able to reach it without importing this argv entry point — and `./score` is no home for
// it either, because that module loads the objdiff engine and the note above `./rank` is about
// exactly that edge.
import { rankedSummaryLine, scoreOf, threwLine, threwStep } from './score-format';
import { type BodyAssemble, assembleWith, calleeBodiesFromProjectAsm } from './splat-bodies';

export { scoreOf } from './score-format';

/** Every status this CLI returns, named. */
const EXIT = { clean: 0, gaps: 1, usage: 64, unreadable: 66 } as const;

export { detectName };

const BACKENDS: Record<string, LanguageBackend> = {
  c: cBackend,
  pascal: pascalBackend,
};

/** The version of the package this file ships in: `package.json` is one directory above both
 *  `src/main.ts` and the bundled `dist/asmlift.mjs`. */
const packageVersion = (): string =>
  (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

// Every flag the CLI understands. An unknown flag is a HARD usage error — silently ignoring
// `--nmae foo` or `--backned pascal` would quietly discard the user's intent.
const KNOWN_FLAGS = new Set([
  'target',
  'name',
  'backend',
  'strict',
  'config',
  'score-against',
  'asm-data',
  'proto',
  'context',
  'jobs',
  'progress',
  'cflags',
  'module',
]);
const BOOL_FLAGS = new Set(['strict', 'progress']);
// The emitted source embeds the name verbatim; a non-identifier would be silently invalid C.
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;

const USAGE = `usage: asmlift <file.s|file.asm|file.o|-> [--target <${Object.keys(TOOLCHAIN_TARGETS).join('|')}>]
                [--name <symbol>] [--backend <c|pascal>] [--strict]
                [--cflags <flags>] [--module <module>]
                [--config <decomp.yaml>] [--score-against <target.o>]
                [--asm-data <dump.txt>] [--proto <json|proto.json>]
                [--context <ctx.h>] [--jobs <n>] [--progress]
       asmlift --help | --version

Decompiles a function to source on stdout.
Input: GBA .s text (agbcc output or pret-style splits), objdump -d text, or a
MIPS/PPC ELF object.
Gaps are annotated in-source as ASMLIFT_ERROR markers, diagnostics on stderr.

  --name           select the function in multi-function input (default: detected;
                   required for an object whose code sections share addresses)
  --cflags         the flags your build compiles this function's file with; they
                   fill {{flags}} in tools.asmlift.compiler (default: the objdiff.json
                   unit that defines the function, else the flags that command already
                   spells, else the target's canonical flags)
  --module         the dtk module the function belongs to: its unit is looked for
                   in this module only (REL code repeats names across modules), and
                   a REL module's symbols come from <tools.asmlift.elf dir>/
                   <module>/<module>.plf over that ELF's globals (the DOL, named
                   after tools.asmlift.elf itself, IS that ELF)
  --strict         fail on any gap instead of annotating
  --config         decomp.yaml to use (default: nearest ancestor of the input)
  --score-against  recompile the output with the project's compiler and objdiff
                   it against this object; exit 0 only on a byte-exact match
                   (implies --strict)
  --asm-data       for text input: objdump -s -r -t dump of the source object
                   (jump tables, anonymous constants)
  --proto          function prototypes, inline JSON or a path to it:
                   {"sym":{"params":2|["u8","s32"],"returns":"long long"}} — a
                   callee's count gives its call-site arity, a typed list also
                   gives its widths, and "returns" gives the type it hands
                   back (a 64-bit one comes home in a register pair) and gets
                   the callee declared in the candidate's own source.
                   "returnsVoid":true is the same fact as "returns":"void".
                   The decompiled function's OWN entry also bounds its
                   argument registers: one at or past the words its params
                   fill is read as an uninitialised local, and a stack
                   argument past them refuses. A typed list adds a word for a
                   hidden struct-return pointer unless "returns" shows a
                   scalar or void, and one for a C++ method's this, read off
                   a mangled name. A bare count bounds nothing on the own
                   entry: it may count C parameters, and one of those may
                   span any number of words. A constructor or destructor bounds
                   nothing. A variadic function's entry must state its fixed
                   parameters as "variadicParams": a params list or count
                   bounds what the ... takes too. A callee returning a struct or union by value
                   needs its members, which say whether the target hands it
                   back through a hidden pointer in argument 0:
                   "returns":"struct S","returnLayout":{"kind":"struct",
                   "members":[{"name":"w","type":"u32","dims":[16]}]} (a
                   --context that defines the struct states them too).
                   "fromContext":true on the own entry reads it as a
                   --context header entry instead (below)
  --context        a preprocessed header (a decomp project's ctx.h): every
                   function it declares is a callee prototype, under --proto
                   and the symbol map, so a call is lifted at the arity the
                   compiler checks it against; a global it declares as a
                   struct, union or array is never read by its bare name.
                   Its typed list for the decompiled function itself, where
                   --proto states none, drops an argument register past it
                   that the lift never reads; one the body reads stays a
                   parameter, and [own-arity] names it
  --jobs           with --score-against: compile n candidates at a time (default 1)
  --progress       with --score-against: stream a liveness line to stderr while
                   scoring; the [score] table it prints at the end is unchanged

Exit codes: 0 clean/match · 1 gaps/declined/nonmatch · 3 the candidate-object cache served
            bytes a fresh compile disagrees with · 64 usage · 66 unreadable input.
Full reference (flags, decomp.yaml integration): the @asmlift/cli README.`;

// The object-input seam, injectable so the offline CLI tests can fake the objdump spawns. `sym` is
// `--name`: an object whose code lives in several sections (CodeWarrior emits many, all called
// `.text`) is read through the one its symbol table places the function in.
export interface ObjInput {
  disasm: (obj: string, target: TargetDescription, sym?: string) => string;
  asmData: (obj: string, target: TargetDescription, sym?: string) => AsmData | undefined;
  /** a range of `tools.asmlift.elf`, for a guessed callee's body (elf-bodies.ts); absent ⇒ the
   *  target's objdump */
  disasmRange?: RangeDisasm;
  /** asmlift's own assembly of a project file, for a Thumb callee's body read off the project's
   *  assembly (splat-bodies.ts); absent ⇒ GNU as (`assembleWith`) */
  assembleBody?: BodyAssemble;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Everything a ranked run writes to stderr, in the order a reader reads it.
 *
 *  A TIMING VALUE, never a timing call: `phaseReport` and `stamp` are computed by the caller at
 *  the moment the run ended, because both measure the run and neither may be re-measured by the
 *  act of rendering it. */
function rankedStderr(a: {
  targetTrace: string;
  warn: string;
  ranked: RankedResult;
  /** each `[threw]` line, keyed by its `threwStep` */
  enumerationErrors: Map<string, string>;
  /** the probe's verdict: `true` = candidates compiled in the SELF-DECLARED world */
  selfDeclared: boolean;
  phaseReport: string;
  stamp: string;
  protoNote: string;
}): string {
  const { ranked } = a;
  const table = ranked.candidates
    .map((c) => `asmlift: [score] ${joinVariations(c.variations)}: ${scoreOf(c.score)}\n`)
    .join('');
  // Candidates the scorer refused are recorded, not silent: a variation whose every candidate
  // fails to build looks identical to one that declined unless the drops are visible.
  // …and the same idea one stage EARLIER: `[dropped]` reports a candidate the SCORER refused,
  // which presumes the candidate was enumerated at all. A variation that threw produced no
  // candidate to drop.
  const threw = [...a.enumerationErrors.values()].map((line) => `${line}\n`).join('');
  const drops = ranked.dropped.length
    ? `asmlift: [dropped] ${ranked.dropped.length} candidate(s) failed to score; first: ` +
      `${joinVariations(ranked.dropped[0].variations)}: ${ranked.dropped[0].error}\n`
    : '';
  // WITHHELD is a different fact from dropped and gets its own line: these compiled and scored
  // and were then refused publication for want of a byte-exact proof (Candidate.matchOnly).
  // Folding them into `dropped` would report compile failures that did not happen; leaving
  // them out entirely would make `candidates scored` under-count the fan with no trace.
  const held = ranked.withheld.length
    ? `asmlift: [withheld] ${ranked.withheld.length} candidate(s) scored but unpublishable; first: ` +
      `${joinVariations(ranked.withheld[0].variations)} at ${scoreOf(ranked.withheld[0])}: ${ranked.withheld[0].why}\n`
    : '';
  // THE ASSUMPTIONS THE SCORE RESTS ON. A candidate names globals the asm's own literal pool
  // named, and where no symbol map knows them asmlift synthesizes their declarations — width
  // and signedness read out of the TARGET's own asm (core rank.ts bareGlobalSymbols). Such a
  // declaration is fitted to the bytes it is scored against: it cannot lose score, only
  // manufacture agreement, so a published `(match)` that depends on one has to name it. Only
  // in the SELF-DECLARED world, which is the probe's verdict and nobody else's — in the
  // headers world the block is dropped and the project's own declarations did the work, so the
  // COUNT there is only of the fitted callee declarations the headers world keeps
  // (core declare.ts `declarationsKeptWithHeaders`): no header declares those, and the winner
  // compiled to its score beside them.
  const assumed = (ranked.winner.symbolRefs ?? []).filter(
    (r) => r.synthesized && (a.selfDeclared || r.fitted !== undefined),
  );
  const synthesized = assumed.length;
  const declared = synthesized > 0 ? declaredBlock(assumed) : '';
  // The counts docs/ranked-repro.md requires beside every ranked score, as ONE line that is
  // ALWAYS PRESENT. AN ABSENT LINE IS NOT EVIDENCE: a clean run, a truncated log and a killed
  // run are indistinguishable to a reader counting `[dropped]` lines that are not there, and
  // every published score in this loop rests on the claim those counts make. So each is
  // stated, including when it is zero. That covers `dropped`, `withheld`, and `synthesized` —
  // whose block above is conditional, so a `(match)` fitted to the target asm by declarations
  // asmlift invented would otherwise be publishable by pasting exactly the line the doc asks
  // for.
  //
  // …plus WHICH TREE produced them, because a run against different SOURCES is otherwise
  // indistinguishable from a clean one (provenance.ts). On the same line as the score
  // deliberately: the doc tells readers to quote this one line, so a stamp anywhere else is a
  // stamp nobody pastes.
  //
  // SPELLED IN score-format.ts, not here: the benchmark's `bench fan` prints this same line for
  // one row, and a second hand-spelling of it had already lost `synthesized` and the stamp — the
  // two fields that are claims rather than counts.
  const summary = `${rankedSummaryLine({
    scored: ranked.candidates.length,
    dropped: ranked.dropped.length,
    withheld: ranked.withheld.length,
    synthesized,
    winner: ranked.winner,
    stamp: a.stamp,
  })}\n`;
  // …and where the time went, ABOVE the line readers paste, so `[ranked]` and its `[proto]`
  // tail stay adjacent.
  return a.targetTrace + a.warn + table + threw + drops + held + declared + a.phaseReport + summary + a.protoNote;
}

/** How many lines of a failure reach the terminal before it is summarised. */
const MAX_PRINTED_LINES = 40;

/** A run that THREW, as its result. The stderr prefix is what separates a principled decline from
 *  a bug. */
const failureResult = (e: unknown, targetTrace: string, warn: string, code: number): CliResult => {
  // A failing compile carries the compiler's whole output, which is what makes the error useful
  // to a reader and what a compiler with no error cap (agbcc has none) can turn into megabytes.
  // Bounded HERE, at the terminal, and nowhere earlier: the error text is also what the benchmark
  // reads a row's diagnostics out of, and that reader scans the WHOLE thing for the `file:line:`
  // lines — truncating at the source would drop a diagnosis that sits below a banner, which is
  // the case this release fixed.
  //
  // WHAT IS CUT IS THE WARNINGS. A compiler prints in source order, so the error that refused the
  // candidate can sit below more warnings than the bound holds; a failure too long to print whole
  // is printed errors first, and one that fits is printed as the compiler wrote it.
  const forTerminal = (m: string): string => {
    const lines = m.split('\n');
    return lines.length <= MAX_PRINTED_LINES
      ? m
      : `${errorsFirst(lines).slice(0, MAX_PRINTED_LINES).join('\n')}\n… and ${lines.length - MAX_PRINTED_LINES} more line(s)`;
  };
  const kind = isDecline(e) ? 'declined' : 'internal error';
  return {
    code,
    stdout: '',
    stderr: `${targetTrace}${warn}asmlift: [${kind}] ${forTerminal(e instanceof Error ? e.message : String(e))}\n`,
  };
};

/** The project's symbol map — `tools.asmlift.elf` (derive from a built ELF) or
 *  `tools.asmlift.symbols` (a map already derived, as JSON) — or the CliResult that refuses the
 *  run. Every failure here is LOUD and none is a fallback: this is explicit config, and a map that
 *  quietly failed to load reads exactly like a project that never had one, while producing
 *  different source. */
async function loadProjectSymbolMap(
  toolCfg: AsmliftToolConfig | undefined,
  configDir: string | undefined,
  module: string | undefined,
): Promise<{ map: SymbolMap | undefined } | { failure: CliResult }> {
  const failure = (r: CliResult): { failure: CliResult } => ({ failure: r });
  // tools.asmlift.elf → the project's symbol map (names + declaration shapes). Explicit
  // config, so an unreadable ELF is a loud input error, never a silent names-less run.
  let symbols: SymbolMap | undefined;
  if (toolCfg?.elf && toolCfg?.symbols) {
    return failure({
      code: EXIT.usage,
      stdout: '',
      stderr:
        'asmlift: tools.asmlift declares BOTH elf and symbols — two sources for one map. ' +
        'Name the one this project has (elf: derive from the built ELF; symbols: a map already ' +
        'derived, as JSON).\n',
    });
  }
  if (toolCfg?.elf) {
    const elfPath = resolve(configDir!, toolCfg.elf);
    // --module: the function lives in a REL module, so the map is the MODULE's, over the base
    // ELF's globals — `moduleElfPath` (module-elf.ts) is the layout rule that says where that
    // module's ELF is, and answers undefined for the base ELF's own name.
    const modulePath = module === undefined ? undefined : moduleElfPath(elfPath, module);
    if (modulePath !== undefined && !existsSync(modulePath)) {
      return failure({
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: --module ${module}: no module ELF at ${modulePath}\n`,
      });
    }
    try {
      const { loadModuleSymbolMap, loadSymbolMap } = await import('./symbols-provider');
      symbols =
        modulePath === undefined ? await loadSymbolMap(elfPath) : await loadModuleSymbolMap(modulePath, elfPath);
    } catch (e) {
      return failure({
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot load symbols from ${
          modulePath === undefined
            ? `tools.asmlift.elf (${elfPath})`
            : `module ${module} (${modulePath} over ${elfPath})`
        }: ${e instanceof Error ? e.message : e}\n`,
      });
    }
  } else if (toolCfg?.symbols) {
    // The already-derived map. Same loudness rule as `tools.asmlift.elf`: explicit config, so an
    // unreadable or malformed file is an input error and never a silent names-less run — a map
    // that quietly failed to load reads exactly like a row that never had one, and the two
    // produce different source.
    const mapPath = resolve(configDir!, toolCfg.symbols);
    let parsed;
    try {
      const { parseSymbolMapJson } = await import('@asmlift/core/symbols');
      parsed = parseSymbolMapJson(JSON.parse(readFileSync(mapPath, 'utf8')));
    } catch (e) {
      return failure({
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot load symbols from tools.asmlift.symbols (${mapPath}): ${e instanceof Error ? e.message : e}\n`,
      });
    }
    // A file that PARSES and still declares nothing is the failure this key exists to prevent, and
    // it is the one an exception cannot report: `[]`, `{}` and `{"nope": []}` are all valid JSON
    // that reduce to an EMPTY map, which is byte-for-byte the state a map-less run is in. The run
    // would then exit 0 having scored a different source under different variations — a silent wrong
    // answer wearing a published repro script's provenance. Both shapes are input errors here.
    if ('error' in parsed) {
      return failure({
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: tools.asmlift.symbols (${mapPath}) is not a symbol map — ${parsed.error}\n`,
      });
    }
    if (parsed.map.size === 0) {
      return failure({
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: tools.asmlift.symbols (${mapPath}) declares no symbols — remove the key to run without a map\n`,
      });
    }
    symbols = parsed.map;
  }
  return { map: symbols };
}

/** `argv` read as this CLI's flags and its ONE operand — or the shape of the usage error, with
 *  `message` absent where the complaint is the operand count and the bare USAGE dump is the whole
 *  answer.
 *
 *  Order is part of the contract and not an accident of the loop: the FIRST unknown flag wins, and
 *  it wins over the operand count, so `asmlift --nmae x a b` names the typo rather than counting
 *  operands at someone who has not been told their flag was discarded. */
function parseFlags(
  argv: string[],
): { ok: true; flags: Map<string, string | true>; input: string } | { ok: false; message?: string } {
  const args = [...argv];
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  while (args.length > 0) {
    const a = args.shift()!;
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    // both `--flag value` and `--flag=value` forms
    const eq = a.indexOf('=');
    const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (!KNOWN_FLAGS.has(key)) {
      return { ok: false, message: `unknown flag --${key}` };
    }
    if (BOOL_FLAGS.has(key)) {
      if (eq !== -1) {
        return { ok: false, message: `--${key} takes no value` };
      }
      flags.set(key, true);
      continue;
    }
    const v = eq === -1 ? args.shift() : a.slice(eq + 1);
    if (v === undefined) {
      return { ok: false, message: `missing value for --${key}` };
    }
    flags.set(key, v);
  }
  if (positional.length !== 1) {
    return { ok: false };
  }
  return { ok: true, flags, input: positional[0] };
}

export async function runCli(
  argv: string[],
  readInput: (path: string) => string | Uint8Array = defaultRead,
  objInput?: ObjInput,
  /** where `--progress` writes. Absent (every non-process caller, including the tests) ⇒ the
   *  flag has nothing to write to and the run is silent, so `runCli`'s result stays the whole
   *  output. The process entry point below supplies stderr. */
  progressSink?: (line: string) => void,
): Promise<CliResult> {
  const usage = (msg: string) => ({ code: EXIT.usage, stdout: '', stderr: `asmlift: ${msg}\n${USAGE}\n` });
  /** A refusal that names its own fix: the message alone, with no usage block. */
  const refuse = (msg: string) => ({ code: EXIT.usage, stdout: '', stderr: `asmlift: ${msg}\n` });
  // Asked for, so on stdout and exit 0, whatever else the line holds.
  if (argv.includes('--help') || argv.includes('-h')) {
    return { code: EXIT.clean, stdout: `${USAGE}\n`, stderr: '' };
  }
  if (argv.includes('--version')) {
    return { code: EXIT.clean, stdout: `asmlift ${packageVersion()}\n`, stderr: '' };
  }
  const parsed = parseFlags(argv);
  if (!parsed.ok) {
    // A named complaint gets `usage(msg)`; the wrong number of operands gets the bare USAGE dump,
    // which is what a reader who typed nothing at all wants to see.
    return parsed.message === undefined
      ? { code: EXIT.usage, stdout: '', stderr: `${USAGE}\n` }
      : usage(parsed.message);
  }
  const { flags, input } = parsed;

  // decomp.yaml (decomp_settings): nearest ancestor of the INPUT file (cwd for stdin), or the
  // explicit --config path. Supplies the target when --target is absent, plus the
  // tools.asmlift payload (compile command, objdump override).
  let toolCfg: AsmliftToolConfig | undefined;
  let configPath: string | undefined;
  let configDir: string | undefined;
  let targetKey: string;
  let targetTrace = '';
  try {
    const startDir = input === '-' ? undefined : dirname(resolve(input));
    const configFlag = flags.get('config') as string | undefined;
    const loaded = configFlag ? loadDecompYaml(configFlag) : searchDecompYaml(startDir);
    toolCfg = asmliftBlock(loaded);
    configPath = loaded?.path;
    configDir = loaded?.dir;
    // The unit that defines `--name`, read the way the flags below read it. Without --name the
    // function is not known yet, and --cflags is the escape hatch from an objdiff.json this cannot
    // read; an unreadable one is reported where the flags read it.
    const unitCompiler = (): UnitCompiler | undefined => {
      const name = flags.get('name');
      if (loaded === null || typeof name !== 'string' || flags.has('cflags')) {
        return undefined;
      }
      try {
        const project = readObjdiffUnits(loaded.dir);
        const lookup =
          project && unitDefining(loaded.dir, project.units, name, flags.get('module') as string | undefined);
        return lookup?.kind === 'found' ? { unit: lookup.unit.name, compiler: lookup.unit.compiler } : undefined;
      } catch {
        return undefined;
      }
    };
    const res = resolveTarget(flags.get('target') as string | undefined, loaded, toolCfg, unitCompiler);
    if ('error' in res) {
      return usage(res.error);
    }
    targetKey = res.targetKey;
    if (res.trace !== '--target flag') {
      targetTrace = `asmlift: [config] target ${targetKey} (${res.trace})\n`;
    }
  } catch (e) {
    return { code: EXIT.unreadable, stdout: '', stderr: `asmlift: ${e instanceof Error ? e.message : e}\n` };
  }
  if (!isToolchainId(targetKey)) {
    return usage(`--target must be one of: ${Object.keys(TOOLCHAIN_TARGETS).join(', ')} (got '${targetKey}')`);
  }
  // Every flag set of a toolchain decompiles against its description; the flags themselves are
  // resolved once the function is known.
  const target = TOOLCHAIN_TARGETS[targetKey].description;
  const backend = BACKENDS[String(flags.get('backend') ?? 'c')];
  if (!backend) {
    return usage(`--backend must be one of: ${Object.keys(BACKENDS).join(', ')}`);
  }
  const nameFlag = flags.get('name') as string | undefined;
  if (nameFlag !== undefined && !IDENT.test(nameFlag)) {
    return usage(`--name must be a non-empty identifier (got ${JSON.stringify(nameFlag)})`);
  }

  let raw: string | Uint8Array;
  try {
    raw = readInput(input);
  } catch (e) {
    // a clean message on ITS OWN exit code — never a stack trace, never conflated with "gaps"
    return {
      code: EXIT.unreadable,
      stdout: '',
      stderr: `asmlift: cannot read ${input}: ${e instanceof Error ? e.message : e}\n`,
    };
  }

  // Object-file input: disassemble with the target's own objdump; the jump-table side-table
  // rides along for free. Extraction failure only WARNS — the side-table is optional (a dense
  // switch then declines loudly downstream), and the disassembly itself already succeeded.
  let asm: string;
  let asmIncludes = new Map<string, string>();
  let asmData: AsmData | undefined;
  let warn = '';
  if (typeof raw !== 'string' && isElfObject(raw)) {
    if (input === '-') {
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: 'asmlift: object-file input via stdin is not supported — pass a file path\n',
      };
    }
    const obj: ObjInput = objInput ?? {
      disasm: (path, t, sym) => disasmObject(path, t, toolCfg?.objdump, sym),
      asmData: (path, t, sym) => asmDataForObject(path, t, toolCfg?.objdump, sym),
    };
    try {
      asm = obj.disasm(input, target, nameFlag);
    } catch (e) {
      if (e instanceof ObjectInputUnsupportedError) {
        return { code: EXIT.gaps, stdout: '', stderr: `asmlift: [declined] ${e.message}\n` };
      }
      if (e instanceof SymbolRequiredError) {
        // a missing flag, not an unreadable file: objdump was never run
        return refuse(e.message);
      }
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot disassemble ${input}: ${e instanceof Error ? e.message : e}\n`,
      };
    }
    try {
      asmData = obj.asmData(input, target, nameFlag);
    } catch (e) {
      warn = `asmlift: warning: no jump-table side-table (${e instanceof Error ? e.message : e}) — a dense switch will decline\n`;
    }
  } else {
    asm = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    // The files a text input `.include`s that gas finds with no `-I`, from the directory it runs in:
    // the decomp.yaml directory, else the input's own (asm-includes.ts). Only those are read; every
    // other `.include` keeps the reading it has with none.
    if (input !== '-' || configDir !== undefined) {
      asmIncludes = readAsmIncludes(asm, configDir ?? dirname(resolve(input)));
    }
  }
  const includesOpt = asmIncludes.size > 0 ? { asmIncludes } : {};
  const asmDataFlag = flags.get('asm-data') as string | undefined;
  if (asmDataFlag !== undefined) {
    if (asmData !== undefined) {
      return usage('--asm-data is for text input — an object file already carries its data sections');
    }
    let dump: string;
    try {
      dump = readFileSync(resolve(asmDataFlag), 'utf8');
    } catch (e) {
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot read --asm-data file: ${e instanceof Error ? e.message : e}\n`,
      };
    }
    // one combined objdump text carries all three tables (symbols, relocs, contents)
    asmData = parseAsmData(dump, dump, dump, true);
  }
  let prototypes: Prototypes | undefined;
  const protoFlag = flags.get('proto') as string | undefined;
  if (protoFlag !== undefined) {
    // A table INLINE (`--proto '{"sym":{"params":1}}'`) or the path to one. Both forms are
    // accepted because both are PUBLISHED: inline is what docs/ranked-repro.md's canonical command
    // uses, and what the `[proto]` note below prints as its own remedy. Reading only one of them
    // would make a documented command an unreadable-file error. (cli.test.ts pins both.)
    const inline = protoFlag.trimStart().startsWith('{');
    let parsed: unknown;
    try {
      parsed = JSON.parse(inline ? protoFlag : readFileSync(resolve(protoFlag), 'utf8'));
    } catch (e) {
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot ${inline ? 'parse --proto JSON' : 'read --proto file'}: ${
          e instanceof Error ? e.message : e
        }\n`,
      };
    }
    // Every entry, not just the envelope — an unreadable `params` decompiles at a guessed arity
    // rather than failing (see validatePrototypes).
    const problems = validatePrototypes(parsed);
    if (problems.length) {
      return usage(`--proto ${protoFlag}:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    }
    prototypes = parsed as Prototypes;
  }

  // The dtk project beside decomp.yaml, read before anything consumes it: it is what gives
  // `--module` a meaning, and both of the flag's jobs — the module's symbol map below, its unit's
  // flags further down — are wrong if the name is not one of this project's modules.
  //
  // Read only when one of those jobs needs it. `--cflags` alone is the escape hatch from a project
  // whose objdiff.json cannot be read, so reading it there would refuse the run the flag exists to
  // rescue.
  const cflagsFlag = flags.get('cflags') as string | undefined;
  const moduleFlag = flags.get('module') as string | undefined;
  let project: ReturnType<typeof readObjdiffUnits>;
  if (configDir !== undefined && (moduleFlag !== undefined || cflagsFlag === undefined)) {
    try {
      project = readObjdiffUnits(configDir);
    } catch (e) {
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot read objdiff.json: ${e instanceof Error ? e.message : e}\n`,
      };
    }
  }
  if (moduleFlag !== undefined) {
    if (project !== undefined && !moduleHasUnits(project.units, moduleFlag)) {
      return {
        code: EXIT.usage,
        stdout: '',
        stderr: `asmlift: --module ${moduleFlag}: ${project.path} has no unit in it\n`,
      };
    }
    // A flag that can do NOTHING is a discarded intent, not a default. --module has two jobs, and
    // this project has to offer it at least one of them.
    const inert = [
      project === undefined
        ? 'there is no objdiff.json beside decomp.yaml'
        : cflagsFlag !== undefined
          ? '--cflags gives the flags without one'
          : undefined,
      toolCfg?.elf === undefined ? 'tools.asmlift.elf is unset, so there is no module ELF beside it' : undefined,
    ].filter((r) => r !== undefined);
    if (inert.length === 2) {
      return {
        code: EXIT.usage,
        stdout: '',
        stderr: `asmlift: --module names the module whose objdiff.json unit gives the flags and whose ELF gives the symbols, and ${inert.join(', and ')}\n`,
      };
    }
  }

  const loadedMap = await loadProjectSymbolMap(toolCfg, configDir, moduleFlag);
  if ('failure' in loadedMap) {
    return loadedMap.failure;
  }

  const name = nameFlag ?? detectName(asm);
  if (!name) {
    return {
      code: EXIT.usage,
      stdout: '',
      stderr: 'asmlift: could not detect the function name from the asm — pass --name <symbol>\n',
    };
  }

  // NEVER consume the TARGET's own definition-derived DWARF. A project that has already
  // decompiled `name` carries its signature (and later its locals) in this ELF, so using it
  // would make the output depend on already having the answer — and it is a fact a user
  // decompiling an `INCLUDE_ASM` function cannot have. Globals, struct layouts and CALLEE
  // signatures all survive; only the target's own compiled facts are withheld. The benchmark
  // applies the same filter, so a reproduction of a published row grades what was scored.
  //
  // The FILTERED map is what the rest of this function has, under its own name; `loadedMap.map` is
  // the unfiltered one and stays visible on purpose, because the load has to happen ABOVE the name
  // detection — an unreadable ELF and an undetectable name are two different user-visible exits,
  // and swapping them would change which one a broken project sees first.
  const symbols = loadedMap.map === undefined ? undefined : asIfUndecompiled(loadedMap.map, name);

  // The dtk unit that defines the function, when the project has an objdiff.json and no --cflags
  // takes its place.
  const dtk: FlagsInput['dtk'] =
    cflagsFlag === undefined && project !== undefined
      ? { symbol: name, module: moduleFlag, lookup: unitDefining(configDir!, project.units, name, moduleFlag) }
      : undefined;
  const flagsResolution = resolveFlags({
    toolchain: targetKey,
    cflags: cflagsFlag,
    command: toolCfg?.compiler,
    env: process.env,
    unreadObjdiff:
      configDir === undefined && cflagsFlag === undefined
        ? objdiffAbove(input === '-' ? process.cwd() : dirname(resolve(input)))
        : undefined,
    configPath,
    ranked: flags.has('score-against'),
    dtk,
  });
  if (!flagsResolution.ok) {
    return refuse(flagsResolution.message);
  }
  // What the run is about, said on every path after the target it resolved.
  const runTrace = targetTrace + flagsResolution.lines;
  // The target at the unit's own flags: what the flags say about the compile — its dialect — is
  // part of what the emitted C must be.
  const unitTarget = flagsResolution.resolved.target;
  // The C the CLI prints is the readable one (l3/polish/), for the compiler at these flags.
  const printer = polished(backend, polishFactsOf(unitTarget));

  // --context: the declarations in the headers the candidate compiles against, under --proto and
  // the symbol map's signatures (`withContextPrototypes`).
  const contextFlag = flags.get('context') as string | undefined;
  let contextGlobals: ContextGlobals | undefined;
  // …and the context's OWN entry for the function, which `withContextPrototypes` leaves out: it
  // bounds the argument registers softly (core pipeline.ts `liftWithinContextBound`), where no
  // `--proto` entry states the function — a register the body reads past it stays a parameter, and
  // `[own-arity]` says so.
  let ownContextProto: FnProto | undefined;
  if (contextFlag !== undefined) {
    let text: string;
    try {
      text = readFileSync(resolve(contextFlag), 'utf8');
    } catch (e) {
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot read --context file: ${e instanceof Error ? e.message : e}\n`,
      };
    }
    const fromContext = prototypesFromContext(text, unitTarget.dialect ?? 'c', { names: true });
    ownContextProto =
      prototypes !== undefined && Object.hasOwn(prototypes, name)
        ? undefined
        : ownContextEntry(withCppOwnPrototypes(fromContext, text, unitTarget.dialect ?? 'c'), name);
    // …the names the header gives the function's parameters, and the void it declares, riding on a
    // stated entry too, where `--proto` restates its types (`withOwnParamNames`,
    // `withOwnDeclaredVoid`): only the printed names read them
    prototypes = withOwnDeclaredVoid(
      withOwnParamNames(
        withContextPrototypes(
          withOwnReturnLayout(prototypes, name, text, unitTarget.dialect ?? 'c'),
          fromContext,
          name,
          symbols,
          unitTarget,
        ),
        name,
        fromContext,
        unitTarget,
      ),
      name,
      fromContext,
    );
    contextGlobals = globalsFromContext(text, unitTarget.dialect ?? 'c');
  }

  // Which callees' arity this run had to guess — computed AFTER `asIfUndecompiled` and the
  // context, so neither a withheld signature nor an unread header makes the note claim a fact the
  // run did not use. The bodies of those the input does not define are read off the linked ELF
  // (elf-bodies.ts), and bound what each can read of its arguments as an inline body would.
  let calleeBodies: CalleeBodies | undefined;
  // the project file each body read off the project's assembly came from, which the note names
  let calleeBodyFiles: ReadonlyMap<string, string> | undefined;
  if (toolCfg?.elf) {
    const elfPath = resolve(configDir!, toolCfg.elf);
    const bodies: Record<string, CalleeBody> = {};
    const files = new Map<string, string>();
    // the bodies of `callees` the ELF gives, and those its Thumb ranges have in the project's
    // assembly, into `bodies`; the names read off the project's assembly
    const readBodiesOf = async (callees: readonly string[]): Promise<string[]> => {
      const read = calleeBodiesFromElf(
        elfPath,
        readFileSync(elfPath),
        callees,
        unitTarget,
        objInput?.disasmRange ??
          ((elf, t, section, start, stop) => disasmRange(elf, t, section, start, stop, toolCfg?.objdump)),
      );
      warn += read.warnings.join('');
      // a Thumb range's halfwords bound no argument register: its body in the project's assembly does,
      // where asmlift's own assembly of it is the linked code (splat-bodies.ts). Only for a project that
      // states a compile command: it is how a project says its own build is what asmlift may compare
      // against, though the proof itself runs none of it.
      const thumb = Object.keys(read.bodies).filter((c) => read.bodies[c].kind === 'thumb');
      const image =
        thumb.length > 0 && toolCfg.compiler !== undefined ? readElfImage(readFileSync(elfPath)) : undefined;
      Object.assign(bodies, read.bodies);
      if (image === undefined) {
        return [];
      }
      const project = await calleeBodiesFromProjectAsm(
        configDir!,
        image,
        thumb,
        objInput?.assembleBody ?? assembleWith(),
      );
      Object.assign(bodies, project.bodies);
      Object.entries(project.files).forEach(([c, f]) => files.set(c, f));
      return Object.keys(project.bodies);
    };
    const outside = elfBodyCallees(asm, name, unitTarget, prototypes, symbols, asmData?.relocs, moduleFlag);
    if (outside.length > 0) {
      // A BODY READ OFF THE PROJECT'S ASSEMBLY LIFTS READING ITS OWN CALLEES' BODIES (core
      // frontend/callee-body.ts `calleeBodyReads`, at every depth): a 9-word call in it lifts only
      // where its callee's body sizes the stack block. So the callees each such body guesses, that
      // neither the input nor a body asked already defines, are read too, by the same two readers,
      // and theirs in turn, until a round reads no new body off the project's assembly. Each name is
      // asked once. Only those bodies: no other listing has its callees read, because the benchmark
      // harness hands a row the ELF's bodies its own freeze holds (apps/benchmark
      // cases/callee-bodies.ts), and the project's assembly is a reading it never freezes. KNOWN GAP:
      // an objdump listing's own callees (MIPS, PowerPC) are read only where the input or a body
      // already read holds them.
      const asked = new Set<string>(outside);
      let fresh = await readBodiesOf(outside);
      while (fresh.length > 0) {
        const next = [
          ...new Set(
            fresh.flatMap((c) => {
              const body = bodies[c];
              return body.kind === 'listing' ? guessedArityCallees(body.text, c, unitTarget, prototypes, symbols) : [];
            }),
          ),
        ].filter((c) => c !== name && !asked.has(c) && !definesLabel(asm, c) && !Object.hasOwn(bodies, c));
        next.forEach((c) => asked.add(c));
        fresh = next.length === 0 ? [] : await readBodiesOf(next);
      }
      calleeBodies = Object.keys(bodies).length === 0 ? undefined : bodies;
      calleeBodyFiles = files.size === 0 ? undefined : files;
    }
  }
  // A body is named in the note only where the lift ASKED it (core `DecompileResult.calleeBodiesAsked`):
  // a call asks only where a gate questions a register the caller did not set up for it, so a body
  // read off the ELF that no call asked decided nothing, and the note must not say it did.
  // …and a callee the lift sized off its own body's stack loads (`DecompileResult.calleeStackSized`)
  // is no guess, and is named as what sized it; one whose body ruled out a hidden struct-return
  // pointer, or was passed an earlier result its body reads (`DecompileResult.calleeBodyFacts`), is
  // named with what its body decided; and a body read under one of those, at any depth, that answered
  // the lift of that body (`DecompileResult.calleeBodiesBelow`) decided what it answered, and is named
  // as read there
  const protoNote = ({
    calleeBodiesAsked: asked,
    calleeBodyFacts: facts,
    calleeStackSized: sized,
    calleeStackExact: exact,
    calleeBodiesBelow: below,
  }: {
    calleeBodiesAsked: Readonly<Record<string, number>>;
    calleeBodyFacts: Readonly<Record<string, readonly CalleeBodyFact[]>>;
    calleeStackSized: Readonly<Record<string, number>>;
    calleeStackExact: Readonly<Record<string, number>>;
    calleeBodiesBelow: readonly string[];
  }) =>
    guessedArityNote(
      asm,
      name,
      unitTarget,
      prototypes,
      symbols,
      asmData?.relocs,
      new Map(Object.entries(asked)),
      new Map(Object.entries(sized)),
      calleeBodyFiles,
      new Map(Object.entries(facts)),
      below,
      new Map(Object.entries(exact)),
    );
  // a note that names its own tag (`[own-return]`) carries it; every other one is the arity bound's
  const ownArityNote = (notes: readonly string[]) =>
    notes.map((n) => `asmlift: ${n.startsWith('[own-') ? '' : '[own-arity] '}${n}\n`).join('');

  // --score-against: compile the output (and every ranked candidate) with the project's own
  // compiler command (decomp.yaml tools.asmlift.compiler — REQUIRED) and objdiff-score
  // against the given object. Inherently strict: candidates come from the strict tower, so a
  // gap is a decline, never a scored stub. score.ts (and the objdiff engine) loads only on this
  // path, keeping plain decompiles toolchain-light.
  const scoreAgainst = flags.get('score-against') as string | undefined;
  // Candidate compiles are most of the CPU a ranked run charges, and independent of one another,
  // so --jobs runs n of them at once; what the split was on a given run is on its own `[phase]`
  // line (phase.ts). Ranking is unaffected (rank.ts). Both flags belong to the
  // ranked path alone: accepting them elsewhere would silently discard what the user asked for.
  const jobsFlag = flags.get('jobs') as string | undefined;
  if ((jobsFlag !== undefined || flags.has('progress')) && scoreAgainst === undefined) {
    return refuse('--jobs/--progress apply to --score-against runs only');
  }
  let jobs = 1;
  if (jobsFlag !== undefined) {
    jobs = Number(jobsFlag);
    if (!Number.isInteger(jobs) || jobs < 1) {
      return refuse(`--jobs must be a positive integer (got ${JSON.stringify(jobsFlag)})`);
    }
  }
  // At most one line every few seconds: enough to tell a 20-minute run from a hung one, few
  // enough that the log stays readable. The `[progress]` prefix keeps it separable from the
  // `[score]` lines two ranked logs are compared on.
  let lastTick = 0;
  const onProgress =
    flags.has('progress') && progressSink
      ? (doneN: number, total: number, bestSoFar: { score: number; rows: number } | undefined) => {
          const now = Date.now();
          if (doneN < total && now - lastTick < 5000) {
            return;
          }
          lastTick = now;
          // Same renderer as the `[score]` table, `(match)` included: a reader watching a
          // six-figure fan wants "the best so far is already a match" from this line.
          const best = bestSoFar === undefined ? '' : `, best so far ${scoreOf(bestSoFar)}`;
          progressSink(`asmlift: [progress] ${doneN}/${total} candidates scored${best}\n`);
        }
      : undefined;
  if (scoreAgainst !== undefined) {
    const targetObj = resolve(scoreAgainst);
    if (!existsSync(targetObj)) {
      return {
        code: EXIT.unreadable,
        stdout: '',
        stderr: `asmlift: cannot read --score-against object: ${scoreAgainst}\n`,
      };
    }
    // Scoring REQUIRES the project's own compiler command — a wrong compiler silently
    // mis-scores every candidate, the one failure mode this project never permits. (asmlift's
    // own pinned toolchains live in the private @asmlift/toolchains workspace package, serving
    // the benchmark and the matching suite; this npm package carries no compiler at all.)
    if (!toolCfg?.compiler) {
      return refuse(
        "--score-against needs tools.asmlift.compiler in decomp.yaml — scoring must use YOUR project's compiler and flags",
      );
    }
    let compilers: CommandCompilers;
    try {
      compilers = compilersFromCommand(toolCfg.compiler, {
        cwd: configDir,
        cflags: flagsResolution.fill,
        cc: flagsResolution.cc,
      });
    } catch (e) {
      return refuse(`tools.asmlift.compiler: ${e instanceof Error ? e.message : e}`);
    }
    try {
      // Sampled BEFORE the run and again after it — see provenance.ts for the run this exists for.
      const treeBefore = sampleSourceTree();
      const { decompileRankedParallel } = await import('./rank');
      // Under `--progress` — the flag that already says "report on this run as it goes" — the run
      // also says what it SPENT (phase.ts). A run nobody is watching writes only what it computed.
      const clock = flags.has('progress') ? new PhaseClock() : undefined;
      // A variation that THREW is a defect and must not read as a variation that declined — core rank.ts
      // makes that argument for its own channel.
      // Deduped by the step that threw (`threwStep`): the enumeration walks a variation over every setting, so one broken pass
      // would otherwise print thousands of identical lines. Silent when nothing threw.
      const enumerationErrors = new Map<string, string>();
      const rankOpts = {
        backend: printer,
        asmData,
        prototypes,
        symbols,
        contextGlobals,
        ...(ownContextProto ? { ownContextProto } : {}),
        ...(calleeBodies ? { calleeBodies } : {}),
        ...includesOpt,
        onEnumerationError: (variations: readonly string[], error: string) => {
          const step = threwStep(variations);
          if (!enumerationErrors.has(step)) {
            enumerationErrors.set(step, threwLine(name, step, error));
          }
        },
        ...(onProgress ? { onProgress } : {}),
        ...(clock ? { clock } : {}),
      };
      // jobs compile at once; the ranking itself is the same at any count (rank.ts).
      const ranked = await decompileRankedParallel(name, asm, unitTarget, targetObj, {
        ...rankOpts,
        jobs,
        worker: compilers.worker,
      });
      const stamp = sourceStamp(treeBefore, sampleSourceTree(), bakedBuild());
      // Read AFTER the tree sample, which is work this run did and the clock should have charged.
      const phaseReport = clock?.report() ?? '';
      return {
        code: ranked.winner.score.match ? EXIT.clean : EXIT.gaps,
        stdout: ranked.winner.source,
        stderr: rankedStderr({
          targetTrace: runTrace,
          warn,
          ranked,
          enumerationErrors,
          selfDeclared: compilers.selfDeclared() === true,
          phaseReport,
          stamp,
          protoNote:
            protoNote(
              calleeBodyNotesOf(name, asm, unitTarget, {
                prototypes,
                asmData,
                symbols,
                contextGlobals,
                ownContextProto,
                calleeBodies,
                ...includesOpt,
              }),
            ) +
            ownArityNote(
              ownArityNotesOf(name, asm, unitTarget, {
                prototypes,
                asmData,
                symbols,
                contextGlobals,
                ownContextProto,
                calleeBodies,
                ...includesOpt,
              }),
            ),
        }),
      };
    } catch (e) {
      return failureResult(e, runTrace, warn, EXIT.gaps);
    }
  }

  const onGap: OnGap = flags.has('strict') ? 'strict' : 'annotate';
  try {
    const result = decompile(name, asm, unitTarget, {
      backend: printer,
      onGap,
      asmData,
      prototypes,
      symbols,
      contextGlobals,
      ...(ownContextProto ? { ownContextProto } : {}),
      ...(calleeBodies ? { calleeBodies } : {}),
      ...includesOpt,
    });
    // THE ASSUMPTIONS THE SOURCE RESTS ON, on the path that prints no declarations. Every other
    // spelling asmlift emits for a named global — `((T *)&gSym)[i]` — reproduces the target's
    // bytes under ANY declaration of that name, so the source alone is the whole answer. A bare
    // `gSym[i]` is not: it means what the DECLARATION of `gSym` says, and where that shape was
    // derived from the assembly (raise/globalshape.ts) rather than read from a symbol map, the
    // element's SIGNEDNESS in particular is a pick and not a reading — `(u16)gS[i]` over an
    // `extern const s16 gS[]` and `gS[i]` over an `extern const u16 gS[]` compile to the same
    // object under agbcc. The ranked path already states this in `[declared]`; without this line
    // the plain path would hand a user a subscript to paste into a project whose own header may
    // mean something else by it, with nothing said.
    const assumedNote =
      result.assumedSymbols.length === 0
        ? ''
        : `asmlift: [assumed] ${result.assumedSymbols.length} array shape(s) derived from this assembly — the ` +
          `source spells them BARE, so it is about these declarations; check them against your headers:\n` +
          indentedDeclarations(result.assumedSymbols.map((info) => ({ name: info.name, info })));
    // …and THE NAMES REACHED BY ARITHMETIC, beside them. A pool-loaded name is the map answering
    // about an address this machine code carries; a walked one is asmlift adding a displacement to
    // a base address and asking about the result, so the base's ADDRESS in the map decides which
    // cell the bare name touches. Same obligation, different fact to check.
    const walkedNote =
      result.walkedNames.length === 0
        ? ''
        : `asmlift: [walked] ${result.walkedNames.length} name(s) reached by arithmetic off a named address, not ` +
          `read from a pool word — check the base addresses your map gives them:\n` +
          [...new Set(result.walkedNames)].map((n) => `  ${n}\n`).join('');
    // …and THE CALLEE DECLARATIONS A FLOAT CROSSING AN UNDECLARED CALL WAS FITTED (core
    // raise/floathelpers.ts `fitUndeclaredCalls`): `g1(v0)` hands `v0` as the float it is only
    // beside `float g1(float);` — an implicit declaration promotes it to a double — and this path
    // prints no declarations, so it names them here as the ranked path's `[declared]` block does.
    const fittedNote =
      result.fittedCallees.length === 0
        ? ''
        : `asmlift: [fitted] ${result.fittedCallees.length} callee declaration(s) a float crossing the call needs, ` +
          `fitted to this assembly — the source compiles to it only beside them; check them against your headers:\n` +
          indentedDeclarations(result.fittedCallees);
    const stderr =
      runTrace +
      warn +
      result.diagnostics.map((d) => `asmlift: [${d.stage}] ${d.reason}\n`).join('') +
      assumedNote +
      walkedNote +
      fittedNote +
      protoNote(result) +
      ownArityNote(result.ownArityNotes);
    return { code: result.diagnostics.length === 0 ? EXIT.clean : EXIT.gaps, stdout: result.source, stderr };
  } catch (e) {
    return failureResult(e, runTrace, warn, EXIT.gaps);
  }
}

function defaultRead(path: string): Uint8Array {
  return path === '-' ? readFileSync(0) : readFileSync(path);
}

// True only when this module is the process entry point (run as `tsx main.ts` or via the
// package bin), false when it's imported. Both sides are realpath'd: a pnpm bin shim invokes
// this file through the node_modules/@asmlift/cli SYMLINK, so a plain string compare of
// argv[1] against this module's (resolved) URL silently never matches — the CLI would exit 0
// having done nothing.
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href ===
    pathToFileURL(realpathSync(process.argv[1])).href;

if (invokedDirectly) {
  const { code, stdout, stderr } = await runCli(process.argv.slice(2), undefined, undefined, (line) =>
    process.stderr.write(line),
  );
  if (stdout) {
    process.stdout.write(stdout);
  }
  if (stderr) {
    process.stderr.write(stderr);
  }
  process.exit(code);
}
