import { sha256Hex } from "../../kernel/sha256Hex.js";
import type { z } from "zod";
import { parseAnalysisInput } from "../AnalysisInput.js";
import type {
  AnalysisExecution,
  AnalysisOperationPort,
  ExecutionOptions,
} from "../../ports/AnalysisProvider.js";
import {
  attributeHardwareAccess,
  summarizeHardwarePeripheralInteractions,
  type AnalyzedInstructionReference,
  type HardwareAccessAttribution,
  type HardwarePeripheralBlockSummary,
} from "../../domain/firmware/hardwarePeripheralAttribution.js";
import type { HardwareArchitecture } from "../../domain/firmware/hardwareMemoryMap.js";
import {
  formatAmbiguousPeripheralCandidates,
  hardwareProfileFromDevicetree,
  lookupCustomPeripheral,
  parseCmsisSvd,
  type CustomHardwareProfile,
} from "../../domain/firmware/hardwareCustomProfile.js";
import {
  controllerNameBasis,
  hardwareClaimsForBlocks,
  unsettledBoardFacts,
  type ControllerNameBasis,
} from "../../domain/firmware/hardwareFactBasis.js";
import {
  boardDriversForControllers,
  type BoardDriver,
} from "../../domain/firmware/boardDriverLayer.js";
import type { DriverPeripheralRecovery } from "../../domain/firmware/driverPeripheralReverse.js";
import { hardwareClaimsFromImage } from "../../domain/firmware/imageHardwareDecode.js";
import {
  lookupBoardMemoryWindow,
  lookupBoardProfile,
  unboundBoardDevices,
  type BoardDeviceAttachment,
  type BoardId,
  type BoardMemoryWindow,
} from "../../domain/firmware/boardPeripheralProfile.js";
import {
  detectSocPlatform,
  lookupSocPeripheral,
  resolveSocRegisterAlias,
  resolveSocRegisterAliasTarget,
  socPlatformForEspChipId,
  socPlatformForUf2FamilyId,
  type SocPlatform,
  type SocPlatformMatchCandidate,
} from "../../domain/firmware/socPeripheralDatabase.js";
import {
  reconstructProcedureHardwareInputSchema,
  type BoardMemoryAccess,
  type HardwarePeripheralReconstruction,
  type HardwareProducingSource,
  type ReconstructedPeripheralBlock,
  type ReconstructProcedureHardwareInput,
} from "../../domain/firmware/hardwarePeripheralReconstructionSchema.js";
import type { HardwareReconstructionPartialObservation } from "../../domain/firmware/hardwareReconstructionPartial.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
  type AnalysisResourceConstraintError,
  cancelledBy,
  isAborted,
} from "../../domain/analysisErrorCore.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import { xmlElementDepthConstraint } from "../../domain/xmlDocument.js";
import { err, ok, type Result } from "../../domain/result.js";
import { procedureReferencesSchema } from "../../domain/native/procedureReferences.js";

export interface ReconstructHardwareOptions {
  readonly subjectSha256?: string | null;
  readonly customProfile?: CustomHardwareProfile | null;
  readonly espChipId?: number;
  readonly uf2FamilyId?: number;
}

const leadingSocPlatforms = (
  candidates: readonly SocPlatformMatchCandidate[],
): readonly SocPlatformMatchCandidate[] => {
  const topCount = candidates[0]?.matchedCount;
  if (topCount === undefined) return [];
  return candidates.filter((candidate) => candidate.matchedCount === topCount);
};

/**
 * Settle on a catalog only when two observed facts hold: it is the single
 * catalog with the most matched addresses, and it explains at least half of
 * the addresses any catalog recognizes. The half rule is a majority over the
 * observed, catalog-recognized addresses, not a calibrated probability: below
 * it, most recognized accesses fall outside the leader's map, so no platform
 * is selected. Compare the exact counts; the rounded `confidence` field is for
 * display only.
 */
const chooseDetectedSocPlatform = (
  candidates: readonly SocPlatformMatchCandidate[],
): SocPlatform | null => {
  const leaders = leadingSocPlatforms(candidates);
  const leader = leaders[0];
  if (
    leaders.length !== 1 ||
    leader === undefined ||
    leader.matchedCount * 2 < leader.totalAddresses
  ) {
    return null;
  }
  return leader.platform;
};

