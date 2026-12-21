import type { JsonValue } from "../domain/jsonValue.js";
import type { ProviderProcessOutputToken } from "./ProcessOutputTokenScanner.js";

export type ManagedRuntime = "jvm" | "v8";

export const RUNTIME_EXHAUSTION_TOKENS: Readonly<
  Record<ManagedRuntime, string>
> = {
  jvm: "java.lang.OutOfMemoryError",
  v8: "JavaScript heap out of memory",
};

export const RUNTIME_EXHAUSTION_AREAS = [
  "heap",
  "gc-overhead",
  "metaspace",
  "array-size",
  "native-thread",
] as const;

export type RuntimeExhaustionArea = (typeof RUNTIME_EXHAUSTION_AREAS)[number];

export const JVM_EXHAUSTION_DETAILS: readonly (readonly [
  string,
  RuntimeExhaustionArea,
])[] = [
  ["Java heap space", "heap"],
  ["GC overhead limit exceeded", "gc-overhead"],
  ["Metaspace", "metaspace"],
  ["Requested array size exceeds VM limit", "array-size"],
  ["unable to create native thread", "native-thread"],
  ["unable to create new native thread", "native-thread"],
];

export interface ExternalJvm {
  readonly program: string;
  readonly role: string;
  readonly raise: (option: string) => string;
  readonly settings: string;
  readonly threads: string;
  readonly smaller: string;
}

const capitalized = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);
const lowered = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

export const externalJvmExhaustionRecovery = (
  area: RuntimeExhaustionArea | undefined,
  jvm: ExternalJvm,
): string => {
  const heap = jvm.raise("maximum heap (-Xmx)");
  switch (area) {
    case "heap":
      return `REA does not set ${jvm.program} Java heap. ${heap}, or ${jvm.smaller}.`;
    case "gc-overhead":
      return `REA does not set ${jvm.program} Java heap. The ${jvm.role} JVM spent nearly all its time collecting garbage; ${lowered(heap)}, or ${jvm.smaller}.`;
    case "metaspace":
      return `REA does not set ${jvm.program} class metadata limit. ${jvm.raise("-XX:MaxMetaspaceSize")}; a larger heap (-Xmx) does not raise it.`;
    case "array-size":
      return `The ${jvm.role} requested an array larger than the JVM allows; a larger heap (-Xmx) does not lift this limit. ${capitalized(jvm.smaller)}.`;
    case "native-thread":
      return `The ${jvm.role} JVM could not create a native thread. ${jvm.threads}; a larger heap (-Xmx) does not help.`;
    case undefined:
      return `REA does not set the memory limits of ${jvm.program} JVM. Review the reported out-of-memory line and ${jvm.settings}, or ${jvm.smaller}.`;
  }
};

export interface RuntimeExhaustion {
  readonly runtime: ManagedRuntime;
  readonly area: RuntimeExhaustionArea | undefined;
  readonly stream: "stdout" | "stderr";
  readonly line: string;
  readonly lineComplete: boolean;
  readonly truncated: boolean;
  readonly invalidUtf8: boolean;
}

export const jvmExhaustionArea = (
  line: string,
): RuntimeExhaustionArea | undefined =>
  JVM_EXHAUSTION_DETAILS.find(([detail]) => line.includes(detail))?.[1];

export const runtimeExhaustion = (
  runtime: ManagedRuntime,
  stream: "stdout" | "stderr",
  token: ProviderProcessOutputToken,
): RuntimeExhaustion => ({
  runtime,
  area: runtime === "jvm" ? jvmExhaustionArea(token.line) : "heap",
  stream,
  line: token.line,
  lineComplete: token.trailingContextIncomplete !== true,
  truncated: token.truncated,
  invalidUtf8: token.invalidUtf8 === true,
});

export const runtimeExhaustionReport = ({
  runtime,
  area,
  stream,
  line,
  lineComplete,
  truncated,
  invalidUtf8,
}: RuntimeExhaustion): Readonly<Record<string, JsonValue>> => ({
  runtime,
  area: area ?? null,
  stream,
  line,
  line_complete: lineComplete,
  ...(truncated ? { truncated: true } : {}),
  ...(invalidUtf8 ? { invalid_utf8: true } : {}),
});
