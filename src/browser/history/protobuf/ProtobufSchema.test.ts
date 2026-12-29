import { create, toBinary } from "@bufbuild/protobuf";
import {
  DescriptorProtoSchema,
  EnumDescriptorProtoSchema,
  FieldDescriptorProtoSchema,
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
  FileOptionsSchema,
  OneofDescriptorProtoSchema,
  ServiceDescriptorProtoSchema,
} from "@bufbuild/protobuf/wkt";
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { expect, it } from "vitest";

import { ProtobufSchema } from "./ProtobufSchema.js";
import { decodeProtobufWire, ProtobufBudget } from "./ProtobufWire.js";

const same = (value: string) => value;
const readSchema = (bytes: Uint8Array, messageType: string) =>
  ProtobufSchema.read(bytes, messageType, new ProtobufBudget(), same);

const decode = async (
  descriptor: Uint8Array,
  messageType: string,
  hex: string,
) => {
  const schema = await readSchema(descriptor, messageType);
  if (!schema.ok) throw new Error(schema.error.message);
  const bytes = Buffer.from(hex, "hex");
  return decodeProtobufWire(
    bytes,
    0,
    bytes.length,
    0,
    new ProtobufBudget(),
    same,
    schema.value,
  );
};

const orders = (kinds: readonly string[]) =>
  kinds.flatMap((kind) => [
    { kind, reverse: false },
    { kind, reverse: true },
  ]);

const descriptorDefinition = () =>
  create(FileDescriptorSetSchema, {
    file: [
      {
        name: "shared.proto",
        package: "capture",
        syntax: "proto3",
        messageType: [
          {
            name: "Payload",
            field: [{ name: "value", number: 1, type: 5, label: 1 }],
          },
        ],
      },
      {
        name: "entry.proto",
        package: "entry",
        syntax: "proto3",
        dependency: ["shared.proto"],
        messageType: [
          {
            name: "Message",
            field: [
              {
                name: "payload",
                number: 1,
                type: 11,
                typeName: ".capture.Payload",
                label: 1,
              },
            ],
          },
        ],
      },
    ],
  });

const conflictingFiles = (change: string, reverse: boolean) => {
  const definition = descriptorDefinition();
  const shared = definition.file[0]!;
  const duplicate = structuredClone(shared);
  if (change === "declarations") duplicate.messageType[0]!.name = "Other";
  else if (change === "package") duplicate.package = "other";
  else if (change === "imports") {
    definition.file.unshift(
      create(FileDescriptorProtoSchema, { name: "a.proto", syntax: "proto3" }),
      create(FileDescriptorProtoSchema, { name: "b.proto", syntax: "proto3" }),
    );
    shared.messageType = [];
    duplicate.messageType = [];
    shared.dependency = ["a.proto"];
    duplicate.dependency = ["b.proto"];
    definition.file.at(-1)!.messageType[0]!.field[0] = create(
      FieldDescriptorProtoSchema,
      { name: "value", number: 1, type: 5, label: 1 },
    );
  } else if (change === "presence") {
    shared.options = create(FileOptionsSchema);
    duplicate.options = create(FileOptionsSchema, { javaMultipleFiles: false });
  } else if (change === "opaque-file") {
    duplicate.$unknown = [
      { no: 50000, wireType: WireType.Varint, data: Uint8Array.of(1) },
    ];
  } else {
    shared.options = create(FileOptionsSchema);
    duplicate.options = create(FileOptionsSchema);
    shared.options.$unknown = [
      { no: 50000, wireType: WireType.Varint, data: Uint8Array.of(1) },
    ];
    duplicate.options.$unknown = [
      { no: 50000, wireType: WireType.Varint, data: Uint8Array.of(2) },
    ];
  }
  const sharedIndex = definition.file.indexOf(shared);
  definition.file.splice(
    sharedIndex,
    1,
    ...(reverse ? [duplicate, shared] : [shared, duplicate]),
  );
  return toBinary(FileDescriptorSetSchema, definition);
};

it.each(
  orders([
    "declarations",
    "package",
    "imports",
    "presence",
    "opaque-file",
    "opaque-option",
  ]),
)(
  "refuses descriptor files that repeat a name with different $kind (reverse=$reverse)",
  async ({ kind, reverse }) => {
    expect(
      await readSchema(conflictingFiles(kind, reverse), "entry.Message"),
    ).toMatchObject({
      ok: false,
      error: {
        kind: "malformed-descriptor",
        message: "Conflicting file identity in FileDescriptorSet",
      },
    });
  },
);

