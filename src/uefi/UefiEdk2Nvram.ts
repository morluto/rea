import { Budget } from "../domain/budget.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { formatGuidLittleEndian, guidBytesLittleEndian } from "./UefiGuid.js";
import { UEFI_FIRMWARE_LIMITS } from "../domain/uefi/uefiLimits.js";

const EFI_VARIABLE_GUID = "ddcf3616-3275-4164-98b6-fe85707ffe7d";
const EFI_AUTHENTICATED_VARIABLE_GUID = "aaf32c78-947b-439a-a180-2e144ec37792";

const VARIABLE_STORE_HEADER_BYTES = 28;
const STORE_HEADER_FIELD = { size: 16, format: 20, state: 21 } as const;

const VARIABLE_HEADER_FIELD = { startId: 0, state: 2, attributes: 4 } as const;

const VARIABLE_HEADER_LAYOUT = {
  plain: { nameSize: 8, dataSize: 12, vendorGuid: 16, bytes: 32 },
  authenticated: { nameSize: 36, dataSize: 40, vendorGuid: 44, bytes: 60 },
} as const;
const VARIABLE_DATA_START_ID = 0x55aa;
const VARIABLE_STORE_FORMATTED = 0x5a;
const VARIABLE_STORE_HEALTHY = 0xfe;
const HEADER_ALIGNMENT = 4;

const VAR_STATE = {
  inDeletedTransition: 0xfe,
  deleted: 0xfd,
  headerValidOnly: 0x7f,
  added: 0x3f,
} as const;

const EFI_VARIABLE_GUID_BYTES = guidBytesLittleEndian(EFI_VARIABLE_GUID);
const EFI_AUTHENTICATED_VARIABLE_GUID_BYTES = guidBytesLittleEndian(
  EFI_AUTHENTICATED_VARIABLE_GUID,
);

const EDKII_WORKING_BLOCK_SIGNATURE_GUID =
  "9e58292b-7c68-497d-a0ce-6500fd9f1b95";
const EDKII_WORKING_BLOCK_SIGNATURE_BYTES = guidBytesLittleEndian(
  EDKII_WORKING_BLOCK_SIGNATURE_GUID,
);
const FTW_WORKING_BLOCK_HEADER_BYTES = 32;
const REPORTED_SIGNATURE_MATCHES = 8;

const alignUp = (value: number, alignment: number): number =>
  (value + (alignment - 1)) & ~(alignment - 1);

export type Edk2VariableState =
  | "added"
  | "in-deleted-transition"
  | "deleted"
  | "header-only"
  | "unknown";

const classifyEdk2VariableState = (state: number): Edk2VariableState => {
  if (state === VAR_STATE.added) return "added";
  if (state === (VAR_STATE.added & VAR_STATE.inDeletedTransition))
    return "in-deleted-transition";
  if (
    state === (VAR_STATE.added & VAR_STATE.deleted) ||
    state ===
      (VAR_STATE.added & VAR_STATE.inDeletedTransition & VAR_STATE.deleted)
  )
    return "deleted";
  if (state === VAR_STATE.headerValidOnly) return "header-only";
  return "unknown";
};

export interface Edk2NvramVariable {
  readonly offset: number;
  readonly name: string | null;
  readonly state: Edk2VariableState;
  readonly stateRaw: number;
  readonly attributes: number;
  readonly vendorGuid: string;
  readonly dataOffset: number;
  readonly dataLength: number;
  readonly endOffset: number;
}

export interface Edk2NvramStore {
  readonly offset: number;
  readonly storeGuid: string;
  readonly size: number;
  readonly storeFormat: number;
  readonly storeState: number;
  readonly authenticated: boolean;
  readonly variables: readonly Edk2NvramVariable[];
}

export interface Edk2NvramScan {
  readonly stores: readonly Edk2NvramStore[];
  readonly coverage: "complete" | "partial";
  readonly limitations: readonly string[];
  readonly rejectedSignatures: number;
  readonly absent: boolean;
}

