// Reproduction shell scripts for one benchmark function (an artifact row), copied from the
// Function Explorer. Both call the tool directly with every parameter commented. The m2c script
// heredoc-embeds the exact inputs the benchmark fed m2c (normalized asm incl. data sections,
// context header). The asmlift script is benchmark-grade: a `pnpm bench target` pre-step builds
// the target object + a decomp.yaml carrying the benchmark's own compile command, then the
// plain CLI decompiles the embedded input and --score-against ranks candidates against it.
import { type FunctionResult, moduleOf } from '@asmlift/bench-schema';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  MODULE_MAP_DIR,
  REAL_DIR,
  type RealManifest,
  loadCompleteManifests,
  vendoredContextPath,
  vendoredMapFile,
} from '../cases/manifests';
import { M2C_PINNED_COMMIT as M2C_COMMIT } from '../config';
import { disasmToM2c, m2cTarget } from '../eval/m2c-normalizer';

// ── real-tier provenance preambles (comments only — nothing here executes) ────────────────
// The committed manifests are part of the dataset, so the generator can name each project's
// pinned fork/branch and the vendored symbol map without any checkout present.
let manifestCache: Map<string, RealManifest> | null = null;
function manifestFor(project: string): RealManifest | null {
  manifestCache ??= new Map(loadCompleteManifests().map((m) => [m.project, m]));
  return manifestCache.get(project) ?? null;
}

const mapShaCache = new Map<string, string | null>();
/** sha256 of the DECOMPRESSED vendored symbol-map JSON — the map's identity across machines
 *  (the .gz bytes vary with compressor settings; the JSON is byte-stable by construction). The
 *  MAP THE ROW WAS READ WITH: for a row in a REL module, the module's, not the project's. */
function vendoredMapSha(project: string, module: string | undefined): string | null {
  const p = vendoredMapFile(join(REAL_DIR, 'tu', project), module);
  let sha = mapShaCache.get(p);
  if (sha === undefined) {
    sha = existsSync(p)
      ? createHash('sha256')
          .update(gunzipSync(readFileSync(p)))
          .digest('hex')
      : null;
    mapShaCache.set(p, sha);
  }
  return sha;
}

/** The full checkout recipe for a real row: the PINNED benchmark branch of the project's fork
 *  (provenance base + one integration commit), the build, and — sidecar projects — the derived
 *  symbols ELF. Comments only: the vendored inputs below keep the script itself checkout-free. */
function checkoutRecipe(fn: FunctionResult): string {
  const man = fn.tier === 'real' ? manifestFor(fn.project) : null;
  if (!man) {
    return '';
  }
  const dir = man.repoDir;
  return `

# This function's decomp project — the PINNED benchmark branch (provenance base + one
# integration commit). Not needed to run this script (inputs are embedded/vendored); to
# rebuild the project itself:
#   git clone --branch ${man.branch} https://github.com/${man.repo}.git ${dir}
#   make -C ${dir}${
    man.elfMake
      ? `
#   make -C ${dir} ${man.elfMake}   # derive the symbols ELF (DWARF types-sidecar)`
      : ''
  }`;
}

/** Whether this row's script must load the project's symbol map (the row was measured with
 *  it, and the committed manifest names the checkout dir the script's placeholder points at). */
function usesSymbolMap(fn: FunctionResult): boolean {
  return fn.tier === 'real' && Boolean(fn.asmlift.symbolMap) && manifestFor(fn.project) !== null;
}

/** Whether this row's map is AUTHORED in the dataset rather than derived from a project ELF —
 *  the synthetic tier's map-fed rows. `bench target` writes that map beside target.o and names
 *  it in the generated decomp.yaml (tools.asmlift.symbols), so the script needs no checkout and
 *  no PROJECT_PATH; what it must NOT do is stay silent about a map, because a map-less
 *  reproduction of one of these rows answers a different question than the row. */
function usesAuthoredMap(fn: FunctionResult): boolean {
  return fn.tier === 'synthetic' && Boolean(fn.asmlift.symbolMap);
}

/** The symbol-map provenance note for a real row (asmlift script only — the map is asmlift's
 *  analogue of m2c's context input). Map rows also declare the PROJECT_PATH placeholder here:
 *  step 1 grafts that checkout's tools.asmlift.elf into the scoring config, so the CLI loads
 *  the same map the benchmark fed this function. */
function symbolsNote(fn: FunctionResult): string {
  if (usesAuthoredMap(fn)) {
    return `
