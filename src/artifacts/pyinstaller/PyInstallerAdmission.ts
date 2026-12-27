import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { PyInstallerCookie } from "./CArchiveLayout.js";
import type { CarrierPathDialect } from "./CArchiveMembers.js";

export interface PyInstallerAdmission {
  readonly kind: "pyinstaller";
  readonly source: StableRegularFileDescriptor;
  readonly cookie: PyInstallerCookie;
  readonly carrierPathDialect?: CarrierPathDialect;
}
