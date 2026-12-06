import type { ParseFailureError } from "../parseFailure.js";

export interface SvdDimSpec {
  readonly count: number;
  readonly increment: bigint;
  readonly nameAt: (index: number) => string;
}

export type SvdAccessMode = "read-only" | "write-only" | "read-write" | null;

export type SvdEnumUsage = "read" | "write" | "read-write";

export interface SvdRawEnumBlock {
  readonly name: string | null;
  readonly usage: SvdEnumUsage | null;
  readonly derivedFrom: string | null;
  readonly ownEntries: ReadonlyMap<bigint, string>;
}

export interface SvdFieldEnums {
  readonly read: ReadonlyMap<bigint, string>;
  readonly write: ReadonlyMap<bigint, string>;
}

export interface SvdBitfieldSpec {
  readonly name: string;
  readonly lsb: number;
  readonly msb: number;
  readonly ownAccess: SvdAccessMode;
  readonly access: SvdAccessMode;
  readonly enums: SvdFieldEnums;
  readonly rawEnumBlocks?: readonly SvdRawEnumBlock[];
}

export interface SvdPendingDerivedField {
  readonly kind: "derived";
  readonly name: string;
  readonly derivedFrom: string;
  readonly explicitLsb: number | null;
  readonly explicitWidth: number | null;
  readonly dimBitDelta: number;
  readonly ownAccess: SvdAccessMode;
  readonly initialEnums: SvdFieldEnums;
  readonly rawEnumBlocks: readonly SvdRawEnumBlock[];
}

export type SvdFieldItem =
  | { readonly kind: "concrete"; readonly spec: SvdBitfieldSpec }
  | SvdPendingDerivedField;

export interface SvdRegisterTemplate {
  readonly dim: SvdDimSpec;
  readonly relOff: bigint;
  readonly ownBitWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly derivedAttr: string;
  readonly hasOwnFields: boolean;
  readonly ownFields: readonly SvdBitfieldSpec[];
  readonly ownFieldItems?: readonly SvdFieldItem[];
}

export interface SvdClusterTemplate {
  readonly rawName: string;
  readonly dim: SvdDimSpec;
  readonly cOff: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly scope: SvdScopeTemplate;
}

export interface SvdScopeTemplate {
  readonly registers: readonly SvdRegisterTemplate[];
  readonly clusters: readonly SvdClusterTemplate[];
}

export interface SvdAddressBlockRange {
  readonly offset: bigint;
  readonly size: bigint;
}

export interface RawPeripheralTemplate {
  readonly pNameRaw: string;
  readonly pDim: SvdDimSpec;
  readonly baseVal: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly ownAddressBlocks?: readonly SvdAddressBlockRange[] | null;
  readonly derivedFrom: string | null;
  readonly rootScope: SvdScopeTemplate | null;
}

export interface SvdRegisterBitfieldSpec {
  readonly peripheralName: string;
  readonly registerName: string;
  readonly address: bigint;
  readonly byteWidth: number;
  readonly registerAccess: SvdAccessMode;
  readonly definedMask: bigint;
  readonly fields: readonly SvdBitfieldSpec[];
}

export type SvdAddressBinding =
  | {
      readonly ambiguous: false;
      readonly spec: SvdRegisterBitfieldSpec;
      readonly byteLaneOffset: number;
    }
  | {
      readonly ambiguous: true;
      readonly registerAddress: bigint;
      readonly candidates: readonly string[];
    };

export interface ParsedSvdBitfieldCatalog {
  readonly totalRegistersParsed: number;
  readonly byAddress: ReadonlyMap<
    bigint,
    | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
    | {
        readonly ambiguous: true;
        readonly byteWidth: number;
        readonly candidates: readonly string[];
      }
  >;
  readonly unresolvedDerivedFrom: readonly string[];
}

export type SvdBitfieldParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;