# SYMBOLS: this row ran WITH a symbol map, and unlike a real row's it is AUTHORED — the
# benchmark's synthetic dataset hand-writes it (apps/benchmark/dataset/synthetic.ts), because
# these rows exercise rules that only fire when a map declares a bitfield member, a sized
# pointer member or an array's rank, and there is no project ELF to derive one from. Step 1
# writes that same map next to target.o as symbols.json and names it in the generated
# decomp.yaml (tools.asmlift.symbols), so this run loads exactly what the row was measured
# with. No checkout is involved.`;
  }
  if (fn.tier !== 'real') {
    return '';
  }
  if (usesSymbolMap(fn)) {
    const module = moduleOf(fn.addr);
    const blob = module === undefined ? 'symbols.json.gz' : `${MODULE_MAP_DIR}/${module}.json.gz`;
    const rel = `apps/benchmark/dataset/real/tu/${fn.project}/${blob}`;
    const sha = vendoredMapSha(fn.project, module);
    return `
# SYMBOLS: this row ran WITH ${
      module === undefined
        ? "the project's symbol map (names + declaration shapes derived\n# from the ELF its decomp.yaml names)"
        : `module ${module}'s symbol map (the module's own symbols over the\n# base ELF's globals — this function lives in a REL module, and its code names the module's\n# symbols)`
    }, vendored at ${rel}
#   sha256 of the decompressed map JSON: ${sha ?? 'unavailable (vendored blob not present)'}
# Set PROJECT_PATH to your BUILT checkout of the project above (clone recipe in the comments);
# step 1 then points the scoring config at the checkout's decomp.yaml (tools.asmlift.elf) —
# the CLI loads the same map, so this run reproduces the row's named spellings. A missing
# checkout/ELF warns and runs map-less (output may then differ from the row).${
      module === undefined
        ? ''
        : `
# Step 3 passes --module ${module}: the CLI then reads that module's ELF, which the build writes
# beside the one decomp.yaml names, and places its sections instead of collapsing them onto 0x0.`
    }
PROJECT_PATH='/path/to/${manifestFor(fn.project)!.repoDir}'`;
  }
  return `
# (no symbols needed: this row ran without a project symbol map.)`;
}

/** One bash-array element with its explanatory comment, comment column aligned. A long flag
 *  must still get ≥1 space before `#` — a glued `flag#comment` is NOT a comment in bash and
 *  feeds the comment words to the tool as arguments. */
function flagLine(flag: string, comment: string): string {
  return `  ${flag.padEnd(Math.max(24, flag.length + 1))}# ${comment}`;
}

/** The m2c input for this function: agbcc `.s` verbatim (ARM); the harness's objdump→GNU-as
 *  normalization otherwise, fed the published `objdump -s -r -t` dump so jump tables and
 *  anonymous constants emit exactly as they did in the benchmark. */
function m2cInput(fn: FunctionResult): string {
  if (fn.isa === 'arm') {
    return fn.targetAsm;
  }
  try {
    return disasmToM2c(fn.targetAsm, fn.isa, fn.sym, fn.asmDump);
  } catch {
    return fn.targetAsm; // unparseable stored asm: embed verbatim rather than hide the function
  }
}

export function m2cScript(fn: FunctionResult): string {
  const asmNote =
    fn.isa === 'arm'
      ? '# The exact agbcc `.s` text the benchmark fed m2c, verbatim.'
      : `# The benchmark's objdump→GNU-as normalization of this function's disassembly (m2c cannot
# read raw objdump), including the jump-table/const data sections recovered from the target
# object — the exact text the benchmark fed m2c.`;
  return `#!/usr/bin/env bash
# Reproduce m2c on \`${fn.sym}\` — benchmark function ${fn.id}.
set -euo pipefail

# m2c checkout (https://github.com/matt-kempster/m2c); the benchmark pins commit ${M2C_COMMIT.slice(0, 7)}:
#   git clone https://github.com/matt-kempster/m2c && git -C m2c checkout ${M2C_COMMIT}
M2C_PATH='/path/to/m2c'${
    fn.ctxRef
      ? `
# asmlift checkout — this function's context is the project's own vendored preprocessor
# output, stored in the repo (referenced rather than embedded — it can be hundreds of KB):
ASMLIFT_PATH='/path/to/asmlift'`
      : ''
  }

${asmNote}
cat > in.s <<'ASM_INPUT'
${m2cInput(fn).trimEnd()}
ASM_INPUT
${
  fn.ctxRef
    ? `
# The project context the benchmark passed via --context: the VERBATIM vendored blob — this
# function's translation unit run through the project's own preprocessor without the function, and
# nothing added (where that preprocessor is CodeWarrior's, every other function body is removed too,
# because m2c reads only declarations and cannot parse CodeWarrior's inline asm). How much that is
# varies by project (a full header tree for some, a handful of typedefs for others); the file below
# is the exact bytes, so read it rather than this comment.${
        fn.ctxProto
          ? `
# One line is appended: the function's own prototype, and ONLY because the project's headers do
# not declare it and the row's asmlift \`--proto\` already carries the same void-ness. It is
# derived from that field, never from the reference source.`
          : ''
      }
