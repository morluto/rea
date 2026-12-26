import { EvmInterfaceService } from "../application/evm/EvmInterfaceService.js";
import { EvmoleInterfaceProvider } from "../evm/EvmoleInterfaceProvider.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import { INSPECT_EVM_INTERFACE_CONTRACT } from "../contracts/evm/evmToolContracts.js";

export const createEvmInterfaceService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  host: HostPlatform = HOST_PLATFORM,
): EvmInterfaceService =>
  new EvmInterfaceService(
    new EvmoleInterfaceProvider(environment, undefined, undefined, host),
  );

export const evmInterfaceModule = {
  contract: INSPECT_EVM_INTERFACE_CONTRACT,
  create: createEvmInterfaceService,
} as const;
