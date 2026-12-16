import { electronFuseReportSchema } from "../../domain/electron/electronFuses.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

export const electronFuseOutputSchemas = {
  inspect_electron_fuses: evidenceResultOf(electronFuseReportSchema),
};
