import {
  JVM_DEBUG_METADATA_OPERATION,
  inspectJvmDebugMetadataInputSchema,
  jvmDebugMetadataReportSchema,
} from "../../domain/java/jvmDebugMetadataReport.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const JVM_DEBUG_METADATA_TOOL_CONTRACTS = [
  {
    name: JVM_DEBUG_METADATA_OPERATION,
    availability: "standalone",
    cli: true,
    ...toolContractMetadata(JVM_DEBUG_METADATA_OPERATION, evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect compiler-emitted source filenames, line numbers, local slots and generic signatures in a local JVM class. Use jar_class with an internal name and explicit Java release to read the effective member of a JAR. Evidence binds the archive and selected member separately. Follow next_method_offset and next_row_offset for more rows. Use extension_offset for more bytes of the opaque SourceDebugExtension. No Java execution or source resolution.",
    inputSchema: inspectJvmDebugMetadataInputSchema,
    outputSchema: evidenceResultOf(jvmDebugMetadataReportSchema),
    examples: [
      {
        title: "Read a loose class",
        input: { path: "/artifacts/Example.class" },
      },
      {
        title: "Read the effective Java 17 class",
        input: {
          path: "/artifacts/app.jar",
          jar_class: { internal_name: "app/Main", java_release: 17 },
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
