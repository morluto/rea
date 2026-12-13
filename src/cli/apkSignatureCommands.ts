import type { Logger } from "pino";

import { APK_SIGNATURE_PROVIDER_IDENTITY } from "../apkSignature/ApkSignatureRelease.js";
import { apkSignatureModule } from "../composition/apkSignature.js";
import { pathWithEvidence } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverCompleteWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** CLI shares selected delivery and complete-Evidence publication with other artifact tools. */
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
