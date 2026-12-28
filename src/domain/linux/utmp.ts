import { BinaryReader } from "../binaryContainer.js";
import { ok, type Result } from "../result.js";
import { decodeStrictUtf8, isStrictUtf8 } from "../strictUtf8.js";

const RESERVED_BYTES = 20;

const LINE_BYTES = 32;
const ID_BYTES = 4;
const USER_BYTES = 32;
const HOST_BYTES = 256;

const TYPE_OFFSET = 0;
const PID_OFFSET = 4;
const LINE_OFFSET = 8;
const ID_OFFSET = LINE_OFFSET + LINE_BYTES;
const USER_OFFSET = ID_OFFSET + ID_BYTES;
const HOST_OFFSET = USER_OFFSET + USER_BYTES;
const EXIT_TERMINATION_OFFSET = HOST_OFFSET + HOST_BYTES;
const EXIT_CODE_OFFSET = EXIT_TERMINATION_OFFSET + 2;
const SESSION_OFFSET = EXIT_CODE_OFFSET + 2;
const ADDRESS_V6_FIELDS = 4;

export const UTMP_FORMAT = "utmp";

export type UtmpSource = "utmp" | "wtmp" | "btmp";

export const UTMP_TYPES = {
  EMPTY: 0,
  RUN_LVL: 1,
  BOOT_TIME: 2,
  NEW_TIME: 3,
  OLD_TIME: 4,
  INIT_PROCESS: 5,
  LOGIN_PROCESS: 6,
  USER_PROCESS: 7,
  DEAD_PROCESS: 8,
  ACCOUNTING: 9,
} as const;

const UTMP_TYPE_NAMES = new Map<number, string>(
  Object.entries(UTMP_TYPES).map(([name, value]) => [value, name]),
);

export interface UtmpFormatProfile {
  readonly name:
    | "glibc-time32"
    | "glibc-time32-be"
    | "glibc-time32-unsigned"
    | "glibc-time32-unsigned-be"
    | "glibc-time64"
    | "glibc-time64-be"
    | "musl-time64"
    | "musl-time64-be";
  readonly recordBytes: number;
  readonly byteOrder: "little" | "big";
  readonly sessionBytes: 4 | 8;
  readonly sessionPadBytes: 0 | 4;
  readonly sessionPadBefore: boolean;
  readonly timeBytes: 4 | 8;
  readonly timestampSecondsUnsigned?: true;
  readonly addressSigned: boolean;
  readonly reservedMemberName: string;
}

type UtmpLayout = Omit<
  UtmpFormatProfile,
  "name" | "byteOrder" | "sessionPadBefore"
>;

const endianProfiles = (
  name: Exclude<UtmpFormatProfile["name"], `${string}-be`>,
  layout: UtmpLayout,
): readonly UtmpFormatProfile[] =>
  (["little", "big"] as const).map((byteOrder) =>
    Object.freeze({
      ...layout,
      name: byteOrder === "big" ? `${name}-be` : name,
      byteOrder,
      sessionPadBefore: byteOrder === "big" && layout.sessionPadBytes !== 0,
    }),
  );

const glibcTime32Layout: UtmpLayout = {
  recordBytes: 384,
  sessionBytes: 4,
  sessionPadBytes: 0,
  timeBytes: 4,
  addressSigned: true,
  reservedMemberName: "__glibc_reserved",
};

export const UTMP_FORMAT_PROFILES: readonly UtmpFormatProfile[] = Object.freeze(
  [
    ...endianProfiles("glibc-time32", glibcTime32Layout),
    ...endianProfiles("glibc-time64", {
      recordBytes: 400,
      sessionBytes: 8,
      sessionPadBytes: 0,
      timeBytes: 8,
      addressSigned: true,
      reservedMemberName: "__glibc_reserved",
    }),
    ...endianProfiles("musl-time64", {
      recordBytes: 400,
      sessionBytes: 4,
      sessionPadBytes: 4,
      timeBytes: 8,
      addressSigned: false,
      reservedMemberName: "__unused",
    }),
    ...endianProfiles("glibc-time32-unsigned", {
      ...glibcTime32Layout,
      timestampSecondsUnsigned: true,
    }),
  ],
);