const unresolvedSocPlatformLimitation = (
  candidates: readonly SocPlatformMatchCandidate[],
): string | null => {
  const leaders = leadingSocPlatforms(candidates);
  if (leaders.length < 2) return null;
  const names = leaders.map((candidate) => candidate.platform).join(", ");
  return `SoC platform is unresolved because ${names} share the highest peripheral match count`;
};

interface IndexedMemoryWindow {
  readonly start: bigint;
  readonly end: bigint;
  prefixMaxEnd: bigint;
  readonly order: number;
  readonly window: BoardMemoryWindow;
}

const buildMemoryWindowIndex = (
  windows: readonly BoardMemoryWindow[],
): readonly IndexedMemoryWindow[] => {
  const indexed: IndexedMemoryWindow[] = windows.map((window, order) => ({
    start: window.baseAddressValue,
    end: window.baseAddressValue + BigInt(window.sizeBytes),
    prefixMaxEnd: 0n,
    order,
    window,
  }));
  indexed.sort((a, b) =>
    a.start !== b.start ? (a.start < b.start ? -1 : 1) : a.order - b.order,
  );
  let maxEnd = 0n;
  for (const entry of indexed) {
    if (entry.end > maxEnd) maxEnd = entry.end;
    entry.prefixMaxEnd = maxEnd;
  }
  return indexed;
};

const findIndexedMemoryWindow = (
  indexed: readonly IndexedMemoryWindow[],
  address: bigint,
): BoardMemoryWindow | null => {
  if (indexed.length === 0) return null;
  let lo = 0;
  let hi = indexed.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (indexed[mid]!.start <= address) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let best: IndexedMemoryWindow | undefined;
  for (let i = candidateIdx; i >= 0; i -= 1) {
    const entry = indexed[i]!;
    if (entry.prefixMaxEnd <= address) break;
    if (address < entry.end) {
      if (best === undefined || entry.order < best.order) best = entry;
    }
  }
  return best?.window ?? null;
};

const applyMatchedMemoryWindow = (
  attribution: HardwareAccessAttribution,
  matched: BoardMemoryWindow,
): HardwareAccessAttribution => ({
  ...attribution,
  regionKind: matched.kind,
  regionName: matched.name,
  isMmio: false,
});

const promoteTiedCatalogMmio = (
  attribution: HardwareAccessAttribution,
  tiedLeaders: readonly SocPlatformMatchCandidate[],
): HardwareAccessAttribution => {
  if (attribution.isMmio || tiedLeaders.length < 2) return attribution;
  const hits = tiedLeaders.flatMap((leader) => {
    const hit =
      lookupSocPeripheral(attribution.addressValue, leader.platform) ??
      resolveSocRegisterAlias(attribution.addressValue, leader.platform)
        ?.peripheral ??
      null;
    return hit === null ? [] : [hit];
  });
  if (hits.length !== tiedLeaders.length) return attribution;
  const uniqueBases = new Set(hits.map((hit) => hit.baseAddressValue));
  const firstBase = hits[0]?.baseAddressValue;
  const blockBaseValue =
    uniqueBases.size === 1 && firstBase !== undefined
      ? firstBase
      : attribution.addressValue & ~0xfffn;
  return {
    ...attribution,
    regionKind: "peripheral_mmio",
    regionName: "Peripheral MMIO",
    isMmio: true,
    peripheralBlockBase: `0x${blockBaseValue.toString(16)}`,
    peripheralBlockOffset: `0x${(attribution.addressValue - blockBaseValue).toString(16)}`,
    controllerId: null,
    controllerName: null,
    controllerBasis: "observed_address",
  };
};

const sortAttachments = (
  items: readonly BoardDeviceAttachment[],
): BoardDeviceAttachment[] =>
  [...items].sort((left, right) => {
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });

interface EnrichDeviceIndex {
  readonly customByControllerId: ReadonlyMap<
    string,
    readonly BoardDeviceAttachment[]
  >;
  readonly boardByPeripheralName: ReadonlyMap<
    string,
    readonly BoardDeviceAttachment[]
  >;
}

const appendAll = <T>(target: T[], items: readonly T[]): void => {
  for (const item of items) target.push(item);
};

