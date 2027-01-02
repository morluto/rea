import { z } from "zod";
import { apkSignatureResultSchema } from "../../domain/apkSignature/apkSignatureReport.js";
import { inspectApkSignatureInputSchema } from "../../domain/apkSignature/apkSignatureQuery.js";
import {
  apkSignaturePageViewResultSchema,
  apkSignatureSummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/apkSignatureSummarySchema.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

export const INSPECT_APK_SIGNATURE_CONTRACT = {
  name: "inspect_apk_signature",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("inspect_apk_signature", evidenceEffects),
  kind: "artifact-provider",
  description:
    "Inspect declared APK v1/v2/v3/v3.1/v3.2 signers, certificate fingerprints, digests, SDK ranges, rotation lineage, hybrid v3.2 requirement and source stamp without executing Android code. Returns exact file SHA-256; identities include scheme/source ordinal and certificates retain DER digests. Default summary retains complete Evidence; optional view selects signers/digests/lineage by IDs/schemes/fields and pages. Reuse inspect_analysis_view kind apk-signature after removing the source. Matching content digests do not verify signatures or authenticity; lineage trust and v1 entry coverage remain unverified. No device, network or SDK; malformed structures and resource refusals are explicit.",
  inputSchema: inspectApkSignatureInputSchema,
  outputSchema: evidenceResultOf(
    z.union([
      apkSignatureResultSchema,
      apkSignatureSummaryViewResultSchema,
      apkSignaturePageViewResultSchema,
    ]),
  ),
  examples: [
    {
      title: "Identify who signed an APK and under which schemes",
      input: { path: "/artifacts/app.apk" },
    },
  ],
} as const satisfies ToolContract;

export const APK_SIGNATURE_TOOL_CONTRACTS = [
  INSPECT_APK_SIGNATURE_CONTRACT,
] as const;