interface OccupiedRange {
  readonly start: number;
  readonly end: number;
}

const rangesOverlap = (left: OccupiedRange, right: OccupiedRange): boolean =>
  left.start < right.end && right.start < left.end;

const rangeOccupied = (
  occupied: readonly OccupiedRange[],
  range: OccupiedRange,
): boolean => occupied.some((entry) => rangesOverlap(entry, range));

const ERASED_BLOCK_BYTES = 65_536;
const ERASED_BLOCK = Buffer.alloc(ERASED_BLOCK_BYTES, 0xff);

const isErasedRange = (
  image: Buffer,
  start: number,
  end: number,
  checkpoint: () => void,
): boolean => {
  for (let cursor = start; cursor < end; cursor += ERASED_BLOCK_BYTES) {
    checkpoint();
    const blockEnd = Math.min(cursor + ERASED_BLOCK_BYTES, end);
    const length = blockEnd - cursor;
    if (image.compare(ERASED_BLOCK, 0, length, cursor, blockEnd) !== 0)
      return false;
  }
  return true;
};

type NameDecode =
  | { kind: "empty" }
  | { kind: "ok"; name: string }
  | { kind: "malformed" }
  | { kind: "budget" };

const readUtf16Name = (
  reader: BinaryReader,
  start: number,
  byteLength: number,
  nameBytes: Budget,
): NameDecode => {
  if (byteLength === 0) return { kind: "empty" };
  if (byteLength < 2 || byteLength % 2 !== 0) return { kind: "malformed" };
  const end = start + byteLength;
  if (end > reader.bytes.length) return { kind: "malformed" };
  if (reader.u16(end - 2) !== 0) return { kind: "malformed" };
  for (let cursor = start; cursor < end - 2; cursor += 2) {
    const unit = reader.u16(cursor);
    if (unit === 0) return { kind: "malformed" };
    if (unit < 0x20 || (unit >= 0xd800 && unit <= 0xdfff))
      return { kind: "malformed" };
  }
  const decodedBytes = byteLength - 2;
  if (!nameBytes.tryCharge(decodedBytes)) return { kind: "budget" };
  return {
    kind: "ok",
    name: reader.bytes.toString("utf16le", start, end - 2),
  };
};

type ParsedEdk2Variable =
  | { kind: "end" }
  | { kind: "erased" }
  | { kind: "invalid"; detail: string }
  | {
      kind: "active";
      variable: Edk2NvramVariable;
      limitation: string | null;
    };

const parseEdk2Variable = (
  reader: BinaryReader,
  offset: number,
  storeEnd: number,
  authenticated: boolean,
  nameBytes: Budget,
): ParsedEdk2Variable => {
  const layout =
    VARIABLE_HEADER_LAYOUT[authenticated ? "authenticated" : "plain"];
  const headerBytes = layout.bytes;
  if (offset + 2 > storeEnd) return { kind: "end" };
  const startId = reader.u16(offset + VARIABLE_HEADER_FIELD.startId);
  if (startId === 0xffff) return { kind: "erased" };
  if (startId !== VARIABLE_DATA_START_ID)
    return {
      kind: "invalid",
      detail: `EDK2 variable at 0x${offset.toString(16)} has StartId 0x${startId.toString(16)} (expected 0x55aa).`,
    };
  if (offset + headerBytes > storeEnd)
    return {
      kind: "invalid",
      detail: `EDK2 variable at 0x${offset.toString(16)} is truncated before its header ends.`,
    };

  const stateRaw = reader.u8(offset + VARIABLE_HEADER_FIELD.state);
  const attributes = reader.u32(offset + VARIABLE_HEADER_FIELD.attributes);
  const nameSize = reader.u32(offset + layout.nameSize);
  const dataSize = reader.u32(offset + layout.dataSize);
  const vendorGuid = formatGuidLittleEndian(
    reader.bytes,
    offset + layout.vendorGuid,
  );
  if (vendorGuid === null)
    return {
      kind: "invalid",
      detail: `EDK2 variable at 0x${offset.toString(16)} has an unreadable VendorGuid.`,
    };

  const nameStart = offset + headerBytes;
  const dataStart = nameStart + nameSize;
  const rawEnd = dataStart + dataSize;
  if (
    nameSize > storeEnd - nameStart ||
    dataSize > storeEnd - dataStart ||
    rawEnd > storeEnd
  )
    return {
      kind: "invalid",
      detail: `EDK2 variable at 0x${offset.toString(16)} declares NameSize/DataSize beyond the store.`,
    };

  const decoded = readUtf16Name(reader, nameStart, nameSize, nameBytes);
  let name: string | null = null;
  let limitation: string | null = null;
  if (decoded.kind === "ok") name = decoded.name;
  else if (decoded.kind === "malformed")
    limitation = `EDK2 variable at 0x${offset.toString(16)} has a malformed UTF-16LE name.`;
  else if (decoded.kind === "budget")
    limitation = `EDK2 decoded variable-name budget ${UEFI_FIRMWARE_LIMITS.decodedBytes} bytes reached at 0x${offset.toString(16)}.`;

  return {
    kind: "active",
    variable: {
      offset,
      name,
      state: classifyEdk2VariableState(stateRaw),
      stateRaw,
      attributes,
      vendorGuid,
      dataOffset: dataStart,
      dataLength: dataSize,
      endOffset: alignUp(rawEnd, HEADER_ALIGNMENT),
    },
    limitation,
  };
};

