import { describe, expect, it } from "vitest";

import { recognizeBoundedArtifactFormat } from "../artifactFormatRecognition.js";
import { parseJavaSerialization } from "./javaSerialization.js";
import type { JavaSerializationLimits } from "./javaSerializationLimits.js";
import { hasJavaSerializationHeader } from "./javaSerializationProtocol.js";
import {
  javaClass,
  javaProxyClass,
  javaReference,
  javaStream,
  javaString,
  JDK_LINKED_HASH_MAP_STREAM,
  u32,
} from "./javaSerialization.fixture.js";

const parse = (bytes: Buffer, limits?: Partial<JavaSerializationLimits>) =>
  parseJavaSerialization(bytes, () => Promise.resolve(), limits);

describe("Java serialization recognition", () => {
  it.each([
    ["a stream", javaStream(0x70)],
    ["a header cut after its magic", javaStream().subarray(0, 3)],
  ])("claims %s", (_name, bytes) => {
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        xmlPlistSignature: false,
      }),
    ).toBe("java-serialization");
  });

  it("leaves other versions and magics unclaimed", () => {
    for (const bytes of [
      Buffer.from([0xac, 0xed, 0, 4, 0x70]),
      Buffer.from([0xac, 0xee, 0, 5, 0x70]),
    ])
      expect(hasJavaSerializationHeader(bytes, bytes.length)).toBe(false);
  });
});

describe("Java serialization written by a JDK", () => {
  it("reads every class, field and handle", async () => {
    const { metadata, limitations } = await parse(JDK_LINKED_HASH_MAP_STREAM);
    expect(limitations).toEqual([]);
    expect(metadata.parsed_bytes).toBe(JDK_LINKED_HASH_MAP_STREAM.length);
    const byName = new Map(metadata.classes.map((item) => [item.name, item]));
    const hashMap = byName.get("java.util.HashMap");
    expect(hashMap).toMatchObject({
      serial_version_uid: "362498820763181265",
      flags: 3,
      fields: [
        { name: "loadFactor", type: "F" },
        { name: "threshold", type: "I" },
      ],
      super_handle: null,
    });
    expect(byName.get("java.util.LinkedHashMap")).toMatchObject({
      serial_version_uid: "3801124242820219131",
      super_handle: hashMap?.handle,
      instance_count: 1,
    });
    expect(byName.get("java.util.concurrent.TimeUnit")).toMatchObject({
      serial_version_uid: "0",
      instance_count: 1,
    });
    expect([...byName.keys()]).toEqual(
      expect.arrayContaining(["[I", "[[I", "[Ljava.lang.String;"]),
    );
    expect(metadata).toMatchObject({ enum_count: 1, class_object_count: 1 });
  });
});

