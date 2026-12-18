import { createSuiteDoctor } from "./SuiteDoctor.js";
import { RABIN2_VERSION_PATTERN } from "./Rabin2Command.js";

const doctor = createSuiteDoctor({
  providerId: "rabin2",
  providerName: "Rabin2",
  defaultCommand: "rabin2",
  versionPattern: RABIN2_VERSION_PATTERN,
  checkName: "rabin2-executable",
  firstLineVersion: true,
});

export const RABIN2_DOCTOR_SETTINGS = doctor.settings;
export const rabin2SettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRabin2Version = (banner: string): string | null =>
  doctor.parseVersion(banner.split("\n", 1)[0]?.trim() ?? "");
export const inspectRabin2Provider = doctor.inspect;
