import { compareSourceToBundleSteps } from "../../src/domain/javascript/sourceToBundleComparison.js";
import { completeSteps } from "./completeSteps.js";

export const compareSourceToBundle = (
  input: Parameters<typeof compareSourceToBundleSteps>[0],
) => completeSteps(compareSourceToBundleSteps(input));
