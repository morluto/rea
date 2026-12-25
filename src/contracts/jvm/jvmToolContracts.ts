import {
  jvmInputSchemas,
  jvmResultSchemas,
} from "../../domain/jvm/jvmAnalysis.js";
import { jvmSourceSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/jvmSourceSummarySchema.js";
import {
  analysisDetailSchema,
  analysisDetailOutputSchemaOf,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";

export const decompileJvmArtifactRequestSchema =
  jvmInputSchemas.decompile_jvm_artifact.extend({
    detail: analysisDetailSchema,
  });

export const JVM_TOOL_CONTRACTS = [
  {
    name: "inspect_jvm_decompiler",
    cli: true,
    ...toolContractMetadata(
      "inspect_jvm_decompiler",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    description:
      "Inspect the local Vineflower command, selection source, and version without decompiling an artifact. Select REA_VINEFLOWER_COMMAND (absolute executable) or vineflower on PATH. REA installs neither Vineflower nor Java.",
    kind: "jvm-provider",
    inputSchema: jvmInputSchemas.inspect_jvm_decompiler,
    outputSchema: evidenceResultOf(jvmResultSchemas.inspect_jvm_decompiler),
    examples: [{ title: "Check the JVM decompiler", input: {} }],
  },
  {
    name: "decompile_jvm_artifact",
    cli: true,
    ...toolContractMetadata(
      "decompile_jvm_artifact",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        writesFilesystem: true,
        idempotent: false,
      }),
    ),
    description:
      "Recover Java source from one local .class, .jar, or .zip with Vineflower without executing the target. Publish sources and a manifest to the caller-selected absent output directory. Optional classpath and class_prefix select dependencies and classes. Summary retains file hashes and diagnostics in parent Evidence and returns counts and the manifest. Inferred Java has unknown compilability, input coverage and runtime equivalence.",
    kind: "jvm-provider",
    inputSchema: decompileJvmArtifactRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      jvmResultSchemas.decompile_jvm_artifact,
      jvmSourceSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Recover sources from a JAR",
        input: {
          path: "/targets/example.jar",
          output_directory: "/analysis/example-sources",
        },
      },
      {
        title: "Recover a package with explicit dependencies",
        input: {
          path: "/targets/example.jar",
          output_directory: "/analysis/example-package",
          classpath: ["/targets/dependency.jar"],
          class_prefix: "org/example/",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