export interface UtmpRecord {
  readonly fileOffset: number;
  readonly type: number;
  readonly typeName: string | null;
  readonly pid: number | null;
  readonly line: string | null;
  readonly id: string | null;
  readonly user: string | null;
  readonly host: string | null;
  readonly exitTermination: number | null;
  readonly exitCode: number | null;
  readonly session: number | null;
  readonly timestampSeconds: number | null;
  readonly timestampMicroseconds: number | null;
  readonly addressV6: readonly number[];
  readonly undecodedFields: readonly UndecodedField[];
  readonly coverage: UtmpCoverage;
}

export interface UtmpCoverage {
  readonly complete: boolean;
  readonly missing: readonly string[];
}

export type UtmpIssue =
  | {
      readonly kind: "ambiguous_format";
      readonly candidates: readonly string[];
    }
  | {
      readonly kind: "truncated_trailing_bytes";
      readonly fileOffset: number;
      readonly bytes: number;
    }
  | {
      readonly kind: "unknown_type";
      readonly fileOffset: number;
      readonly type: number;
    }
  | {
      readonly kind: "record_budget_exceeded";
      readonly limit: number;
      readonly omitted: number;
    }
  | {
      readonly kind: "undecoded_field";
      readonly fileOffset: number;
      readonly field: string;
    }
  | {
      readonly kind: "imprecise_field";
      readonly fileOffset: number;
      readonly field: string;
      readonly exact: string;
    }
  | {
      readonly kind: "unknown_format";
      readonly name: string;
    }
  | {
      readonly kind: "invalid_record_budget";
      readonly value: string;
    };

export interface UtmpParseResult {
  readonly profile: UtmpFormatProfile | null;
  readonly source: UtmpSource;
  readonly records: readonly UtmpRecord[];
  readonly issues: readonly UtmpIssue[];
}

export const UTMP_RECORD_LIMIT = 10_000;

interface FieldLayout {
  readonly sessionOffset: number;
  readonly secondsOffset: number;
  readonly microsecondsOffset: number;
  readonly addressOffset: number;
}

export const utmpFieldLayout = (profile: UtmpFormatProfile): FieldLayout => {
  const sessionOffset =
    SESSION_OFFSET + (profile.sessionPadBefore ? profile.sessionPadBytes : 0);
  const afterSession =
    sessionOffset +
    profile.sessionBytes +
    (profile.sessionPadBefore ? 0 : profile.sessionPadBytes);
  const secondsOffset = afterSession;
  const microsecondsOffset = secondsOffset + profile.timeBytes;
  return {
    sessionOffset,
    secondsOffset,
    microsecondsOffset,
    addressOffset: microsecondsOffset + profile.timeBytes,
  };
};

const signed = (value: number | bigint, bits: 16 | 32 | 64): number =>
  Number(BigInt.asIntN(bits, BigInt(value)));

const exactSigned = (
  word: number | bigint,
  bits: 32 | 64,
  field: string,
  fileOffset: number,
  issues: UtmpIssue[],
): number => {
  const value = BigInt.asIntN(bits, BigInt(word));
  const asNumber = Number(value);
  if (BigInt(asNumber) === value) return asNumber;
  issues.push({
    kind: "imprecise_field",
    fileOffset,
    field,
    exact: value.toString(),
  });
  return asNumber;
};

type DecodedField =
  | { readonly text: string; readonly decoded: true }
  | {
      readonly text: string;
      readonly decoded: false;
      readonly hex: string;
    };

export interface UndecodedField {
  readonly field: string;
  readonly hex: string;
}