const appendIndexedDevice = (
  index: Map<string, BoardDeviceAttachment[]>,
  key: string,
  device: BoardDeviceAttachment,
): void => {
  const list = index.get(key);
  if (list !== undefined) list.push(device);
  else index.set(key, [device]);
};

const buildEnrichDeviceIndex = (
  activeDevices: readonly BoardDeviceAttachment[],
  customProfile: CustomHardwareProfile | null,
): EnrichDeviceIndex => {
  const customDeviceIds = new Set(
    (customProfile?.devices ?? []).map((device) => device.id),
  );
  const customBindingByDeviceId =
    customProfile?.deviceBindings !== undefined
      ? new Map(
          customProfile.deviceBindings.map((binding) => [
            binding.deviceId,
            binding.controllerId,
          ]),
        )
      : null;
  const customByControllerId = new Map<string, BoardDeviceAttachment[]>();
  const boardByPeripheralName = new Map<string, BoardDeviceAttachment[]>();
  for (const device of activeDevices) {
    if (customDeviceIds.has(device.id)) {
      const controllerKey =
        customBindingByDeviceId !== null
          ? customBindingByDeviceId.get(device.id)
          : device.peripheralName;
      if (controllerKey !== null && controllerKey !== undefined) {
        appendIndexedDevice(customByControllerId, controllerKey, device);
      }
      continue;
    }
    if (device.peripheralName !== null) {
      appendIndexedDevice(boardByPeripheralName, device.peripheralName, device);
    }
  }
  return { customByControllerId, boardByPeripheralName };
};

interface EnrichBlockContext {
  readonly activePlatform: SocPlatform | null;
  readonly customProfile: CustomHardwareProfile | null;
  readonly deviceIndex: EnrichDeviceIndex;
  readonly activeDrivers: readonly BoardDriver[];
  readonly limitations: string[];
}

const enrichBlock = (
  block: HardwarePeripheralBlockSummary,
  ctx: EnrichBlockContext,
): ReconstructedPeripheralBlock => {
  const matchedNames = new Set<string>();
  const matchedCustomControllerIds = new Set<string>(
    block.controllerId != null ? [block.controllerId] : [],
  );
  const matchedSocNames = new Set<string>();
  let primaryBus: string | null = null;
  let blockBasis: ControllerNameBasis = controllerNameBasis(false);

  for (const addr of block.uniqueAddresses) {
    const socDef =
      ctx.activePlatform !== null
        ? (lookupSocPeripheral(addr, ctx.activePlatform) ??
          resolveSocRegisterAlias(addr, ctx.activePlatform)?.peripheral ??
          null)
        : null;
    if (socDef !== null) {
      matchedSocNames.add(socDef.name);
    }

    const rawAddr = BigInt(addr);
    const directCustomHit =
      ctx.customProfile !== null
        ? lookupCustomPeripheral(rawAddr, ctx.customProfile)
        : null;
    const aliasTarget =
      directCustomHit === null && ctx.activePlatform !== null
        ? resolveSocRegisterAliasTarget(rawAddr, ctx.activePlatform)
        : null;
    const customHit =
      directCustomHit ??
      (ctx.customProfile !== null && aliasTarget !== null
        ? lookupCustomPeripheral(
            aliasTarget.canonicalAddressValue,
            ctx.customProfile,
          )
        : null);
    if (customHit !== null && customHit.kind === "matched") {
      matchedNames.add(customHit.peripheral.name);
      matchedCustomControllerIds.add(
        customHit.peripheral.controllerId ?? customHit.peripheral.name,
      );
      primaryBus = customHit.peripheral.bus;
      blockBasis = "explicit_profile";
      continue;
    }
    if (customHit !== null && customHit.kind === "ambiguous") {
      const names = formatAmbiguousPeripheralCandidates(
        customHit.candidates,
      ).join(", ");
      ctx.limitations.push(
        `Address ${addr} matches overlapping custom profile windows (${names}); controller name left unresolved.`,
      );
      continue;
    }
    if (socDef !== null) {
      matchedNames.add(socDef.name);
      primaryBus = socDef.bus;
      if (blockBasis === "observed_address") blockBasis = "chip_manual";
    }
  }

  const matchedDevices: BoardDeviceAttachment[] = [];
  for (const controllerId of matchedCustomControllerIds) {
    const attached = ctx.deviceIndex.customByControllerId.get(controllerId);
    if (attached !== undefined) appendAll(matchedDevices, attached);
  }
  for (const socName of matchedSocNames) {
    const attached = ctx.deviceIndex.boardByPeripheralName.get(socName);
    if (attached !== undefined) appendAll(matchedDevices, attached);
  }

  return {
    ...block,
    socPeripheralName:
      matchedNames.size > 0 ? Array.from(matchedNames).sort().join(", ") : null,
    socPeripheralNameBasis: blockBasis,
    socPeripheralBus: primaryBus,
    boardDevices: sortAttachments(matchedDevices),
    boardDrivers: boardDriversForControllers(
      ctx.activeDrivers,
      matchedSocNames,
    ),
  };
};

