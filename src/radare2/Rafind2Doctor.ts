import { createSuiteDoctor } from "./SuiteDoctor.js";

const doctor = createSuiteDoctor({
  providerId: "rafind2",
  providerName: "Rafind2",
  defaultCommand: "rafind2",
  versionPattern: /\brafind2\s+(\d+)\.(\d+)\.(\d+)/u,
  checkName: "rafind2-executable",
});

export const RAFIND2_DOCTOR_SETTINGS = doctor.settings;
export const rafind2SettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRafind2Version = doctor.parseVersion;
export const inspectRafind2Provider = doctor.inspect;
