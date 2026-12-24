import { createSuiteDoctor } from "./SuiteDoctor.js";

const doctor = createSuiteDoctor({
  providerId: "rahash2",
  providerName: "Rahash2",
  defaultCommand: "rahash2",
  versionPattern: /\brahash2\s+(\d+)\.(\d+)\.(\d+)/u,
  checkName: "rahash2-executable",
});

export const RAHASH2_DOCTOR_SETTINGS = doctor.settings;
export const rahash2SettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRahash2Version = doctor.parseVersion;
export const inspectRahash2Provider = doctor.inspect;