const resolveSelectedSocPlatform = (
  explicitPlatform: SocPlatform | null,
  options: ReconstructHardwareOptions | undefined,
  limitations: string[],
): SocPlatform | null => {
  const espResolved =
    options?.espChipId === undefined
      ? undefined
      : socPlatformForEspChipId(options.espChipId);
  if (options?.espChipId !== undefined && espResolved === null) {
    limitations.push(
      `ESP chip_id 0x${options.espChipId.toString(16).padStart(4, "0")} has no built-in SoC peripheral catalog.`,
    );
  }

  const uf2Resolved =
    options?.uf2FamilyId === undefined
      ? undefined
      : socPlatformForUf2FamilyId(options.uf2FamilyId);
  if (options?.uf2FamilyId !== undefined && uf2Resolved === null) {
    limitations.push(
      `UF2 family_id 0x${options.uf2FamilyId.toString(16).padStart(8, "0")} has no built-in SoC peripheral catalog.`,
    );
  }

  if (
    espResolved !== undefined &&
    espResolved !== null &&
    uf2Resolved !== undefined &&
    uf2Resolved !== null &&
    espResolved !== uf2Resolved
  ) {
    limitations.push(
      `Container hints disagree (${espResolved} vs ${uf2Resolved}); keeping caller platform selection only.`,
    );
    return explicitPlatform;
  }

  const containerPlatform = espResolved ?? uf2Resolved ?? null;
  if (
    explicitPlatform !== null &&
    containerPlatform !== null &&
    explicitPlatform !== containerPlatform
  ) {
    limitations.push(
      `Container metadata selects ${containerPlatform}, which disagrees with caller platform ${explicitPlatform}; preserving caller platform ${explicitPlatform}.`,
    );
    return explicitPlatform;
  }
  return explicitPlatform ?? containerPlatform;
};

const normalizeDigest = (digest: string | null | undefined): string | null => {
  const normalized = digest?.trim().toLowerCase();
  return normalized ? normalized : null;
};

/**
 * Reconstruct hardware peripheral interactions from a set of analyzed instruction references.
 * Pure deterministic domain workflow for offline and provider-decoupled analysis.
 */