const reorderedSharedFile = () => {
  const shared = descriptorDefinition().file[0]!;
  return new BinaryWriter()
    .tag(12, WireType.LengthDelimited)
    .string(shared.syntax)
    .tag(4, WireType.LengthDelimited)
    .bytes(toBinary(DescriptorProtoSchema, shared.messageType[0]!))
    .tag(2, WireType.LengthDelimited)
    .string(shared.package)
    .tag(1, WireType.LengthDelimited)
    .string(shared.name)
    .finish();
};

it.each(["identical", "reordered", "opaque"])(
  "reads a descriptor file repeated with %s bytes once",
  async (mode) => {
    const definition = descriptorDefinition();
    const shared = definition.file[0]!;
    if (mode === "opaque") {
      shared.options = create(FileOptionsSchema);
      shared.options.$unknown = [
        { no: 50000, wireType: WireType.Varint, data: Uint8Array.of(7) },
      ];
    }
    const sharedBytes = toBinary(FileDescriptorProtoSchema, shared);
    const duplicate =
      mode === "reordered" ? reorderedSharedFile() : sharedBytes;
    const writer = new BinaryWriter();
    for (const file of [
      sharedBytes,
      duplicate,
      toBinary(FileDescriptorProtoSchema, definition.file[1]!),
      duplicate,
    ])
      writer.tag(1, WireType.LengthDelimited).bytes(file);
    expect(
      (await decode(writer.finish(), "entry.Message", "0a020801")).fields,
    ).toMatchObject([
      { number: 1, schema_name: "payload", schema_type: "capture.Payload" },
      { number: 1, schema_name: "value", schema_value: "1" },
    ]);
  },
);

const scalarMessage = (name: string, fieldName: string) =>
  create(DescriptorProtoSchema, {
    name,
    field: [{ name: fieldName, number: 1, type: 5, label: 1 }],
  });
const collidingDescriptor = (scope: string, reverse: boolean) => {
  const definition = create(FileDescriptorSetSchema, {
    file: [
      {
        name: "identity.proto",
        package: "capture",
        syntax: "proto3",
        messageType: [scalarMessage("Message", "alpha")],
      },
    ],
  });
  const file = definition.file[0]!;
  if (scope === "same-file") {
    file.messageType.push(scalarMessage("Message", "beta"));
    if (reverse) file.messageType.reverse();
  } else if (["across-files", "enum", "service"].includes(scope)) {
    const other = structuredClone(file);
    other.name = "other.proto";
    if (scope === "enum") {
      other.messageType = [];
      other.enumType.push(
        create(EnumDescriptorProtoSchema, {
          name: "Message",
          value: [{ name: "ZERO", number: 0 }],
        }),
      );
    } else if (scope === "service") {
      other.messageType = [];
      other.service.push(
        create(ServiceDescriptorProtoSchema, { name: "Message" }),
      );
    } else other.messageType[0]!.field[0]!.name = "beta";
    definition.file.push(other);
    if (reverse) definition.file.reverse();
  } else {
    const alternative =
      scope === "map-entry"
        ? create(DescriptorProtoSchema, {
            name: "Message",
            options: { mapEntry: true },
            field: [
              { name: "key", number: 1, type: 9, label: 1 },
              { name: "value", number: 2, type: 5, label: 1 },
            ],
          })
        : scalarMessage("Message", "beta");
    const children = [file.messageType[0]!, alternative];
    if (reverse) children.reverse();
    file.messageType = [
      create(DescriptorProtoSchema, { name: "Outer", nestedType: children }),
    ];
  }
  return toBinary(FileDescriptorSetSchema, definition);
};

it.each(
  orders([
    "same-file",
    "across-files",
    "nested",
    "enum",
    "service",
    "map-entry",
  ]),
)(
  "refuses a qualified name declared twice: $kind (reverse=$reverse)",
  async ({ kind, reverse }) => {
    expect(
      await readSchema(collidingDescriptor(kind, reverse), "capture.Message"),
    ).toMatchObject({
      ok: false,
      error: {
        kind: "malformed-descriptor",
        message: "Duplicate fully qualified type name in FileDescriptorSet",
      },
    });
  },
);

it("keeps empty-package, package, parent and case-sensitive names distinct", async () => {
  const definition = create(FileDescriptorSetSchema, {
    file: [
      {
        name: "root.proto",
        syntax: "proto3",
        messageType: [
          scalarMessage("Message", "root_value"),
          scalarMessage("message", "case_value"),
          create(DescriptorProtoSchema, {
            name: "Outer",
            nestedType: [scalarMessage("Message", "nested_value")],
          }),
        ],
      },
      {
        name: "package.proto",
        package: "capture",
        syntax: "proto3",
        messageType: [scalarMessage("Message", "package_value")],
      },
    ],
  });
  const bytes = toBinary(FileDescriptorSetSchema, definition);
  for (const [messageType, fieldName] of [
    ["Message", "root_value"],
    ["message", "case_value"],
    ["Outer.Message", "nested_value"],
    ["capture.Message", "package_value"],
  ] as const)
    expect((await decode(bytes, messageType, "0801")).fields).toMatchObject([
      { number: 1, schema_name: fieldName, schema_value: "1" },
    ]);
});