gunzip -kc "$ASMLIFT_PATH/${fn.ctxRef}" > ctx.h${
        fn.ctxProto
          ? `
cat >> ctx.h <<'CTX_PROTO'
${fn.ctxProto}
CTX_PROTO`
          : ''
      }
`
    : fn.ctx
      ? `
# The exact context header the benchmark passed via --context.${
          fn.tier === 'real'
            ? `
# This row's unit is C++, whose own context m2c's C parser cannot read. So m2c is given, as C, the
# declarations of the callees asmlift's lift read from that context — the same facts asmlift is
# given as --proto below, through m2c's own channel — after the row's hand-written declarations,
# where it has any. Everything else the project declares reaches asmlift as a symbol map and does
# not reach m2c on this row.`
            : usesAuthoredMap(fn)
              ? `
# Prototypes AND the declarations of this row's authored symbol map. The synthetic tier measures
# COLD recovery and is symmetric by construction, so a row that hands asmlift a map hands m2c the
# same map: the block above is that map rendered to C by asmlift's own declaration renderer, not a
# second hand-written claim beside it. What the row measures is the reference SOURCE's spelling,
# which is in neither channel — see the asmlift script's --config for the map's own JSON.`
              : `
# Prototypes only — no struct or global layouts. The synthetic tier measures COLD recovery and is
# symmetric by construction: these are the same facts asmlift is given as --proto hints, and
# neither tool is given a project.`
        }
cat > ctx.h <<'CTX_INPUT'
${fn.ctx.trimEnd()}
CTX_INPUT
`
      : `
# (This function ran with NO context header — the benchmark fed m2c the assembly alone.)
`
}
args=(
${flagLine(`--target ${m2cTarget(fn.compiler, fn.language)}`, "ISA + compiler dialect (selects m2c's code-shape assumptions)")}
${flagLine(`--function ${fn.sym}`, 'the symbol to decompile from in.s')}${
    fn.ctx || fn.ctxRef
      ? `
${flagLine('--context ctx.h', fn.ctxRef ? 'the project context header written above' : fn.tier === 'real' ? "this row's callee declarations, above" : 'the prototype header written above')}`
      : ''
  }
${flagLine('--no-cache', "bypass m2c's on-disk cache — always a fresh run")}
)
${
  fn.m2c.receiverRenamed === undefined
    ? `python3 "$M2C_PATH/m2c.py" "\${args[@]}" in.s`
    : `# m2c's C++ target spells the implicit receiver \`this\`, a KEYWORD in the dialect this row
# compiles in, so the benchmark judged the row on m2c's output with that receiver renamed — and the
# renamed text is what the row publishes. The rename is this one substitution, and nothing else in
# the output is touched; drop the pipe to read m2c's own words.
python3 "$M2C_PATH/m2c.py" "\${args[@]}" in.s | perl -pe 's/\\bthis\\b/${fn.m2c.receiverRenamed}/g'`
}
`;
}

