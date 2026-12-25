const utf = (text: string): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

export const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

export const javaStream = (...parts: readonly (number | Buffer)[]): Buffer =>
  Buffer.concat([
    Buffer.from([0xac, 0xed, 0, 5]),
    ...parts.map((part) =>
      typeof part === "number" ? Buffer.from([part]) : part,
    ),
  ]);

export const javaString = (text: string): Buffer =>
  Buffer.concat([Buffer.from([0x74]), utf(text)]);

export const javaReference = (handle: number): Buffer =>
  Buffer.concat([Buffer.from([0x71]), u32(0x7e0000 + handle)]);

export const javaClass = ({
  name,
  uid = 1n,
  flags = 2,
  fields = [],
  annotation = Buffer.alloc(0),
  superClass = Buffer.from([0x70]),
}: {
  readonly name: string;
  readonly uid?: bigint;
  readonly flags?: number;
  readonly fields?: readonly (readonly [
    code: string,
    name: string,
    type?: Buffer,
  ])[];
  readonly annotation?: Buffer;
  readonly superClass?: Buffer;
}): Buffer => {
  const serial = Buffer.alloc(8);
  serial.writeBigInt64BE(uid);
  return Buffer.concat([
    Buffer.from([0x72]),
    utf(name),
    serial,
    Buffer.from([flags, 0, fields.length]),
    ...fields.flatMap(([code, field, type]) => [
      Buffer.from(code, "latin1"),
      utf(field),
      type ?? Buffer.alloc(0),
    ]),
    annotation,
    Buffer.from([0x78]),
    superClass,
  ]);
};

export const javaProxyClass = (...interfaces: readonly string[]): Buffer =>
  Buffer.concat([
    Buffer.from([0x7d]),
    u32(interfaces.length),
    ...interfaces.map(utf),
    Buffer.from([0x78, 0x70]),
  ]);

export const JDK_LINKED_HASH_MAP_STREAM = Buffer.from(
  "rO0ABXNyABdqYXZhLnV0aWwuTGlua2VkSGFzaE1hcDTATlwQbMD7AgABWgALYWNjZXNzT3JkZXJ4cgARamF2YS51dGlsLkhhc2hNYXAFB9rBwxZg0QMAAkYACmxvYWRGYWN0b3JJAAl0aHJlc2hvbGR4cD9AAAAAAAAMdwgAAAAQAAAACXQABGxpc3RzcgATamF2YS51dGlsLkFycmF5TGlzdHiB0h2Zx2GdAwABSQAEc2l6ZXhwAAAABHcEAAAABHQAAXhzcgAOamF2YS5sYW5nLkxvbmc7i+SQzI8j3wIAAUoABXZhbHVleHIAEGphdmEubGFuZy5OdW1iZXKGrJUdC5TgiwIAAHhwAAAAAAAAAAVwcQB+AAJ4dAAFYWdhaW5xAH4ABXQABGRhdGVzcgAOamF2YS51dGlsLkRhdGVoaoEBS1l0GQMAAHhwdwgAAAAAAAAAAHh0AANiaWdzcgAUamF2YS5tYXRoLkJpZ0ludGVnZXKM/J8fqTv7HQMABkkACGJpdENvdW50SQAJYml0TGVuZ3RoSQATZmlyc3ROb256ZXJvQnl0ZU51bUkADGxvd2VzdFNldEJpdEkABnNpZ251bVsACW1hZ25pdHVkZXQAAltCeHEAfgAI///////////////+/////gAAAAF1cgACW0Ks8xf4BghU4AIAAHhwAAAACKtUqYzrHwrSeHQABHVuaXR+cgAdamF2YS51dGlsLmNvbmN1cnJlbnQuVGltZVVuaXQAAAAAAAAAABIAAHhyAA5qYXZhLmxhbmcuRW51bQAAAAAAAAAAEgAAeHB0AAdTRUNPTkRTdAADY2xzdnIAEGphdmEubGFuZy5TdHJpbmeg8KQ4ejuzQgIAAHhwdAAEaW50c3VyAAJbSU26YCZ26rKlAgAAeHAAAAADAAAAAQAAAAIAAAADdAAEZ3JpZHVyAANbW0kX9+RPGY+JPAIAAHhwAAAAAXVxAH4AHQAAAAEAAAABdAAEc3Ryc3VyABNbTGphdmEubGFuZy5TdHJpbmc7rdJW5+kde0cCAAB4cAAAAAJ0AAFhcHgA",
  "base64",
);
