import {
  LC,
  machoImage,
  segmentCommand,
} from "../artifacts/apple/MachoImage.fixture.js";

export const mappedSegment = (options: {
  readonly name: string;
  readonly vmaddr: bigint;
  readonly fileoff: bigint;
  readonly filesize: bigint;
  readonly vmsize?: bigint;
}): Uint8Array => {
  const bytes = segmentCommand({
    name: options.name,
    vmaddr: options.vmaddr,
    vmsize: options.vmsize ?? options.filesize,
  });
  const view = new DataView(bytes.buffer);
  view.setBigUint64(40, options.fileoff, true);
  view.setBigUint64(48, options.filesize, true);
  return bytes;
};

export const mainCommand = (entryoff: bigint): Uint8Array => {
  const bytes = new Uint8Array(24);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, LC.MAIN, true);
  view.setUint32(4, bytes.length, true);
  view.setBigUint64(8, entryoff, true);
  return bytes;
};

export const TEXT_SEGMENT = mappedSegment({
  name: "__TEXT",
  vmaddr: 0x100000000n,
  fileoff: 0n,
  filesize: 0x4000n,
});

export const paddedTo = (image: Uint8Array, size: number): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set(image);
  return bytes;
};

export const strippedMachoWithMain = (): Uint8Array =>
  paddedTo(
    machoImage({
      commands: [
        segmentCommand({
          name: "__PAGEZERO",
          vmaddr: 0n,
          vmsize: 0x100000000n,
        }),
        TEXT_SEGMENT,
        mainCommand(0x460n),
      ],
    }),
    0x4000,
  );