interface Edk2StoreWalk {
  readonly reader: BinaryReader;
  readonly maxStores: number;
  readonly checkpoint: () => void;
  readonly records: Budget;
  readonly nameBytes: Budget;
  readonly occupied: OccupiedRange[];
  readonly stores: Edk2NvramStore[];
  readonly noteOmission: (detail: string) => void;
  readonly noteRejected: (detail: string) => void;
  readonly noteCaveat: (detail: string) => void;
  stop: boolean;
}

const storeCaveats = (offset: number, storeState: number): string[] => [
  ...(storeState === VARIABLE_STORE_HEALTHY
    ? []
    : [
        `EDK2 store at 0x${offset.toString(16)} has State 0x${storeState.toString(16)}, not HEALTHY (0xfe); EDK2 treats this store as invalid and would not read its variables.`,
      ]),
  ...(offset % HEADER_ALIGNMENT === 0
    ? []
    : [
        `EDK2 store at 0x${offset.toString(16)} is not ${HEADER_ALIGNMENT}-byte aligned; variable positions assume HEADER_ALIGN applies to image offsets.`,
      ]),
];

const walkStoreVariables = (
  walk: Edk2StoreWalk,
  offset: number,
  storeEnd: number,
  authenticated: boolean,
): { readonly variables: Edk2NvramVariable[]; readonly claimedEnd: number } => {
  const { reader, checkpoint, records, nameBytes, noteOmission } = walk;
  const image = reader.bytes;
  const variables: Edk2NvramVariable[] = [];
  let cursor = offset + VARIABLE_STORE_HEADER_BYTES;
  let claimedEnd = cursor;
  while (cursor < storeEnd) {
    checkpoint();
    if (cursor + 2 > storeEnd) {
      if (isErasedRange(image, cursor, storeEnd, checkpoint))
        claimedEnd = storeEnd;
      else
        noteOmission(
          `EDK2 store at 0x${offset.toString(16)} has a non-erased one-byte suffix at 0x${cursor.toString(16)}.`,
        );
      break;
    }
    if (!records.tryCharge(1)) {
      noteOmission(
        `Structural record limit ${UEFI_FIRMWARE_LIMITS.scanRecords} reached at EDK2 variable 0x${cursor.toString(16)}.`,
      );
      walk.stop = true;
      break;
    }
    const parsed = parseEdk2Variable(
      reader,
      cursor,
      storeEnd,
      authenticated,
      nameBytes,
    );
    if (parsed.kind === "erased") {
      if (isErasedRange(image, cursor, storeEnd, checkpoint))
        claimedEnd = storeEnd;
      else {
        noteOmission(
          `EDK2 store at 0x${offset.toString(16)} has a non-erased suffix after 0xffff at 0x${cursor.toString(16)}.`,
        );
        claimedEnd = Math.max(claimedEnd, cursor + 2);
      }
      break;
    }
    if (parsed.kind === "end") break;
    if (parsed.kind === "invalid") {
      noteOmission(parsed.detail);
      break;
    }
    if (parsed.limitation !== null) noteOmission(parsed.limitation);
    variables.push(parsed.variable);
    claimedEnd = Math.max(claimedEnd, parsed.variable.endOffset);
    cursor = parsed.variable.endOffset;
  }
  return { variables, claimedEnd };
};

