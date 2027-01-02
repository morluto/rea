import type { Logger } from "pino";

import { APK_SIGNATURE_PROVIDER_IDENTITY } from "../apkSignature/ApkSignatureRelease.js";
import { apkSignatureModule } from "../composition/apkSignature.js";
import { pathWithEvidence } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverCompleteWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerApkSignatureCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerContractCommand(
    cli,
    logger,
    apkSignatureModule.contract,
    {
      description:
        "Inspect declared APK signing schemes, signers and content digests",
      ...pathWithEvidence,
      viewDelivery: {
        invalidJson: "view must be a JSON APK signature selection",
        kind: "apk-signature",
      },
      fields: {
        path: { description: "Selected local APK/ZIP/AAB" },
        max_file_bytes: {
          description:
            "Maximum regular-file bytes admitted for reading (default 512 MiB, up to 4 GiB)",
        },
        max_output_bytes: {
          description:
            "Maximum projected or serialized signing report bytes including limitations (default 8 MiB, up to 128 MiB)",
        },
        max_signing_block_pairs: {
          description:
            "Maximum ID/value pairs decoded from the APK Signing Block (default 4096, up to 65536)",
        },
        max_v1_signature_entries: {
          description:
            "Maximum META-INF v1 signing entries retained from the central directory (default 4096, up to 65536)",
        },
        max_v1_signers: {
          description:
            "Maximum paired v1 signature blocks accepted (default 32, up to 512)",
        },
        max_signers: {
          description:
            "Maximum signers decoded per v2/v3/v3.1/v3.2 scheme (default 32, up to 512)",
        },
        max_lineage_nodes: {
          description:
            "Maximum rotation-lineage nodes decoded per v3/v3.1/v3.2 signer (default 32, up to 512)",
        },
        max_scheme_elements: {
          description:
            "Maximum digests, certificates, attributes, or signatures decoded per v2/v3/v3.1/v3.2 signer (default 4096, up to 65536)",
        },
        view: {
          description:
            "JSON signer/digest/lineage selection; requires --detail summary and --evidence_output",
        },
      },
    },
    deliverCompleteWithService(
      () => apkSignatureModule.create(environment),
      APK_SIGNATURE_PROVIDER_IDENTITY.id,
    ),
  );
};
