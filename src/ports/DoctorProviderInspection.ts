import type { JsonValue } from "../domain/jsonValue.js";

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly classification:
    | "healthy"
    | "missing_dependency"
    | "runtime_failure"
    | "unsupported_host"
    | "unsupported_target"
    | "missing_analysis_engine"
    | "unknown"
    | "config_drift";
  readonly detail?: string;
  readonly details?: Readonly<Record<string, JsonValue>>;
  readonly remediation?: string;
}

export type DoctorFailureClassification = Exclude<
  DoctorCheck["classification"],
  "healthy"
>;

export interface DoctorProviderCheckFailure {
  readonly code: string | null;
  readonly remediation: string | null;
  readonly classification: DoctorFailureClassification;
}

export type DoctorProviderCheck = {
  readonly name: string;
  readonly detail: string;
  readonly details?: Readonly<Record<string, JsonValue>>;
} & (
  | {
      readonly ok: true;
      readonly code: null;
      readonly remediation: string | null;
      readonly classification: "healthy";
    }
  | ({ readonly ok: false } & DoctorProviderCheckFailure)
);

export interface DoctorProviderSetting {
  readonly value: string;
  readonly source: "env" | "config" | "auto";
}

export interface DoctorProviderInspection {
  readonly id: string;
  readonly configured: boolean | null;
  readonly available: boolean | null;
  readonly verifiedScope?: "installation";
  readonly providerVersion: string | null;
  readonly registrationEnvironment: Readonly<Record<string, string>>;
  readonly providerSettings?: Readonly<Record<string, DoctorProviderSetting>>;
  readonly checks: readonly DoctorProviderCheck[];
}

export const MAC_HOPPER_PYTHON_SETTINGS = ["HOME", "DEVELOPER_DIR"] as const;
