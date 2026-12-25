import { createSuiteDoctor } from "./SuiteDoctor.js";

const doctor = createSuiteDoctor({
  providerId: "rasign2",
  providerName: "Rasign2",
  defaultCommand: "rasign2",
  versionPattern: /\brasign2\s+(\d+)\.(\d+)\.(\d+)/u,
  checkName: "rasign2-executable",
});

export const RASIGN2_DOCTOR_SETTINGS = doctor.settings;
export const rasign2SettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRasign2Version = doctor.parseVersion;
export const inspectRasign2Provider = doctor.inspect;