const collectStoreAt = (
  walk: Edk2StoreWalk,
  offset: number,
  authenticated: boolean,
): void => {
  const { reader, checkpoint, records, occupied, stores, noteOmission } = walk;
  const image = reader.bytes;
  checkpoint();
  if (walk.stop) return;
  if (!records.tryCharge(1)) {
    noteOmission(
      `Structural record limit ${UEFI_FIRMWARE_LIMITS.scanRecords} reached at EDK2 store candidate 0x${offset.toString(16)}.`,
    );
    walk.stop = true;
    return;
  }
  if (
    rangeOccupied(occupied, {
      start: offset,
      end: offset + VARIABLE_STORE_HEADER_BYTES,
    })
  )
    return;
  if (offset + VARIABLE_STORE_HEADER_BYTES > image.length) {
    noteOmission(
      `EDK2 ${authenticated ? "gEfiAuthenticatedVariableGuid" : "gEfiVariableGuid"} signature at 0x${offset.toString(16)} is truncated: ${String(image.length - offset)} of ${String(VARIABLE_STORE_HEADER_BYTES)} variable-store header bytes are present.`,
    );
    return;
  }
  const storeFormat = reader.u8(offset + STORE_HEADER_FIELD.format);
  const storeState = reader.u8(offset + STORE_HEADER_FIELD.state);
  const declaredSize = reader.u32(offset + STORE_HEADER_FIELD.size);
  if (
    storeFormat !== VARIABLE_STORE_FORMATTED ||
    declaredSize < VARIABLE_STORE_HEADER_BYTES
  ) {
    walk.noteRejected(
      `EDK2 ${authenticated ? "gEfiAuthenticatedVariableGuid" : "gEfiVariableGuid"} signature at 0x${offset.toString(16)} is not a formatted variable-store header (Format 0x${storeFormat.toString(16)}, Size 0x${declaredSize.toString(16)}); its bytes were not walked as variables.`,
    );
    return;
  }
  const storeGuid = formatGuidLittleEndian(image, offset);
  if (storeGuid === null) return;
  if (stores.length >= walk.maxStores) {
    noteOmission(
      `Stopped after ${walk.maxStores} EDK2 variable stores; additional stores exist.`,
    );
    walk.stop = true;
    return;
  }

  const available = image.length - offset;
  const storeEnd = offset + Math.min(declaredSize, available);
  for (const caveat of storeCaveats(offset, storeState))
    walk.noteCaveat(caveat);
  if (declaredSize > available)
    noteOmission(
      `EDK2 store at 0x${offset.toString(16)} declares size 0x${declaredSize.toString(16)} but only 0x${available.toString(16)} bytes remain; reporting readable extent.`,
    );
  const { variables, claimedEnd } = walkStoreVariables(
    walk,
    offset,
    storeEnd,
    authenticated,
  );

  occupied.push({ start: offset, end: Math.min(storeEnd, claimedEnd) });
  stores.push({
    offset,
    storeGuid,
    size: declaredSize,
    storeFormat,
    storeState,
    authenticated,
    variables,
  });
};