const decodeFixedWidth = (raw: Buffer): DecodedField => {
  const end = raw.indexOf(0);
  const used = end === -1 ? raw : raw.subarray(0, end);
  if (isStrictUtf8(used))
    return { text: decodeStrictUtf8(used, "preserve"), decoded: true };
  let prefix = used.length;
  while (prefix > 0 && !isStrictUtf8(used.subarray(0, prefix))) prefix -= 1;
  return {
    text:
      prefix === 0
        ? ""
        : decodeStrictUtf8(used.subarray(0, prefix), "preserve"),
    decoded: false,
    hex: used.toString("hex"),
  };
};

interface UtmpMember {
  readonly name: string;
  readonly offset: number;
  readonly bytes: number;
}

export const utmpMembers = (
  profile: UtmpFormatProfile,
): readonly UtmpMember[] => {
  const layout = utmpFieldLayout(profile);
  const member = (name: string, offset: number, bytes: number): UtmpMember => ({
    name,
    offset,
    bytes,
  });
  return [
    member("ut_type", TYPE_OFFSET, 2),
    member("ut_pid", PID_OFFSET, 4),
    member("ut_line", LINE_OFFSET, LINE_BYTES),
    member("ut_id", ID_OFFSET, ID_BYTES),
    member("ut_user", USER_OFFSET, USER_BYTES),
    member("ut_host", HOST_OFFSET, HOST_BYTES),
    member("ut_exit.e_termination", EXIT_TERMINATION_OFFSET, 2),
    member("ut_exit.e_exit", EXIT_CODE_OFFSET, 2),
    member("ut_session", layout.sessionOffset, profile.sessionBytes),
    member("ut_tv.tv_sec", layout.secondsOffset, profile.timeBytes),
    member("ut_tv.tv_usec", layout.microsecondsOffset, profile.timeBytes),
    ...Array.from({ length: ADDRESS_V6_FIELDS }, (_, slot) =>
      member(`ut_addr_v6[${String(slot)}]`, layout.addressOffset + slot * 4, 4),
    ),
    member(
      profile.reservedMemberName,
      layout.addressOffset + ADDRESS_V6_FIELDS * 4,
      RESERVED_BYTES,
    ),
  ];
};

const decodeRecords = (
  reader: BinaryReader,
  profile: UtmpFormatProfile,
  members: readonly UtmpMember[],
  examined: number,
  issues: UtmpIssue[],
): UtmpRecord[] => {
  const memberAt = new Map(members.map((member) => [member.name, member]));
  const records: UtmpRecord[] = [];

  for (let index = 0; index < examined; index += 1) {
    const base = index * profile.recordBytes;
    const available = Math.min(profile.recordBytes, reader.bytes.length - base);
    const holds = (member: UtmpMember): boolean =>
      member.offset + member.bytes <= available;
    const present = (name: string): UtmpMember | undefined => {
      const member = memberAt.get(name)!;
      return holds(member) ? member : undefined;
    };
    const missing = members
      .filter((member) => !holds(member))
      .map(({ name }) => name);

    const text = (name: string, field: string): string | null => {
      const member = present(name);
      if (member === undefined) return null;
      const decoded = decodeFixedWidth(
        reader.bytes.subarray(
          base + member.offset,
          base + member.offset + member.bytes,
        ),
      );
      if (!decoded.decoded) {
        issues.push({ kind: "undecoded_field", fileOffset: base, field });
        undecodedFields.push({ field, hex: decoded.hex });
      }
      return decoded.text;
    };
    const integer = (name: string, bits: 16 | 32): number | null => {
      const member = present(name);
      if (member === undefined) return null;
      const word =
        bits === 16
          ? reader.u16(base + member.offset)
          : reader.u32(base + member.offset);
      return signed(word, bits);
    };
    const wide = (name: string, unsigned32 = false): number | null => {
      const member = present(name);
      if (member === undefined) return null;
      if (unsigned32) return reader.u32(base + member.offset);
      const bits = member.bytes === 4 ? 32 : 64;
      return exactSigned(
        reader.word(base + member.offset, bits),
        bits,
        name,
        base,
        issues,
      );
    };

    const undecodedFields: UndecodedField[] = [];
    const type = signed(reader.u16(base + TYPE_OFFSET), 16);
    const typeName = UTMP_TYPE_NAMES.get(type) ?? null;
    if (typeName === null)
      issues.push({ kind: "unknown_type", fileOffset: base, type });
    const line = text("ut_line", "line");
    const id = text("ut_id", "id");
    const user = text("ut_user", "user");
    const host = text("ut_host", "host");
    records.push({
      fileOffset: base,
      type,
      typeName,
      pid: integer("ut_pid", 32),
      line,
      id,
      user,
      host,
      exitTermination: integer("ut_exit.e_termination", 16),
      exitCode: integer("ut_exit.e_exit", 16),
      session: wide("ut_session"),
      timestampSeconds: wide("ut_tv.tv_sec", profile.timestampSecondsUnsigned),
      timestampMicroseconds: wide("ut_tv.tv_usec"),
      addressV6: members
        .filter(
          (member) => member.name.startsWith("ut_addr_v6[") && holds(member),
        )
        .map((member) => {
          const word = reader.u32(base + member.offset);
          return profile.addressSigned ? signed(word, 32) : word;
        }),
      coverage: { complete: missing.length === 0, missing },
      undecodedFields,
    });
  }

  return records;
};

