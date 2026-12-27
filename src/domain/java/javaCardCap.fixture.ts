const component = (tag: number, body: Buffer): Buffer => {
  const prefix = Buffer.alloc(3, tag);
  prefix.writeUInt16BE(body.length, 1);
  return Buffer.concat([prefix, body]);
};

const sized = (bytes: Buffer): Buffer =>
  Buffer.concat([Buffer.from([bytes.length]), bytes]);

export const PACKAGE_AID = "a0000000620301";
export const APPLET_AID = "a000000062030101";

export const javaCardHeader = ({
  aid = PACKAGE_AID,
  flags = 4,
  name = "com/example/wallet",
}: {
  readonly aid?: string;
  readonly flags?: number;
  readonly name?: string | null;
} = {}): Buffer =>
  component(
    1,
    Buffer.concat([
      Buffer.from([0xde, 0xca, 0xff, 0xed, 2, 2, flags, 5, 1]),
      sized(Buffer.from(aid, "hex")),
      name === null ? Buffer.alloc(0) : sized(Buffer.from(name)),
    ]),
  );

export const javaCardApplets = (
  aids: readonly string[] = [APPLET_AID],
): Buffer =>
  component(
    3,
    Buffer.concat([
      Buffer.from([aids.length]),
      ...aids.flatMap((aid, index) => [
        sized(Buffer.from(aid, "hex")),
        Buffer.from([0, 0x10 + index]),
      ]),
    ]),
  );