export const reconstructHardwareFromReferences = (
  references: readonly AnalyzedInstructionReference[],
  architecture: HardwareArchitecture,
  procedure = "detached",
  platform: SocPlatform | null = null,
  board: BoardId | null = null,
  subjectSha256OrOptions?: string | ReconstructHardwareOptions | null,
): HardwarePeripheralReconstruction => {
  const options: ReconstructHardwareOptions | undefined =
    typeof subjectSha256OrOptions === "string" ||
    subjectSha256OrOptions === null
      ? { subjectSha256: subjectSha256OrOptions }
      : subjectSha256OrOptions;
  const limitations: string[] = [];
  const selectedPlatform = resolveSelectedSocPlatform(
    platform,
    options,
    limitations,
  );
  const customProfile = options?.customProfile ?? null;
  const subjectSha256 = normalizeDigest(options?.subjectSha256);
  const boardProfile = board === null ? null : lookupBoardProfile(board);
  const expectedImageSha256 = normalizeDigest(boardProfile?.imageSha256);
  const boardApplies =
    boardProfile !== null &&
    (selectedPlatform === null || selectedPlatform === boardProfile.soc);

  if (
    boardProfile !== null &&
    selectedPlatform !== null &&
    selectedPlatform !== boardProfile.soc
  ) {
    limitations.push(
      `Board ${boardProfile.id} targets ${boardProfile.soc}; platform ${selectedPlatform} does not match, so board devices were not applied.`,
    );
  }

  const capturedImageApplies =
    boardApplies &&
    boardProfile !== null &&
    expectedImageSha256 !== null &&
    subjectSha256 !== null &&
    subjectSha256 === expectedImageSha256;

  if (
    boardApplies &&
    boardProfile !== null &&
    expectedImageSha256 !== null &&
    subjectSha256 !== expectedImageSha256
  ) {
    limitations.push(
      subjectSha256 === null
        ? `Captured reference image drivers and observations for board ${boardProfile.id} (${expectedImageSha256}) were not applied because the analyzed firmware image digest is unknown.`
        : `Captured reference image drivers and observations for board ${boardProfile.id} apply only to image ${expectedImageSha256}, not analyzed image ${subjectSha256}.`,
    );
  }

  const candidateAddresses = references.map((r) => r.target_address);
  const detectedPlatforms =
    selectedPlatform === null && customProfile === null
      ? detectSocPlatform(candidateAddresses, architecture)
      : [];
  const tie = unresolvedSocPlatformLimitation(detectedPlatforms);
  if (tie !== null) limitations.push(tie);

  const boardDetection =
    boardProfile === null
      ? undefined
      : detectedPlatforms.find(
          (candidate) => candidate.platform === boardProfile.soc,
        );
  const leadingDetection = detectedPlatforms[0];
  if (
    boardApplies &&
    boardProfile !== null &&
    leadingDetection !== undefined &&
    leadingDetection.platform !== boardProfile.soc &&
    leadingDetection.matchedCount > (boardDetection?.matchedCount ?? 0)
  ) {
    limitations.push(
      `Observed addresses prefer ${leadingDetection.platform} (${leadingDetection.matchedCount} of ${leadingDetection.totalAddresses}). Board ${boardProfile.id} still uses ${boardProfile.soc}.`,
    );
  }

  const activePlatform =
    selectedPlatform ??
    (boardApplies && boardProfile !== null
      ? boardProfile.soc
      : customProfile === null
        ? chooseDetectedSocPlatform(detectedPlatforms)
        : null);

  const memoryWindows: readonly BoardMemoryWindow[] = [
    ...(customProfile?.memory ?? []),
    ...(boardApplies && boardProfile !== null ? boardProfile.memory : []),
  ];
  const tiedLeaders =
    activePlatform === null && customProfile === null
      ? leadingSocPlatforms(detectedPlatforms)
      : [];

  const attributions: HardwareAccessAttribution[] = [];
  const indexedMemoryWindows = buildMemoryWindowIndex(memoryWindows);
  const accessCountByWindowId = new Map<string, number>();
  const recordMemoryWindowAccess = (windowId: string): void => {
    accessCountByWindowId.set(
      windowId,
      (accessCountByWindowId.get(windowId) ?? 0) + 1,
    );
  };

  for (const ref of references) {
    const attributed = attributeHardwareAccess(
      ref,
      architecture,
      activePlatform,
      customProfile,
    );
    if (!attributed.ok) {
      limitations.push(
        `Failed to attribute reference to ${ref.target_address}: ${attributed.error}`,
      );
      continue;
    }
    const matchedWindow = findIndexedMemoryWindow(
      indexedMemoryWindows,
      attributed.value.addressValue,
    );
    const boardWindowId =
      boardProfile !== null
        ? (lookupBoardMemoryWindow(boardProfile, attributed.value.addressValue)
            ?.id ?? null)
        : null;
    if (boardWindowId !== null) recordMemoryWindowAccess(boardWindowId);
    if (matchedWindow !== null && matchedWindow.id !== boardWindowId) {
      recordMemoryWindowAccess(matchedWindow.id);
    }
    if (matchedWindow !== null) {
      attributions.push(
        applyMatchedMemoryWindow(attributed.value, matchedWindow),
      );
      continue;
    }
    attributions.push(promoteTiedCatalogMmio(attributed.value, tiedLeaders));
  }

  if (customProfile !== null) appendAll(limitations, customProfile.limitations);
  if (boardApplies && boardProfile !== null) {
    appendAll(limitations, boardProfile.limitations);
  }

  const activeDevices: readonly BoardDeviceAttachment[] = [
    ...(customProfile?.devices ?? []),
    ...(boardApplies && boardProfile !== null ? boardProfile.devices : []),
  ];
  const activeDrivers: readonly BoardDriver[] =
    capturedImageApplies && boardProfile !== null ? boardProfile.drivers : [];
  const activeRecoveries: readonly DriverPeripheralRecovery[] =
    capturedImageApplies && boardProfile !== null
      ? boardProfile.driverRecoveries
      : [];

  const summary = summarizeHardwarePeripheralInteractions(
    attributions,
    architecture,
  );
  const enrichCtx: EnrichBlockContext = {
    activePlatform,
    customProfile,
    deviceIndex: buildEnrichDeviceIndex(activeDevices, customProfile),
    activeDrivers,
    limitations,
  };
  const peripheralBlocks = summary.peripheralBlocks.map((block) =>
    enrichBlock(block, enrichCtx),
  );

  const boardMemory: BoardMemoryAccess[] = memoryWindows.map((item) => ({
    id: item.id,
    name: item.name,
    kind: item.kind,
    baseAddress: item.baseAddress,
    sizeBytes: item.sizeBytes,
    accessCount: accessCountByWindowId.get(item.id) ?? 0,
    evidence: item.evidence,
  }));

  const unbound = [
    ...(customProfile !== null
      ? customProfile.devices.filter((d) => d.peripheralName === null)
      : []),
    ...(boardApplies && boardProfile !== null
      ? unboundBoardDevices(boardProfile)
      : []),
  ];

  const imageClaims =
    capturedImageApplies && boardProfile?.imageObservations != null
      ? hardwareClaimsFromImage(boardProfile.imageObservations)
      : [];

  const customSourceTag =
    customProfile === null
      ? null
      : `${customProfile.sourceKind}:${customProfile.id}${
          customProfile.sourceSha256 !== null
            ? `@${customProfile.sourceSha256}`
            : ""
        }`;

  return {
    procedure,
    architecture,
    platform: selectedPlatform,
    ...(customProfile === null
      ? {}
      : {
          customProfile: {
            id: customProfile.id,
            sourceKind: customProfile.sourceKind,
            sourceSha256: customProfile.sourceSha256,
          },
        }),
    producingSource: null,
    board: boardProfile?.id ?? null,
    boardMcu:
      boardApplies && boardProfile !== null
        ? boardProfile.mcu
        : (customProfile?.model ?? null),
    boardMemory,
    boardUnboundDevices: unbound,
    boardDrivers: [...activeDrivers],
    ...(activeRecoveries.length === 0
      ? {}
      : { driverRecoveries: [...activeRecoveries] }),
    totalReferencesExamined: summary.totalReferencesExamined,
    mmioAccessCount: summary.mmioAccessCount,
    nonMmioAccessCount: summary.nonMmioAccessCount,
    peripheralBlocks,
    attributions,
    detectedPlatforms,
    unsettledFacts:
      activeDevices.length > 0 ? unsettledBoardFacts(activeDevices) : [],
    hardwareClaims: [
      ...hardwareClaimsForBlocks({
        blocks: peripheralBlocks.map((block) => ({
          blockBase: block.blockBase,
          matched: block.socPeripheralNameBasis === "chip_manual",
          basis: block.socPeripheralNameBasis,
          addresses:
            block.socPeripheralNameBasis === "explicit_profile" &&
            customSourceTag !== null
              ? [...block.uniqueAddresses, customSourceTag]
              : block.uniqueAddresses,
        })),
        devices: activeDevices,
        drivers: activeDrivers.map((driver) => ({
          id: driver.id,
          evidence: driver.evidence,
          linked: driver.linkage === "linked_in_image",
        })),
      }),
      ...imageClaims,
    ],
    limitations,
  };
};

