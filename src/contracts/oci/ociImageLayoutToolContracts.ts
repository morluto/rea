import {
  inspectOciImageLayoutInputSchema,
  ociImageLayoutSchema,
} from "../../domain/oci/imageLayout.js";
import { ociImageLayoutSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/ociImageLayoutSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const OCI_IMAGE_LAYOUT_TOOL_CONTRACTS = [
  {
    name: "inspect_oci_image_layout",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_oci_image_layout", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local OCI image-layout directory (oci-layout, index.json, blobs/) offline without unpacking or running images. Lists layout version, nested indexes up to max_index_depth, descriptors, platforms, annotations, artifact types, subjects, layers, history and image config including architecture, OS, variant, author, creation time, User, Entrypoint, Cmd, WorkingDir, ports, volumes, labels, StopSignal and rootfs.diff_ids. include_env_values=false keeps Env names with null values. Streams referenced blobs for SHA-256 and declared SHA-512 checks. Flags missing, unreferenced, symlink or size/digest-mismatched blobs, unknown media and unsupported digests. Summary covers layout identity, coverage and index/image/blob/finding counts. Page with kind evidence-json.",
    inputSchema: inspectOciImageLayoutInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      ociImageLayoutSchema,
      ociImageLayoutSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect a local OCI image layout",
        input: { path: "/artifacts/busybox.oci" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