export const parseUtmpFile = (
  input: Uint8Array,
  options: {
    readonly source: UtmpSource;
    readonly profile?: UtmpFormatProfile;
    readonly maxRecords?: number;
  },
): Result<UtmpParseResult, readonly UtmpIssue[]> => {
  const issues: UtmpIssue[] = [];
  // A count allowed by `number` but not by record semantics makes coverage and
  // the retention ceiling lie: `NaN` retains nothing, `1.5` keeps two records and
  // reports a fractional omission, `Infinity` removes the bound. Reject it instead
  // of clamping, so the diagnostics stay truthful — including for an empty file,
  // whose result must not depend on whether the log happened to carry bytes.
  const requestedLimit = options.maxRecords;
  if (
    requestedLimit !== undefined &&
    !(Number.isSafeInteger(requestedLimit) && requestedLimit >= 0)
  ) {
    issues.push({
      kind: "invalid_record_budget",
      value: String(requestedLimit),
    });
    return { ok: false, error: issues };
  }

  const requested = options.profile;
  const canonical =
    requested === undefined
      ? undefined
      : UTMP_FORMAT_PROFILES.find(({ name }) => name === requested.name);
  if (requested !== undefined && canonical === undefined) {
    issues.push({ kind: "unknown_format", name: String(requested.name) });
    return { ok: false, error: issues };
  }

  if (input.byteLength === 0)
    return ok({
      profile: canonical === undefined ? null : canonical,
      source: options.source,
      records: [],
      issues,
    });

  const profile = canonical;
  if (profile === undefined) {
    issues.push({
      kind: "ambiguous_format",
      candidates: UTMP_FORMAT_PROFILES.map((candidate) => candidate.name),
    });
    return { ok: false, error: issues };
  }

  const little = profile.byteOrder === "little";
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const reader = new BinaryReader(bytes, little, UTMP_FORMAT);
  const whole = Math.floor(input.byteLength / profile.recordBytes);
  const remainder = input.byteLength - whole * profile.recordBytes;
  const members = utmpMembers(profile);
  const typeMember = members[0]!;
  const tailDecodable = remainder >= typeMember.offset + typeMember.bytes;
  const decodable = tailDecodable ? whole + 1 : whole;
  const limit = options.maxRecords ?? UTMP_RECORD_LIMIT;
  const examined = Math.min(decodable, limit);
  const records = decodeRecords(reader, profile, members, examined, issues);

  if (decodable > examined)
    issues.push({
      kind: "record_budget_exceeded",
      limit,
      omitted: decodable - examined,
    });

  if (remainder > 0)
    issues.push({
      kind: "truncated_trailing_bytes",
      fileOffset: whole * profile.recordBytes,
      bytes: remainder,
    });

  return ok({ profile, source: options.source, records, issues });
};