const HARDWARE_RECONSTRUCTION = "reconstruct_procedure_hardware_interactions";

const producingSourceFrom = (
  execution: AnalysisExecution,
): HardwareProducingSource => ({
  subjectSha256: execution.subject?.sha256 ?? null,
  subjectPath: execution.subject?.path ?? null,
  providerId: execution.provider.id,
  evidenceId: execution.evidenceId ?? null,
  evidenceLinks:
    execution.sourceEvidence?.map((item) => item.evidence_id) ?? [],
});

const retainedReconstruction = (
  result: HardwarePeripheralReconstruction,
  source: HardwareProducingSource,
): HardwareReconstructionPartialObservation => ({
  kind: "hardware-peripheral-reconstruction",
  procedure: result.procedure,
  subjectSha256: source.subjectSha256,
  providerId: source.providerId,
  evidenceId: source.evidenceId,
  evidenceLinks: source.evidenceLinks,
  blocks: result.peripheralBlocks.map((block) => ({
    blockBase: block.blockBase,
    controller: block.socPeripheralName ?? null,
    addresses: [...block.uniqueAddresses],
  })),
});

const SVD_ALLOWANCE_SPECS: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly kind: "input" | "parser" | "work";
      readonly unit: string;
    }
  >
> = {
  max_svd_xml_chars: {
    name: "The CMSIS-SVD XML input allowance",
    kind: "input",
    unit: "characters",
  },
  max_svd_expanded_chars: {
    name: "The CMSIS-SVD expanded text allowance",
    kind: "parser",
    unit: "characters",
  },
  max_svd_expanded_registers: {
    name: "The CMSIS-SVD expanded register allowance",
    kind: "parser",
    unit: "registers",
  },
  max_svd_expansion_steps: {
    name: "The CMSIS-SVD expansion step allowance",
    kind: "work",
    unit: "steps",
  },
};

