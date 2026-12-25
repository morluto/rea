import { EvmProxyService } from "../application/evm/EvmProxyService.js";
import { EvmProxyProvider } from "../evm/EvmProxyProvider.js";

export const createEvmProxyService = (): EvmProxyService =>
  new EvmProxyService(new EvmProxyProvider());
