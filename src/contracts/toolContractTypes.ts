import type { ToolFamilyId } from "./toolFamilyIds.js";
import type { z } from "zod";

import type { JsonValue } from "../domain/jsonValue.js";
import type { ToolAvailabilityDeclaration } from "./toolAvailability.js";
import type { DerivedToolAnnotations, ToolEffects } from "./toolEffects.js";

export interface ToolExample {
  readonly title: string;
  readonly input: Readonly<Record<string, JsonValue>>;
}

export const TOOL_KINDS = [
  "official-proxy",
  "enhanced",
  "native-provider",
  "artifact-provider",
  "managed-provider",
  "android-provider",
  "apktool-provider",
  "flutter-provider",
  "jvm-provider",
  "jeb-provider",
  "adb-provider",
  "firmware-provider",
  "harmony-provider",
  "browser-provider",
  "electron-provider",
  "runtime-provider",
  "pcap-provider",
  "application",
  "session",
] as const;

export type ToolKind = (typeof TOOL_KINDS)[number];

export const REA_MCP_META_KEY = "io.github.morluto/rea";

export type ToolFamilyMeta = {
  readonly [REA_MCP_META_KEY]: { readonly family: ToolFamilyId };
};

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
  readonly availability?: ToolAvailabilityDeclaration;
  readonly cli?: true;
  readonly retainedViewExample?: ToolExample["input"];
  readonly retainedSummary?: {
    readonly evidenceParameters: "omit-detail" | "preserve-detail";
  };
  readonly inputSchema: InputSchema;
  readonly outputSchema: OutputSchema;
  readonly effects: ToolEffects;
  readonly sessionEffects: ToolEffects;
  readonly annotations: DerivedToolAnnotations;
  readonly returnsTargetContent: boolean;
  readonly examples: readonly ToolExample[];
}
