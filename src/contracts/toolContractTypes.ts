import type { ToolFamilyId } from "./toolFamilyIds.js";
import type { z } from "zod";

import type { JsonValue } from "../domain/jsonValue.js";
import type { ToolAvailabilityDeclaration } from "./toolAvailability.js";
import type { DerivedToolAnnotations, ToolEffects } from "./toolEffects.js";

/** One validated example request for an MCP tool contract. */
export interface ToolExample {
  readonly title: string;
  readonly input: Readonly<Record<string, JsonValue>>;
}

/** Canonical adapter families responsible for public MCP tools. */
export const TOOL_KINDS = [
  "official-proxy",
  "enhanced",
  "native-provider",
  "artifact-provider",
  "managed-provider",
  "android-provider",
  "apktool-provider",
  "flutter-provider",
  "jeb-provider",
  "adb-provider",
  "firmware-provider",
  "browser-provider",
  "electron-provider",
  "runtime-provider",
  "pcap-provider",
  "application",
  "session",
] as const;

/** Adapter family responsible for implementing a public MCP tool. */
export type ToolKind = (typeof TOOL_KINDS)[number];

/** Vendor-prefixed `_meta` key REA owns on advertised MCP definitions. */
export const REA_MCP_META_KEY = "io.github.morluto/rea";

/**
 * Family advertised on each `tools/list` entry under {@link REA_MCP_META_KEY}
 * so lazy-indexing clients can group tools without name heuristics. The value
 * is the selectable family id from `toolFamilyIds.ts`, the vocabulary that
 * `REA_MCP_TOOL_FAMILIES` and `rea setup --tool-families` accept.
 */
export type ToolFamilyMeta = {
  readonly [REA_MCP_META_KEY]: { readonly family: ToolFamilyId };
};

/** Single source of truth for a public MCP tool. */
export interface ToolContract<
  Name extends string = string,
  InputSchema extends z.ZodType<Readonly<Record<string, unknown>>> = z.ZodType<
    Readonly<Record<string, unknown>>
  >,
  OutputSchema extends z.ZodType<Readonly<Record<string, unknown>>> = z.ZodType<
    Readonly<Record<string, unknown>>
  >,
> {
  readonly name: Name;
  readonly title: string;
  readonly description: string;
  readonly kind: ToolKind;
  /** What the tool needs before it can run; see ToolAvailabilityDeclaration. */
  readonly availability?: ToolAvailabilityDeclaration;
  /**
   * The CLI exposes this contract as the one-shot command named by its
   * kebab-case name (`inspect_pe_imports` is `rea inspect-pe-imports`). The
   * CLI command inventory is derived from this declaration.
   */
  readonly cli?: true;
  /** This handler dispatches through the active binary-analysis session. */
  readonly requiresActiveTarget?: boolean;
  /**
   * Admitted through external-mutation admission, which retires the bound
   * analysis. A bundle-resources or ghidra session blocks it until close_binary.
   */
  readonly externalMutation?: true;
  /** Adapter delivery of a retained summary; detail never reaches analysis. */
  readonly retainedSummary?: {
    readonly evidenceParameters: "omit-detail" | "preserve-detail";
  };
  readonly inputSchema: InputSchema;
  readonly outputSchema: OutputSchema;
  /** Possible effects across every supported provider profile. */
  readonly effects: ToolEffects;
  /** Effects the tool owns before composing the selected provider. */
  readonly sessionEffects: ToolEffects;
  readonly annotations: DerivedToolAnnotations;
  /**
   * Results, successful or failed, can contain text that originates from the
   * analysis target. MCP delivery marks such results as untrusted data.
   */
  readonly returnsTargetContent: boolean;
  readonly examples: readonly ToolExample[];
}