const fieldDefinition = () =>
  create(FileDescriptorSetSchema, {
    file: [
      {
        name: "identity.proto",
        package: "capture",
        syntax: "proto3",
        messageType: [
          {
            name: "Message",
            field: [
              { name: "first", number: 1, type: 5, label: 3 },
              { name: "second", number: 2, type: 5, label: 1 },
              {
                name: "child",
                number: 3,
                type: 11,
                typeName: ".capture.Message.Child",
                label: 1,
              },
            ],
            nestedType: [
              {
                name: "Child",
                field: [{ name: "value", number: 1, type: 5, label: 1 }],
              },
            ],
          },
        ],
      },
    ],
  });

type MessageDefinition = ReturnType<
  typeof fieldDefinition
>["file"][number]["messageType"][number];
const alias = (name: string, number: number, oneofIndex?: number) =>
  create(FieldDescriptorProtoSchema, {
    name,
    number,
    type: 5,
    label: 1,
    ...(oneofIndex === undefined ? {} : { oneofIndex }),
  });

it.each<[string, string, (message: MessageDefinition) => void]>([
  [
    "a repeated number",
    "Duplicate field number 1",
    ({ field }) => {
      field[1]!.number = 1;
    },
  ],
  [
    "a repeated number in reverse order",
    "Duplicate field number 1",
    ({ field }) => {
      field[1]!.number = 1;
      field.reverse();
    },
  ],
  [
    "a repeated number in a nested message",
    "Duplicate field number 1",
    ({ nestedType }) => {
      nestedType[0]!.field.push(alias("alias", 1));
    },
  ],
  [
    "a repeated number in a oneof",
    "Duplicate field number 1",
    (message) => {
      message.oneofDecl.push(
        create(OneofDescriptorProtoSchema, { name: "choice" }),
      );
      message.field.push(alias("alias", 1, 0));
    },
  ],
  [
    "a repeated name",
    "Duplicate field name first",
    ({ field }) => {
      field[1]!.name = "first";
    },
  ],
  [
    "a repeated name in reverse order",
    "Duplicate field name first",
    ({ field }) => {
      field[1]!.name = "first";
      field.reverse();
    },
  ],
  [
    "a repeated name in a nested message",
    "Duplicate field name value",
    ({ nestedType }) => {
      nestedType[0]!.field.push(alias("value", 2));
    },
  ],
  ...[0, -1, 19000, 19999, 536870912].map(
    (number): [string, string, (message: MessageDefinition) => void] => [
      `the number ${number}`,
      `Invalid field number ${number}`,
      ({ field }) => {
        field[1]!.number = number;
      },
    ],
  ),
])("refuses a message field with %s", async (_, diagnostic, change) => {
  const definition = fieldDefinition();
  change(definition.file[0]!.messageType[0]!);
  expect(
    await readSchema(
      toBinary(FileDescriptorSetSchema, definition),
      "capture.Message",
    ),
  ).toMatchObject({
    ok: false,
    error: {
      kind: "malformed-descriptor",
      message: expect.stringContaining(diagnostic),
    },
  });
});

it("admits numbers beside the reserved range and reuses them in nested messages", async () => {
  const definition = fieldDefinition();
  const message = definition.file[0]!.messageType[0]!;
  message.nestedType[0]!.field[0]!.name = "first";
  message.field.push(
    alias("before_reserved", 18999),
    alias("after_reserved", 20000),
    alias("last_legal", 536870911),
  );
  const { fields } = await decode(
    toBinary(FileDescriptorSetSchema, definition),
    "capture.Message",
    "0801080210031a020804",
  );
  expect(fields).toHaveLength(5);
  expect(fields).toMatchObject([
    { offset: 0, number: 1, schema_name: "first", schema_value: "1" },
    { offset: 2, number: 1, schema_name: "first", schema_value: "2" },
    { offset: 4, number: 2, schema_name: "second", schema_value: "3" },
    {
      offset: 6,
      number: 3,
      schema_name: "child",
      schema_type: "capture.Message.Child",
    },
    { offset: 8, number: 1, schema_name: "first", schema_value: "4" },
  ]);
});
