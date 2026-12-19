import { ApkSignatureService } from "../application/apkSignature/ApkSignatureService.js";
import { ApkSignatureProvider } from "../apkSignature/ApkSignatureProvider.js";
import { INSPECT_APK_SIGNATURE_CONTRACT } from "../contracts/apkSignature/apkSignatureToolContracts.js";

export const createApkSignatureService = (): ApkSignatureService =>
  new ApkSignatureService(new ApkSignatureProvider());

export const apkSignatureModule = {
  contract: INSPECT_APK_SIGNATURE_CONTRACT,
  create(
    _environment: Readonly<NodeJS.ProcessEnv>,
    injected?: ApkSignatureService,
  ): Pick<ApkSignatureService, "inspect" | "close"> {
    const service = injected ?? createApkSignatureService();
    return {
      inspect: service.inspect.bind(service),
      close: service.close.bind(service),
    };
  },
} as const;
