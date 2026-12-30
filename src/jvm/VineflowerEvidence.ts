import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import { providerResultDiagnostics } from "../process/capturedProviderOutput.js";
import type { SafeOutputTree } from "../resources/index.js";
import {
  jvmResultSchemas,
  type JvmDecompilationResult,
} from "../domain/jvm/jvmAnalysis.js";
import { writeJvmManifest } from "./VineflowerFiles.js";
import { VINEFLOWER_PROVIDER_IDENTITY } from "./VineflowerProviderIdentity.js";

const LIMITATIONS = [
  "The Java view is inferred from JVM bytecode. Original source text, names, comments and build configuration may be missing.",
  "The source inventory covers emitted .java files only. Exit status and file count do not establish complete class or method reconstruction; review diagnostics and source-level decompiler failure comments.",
  "Generated sources were not compiled or executed. Runtime equivalence is unknown; no target bytecode is executed by REA.",
  "Dependency resolution uses the explicitly selected classpath and the local decompiler runtime. Missing dependencies can limit reconstruction.",
] as const;

type SourceExport = Pick<
  JvmDecompilationResult,
  "client" | "target" | "dependencies" | "sources"
> & {
  readonly classPrefix: string | null;
  readonly hasDexEntries: boolean;
  readonly format: "file" | "zip";
  readonly captured: AnalysisCapturedOutput;
};

export const recordJvmSourceExport = async (
  output: SafeOutputTree,
  {
    client,
    target,
    dependencies,
    sources,
    classPrefix,
    hasDexEntries,
    format,
    captured,
  }: SourceExport,
  signal?: AbortSignal,
) => {
  const details = {
    client,
    target,
    dependencies,
    class_prefix: classPrefix,
    sources,
    diagnostics: {
      ...providerResultDiagnostics(captured),
      exit_code: captured.exit_code ?? 0,
    },
    source_inventory_complete: true,
    source_confidence: "inferred" as const,
    compilation_status: "not_attempted" as const,
    runtime_equivalence: "unknown" as const,
    limitations: [
      ...LIMITATIONS,
      ...(hasDexEntries
        ? [
            "The archive also lists .dex entries. This export covers JVM classes only. Use the Android tools with JADX for DEX.",
          ]
        : []),
      ...(sources.length === 0
        ? ["Vineflower emitted no Java source files for this selection."]
        : []),
    ],
  };
  const manifest = await writeJvmManifest(output, details, signal);
  const result = jvmResultSchemas.decompile_jvm_artifact.parse({
    ...details,
    manifest,
  });
  return createAnalysisExecution(
    result,
    { ...VINEFLOWER_PROVIDER_IDENTITY, version: client.version },
    {
      subject: {
        path: target.path,
        sha256: target.sha256,
        format,
      },
      limitations: result.limitations,
      locations: [
        { kind: "artifact-path", path: target.path },
        ...result.sources.map((source) => ({
          kind: "artifact-path" as const,
          path: source.path,
        })),
        { kind: "artifact-path", path: manifest.path },
      ],
    },
  );
};
