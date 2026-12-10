import { configDefaults, defineConfig } from 'vitest/config';

import { hostRunsI386Elf } from './packages/toolchains/src/native';

// The TOOLCHAIN-BOUND matching suites (packages/cli/test/matching): decompile → recompile with the
// real agbcc/IDO/KMC/mwcc toolchains → objdiff. They shell out to the compilers via synchronous
// spawnSync, so they get their OWN run, and how many files run at once depends on the host:
//   • A host that runs i386 ELF itself (`hostRunsI386Elf`) compiles natively, and one fork leaves
//     the other cores idle: the suite runs on TWO forks there. Measured on a 4-core, 8 GB host:
//     241 s on one fork, 125–137 s on two (five runs, three with the files shuffled), with a
//     process-tree peak that does not rise (1.55 GB on one, 1.39–1.56 GB on two); three forks
//     gave 100 s at 1.79 GB, so two is the count that costs no memory. What the forks write is
//     their own or identical: candidate scratch directories are `mkdtemp`, the pooled containers
//     are named by their mounts and tolerate a lost creation race, and the candidate store takes
//     concurrent writers as it does across bench shards. A reference object lives in a directory
//     keyed by its flags and source (`contentShareableDir`), and a few one-line references are
//     built by more than one file: each build writes the same bytes, as it does across bench
//     shards, but not atomically, so two files building one reference at the same instant is the
//     one overlap left — not seen in those runs.
//   • Any other host compiles in i386/qemu-emulated Docker, kept fully serial: emulated compiles
//     are single-threaded and CPU-heavy; running several at once just thrashes one CPU, ballooning
//     each from seconds to minutes past the timeout — serial is both correct and, for emulated
//     compiles, faster wall-clock.
//   • vitest.worker-yield.ts lets the worker read its runner's replies between tests, so a file of
//     compiles holds the thread one test at a time. A single test whose own compiles block past
//     vitest's fixed 60 s worker↔main RPC deadline still raises "Timeout calling onTaskUpdate";
//     `dangerouslyIgnoreUnhandledErrors` keeps that from failing a run whose files all passed. A
//     run that lost its fork over it still fails scripts/gate-vitest.sh, which counts the files.
// `maxForks` is read before `--maxWorkers`, so the gate script's own worker count does not widen
// it, and vitest.memory-admission.ts prices the run at the forks it starts.
// Run via `pnpm test` (which runs the default offline config first, then this one).
const twoForks = hostRunsI386Elf();

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/cli/test/matching/**/*.test.ts'],
    // native-parity compares the native and container paths of the 32-bit toolchains, so it has
    // nothing to compare on a host that runs no i386 ELF — it is not collected there, rather than
    // collected and skipped, which this suite's gate would rightly count as a failure (vitest's own
    // default exclusions are kept: setting `exclude` replaces them)
    exclude: [
      ...configDefaults.exclude,
      ...(hostRunsI386Elf() ? [] : ['packages/cli/test/matching/native-parity.test.ts']),
    ],
    // refuse loudly (naming the remedy) when the native agbcc/IDO toolchains are absent,
    // instead of failing cryptically once per fixture — see the file's header comment
    // + candcache-gate.ts: this suite may never be SERVED a cached candidate object, so it forces
    // the cross-run cache into `verify` mode (compile anyway, audit the store) and fails the run
    // on any stored-vs-fresh disagreement. Read that file's header for what it does and does NOT
    // cover — today the suite compiles almost entirely through @asmlift/toolchains, which does not
    // use the cache at all, so this is forward defence rather than a gate over the match
    // assertions.
    // the memory admission check first: a refused run starts nothing (vitest.memory-admission.ts)
    globalSetup: [
      './vitest.memory-admission.ts',
      'packages/cli/test/matching/global-setup.ts',
      'packages/cli/test/matching/candcache-gate.ts',
    ],
    setupFiles: ['./vitest.worker-yield.ts', './vitest.scratch.ts'],
    fileParallelism: twoForks,
    poolOptions: { forks: twoForks ? { singleFork: false, maxForks: 2, minForks: 1 } : { singleFork: true } },
    testTimeout: 240_000,
    hookTimeout: 240_000,
    dangerouslyIgnoreUnhandledErrors: true,
  },
});