describe("Java serialization grammar", () => {
  it("resolves shared descriptors, field type strings and cycles", async () => {
    const node = javaClass({
      name: "Node",
      uid: -5n,
      fields: [
        ["I", "value"],
        ["L", "next", javaString("LNode;")],
      ],
    });
    const { metadata, limitations } = await parse(
      javaStream(
        0x73,
        node,
        u32(1),
        Buffer.concat([
          Buffer.from([0x73]),
          javaReference(0),
          u32(2),
          javaReference(2),
        ]),
      ),
    );
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      class_count: 1,
      object_count: 2,
      reference_count: 2,
      classes: [
        {
          handle: 0x7e0000,
          name: "Node",
          serial_version_uid: "-5",
          fields: [
            { name: "value", type: "I" },
            { name: "next", type: "LNode;" },
          ],
          instance_count: 2,
        },
      ],
    });
  });

  it("walks deeply nested objects without recursion", async () => {
    const node = javaClass({
      name: "Node",
      fields: [["L", "next", javaString("LNode;")]],
    });
    const link = Buffer.concat([Buffer.from([0x73]), javaReference(0)]);
    const { metadata } = await parse(
      javaStream(
        0x73,
        node,
        Buffer.concat(Array.from({ length: 50_000 }, () => link)),
        0x70,
      ),
    );
    expect(metadata.object_count).toBe(50_001);
  });

  const nestedClass = Buffer.concat([Buffer.from([0x76]), javaReference(0)]);
  it.each([
    [
      "arrays",
      javaClass({ name: "[Ljava.lang.Object;" }),
      Buffer.concat([Buffer.from([0x75]), javaReference(0), u32(1)]),
      Buffer.from([0x70]),
    ],
    [
      "arrays after an empty element",
      javaClass({ name: "[Ljava.lang.Object;" }),
      Buffer.concat([
        Buffer.from([0x75]),
        javaReference(0),
        u32(2),
        Buffer.from([0x70]),
      ]),
      Buffer.from([0x70]),
    ],
    [
      "custom data",
      javaClass({ name: "Box", flags: 3 }),
      Buffer.concat([Buffer.from([0x73]), javaReference(0)]),
      Buffer.alloc(50_000, 0x78),
    ],
    [
      "class annotations",
      javaClass({ name: "Base" }),
      Buffer.concat([javaClass({ name: "C" }).subarray(0, -2), nestedClass]),
      Buffer.alloc(100_000, Buffer.from([0x78, 0x70])),
    ],
  ])("walks 50,000 nested %s without recursion", async (_name, ...parts) => {
    const [descriptor, opening, closing] = parts;
    const stream = javaStream(
      descriptor,
      Buffer.alloc(opening.length * 50_000, opening),
      closing,
    );
    const { metadata } = await parse(stream);
    expect(metadata.parsed_bytes).toBe(stream.length);
    expect(
      metadata.array_count +
        metadata.object_count +
        metadata.class_object_count,
    ).toBe(50_000);
  });

  it("reads superclass data first and skips custom data", async () => {
    const base = javaClass({ name: "Base", flags: 3, fields: [["J", "id"]] });
    const { metadata, limitations } = await parse(
      javaStream(
        0x73,
        javaClass({ name: "Sub", fields: [["Z", "on"]], superClass: base }),
        Buffer.alloc(8, 1),
        Buffer.from([0x77, 2, 9, 9, 0x70, 0x78]),
        1,
      ),
    );
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      block_data_count: 1,
      block_data_bytes: 2,
      classes: [
        { name: "Sub", super_handle: 0x7e0001 },
        { name: "Base", super_handle: null, instance_count: 0 },
      ],
    });
  });

  it("reports proxies and clears handles on reset", async () => {
    const { metadata } = await parse(
      javaStream(0x73, javaProxyClass("a.B", "c.D"), 0x79, javaString("x")),
    );
    expect(metadata).toMatchObject({
      reset_count: 1,
      string_count: 1,
      classes: [
        {
          name: null,
          proxy_interfaces: ["a.B", "c.D"],
          serial_version_uid: null,
          flags: null,
        },
      ],
    });
    await expect(
      parse(javaStream(javaString("x"), 0x79, javaReference(0))),
    ).rejects.toMatchObject({ failure: { field: "handle" } });
  });
});

