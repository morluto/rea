import { EvmInstructionsService } from "../application/evm/EvmInstructionsService.js";
import { EvmInstructionsProvider } from "../evm/EvmInstructionsProvider.js";

export const createEvmInstructionsService = (): EvmInstructionsService =>
  new EvmInstructionsService(new EvmInstructionsProvider());