const noteFaultTolerantWriteQueues = (
  reader: BinaryReader,
  checkpoint: () => void,
  note: (detail: string) => void,
): void => {
  const image = reader.bytes;
  let reported = 0;
  for (
    let hit = image.indexOf(EDKII_WORKING_BLOCK_SIGNATURE_BYTES, 0);
    hit >= 0 && reported < REPORTED_SIGNATURE_MATCHES;
    hit = image.indexOf(EDKII_WORKING_BLOCK_SIGNATURE_BYTES, hit + 1)
  ) {
    checkpoint();
    const queueStart = hit + FTW_WORKING_BLOCK_HEADER_BYTES;
    if (queueStart >= image.length) break;
    const flags = reader.u8(hit + 20);
    const reservedErased =
      (flags & 0xfc) === 0xfc &&
      reader.u8(hit + 21) === 0xff &&
      reader.u8(hit + 22) === 0xff &&
      reader.u8(hit + 23) === 0xff;
    const queueSize = BigInt.asUintN(64, reader.i64(hit + 24));
    if (
      !reservedErased ||
      queueSize === 0n ||
      queueSize > BigInt(image.length - queueStart)
    )
      continue;
    if (image[queueStart] === 0xff) continue;
    reported += 1;
    note(
      `EDK2 fault-tolerant-write working block at 0x${hit.toString(16)} holds write records. REA does not replay them or reconstruct a store from the FTW spare area, so a store interrupted mid-reclaim may be reported from its stale copy.`,
    );
  }
};

export const scanEdk2VariableStores = (
  image: Buffer,
  maxStores: number,
  checkpoint: () => void = () => {},
  records: Budget = new Budget(UEFI_FIRMWARE_LIMITS.scanRecords),
): Edk2NvramScan => {
  const stores: Edk2NvramStore[] = [];
  const limitations: string[] = [];
  let partial = false;
  let rejectedSignatures = 0;
  const keep = (detail: string): void => {
    if (limitations.length < UEFI_FIRMWARE_LIMITS.limitationLines)
      limitations.push(detail);
  };
  const reader = new BinaryReader(image, true, "EDK2 variable store");
  const walk: Edk2StoreWalk = {
    reader,
    maxStores,
    checkpoint,
    records,
    nameBytes: new Budget(UEFI_FIRMWARE_LIMITS.decodedBytes),
    occupied: [],
    stores,
    noteOmission: (detail) => {
      partial = true;
      keep(detail);
    },
    noteRejected: (detail) => {
      rejectedSignatures += 1;
      if (rejectedSignatures <= REPORTED_SIGNATURE_MATCHES) keep(detail);
    },
    noteCaveat: keep,
    stop: false,
  };

  let nextAuth = image.indexOf(EFI_AUTHENTICATED_VARIABLE_GUID_BYTES, 0);
  let nextPlain = image.indexOf(EFI_VARIABLE_GUID_BYTES, 0);
  while (!walk.stop) {
    const authValid = nextAuth >= 0;
    const plainValid = nextPlain >= 0;
    if (!authValid && !plainValid) break;
    checkpoint();
    if (authValid && (!plainValid || nextAuth <= nextPlain)) {
      const hit = nextAuth;
      nextAuth = image.indexOf(EFI_AUTHENTICATED_VARIABLE_GUID_BYTES, hit + 1);
      collectStoreAt(walk, hit, true);
    } else {
      const hit = nextPlain;
      nextPlain = image.indexOf(EFI_VARIABLE_GUID_BYTES, hit + 1);
      collectStoreAt(walk, hit, false);
    }
  }

  if (rejectedSignatures > REPORTED_SIGNATURE_MATCHES)
    keep(
      `${rejectedSignatures - REPORTED_SIGNATURE_MATCHES} further EDK2 store signatures are not formatted variable-store headers.`,
    );
  noteFaultTolerantWriteQueues(reader, checkpoint, keep);

  return {
    stores,
    coverage: partial ? "partial" : "complete",
    limitations,
    rejectedSignatures,
    absent: stores.length === 0 && !partial && rejectedSignatures === 0,
  };
};