describe("Java serialization custom writers", () => {
  const next = ["L", "next", javaString("LNode;")] as const;
  const count = ["I", "count"] as const;
  const block = Buffer.from([0x77, 4, 0, 0, 0, 9]);
  const end = Buffer.from([0x78]);
  const custom = (fields: readonly (typeof next | typeof count)[]) =>
    javaClass({ name: "Custom", flags: 3, fields });

  it.each([
    ["before its object fields", [next], [block, 0x70, end], 1],
    ["instead of its object fields", [next], [block, end], 1],
    ["with no fields or data at all", [next], [end], 0],
    [
      "after its primitive fields",
      [count, next],
      [u32(7), 0x70, block, end],
      1,
    ],
  ])("reads data written %s", async (_name, fields, data, blocks) => {
    const { metadata, limitations } = await parse(
      javaStream(0x73, custom(fields), ...data, javaString("after")),
    );
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      block_data_count: blocks,
      string_count: 2,
    });
  });

  it.each([
    ["custom data comes first", [block, u32(7), end]],
    ["the fields are omitted", [block, end]],
    ["nothing was written", [end]],
    ["a field value looks like a marker", [u32(0x7700_0000), end]],
  ])("stops before primitive fields when %s", async (_name, data) => {
    const prefix = javaStream(0x73, custom([count]));
    const { metadata, limitations } = await parse(
      Buffer.concat([prefix, ...data, javaString("after")]),
    );
    expect(metadata).toMatchObject({
      parsed_bytes: prefix.length,
      object_count: 1,
      block_data_count: 0,
      string_count: 0,
    });
    expect(limitations).toEqual([
      expect.stringContaining("Custom has a writeObject method"),
    ]);
  });
});

describe("Java serialization partial and invalid streams", () => {
  it("stops at external data without block markers", async () => {
    const { metadata, limitations } = await parse(
      javaStream(0x73, javaClass({ name: "Ext", flags: 4 }), u32(1)),
    );
    expect(metadata.classes[0]?.name).toBe("Ext");
    expect(limitations).toEqual([
      expect.stringContaining("Ext wrote external data without block markers"),
    ]);
  });

  it("reads external data with block markers", async () => {
    const { limitations } = await parse(
      javaStream(
        0x73,
        javaClass({ name: "Ext", flags: 12 }),
        Buffer.from([0x77, 1, 9, 0x78]),
      ),
    );
    expect(limitations).toEqual([]);
  });

  it("reports trailing bytes and a recorded exception", async () => {
    expect(
      (await parse(javaStream(0x70, Buffer.from("JUNK")))).limitations,
    ).toEqual([expect.stringContaining("4 byte(s) from offset 5")]);
    const { metadata, limitations } = await parse(
      javaStream(0x7b, 0x73, javaClass({ name: "IOException" })),
    );
    expect(metadata.exception_count).toBe(1);
    expect(limitations).toHaveLength(1);
  });

  it("reads a class object written inside its own annotation", async () => {
    const { metadata, limitations } = await parse(
      javaStream(
        0x76,
        javaClass({
          name: "Annotated",
          annotation: Buffer.concat([Buffer.from([0x76]), javaReference(0)]),
          superClass: javaClass({ name: "Base" }),
        }),
        javaReference(1),
        javaReference(3),
      ),
    );
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      class_object_count: 2,
      reference_count: 3,
    });
    expect(
      metadata.classes.map(({ name, super_handle }) => [name, super_handle]),
    ).toEqual([
      ["Annotated", 0x7e0002],
      ["Base", null],
    ]);
  });

  it.each([
    ["a cut string", javaStream(0x74, 0, 9, 1), "truncated"],
    [
      "a cut array",
      javaStream(0x75, javaClass({ name: "[J" }), u32(9)),
      "truncated",
    ],
    ["an unknown first code", javaStream(0x20), "malformed"],
    ["an instance without a class", javaStream(0x73, 0x70), "malformed"],
    [
      "a class used while it is being declared",
      javaStream(
        0x73,
        javaClass({ name: "Loop", superClass: javaReference(0) }),
      ),
      "malformed",
    ],
    [
      "an instance of a class that is being declared",
      javaStream(
        0x76,
        javaClass({
          name: "Early",
          annotation: Buffer.concat([Buffer.from([0x73]), javaReference(0)]),
        }),
      ),
      "malformed",
    ],
    [
      "conflicting class flags",
      javaStream(0x73, javaClass({ name: "Both", flags: 6 })),
      "malformed",
    ],
    [
      "an unknown field type",
      javaStream(0x73, javaClass({ name: "A", fields: [["Q", "f"]] })),
      "malformed",
    ],
  ])("refuses %s", async (_name, bytes, kind) => {
    await expect(parse(bytes)).rejects.toMatchObject({ failure: { kind } });
  });

  it("bounds handles and the class listing", async () => {
    const strings = javaStream(javaString("a"), javaString("b"));
    await expect(parse(strings, { handles: 2 })).resolves.toBeDefined();
    await expect(parse(strings, { handles: 1 })).rejects.toMatchObject({
      failure: { kind: "limit", limit: { maximum: 1 } },
    });
    const { metadata, limitations } = await parse(
      javaStream(
        ...Array.from({ length: 1025 }, (_, index) =>
          javaClass({ name: `C${String(index)}` }),
        ),
      ),
    );
    expect(metadata.class_count).toBe(1025);
    expect(metadata.classes).toHaveLength(1024);
    expect(limitations).toEqual([
      "Only the first 1024 of 1025 class descriptors are listed.",
    ]);
  });
});

