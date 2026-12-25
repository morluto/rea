import { createSuiteDoctor } from "./SuiteDoctor.js";

const doctor = createSuiteDoctor({
  providerId: "rasm2",
  providerName: "Rasm2",
  defaultCommand: "rasm2",
  versionPattern: /\brasm2\s+(\d+)\.(\d+)\.(\d+)/u,
  checkName: "rasm2-executable",
});

export const RASM2_DOCTOR_SETTINGS = doctor.settings;
export const rasm2SettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRasm2Version = doctor.parseVersion;
export const inspectRasm2Provider = doctor.inspect;
