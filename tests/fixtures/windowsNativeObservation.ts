import { vi } from "vitest";
import type { BinaryTarget } from "../../src/domain/binaryTargetTypes.js";
import type { WindowsNativeAuthority } from "../../src/windows/WindowsNativeLoader.js";

export const windowsInspectionDefaults = {
  abiVersion: 1,
  nodeApiVersion: 8,
  architecture: "x64",
  privateDacl: true,
  privateBridgeDescriptorAccess: true,
  atomicJobAssignment: true,
  killOnOwnerClose: true,
} as const;

export const windowsObservationAuthority = (
  options: {
    readonly jobMemoryLimit?: true;
    readonly nativeUi?: true;
    readonly processSample?: true;
    readonly protocolStdin?: true;
    readonly runtimeWriteTransient?: true;
  } = {},
): WindowsNativeAuthority => ({
  imagePath: "C:\\Temp\\rea-native-fixture\\rea-windows-x64.node",
  imageIdentity: {
    volumeSerial: "0000000000000001",
    fileId: "00000000000000000000000000000001",
  },
  call: vi.fn(),
  inspection: {
    ...windowsInspectionDefaults,
    filesystem: {
      requestedPath: "C:\\Temp\\probe",
      finalPath: "\\\\?\\C:\\Temp\\probe",
      filesystem: "NTFS",
      volumeSerial: "0123456789abcdef",
      fileId: "0123456789abcdef0123456789abcdef",
      size: 0,
      directory: true,
    },
    ...options,
  },
});

export const windowsAuthorityWithBrokenStdin = (
  options: Parameters<typeof windowsObservationAuthority>[0],
  message: string,
): WindowsNativeAuthority => {
  const replies: Readonly<Record<string, () => unknown>> = {
    process_spawn: () => ({
      pid: 9001,
      handle: {},
      jobAssigned: true,
      killOnOwnerClose: true,
    }),
    process_stdin_write: () => Promise.reject(new Error(message)),
    process_stdin_close: () => null,
    process_terminate: () => true,
    process_poll: () => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutEnded: true,
      stderrEnded: true,
      exitCode: 1,
      activeProcesses: 0,
    }),
    process_close: () => null,
  };
  return {
    ...windowsObservationAuthority(options),
    call: vi.fn((operation: string) => {
      const reply = replies[operation];
      if (reply === undefined) throw new Error(`unexpected call: ${operation}`);
      return reply();
    }),
  };
};

export const windowsObservationPeTarget = (sha256: string): BinaryTarget => ({
  path: "C:\\Program Files\\Demo\\Demo.exe",
  sha256,
  kind: "executable",
  format: "pe",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  executableRole: "application",
  managed: false,
});