const DEFAULT_SVD_ALLOWANCE_SPEC = {
  name: "The CMSIS-SVD XML node allowance",
  kind: "parser" as const,
  unit: "nodes",
};

const svdFixedAllowance = (
  boundaryName: string,
  maximum: number,
): ReturnType<typeof fixedAllowanceOptions> => {
  const spec = SVD_ALLOWANCE_SPECS[boundaryName] ?? DEFAULT_SVD_ALLOWANCE_SPEC;
  return fixedAllowanceOptions(spec.name, spec.kind, {
    limit: maximum,
    unit: spec.unit,
    narrowing:
      "Pass a smaller or scoped svd_xml document, or omit svd_xml and select a built-in platform or board profile.",
  });
};

const validateHardwareProfileInputs = (
  input: ReconstructProcedureHardwareInput,
): Result<
  CustomHardwareProfile | null,
  AnalysisInputError | AnalysisResourceConstraintError
> => {
  if (input.board !== undefined && input.platform !== undefined) {
    const selectedBoard = lookupBoardProfile(input.board);
    if (selectedBoard !== null && selectedBoard.soc !== input.platform) {
      return err(
        new AnalysisInputError(HARDWARE_RECONSTRUCTION, undefined, [
          {
            path: ["board"],
            reason: "invalid_value",
            message: `Board ${input.board} targets ${selectedBoard.soc}, which does not match platform ${input.platform}.`,
          },
        ]),
      );
    }
  }
  if (input.svd_xml !== undefined && input.devicetree !== undefined) {
    return err(
      new AnalysisInputError(HARDWARE_RECONSTRUCTION, undefined, [
        {
          path: ["svd_xml"],
          reason: "invalid_value",
          message: "Pass either svd_xml or devicetree, not both.",
        },
      ]),
    );
  }
  if (input.svd_xml !== undefined) {
    const svdSha256 = sha256Hex(input.svd_xml);
    const parsedSvd = parseCmsisSvd(input.svd_xml, { sha256: svdSha256 });
    if (!parsedSvd.ok) {
      const depthError = xmlElementDepthConstraint(
        HARDWARE_RECONSTRUCTION,
        undefined,
        parsedSvd.error,
      );
      if (depthError !== undefined) return err(depthError);
      if (isParseLimit(parsedSvd.error, "cmsis-svd")) {
        const { name, maximum } = parsedSvd.error.failure.limit;
        const resource =
          name === "max_svd_expanded_chars" || name === "max_svd_xml_chars"
            ? "memory"
            : "capacity";
        return err(
          parseLimitConstraint(
            HARDWARE_RECONSTRUCTION,
            resource,
            parsedSvd.error,
            svdFixedAllowance(name, maximum),
          ),
        );
      }
      return err(
        new AnalysisInputError(HARDWARE_RECONSTRUCTION, undefined, [
          {
            path: ["svd_xml"],
            reason: "invalid_value",
            message: parsedSvd.error.message,
          },
        ]),
      );
    }
    return ok(parsedSvd.value);
  }
  if (input.devicetree !== undefined) {
    const parsedDtb = hardwareProfileFromDevicetree(input.devicetree);
    if (!parsedDtb.ok) {
      return err(
        new AnalysisInputError(HARDWARE_RECONSTRUCTION, undefined, [
          {
            path: ["devicetree"],
            reason: "invalid_value",
            message: parsedDtb.error,
          },
        ]),
      );
    }
    return ok(parsedDtb.value);
  }
  return ok(null);
};

