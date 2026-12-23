import { describe, expect, test } from 'vitest';

import * as targets from '../src/target';
import type { CompilerBehaviors, TargetDescription } from '../src/target';

// EVERY EXPORTED TARGET'S `compilerBehaviors`, written out in full, field by field, grouped as the
// interfaces in target.ts group them. A target that inherits by spread (PPC_MWCC_233 and
// PPC_MWCC_247 take PPC_MWCC's) is written out too, not derived from its base, so a change to one
// base flag fails here once for the base and once for each target that inherits it. That is the
// point: a flag changed for one build reaches every build that shares the description, and this
// table makes the author restate each of them. Flags that `targetFor` changes from the codegen
// flags are not here; codegen-flags.test.ts pins those (`FLAG_MADE`).
const BEHAVIORS: Record<string, CompilerBehaviors> = {
  ARMV4T_AGBCC: {
    pollStoreMotion: 'sinks',
    strictAliasing: true,
    deletesDeadLibcalls: true,
    deletesRedundantStores: true,
    // ControlFlowBehaviors
    coalesceLoopInit: false,
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    hoistsSingleSetArm: true,
    farJumpRelay: { comment: /^@\s*far jump\s*$/ },
    switchBoundCase: 'taken',
    switchArmsFollowLayout: true,
    switchRequiresFrontLoadedTests: true,
    crossJumpsReturnTails: true,
    // FrameLayoutBehaviors
    spillSlotOrder: 'ascending',
    addressTakenArrayOrder: 'ascending',
    addressTakenArrayAlignment: 4,
    columnBeforeRowFrameBase: true,
    stagesOutgoingArgsInFrame: true,
    localsAboveOutgoingArea: true,
    outgoingAreaNeverLoadedFrom: 0,
    oneWordFrameIsTheCapturedObject: true,
    escapedFrameAddressNamesALocal: true,
    stagedStackWordReachesOnlyItsCall: true,
    captureBelowLocalsRebases: true,
    // CallBehaviors
    eightByteReturnScratch: 'r2',
    callThunks: {
      prefix: '_call_via_',
      regs: ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'sl', 'fp', 'ip'],
    },
    aggregateReturn: 'apcs',
    structReturnHandsBackPointer: true,
    forwardsStructReturnDestination: false,
    byValueAggregateArgWords: true,
    discardedReadMayFillArgRegister: true,
    // LoadBehaviors
    narrowParamWitness: 'prologue-extension',
    readsStayWhereWritten: true,
    namedLoadOperandInDefOrder: true,
    evalOrderOperands: true,
    reloadsLocalReread: true,
    narrowStoreConstantTakesLvalueType: true,
    rmwConstantTakesCellSign: true,
    volatileReadsExtendInRegister: true,
    // SpellingBehaviors
    arrayShapeFromStride: true,
    designatedInitializers: true,
    nearBaseSpan: 255,
    foldsConstAddrOffset: true,
    buildsLocalBoundApart: true,
    copiesParamIntoProduct: true,
    farMemberStoreOrder: true,
    farMemberBasePerAccess: { past: 0 },
    narrowMemberStoreDiffers: true,
    foldsPointerAdvance: true,
    pointerIntConversionIsFree: true,
    keepsPointerSumAddend: true,
    reassociatesConstantOperand: 'evaluation-order',
    plainCharSigned: false,
    roundTripsDoubleLiterals: true,
    // AggregateLayoutBehaviors
    aggregateBoundary: 4,
    largestAlignment: 4,
    enumBytes: 4,
    bitfieldPacking: 'contiguous',
    packedAttribute: 'byte',
    staticLayout: { aggregateAlign: 1, stringAlign: 4, zeroScalar: 'data' },
  },
  MIPS_IDO: {
    pollStoreMotion: 'hoists',
    buildsLocalBoundApart: true,
    movesReadsPastBranches: true,
    // ControlFlowBehaviors
    coalesceLoopInit: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    switchAllowsNeqCase: false,
    // FrameLayoutBehaviors
    spillSlotOrder: 'unknown',
    addressTakenArrayOrder: 'descending',
    addressTakenArrayAlignment: 4,
    localsAboveOutgoingArea: true,
    outgoingAreaNeverLoadedFrom: 16,
    captureBelowLocalsRebases: true,
    o32LocalArea: 'above-saved-registers',
    // CallBehaviors
    aggregateReturn: 'memory',
    structReturnHandsBackPointer: true,
    forwardsStructReturnDestination: true,
    byValueAggregateArgWords: true,
    discardedReadMayFillArgRegister: false,
    leavesNoUnreadFloatReturnWrite: true,
    // LoadBehaviors
    narrowParamWitness: 'home-store-and-in-place',
    reloadsLocalReread: false,
    narrowStoreConstantTakesLvalueType: true,
    reloadsAcrossSpellings: true,
    discardsUnusedReadsInto: 'zero',
    // SpellingBehaviors
    farMemberBasePerAccess: { past: 32767 },
    plainCharSigned: false,
    contractsFloatProducts: false,
    roundTripsFloatLiterals: true,
    roundTripsDoubleLiterals: true,
    // AggregateLayoutBehaviors
    aggregateBoundary: 1,
    largestAlignment: 8,
  },
  MIPS_GCC: {
    pollStoreMotion: 'hoists',
    buildsLocalBoundApart: true,
    // ControlFlowBehaviors
    coalesceLoopInit: true,
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    switchRequiresFrontLoadedTests: true,
    crossJumpsReturnTails: true,
    foldsBranchConstantOnTakenEdge: true,
    // FrameLayoutBehaviors
    spillSlotOrder: 'unknown',
    addressTakenArrayOrder: 'ascending',
    addressTakenArrayAlignment: 8,
    localsAboveOutgoingArea: true,
    outgoingAreaNeverLoadedFrom: 16,
    captureBelowLocalsRebases: true,
    o32LocalArea: 'above-outgoing-area',
    // CallBehaviors
    aggregateReturn: 'memory',
    structReturnHandsBackPointer: true,
    forwardsStructReturnDestination: false,
    byValueAggregateArgWords: true,
    discardedReadMayFillArgRegister: true,
    leavesNoUnreadFloatReturnWrite: true,
    // LoadBehaviors
    narrowParamWitness: 'none',
    reloadsLocalReread: false,
    narrowStoreConstantTakesLvalueType: true,
    // SpellingBehaviors
    designatedInitializers: true,
    keepsPointerSumAddend: true,
    reassociatesConstantOperand: 'operand-order',
    plainCharSigned: true,
    contractsFloatProducts: false,
    roundTripsFloatLiterals: true,
    roundTripsDoubleLiterals: true,
    // AggregateLayoutBehaviors
    aggregateBoundary: 1,
    largestAlignment: 8,
    packedAttribute: 'byte',
  },
  PPC_MWCC: {
    keepsInvariantReadsBesideStores: true,
    // ControlFlowBehaviors
    coalesceLoopInit: false,
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    switchBoundCase: 'either',
    switchRequiresFrontLoadedTests: true,
    joinPastReturnsByDefault: true,
    // FrameLayoutBehaviors
    spillSlotOrder: 'unknown',
    localsAboveOutgoingArea: true,
    outgoingAreaNeverLoadedFrom: 8,
    captureBelowLocalsRebases: true,
    linkageLocalArea: 'above-outgoing-area',
    // CallBehaviors
    aggregateReturn: 'svr4',
    structReturnHandsBackPointer: false,
    forwardsStructReturnDestination: false,
    discardedReadMayFillArgRegister: true,
    // LoadBehaviors
    narrowParamWitness: 'prologue-extension',
    reloadsLocalReread: false,
    narrowStoreConstantTakesLvalueType: true,
    discardsUnusedReadsInto: 'r0',
    // SpellingBehaviors
    strictPointerConversions: true,
    plainCharSigned: true,
    contractsFloatProducts: true,
    roundTripsFloatLiterals: true,
    roundTripsDoubleLiterals: 'normal',
    // AggregateLayoutBehaviors
    aggregateBoundary: 1,
    largestAlignment: 8,
    staticLayout: {
      aggregateAlign: 4,
      stringAlign: 4,
      zeroScalar: 'bss',
      uninitOrder: { '.sbss': 'reversed', '.bss': 'first-use' },
    },
  },
  PPC_MWCC_233: {
    keepsInvariantReadsBesideStores: true,
    // ControlFlowBehaviors
    coalesceLoopInit: false,
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    switchBoundCase: 'either',
    switchRequiresFrontLoadedTests: true,
    joinPastReturnsByDefault: true,
    // FrameLayoutBehaviors
    spillSlotOrder: 'unknown',
    localsAboveOutgoingArea: true,
    outgoingAreaNeverLoadedFrom: 8,
    captureBelowLocalsRebases: true,
    linkageLocalArea: 'above-outgoing-area',
    // CallBehaviors
    aggregateReturn: 'svr4',
    structReturnHandsBackPointer: false,
    forwardsStructReturnDestination: false,
    discardedReadMayFillArgRegister: true,
    // LoadBehaviors
    narrowParamWitness: 'prologue-extension',
    reloadsLocalReread: false,
    narrowStoreConstantTakesLvalueType: true,
    discardsUnusedReadsInto: 'r0',
    // SpellingBehaviors
    strictPointerConversions: true,
    plainCharSigned: true,
    contractsFloatProducts: true,
    roundTripsFloatLiterals: true,
    roundTripsDoubleLiterals: 'normal',
    // AggregateLayoutBehaviors
    aggregateBoundary: 1,
    largestAlignment: 8,
    staticLayout: {
      aggregateAlign: 4,
      stringAlign: 4,
      zeroScalar: 'bss',
      uninitOrder: { '.sbss': 'reversed', '.bss': 'first-use' },
    },
  },
  PPC_MWCC_247: {
    keepsInvariantReadsBesideStores: true,
    // ControlFlowBehaviors
    coalesceLoopInit: false,
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    switchBoundCase: 'either',
    switchRequiresFrontLoadedTests: true,
    // FrameLayoutBehaviors
    spillSlotOrder: 'unknown',
    localsAboveOutgoingArea: true,
    outgoingAreaNeverLoadedFrom: 8,
    captureBelowLocalsRebases: true,
    linkageLocalArea: 'above-outgoing-area',
    // CallBehaviors
    aggregateReturn: 'svr4',
    structReturnHandsBackPointer: false,
    forwardsStructReturnDestination: false,
    discardedReadMayFillArgRegister: true,
    // LoadBehaviors
    narrowParamWitness: 'prologue-extension',
    reloadsLocalReread: false,
    narrowStoreConstantTakesLvalueType: true,
    discardsUnusedReadsInto: 'r0',
    // SpellingBehaviors
    strictPointerConversions: true,
    plainCharSigned: true,
    contractsFloatProducts: true,
    roundTripsFloatLiterals: true,
    roundTripsDoubleLiterals: 'normal',
    // AggregateLayoutBehaviors
    aggregateBoundary: 1,
    largestAlignment: 8,
    staticLayout: {
      aggregateAlign: 4,
      stringAlign: 4,
      zeroScalar: 'bss',
      uninitOrder: { '.sbss': 'reversed', '.bss': 'first-use' },
    },
  },
};

const exportedTargets = (): [string, TargetDescription][] =>
  Object.entries(targets).filter(
    (e): e is [string, TargetDescription] =>
      typeof e[1] === 'object' && e[1] !== null && 'compilerBehaviors' in e[1] && 'capabilities' in e[1],
  );

describe("every exported target's compiler behaviors, as its description declares them", () => {
  test('the table names exactly the exported targets', () => {
    expect(
      exportedTargets()
        .map(([name]) => name)
        .sort(),
    ).toEqual(Object.keys(BEHAVIORS).sort());
  });

  // A description written inline in TOOLCHAIN_TARGETS would escape the table, so every toolchain's
  // description must be one of the exported targets above, the same object.
  test('every toolchain decompiles against an exported target', () => {
    const exported = new Set(exportedTargets().map(([, t]) => t));
    for (const [id, tc] of Object.entries(targets.TOOLCHAIN_TARGETS)) {
      expect(exported.has(tc.description), id).toBe(true);
    }
  });

  test.each(exportedTargets())('%s', (name, target) => {
    expect(target.compilerBehaviors).toStrictEqual(BEHAVIORS[name]);
  });
});