export function asmliftScript(fn: FunctionResult): string {
  const asmKind = fn.isa === 'arm' ? 'agbcc `.s`' : '`objdump -d --no-show-raw-insn`';
  const dumpBlock = fn.asmDump
    ? `

# The target object's objdump -s -r -t dump — the data sections (jump tables, anonymous
# constants) the text-only disassembly lacks; the benchmark recovered them from the object.
cat > dump.txt <<'DUMP_INPUT'
${fn.asmDump.trimEnd()}
DUMP_INPUT`
    : '';
  const protoBlock = fn.proto
    ? `

# The prototypes the benchmark fed asmlift: its callees' arities, void-ness and declared types.
cat > proto.json <<'PROTO_INPUT'
${JSON.stringify(fn.proto, null, 2)}
PROTO_INPUT`
    : '';
  // The declarations the benchmark read this row's globals and callees from: the row's vendored unit
  // context, which is not always the scoring rung step 1 writes as ctx.i.
  const declarations = fn.tier === 'real' ? vendoredContextPath(fn.project, fn.sym) : undefined;
  const declarationsBlock = declarations
    ? `

# The project declarations the benchmark lifted this row against (asmlift's --context): the row's
# vendored unit context, VERBATIM. What it declares decides spellings, e.g. a member of a struct
# array the project declares is spelled through that array. It is not always the scoring rung
# step 1 writes as ctx.i, which can be smaller.
gunzip -kc "$ASMLIFT_PATH/${declarations}" > declarations.i`
    : '';
  const realNote =
    fn.tier === 'real'
      ? `
# (real tier: candidates are scored INSIDE a project context — step 1 materializes ONE rung of
# the benchmark's scoring ladder next to target.o as ctx.i, and the generated decomp.yaml
# concatenates it ahead of every candidate. That rung is the first one THIS ROW'S PUBLISHED SOURCE
# compiles in — usually the vendored context, and always the first, richest rung on a row
# asmlift declined — while the harness walks the ladder PER CANDIDATE. So this reproduces the
# row; it does not reproduce a CHANGED asmlift, whose new candidate the frozen context may refuse
# where the harness scores it in a context-free rung (or, on a row frozen in a context-free rung,
# may name a project type that rung does not declare). See docs/ranked-repro.md, "What this
# vehicle does NOT reproduce".)`
      : '';
  return `#!/usr/bin/env bash
# Reproduce asmlift on \`${fn.sym}\` — benchmark function ${fn.id}.
set -euo pipefail

# asmlift checkout — run \`pnpm install\` there once, with this function's toolchain available
# (\`pnpm bench setup\` fetches bench-owned toolchains + pinned project checkouts;
# apps/benchmark/README lists the env-var overrides; .github/workflows/benchmark.yml shows a
# complete from-scratch setup):
ASMLIFT_PATH='/path/to/asmlift'${checkoutRecipe(fn)}${symbolsNote(fn)}

# ── Step 1: scoring inputs ───────────────────────────────────────────────────
# Builds this function's target object (content-cached) and writes a decomp.yaml whose compile
# command is the benchmark's own toolchain invocation — what --score-against compiles with. That
# command carries the flags the target and every candidate compile with, and step 1 prints them:
# ${fn.tier === 'real' ? "the flags of this function's unit, copied from the project's build" : `${fn.toolchain}'s canonical flags`}.${
    usesSymbolMap(fn)
      ? `
# --project-root grafts the checkout's tools.asmlift.elf (the symbol map) into that decomp.yaml.`
      : usesAuthoredMap(fn)
        ? `
# It also writes this row's authored symbol map as symbols.json and names it in that
# decomp.yaml (tools.asmlift.symbols), which is how the CLI loads the map the row was
# measured with.`
        : ''
  }
# (progress goes to stderr so the script's stdout stays purely the decompiled source)
pnpm --dir "$ASMLIFT_PATH" bench target ${fn.id} --out "$PWD"${
    usesSymbolMap(fn) ? ' --project-root "$PROJECT_PATH"' : ''
  } 1>&2

# ── Step 2: the input the benchmark fed asmlift, verbatim ────────────────────
# The exact ${asmKind} text.
cat > in.asm <<'ASM_INPUT'
${fn.targetAsm.trimEnd()}
ASM_INPUT${dumpBlock}${protoBlock}${declarationsBlock}

# ── Step 3: decompile + benchmark-grade scoring ──────────────────────────────${realNote}
args=(
${flagLine('in.asm', 'input: the disassembly text above')}
${flagLine(`--target ${fn.toolchain}`, 'frontend + target description (ISA, calling convention, compiler idioms)')}
${flagLine(`--name ${fn.sym}`, 'the symbol to decompile (multi-function input selects by name)')}${
    fn.asmDump
      ? `
${flagLine('--asm-data dump.txt', 'the data sections above (jump-table/const recovery)')}`
      : ''
  }${
    fn.proto
      ? `
${flagLine('--proto proto.json', 'the prototype hints above (callee arities / void-ness)')}`
      : ''
  }
${flagLine('--config decomp.yaml', 'the compile command from step 1')}${
    declarations
      ? `
${flagLine('--context declarations.i', 'the project declarations above')}`
      : ''
  }${
    moduleOf(fn.addr) === undefined
      ? ''
      : `
${flagLine(`--module ${moduleOf(fn.addr)}`, "the REL module this function lives in: its ELF is the row's symbol map")}`
  }
${flagLine('--score-against target.o', 'rank the candidates, objdiff-score each; exit 0 only on byte-exact')}
)
# the checkout's own asmlift bin — the BUILT bundle, not the repo's TypeScript sources run
# through a loader. That build output is gitignored, so a fresh clone's first \`pnpm install\`
# cannot create this link (it warns \`Failed to create bin … ENOENT\` and skips it): run
# \`pnpm --filter @asmlift/cli build\` in the checkout, then \`pnpm install\` again.
"$ASMLIFT_PATH/node_modules/.bin/asmlift" "\${args[@]}"
`;
}