const analyzedReferences = (
  references: z.infer<typeof procedureReferencesSchema>["references"],
): AnalyzedInstructionReference[] =>
  references.flatMap((edge) => {
    const kind = edge.kind;
    if (kind.available && (kind.call || kind.jump) && !kind.data) return [];
    return [
      {
        target_address: edge.target_address,
        source_address: edge.source_address,
        read: kind.available ? kind.read : null,
        write: kind.available ? kind.write : null,
        data: kind.available ? kind.data : null,
        call: kind.available ? kind.call : false,
        jump: kind.available ? kind.jump : false,
        ...(kind.available && typeof kind.operand_index === "number"
          ? { operand_index: kind.operand_index }
          : {}),
        provenance: kind.available ? kind.provenance : null,
      },
    ];
  });

const keepFailure = (
  failure: AnalysisError,
  signal: AbortSignal | undefined,
): Result<HardwarePeripheralReconstruction, AnalysisError> => {
  if (isAborted(signal)) {
    failure.retainSecondaryFailure(
      cancelledBy(HARDWARE_RECONSTRUCTION, signal),
    );
  }
  return err(failure);
};

/**
 * High-level application workflow: Reconstruct hardware peripheral interactions for a given procedure.
 */
export const reconstructProcedureHardwareInteractions = async (
  analysis: AnalysisOperationPort,
  parameters: unknown,
  options?: ExecutionOptions,
): Promise<Result<HardwarePeripheralReconstruction, AnalysisError>> => {
  const signal = options?.signal;
  const parsed = parseAnalysisInput(
    HARDWARE_RECONSTRUCTION,
    parameters,
    reconstructProcedureHardwareInputSchema,
    signal,
  );
  if (!parsed.ok) return parsed;

  const customProfile = validateHardwareProfileInputs(parsed.value);
  if (!customProfile.ok) return customProfile;

  const {
    procedure,
    architecture,
    platform,
    board,
    esp_chip_id,
    uf2_family_id,
  } = parsed.value;

  const execution = await analysis.execute(
    "procedure_references",
    { procedure, direction: "outgoing" },
    { ...options, retainEvidence: true },
  );
  if (!execution.ok) return keepFailure(execution.error, signal);

  const parsedReferences = procedureReferencesSchema.safeParse(
    execution.value.result,
  );
  if (!parsedReferences.success) {
    return keepFailure(
      new AnalysisOutputError(
        "procedure_references",
        "Procedure references output did not match expected reference edge schema",
      ),
      signal,
    );
  }

  const source = producingSourceFrom(execution.value);
  const reconstructed = reconstructHardwareFromReferences(
    analyzedReferences(parsedReferences.data.references),
    architecture,
    procedure,
    platform ?? null,
    board ?? null,
    {
      subjectSha256: source.subjectSha256,
      customProfile: customProfile.value,
      ...(esp_chip_id === undefined ? {} : { espChipId: esp_chip_id }),
      ...(uf2_family_id === undefined ? {} : { uf2FamilyId: uf2_family_id }),
    },
  );
  const result = {
    ...reconstructed,
    producingSource: source,
    limitations: [...execution.value.limitations, ...reconstructed.limitations],
  };
  if (isAborted(signal)) {
    return err(
      cancelledBy(HARDWARE_RECONSTRUCTION, signal, {
        partialObservation: retainedReconstruction(result, source),
      }),
    );
  }
  return ok(result);
};
