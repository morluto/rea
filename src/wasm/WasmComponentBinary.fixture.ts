export const COMPONENT_PREAMBLE = [
  0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00,
] as const;
export const CORE_PREAMBLE = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
] as const;

export const u32 = (value: number): number[] => {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining % 0x80;
    remaining = Math.floor(remaining / 0x80);
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return bytes;
};

export const name = (text: string): number[] => {
  const bytes = [...new TextEncoder().encode(text)];
  return [...u32(bytes.length), ...bytes];
};

export const vecOf = (items: readonly (readonly number[])[]): number[] => {
  const bytes = u32(items.length);
  for (const item of items) for (const byte of item) bytes.push(byte);
  return bytes;
};

export const vec = (...items: readonly (readonly number[])[]): number[] =>
  vecOf(items);

export const section = (id: number, payload: readonly number[]): number[] => [
  id,
  ...u32(payload.length),
  ...payload,
];

export const component = (...sections: readonly (readonly number[])[]) =>
  Uint8Array.from([...COMPONENT_PREAMBLE, ...sections.flat()]);

export const coreModule = (...sections: readonly (readonly number[])[]) => [
  ...CORE_PREAMBLE,
  ...sections.flat(),
];

export const externName = (text: string): number[] => [0x00, ...name(text)];

const STRING = 0x73;
const U32 = 0x79;
const I32 = 0x7f;
const NO_RESULT = [0x01, 0x00];

export const representativeCoreModule = (): number[] =>
  coreModule(
    section(1, vec([0x60, ...vec([I32], [I32]), ...vec()])),
    section(2, vec([...name("host"), ...name("log"), 0x00, ...u32(0)])),
    section(
      7,
      vec([...name("run"), 0x00, ...u32(1)], [...name("memory"), 0x02, 0x00]),
    ),
  );

export const representativeComponent = (): Uint8Array =>
  component(
    section(7, vec([0x40, ...vec([...name("msg"), STRING]), ...NO_RESULT])),
    section(10, vec([...externName("log"), 0x01, ...u32(0)])),
    section(1, representativeCoreModule()),
    section(8, vec([0x01, 0x00, ...u32(0), ...vec([0x00])])),
    section(
      2,
      vec(
        [0x01, ...vec([...name("log"), 0x00, ...u32(0)])],
        [0x00, ...u32(0), ...vec([...name("host"), 0x12, ...u32(0)])],
      ),
    ),
    section(
      6,
      vec(
        [0x00, 0x00, 0x01, ...u32(1), ...name("run")],
        [0x00, 0x02, 0x01, ...u32(1), ...name("memory")],
      ),
    ),
    section(
      7,
      vec(
        [0x40, ...vec(), 0x00, U32],
        [
          0x42,
          ...vec(
            [0x04, ...externName("file"), 0x03, 0x01],
            [0x01, 0x68, ...u32(0)],
            [0x01, 0x40, ...vec([...name("self"), ...u32(1)]), 0x00, STRING],
            [0x04, ...externName("[method]file.name"), 0x01, ...u32(2)],
          ),
        ],
      ),
    ),
    section(8, vec([0x00, 0x00, ...u32(1), ...vec(), ...u32(1)])),
    section(10, vec([...externName("wasi:fs/types@0.2.0"), 0x05, ...u32(2)])),
    section(6, vec([0x01, 0x00, ...u32(0), ...name("[method]file.name")])),
    section(8, vec([0x01, 0x00, ...u32(2), ...vec([0x03, ...u32(0)], [0x00])])),
    section(11, vec([...externName("run"), 0x01, ...u32(1), 0x00])),
    section(0, [
      ...name("component-name"),
      ...section(0, name("demo")),
      ...section(1, [
        0x01,
        ...vec([...u32(0), ...name("log")], [...u32(1), ...name("run")]),
      ]),
    ]),
  );

export const gatedFeatureComponent = (): Uint8Array =>
  component(
    section(
      7,
      vec(
        [0x66, 0x01, 0x7d],
        [0x63, STRING, U32],
        [0x67, 0x7d, ...u32(4)],
        [0x43, ...vec([...name("s"), ...u32(0)]), 0x00, 0x64],
      ),
    ),
    section(
      10,
      vec([
        0x02,
        ...name("wasi:io/streams@0.3.0"),
        ...vec([0x01, ...name("-rc1")]),
        0x01,
        ...u32(3),
      ]),
    ),
    section(8, vec([0x09, 0x00, U32, ...vec([0x06])], [0x0e, ...u32(0)])),
  );

export const nestedComponent = (
  depth: number,
  inner: Uint8Array,
): Uint8Array => {
  let current = inner;
  for (let level = 0; level < depth; level += 1)
    current = component(section(4, [...current]));
  return current;
};

export const withPreamble = (
  bytes: Uint8Array,
  version: number,
  layer: number,
): Uint8Array => {
  const copy = Uint8Array.from(bytes);
  copy[4] = version;
  copy[5] = 0;
  copy[6] = layer;
  copy[7] = 0;
  return copy;
};

export const componentWithLargeRetainedName = (
  nameBytes: number,
): Uint8Array => {
  const encodedNameLength = u32(nameBytes);
  const sectionLength = u32(encodedNameLength.length + nameBytes);
  return Buffer.concat([
    Buffer.from([
      ...COMPONENT_PREAMBLE,
      0,
      ...sectionLength,
      ...encodedNameLength,
    ]),
    Buffer.alloc(nameBytes),
  ]);
};
