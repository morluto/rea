import { verifyReconstructionSteps } from "../../src/domain/reconstructionVerification.js";
import { completeSteps } from "./completeSteps.js";

export const verifyReconstruction = (specification: unknown, bundle: unknown) =>
  completeSteps(verifyReconstructionSteps(specification, bundle));