describe("Java serialization resource bounds", () => {
  it("decodes a field type string shared by many fields once", async () => {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(1_048_576n);
    const { metadata } = await parse(
      javaStream(
        0x7c,
        size,
        Buffer.alloc(1_048_576, "x"),
        ...Array.from({ length: 40 }, () =>
          javaClass({
            name: "Shared",
            fields: Array.from(
              { length: 255 },
              () => ["L", "f", javaReference(0)] as const,
            ),
          }),
        ),
      ),
    );
    expect(metadata.class_count).toBe(40);
  });

  it("walks a long superclass chain without recursion", async () => {
    let superClass: Buffer = Buffer.from([0x70]);
    const link = javaClass({ name: "C", superClass: Buffer.alloc(0) });
    superClass = Buffer.concat([
      ...Array.from({ length: 50_000 }, () => link),
      superClass,
    ]);
    const { metadata } = await parse(javaStream(0x73, superClass));
    expect(metadata).toMatchObject({ class_count: 50_000, object_count: 1 });
  });

  it("reads every class section of nested instances in order", async () => {
    const oldest = javaClass({
      name: "Oldest",
      fields: [["L", "next", javaString("LYoungest;")]],
    });
    const middle = javaClass({
      name: "Middle",
      fields: [["I", "id"]],
      superClass: oldest,
    });
    const youngest = javaClass({
      name: "Youngest",
      flags: 3,
      superClass: middle,
    });
    const tail = Buffer.concat([u32(7), Buffer.from([0x77, 1, 9, 0x78])]);
    const { metadata, limitations } = await parse(
      javaStream(0x73, youngest, 0x73, javaReference(0), 0x70, tail, tail),
    );
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({ object_count: 2, block_data_count: 2 });
  });

  it("bounds class sections, fields and proxy interfaces", async () => {
    const pair = javaClass({
      name: "Sub",
      fields: [["Z", "on"]],
      superClass: javaClass({ name: "Base", fields: [["Z", "on"]] }),
    });
    const values = Buffer.from([1, 1]);
    const objects = javaStream(
      0x73,
      pair,
      values,
      0x73,
      javaReference(0),
      values,
    );
    await expect(parse(objects, { classData: 4 })).resolves.toBeDefined();
    await expect(parse(objects, { classData: 3 })).rejects.toMatchObject({
      failure: { kind: "limit", limit: { maximum: 3 } },
    });
    await expect(parse(objects, { members: 1 })).rejects.toMatchObject({
      failure: { kind: "limit", limit: { maximum: 1 } },
    });
    await expect(
      parse(javaStream(0x73, javaProxyClass("a.B", "c.D")), { members: 1 }),
    ).rejects.toMatchObject({ failure: { kind: "limit" } });
  });

  it("states a repeated writer exception once", async () => {
    const { metadata, limitations } = await parse(
      javaStream(0x7b, 0x70, 0x7b, 0x70),
    );
    expect(metadata.exception_count).toBe(2);
    expect(limitations).toHaveLength(1);
  });
});
