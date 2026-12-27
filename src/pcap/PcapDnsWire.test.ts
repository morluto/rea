import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { parseDnsMessageRaw } from "./PcapDnsWire.js";

it.each([
  { version: "4.4.19", recording: "dns-raw-tree.json" },
  { version: "5.0.1", recording: "dns-raw-tree-5.0.1.json" },
])(
  "preserves real TShark $version display collisions with distinct wire label identities",
  async ({ recording }) => {
    const packets = JSON.parse(
      await readFile(
        new URL(`../../tests/fixtures/pcap/${recording}`, import.meta.url),
        "utf8",
      ),
    ) as { _source: { layers: { dns: unknown; dns_raw: unknown } } }[];
    const recordedDnsMessages = packets.flatMap(({ _source: { layers } }) => {
      if (layers.dns === undefined) return [];
      const sources = Array.isArray(layers.dns) ? layers.dns : [layers.dns];
      const raws =
        sources.length > 1 ? (layers.dns_raw as unknown[]) : [layers.dns_raw];
      return sources.map((source, index) => ({ source, raw: raws[index] }));
    });
    const facts = recordedDnsMessages.map(({ raw, source }) =>
      parseDnsMessageRaw(raw, source),
    );
    expect(facts.map((fact) => fact.questions[0]?.query)).toEqual(
      Array(5).fill("a.b.example"),
    );
    expect(facts.map((fact) => fact.questions[0]?.labels_hex)).toEqual([
      ["612e62", "6578616d706c65"],
      ["61", "62", "6578616d706c65"],
      ["612e62", "6578616d706c65"],
      ["61", "62", "6578616d706c65"],
      ["612e62", "6578616d706c65"],
    ]);
    for (const fact of facts)
      expect(fact).toMatchObject({
        assigned: [[0, "192.0.2.9"]],
        unattributed: [],
        incomplete: false,
      });
  },
);

it("does not attribute addresses on NXDOMAIN (nonzero RCODE)", () => {
  const query = label("612e62", "6578616d706c65");
  const answer = rr(query, 1, address);
  const bytes = Buffer.concat([
    word(1),
    word(0x8183),
    word(1),
    word(1),
    word(0),
    word(0),
    query,
    word(1),
    word(1),
    answer,
  ]);
  const facts = parse(bytes);
  expect(facts).toMatchObject({
    assigned: [],
    unattributed: ["192.0.2.9"],
    incomplete: true,
  });
  expect(facts.incomplete_reasons).toContainEqual(
    expect.stringContaining("RCODE"),
  );
});

it("does not attribute addresses on non-QUERY opcode", () => {
  const query = label("612e62", "6578616d706c65");
  const answer = rr(query, 1, address);
  const bytes = Buffer.concat([
    word(1),
    word(0x9180),
    word(1),
    word(1),
    word(0),
    word(0),
    query,
    word(1),
    word(1),
    answer,
  ]);
  const facts = parse(bytes);
  expect(facts).toMatchObject({
    assigned: [],
    unattributed: ["192.0.2.9"],
    incomplete: true,
  });
});

it("does not attribute addresses when EDNS OPT extended RCODE is nonzero (BADVERS)", () => {
  const query = label("612e62", "6578616d706c65");
  const answer = rr(query, 1, address);
  const optTtl = Buffer.alloc(4);
  optTtl.writeUInt32BE(1 << 24);
  const opt = Buffer.concat([
    Buffer.from([0]),
    word(41),
    word(4096),
    optTtl,
    word(0),
  ]);
  const bytes = Buffer.concat([
    word(1),
    word(0x8180),
    word(1),
    word(1),
    word(0),
    word(1),
    query,
    word(1),
    word(1),
    answer,
    opt,
  ]);
  const facts = parse(bytes);
  expect(facts).toMatchObject({
    assigned: [],
    unattributed: ["192.0.2.9"],
    incomplete: true,
    incomplete_reasons: [expect.stringContaining("RCODE is nonzero (16)")],
  });
});

it("does not let a second OPT record clear an earlier extended RCODE", () => {
  const query = label("612e62", "6578616d706c65");
  const answer = rr(query, 1, address);
  const opt = (extended: number) => {
    const ttl = Buffer.alloc(4);
    ttl.writeUInt32BE(extended << 24);
    return Buffer.concat([
      Buffer.from([0]),
      word(41),
      word(4096),
      ttl,
      word(0),
    ]);
  };
  const bytes = Buffer.concat([
    word(1),
    word(0x8180),
    word(1),
    word(1),
    word(0),
    word(2),
    query,
    word(1),
    word(1),
    answer,
    opt(1),
    opt(0),
  ]);
  // RFC 6891 makes more than one OPT record a format error.
  expect(parse(bytes)).toMatchObject({
    assigned: [],
    unattributed: ["192.0.2.9"],
    incomplete: true,
  });
});

it("preserves both nonzero RCODE rejection and TC truncation reasons", () => {
  const query = label("612e62", "6578616d706c65");
  const answer = rr(query, 1, address);
  const bytes = Buffer.concat([
    word(1),
    word(0x8383),
    word(1),
    word(1),
    word(0),
    word(0),
    query,
    word(1),
    word(1),
    answer,
  ]);
  const facts = parse(bytes);
  expect(facts).toMatchObject({
    assigned: [],
    unattributed: ["192.0.2.9"],
    incomplete: true,
  });
  expect(facts.incomplete_reasons).toEqual([
    expect.stringContaining("RCODE is nonzero (3)"),
    "DNS message declares truncation (TC); captured records are incomplete",
  ]);
});

const label = (...labels: readonly string[]): Buffer =>
  Buffer.concat([
    ...labels.map((hex) => {
      const bytes = Buffer.from(hex, "hex");
      return Buffer.concat([Buffer.from([bytes.length]), bytes]);
    }),
    Buffer.from([0]),
  ]);
const word = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
};
const rr = (owner: Buffer, type: number, data: Buffer, dnsClass = 1): Buffer =>
  Buffer.concat([
    owner,
    word(type),
    word(dnsClass),
    Buffer.alloc(4),
    word(data.length),
    data,
  ]);
const packet = (
  question: Buffer,
  answers: readonly Buffer[],
  other: readonly Buffer[] = [],
  type = 1,
): Buffer =>
  Buffer.concat([
    word(1),
    word(0x8180),
    word(1),
    word(answers.length),
    word(0),
    word(other.length),
    question,
    word(type),
    word(1),
    ...answers,
    ...other,
  ]);
const parse = (
  bytes: Buffer,
  queries: readonly string[] = ["source display"],
  addresses: readonly string[] = ["192.0.2.9"],
  family: "dns" | "mdns" | "llmnr" = "dns",
) =>
  parseDnsMessageRaw(
    [bytes.toString("hex"), 42, bytes.length, 0, 1],
    {
      "dns.id_raw": ["0001", 42, 2, 0, 5],
      Queries: { "dns.qry.name": queries },
      Answers: { "dns.a": addresses },
    },
    family,
  );
const pointer = Buffer.from([0xc0, 0x0c]);
const address = Buffer.from([192, 0, 2, 9]);

it.each([
  { family: "dns", hasAnswers: false },
  { family: "dns", hasAnswers: true },
  { family: "llmnr", hasAnswers: false },
  { family: "llmnr", hasAnswers: true },
] as const)(
  "retains observed records but marks conventional TC responses incomplete: %j",
  ({ family, hasAnswers }) => {
    const bytes = packet(
      label("61"),
      hasAnswers ? [rr(pointer, 1, address)] : [],
    );
    bytes.writeUInt16BE(0x8380, 2);
    const facts = parse(bytes, ["a"], hasAnswers ? ["192.0.2.9"] : [], family);
    expect(facts.questions).toEqual([{ query: "a", labels_hex: ["61"] }]);
    expect(facts.assigned).toEqual(hasAnswers ? [[0, "192.0.2.9"]] : []);
    expect(facts.unattributed).toEqual([]);
    expect(facts.incomplete).toBe(true);
    expect(facts.incomplete_reasons).toContain(
      "DNS message declares truncation (TC); captured records are incomplete",
    );
  },
);

it.each([false, true])(
  "does not infer conventional truncation from multicast DNS TC (has answers: %s)",
  (hasAnswers) => {
    const bytes = packet(
      label("61"),
      hasAnswers ? [rr(pointer, 1, address)] : [],
    );
    bytes.writeUInt16BE(0x8400, 2);
    const addresses = hasAnswers ? ["192.0.2.9"] : [];
    const complete = parse(bytes, ["a"], addresses, "mdns");
    expect(complete.incomplete).toBe(false);
    bytes.writeUInt16BE(0x8600, 2);
    expect(parse(bytes, ["a"], addresses, "mdns")).toEqual(complete);
  },
);

it("preserves ownership limitations alongside declared DNS truncation", () => {
  const bytes = packet(label("61"), [], [rr(pointer, 1, address)]);
  bytes.writeUInt16BE(0x8380, 2);
  const facts = parse(bytes);
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
  expect(facts.incomplete_reasons).toHaveLength(2);
});

it("joins compressed CNAMEs using ASCII-folded bytes while retaining original labels", () => {
  const query = label("414243", "6578616d706c65");
  const alias = label("616263", "6578616d706c65");
  const target = label("00ff2e5c", "6578616d706c65");
  const facts = parse(
    packet(query, [rr(alias, 5, target), rr(target, 1, address)]),
  );
  expect(facts.questions).toEqual([
    { query: "source display", labels_hex: ["414243", "6578616d706c65"] },
  ]);
  expect(facts.assigned).toEqual([[0, "192.0.2.9"]]);
  expect(facts.incomplete).toBe(false);
});

it("does not conflate a literal label dot with a separator during address ownership", () => {
  const facts = parse(
    packet(label("612e62", "6578616d706c65"), [
      rr(label("61", "62", "6578616d706c65"), 1, address),
    ]),
  );
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
  expect(facts.incomplete).toBe(true);
});

it("skips unrelated RR layouts without flattened SRV or NSEC field assumptions", () => {
  const query = label("61");
  const facts = parse(
    packet(query, [
      rr(pointer, 33, Buffer.alloc(6)),
      rr(pointer, 47, Buffer.from([0, 0, 1, 0])),
      rr(pointer, 1, address),
    ]),
  );
  expect(facts.assigned).toEqual([[0, "192.0.2.9"]]);
  expect(facts.incomplete).toBe(false);
});

it.each([
  ["truncated RDATA", (bytes: Buffer) => bytes.subarray(0, bytes.length - 1)],
  [
    "compression cycle",
    (bytes: Buffer) => {
      const copy = Buffer.from(bytes);
      copy[12] = 0xc0;
      copy[13] = 12;
      return copy;
    },
  ],
  [
    "unsupported extended label",
    (bytes: Buffer) => {
      const copy = Buffer.from(bytes);
      copy[12] = 0x40;
      return copy;
    },
  ],
  [
    "extra trailing bytes",
    (bytes: Buffer) => Buffer.concat([bytes, Buffer.from([1])]),
  ],
])("preserves producer address facts after %s", (_name, mutate) => {
  const facts = parse(mutate(packet(label("61"), [rr(pointer, 1, address)])));
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
  expect(facts.incomplete).toBe(true);
});

it("retains known question identity when a later RR is malformed", () => {
  const bytes = packet(label("61"), [rr(pointer, 1, address)]);
  expect(parse(bytes.subarray(0, bytes.length - 1)).questions).toEqual([
    { query: "source display", labels_hex: ["61"] },
  ]);
});

it.each(["dns", "llmnr", "mdns"] as const)(
  "keeps admitted header coverage facts when a %s answer is short",
  (family) => {
    const bytes = packet(label("61"), [rr(pointer, 1, address)]);
    bytes.writeUInt16BE(0x8380, 2);
    const facts = parse(
      bytes.subarray(0, bytes.length - 1),
      ["a"],
      ["192.0.2.9"],
      family,
    );
    expect(facts).toEqual({
      questions: [{ query: "a", labels_hex: ["61"] }],
      assigned: [],
      unattributed: ["192.0.2.9"],
      incomplete: true,
      incomplete_reasons: [
        expect.stringContaining("record data is truncated"),
        ...(family === "mdns" ? [] : [expect.stringContaining("(TC)")]),
      ],
    });
  },
);

it("retains each ambiguous producer question occurrence when raw identity is unavailable", () => {
  const facts = parseDnsMessageRaw(null, {
    "dns.qry.name": ["same", "same"],
    "dns.a": ["192.0.2.9"],
  });
  expect(facts.questions).toEqual([
    { query: "same", labels_hex: null },
    { query: "same", labels_hex: null },
  ]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
});

it("keeps additional addresses observed but unattributed", () => {
  const facts = parse(packet(label("61"), [], [rr(pointer, 1, address)]));
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
});

it("preserves producer IPv6 formatting and masks mDNS cache-flush class bits", () => {
  const bytes = packet(
    label("61"),
    [rr(pointer, 28, Buffer.alloc(16), 0x8001)],
    [],
    28,
  );
  const facts = parseDnsMessageRaw(
    [bytes.toString("hex"), 0, bytes.length, 0, 1],
    {
      "dns.id_raw": ["0001", 0, 2, 0, 5],
      "dns.qry.name": "a",
      "dns.aaaa": "::",
      "dns.resp.cache_flush": "1",
    },
    "mdns",
  );
  expect(facts.assigned).toEqual([[0, "::"]]);
});

it("keeps a unicast high-bit class distinct from IN", () => {
  const facts = parse(packet(label("61"), [rr(pointer, 1, address, 0x8001)]));
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
});

it("matches producer addresses to wire bytes rather than shifted type queues", () => {
  const facts = parse(
    packet(label("61"), [
      rr(pointer, 1, Buffer.concat([label("78"), word(1)]), 3),
      rr(pointer, 1, address),
    ]),
  );
  expect(facts.assigned).toEqual([[0, "192.0.2.9"]]);
  expect(facts.incomplete).toBe(false);
  const mismatch = parse(
    packet(label("61"), [rr(pointer, 1, address)]),
    ["a"],
    ["192.0.2.99"],
  );
  expect(mismatch.assigned).toEqual([]);
  expect(mismatch.unattributed).toEqual(["192.0.2.99"]);
});

it("retains unmatched producer addresses as incomplete evidence", () => {
  const facts = parse(
    packet(label("61"), [rr(pointer, 1, address)]),
    ["a"],
    ["192.0.2.99", "192.0.2.9"],
  );
  expect(facts.assigned).toEqual([[0, "192.0.2.9"]]);
  expect(facts.unattributed).toEqual(["192.0.2.99"]);
  expect(facts.incomplete).toBe(true);
});

it.each([
  [
    rr(pointer, 5, label("62")),
    rr(pointer, 5, label("63")),
    rr(label("62"), 1, address),
  ],
  [
    rr(pointer, 5, label("62")),
    rr(label("62"), 5, pointer),
    rr(label("62"), 1, address),
  ],
])("declines conflicting or cyclic CNAME ownership", (...answers) => {
  const facts = parse(packet(label("61"), answers));
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
});

it.each([5, 15, 28])(
  "does not assign IPv4 data to question type %i",
  (type) => {
    const facts = parse(
      packet(label("61"), [rr(pointer, 1, address)], [], type),
    );
    expect(facts.assigned).toEqual([]);
    expect(facts.unattributed).toEqual(["192.0.2.9"]);
  },
);

it("retains multiple question identities without assigning ambiguous response ownership", () => {
  const bytes = Buffer.concat([
    word(1),
    word(0x8180),
    word(2),
    word(1),
    word(0),
    word(0),
    label("61"),
    word(1),
    word(1),
    label("62"),
    word(1),
    word(1),
    rr(pointer, 1, address),
  ]);
  const facts = parse(bytes, ["a", "b"]);
  expect(facts.questions.map((question) => question.labels_hex)).toEqual([
    ["61"],
    ["62"],
  ]);
  expect(facts.assigned).toEqual([]);
  expect(facts.unattributed).toEqual(["192.0.2.9"]);
});

it.each([
  { version: "4.4.19", recording: "dns-family-tree.json" },
  { version: "5.0.1", recording: "dns-family-tree-5.0.1.json" },
])(
  "parses recorded TShark $version DNS, mDNS and LLMNR trees with protocol-specific class semantics",
  async ({ recording }) => {
    const packets = JSON.parse(
      await readFile(
        new URL(`../../tests/fixtures/pcap/${recording}`, import.meta.url),
        "utf8",
      ),
    ) as { _source: { layers: Record<string, unknown> } }[];
    for (const [index, family] of (
      ["dns", "mdns", "llmnr"] as const
    ).entries()) {
      const layers = packets[index]!._source.layers;
      const facts = parseDnsMessageRaw(
        layers[`${family}_raw`],
        layers[family],
        family,
      );
      expect(facts).toMatchObject({
        questions: [
          { query: "a.example", labels_hex: ["61", "6578616d706c65"] },
        ],
        assigned: [[0, "192.0.2.9"]],
        incomplete: false,
      });
      const incomplete = parseDnsMessageRaw(null, layers[family], family);
      expect(incomplete.questions).toEqual([
        { query: "a.example", labels_hex: null },
      ]);
      expect(incomplete.assigned).toEqual([]);
      expect(incomplete.unattributed).toEqual(["192.0.2.9"]);
      expect(incomplete.incomplete).toBe(true);
      expect(incomplete.incomplete_reasons?.length).toBeGreaterThan(0);
    }
  },
);

it.each([
  { layout: "an unresolved data source", suffix: [null], decoded: true },
  { layout: "a negative data source index", suffix: [-1], decoded: false },
  { layout: "a textual data source index", suffix: ["0"], decoded: false },
  { layout: "an unknown seventh element", suffix: [0, 0], decoded: false },
])("handles a raw tuple with $layout", ({ suffix, decoded }) => {
  const bytes = packet(label("61"), [rr(pointer, 1, address)]);
  const facts = parseDnsMessageRaw(
    [bytes.toString("hex"), 42, bytes.length, 0, 1, ...suffix],
    {
      "dns.id_raw": ["0001", 42, 2, 0, 5, ...suffix],
      "dns.qry.name": "a",
      "dns.a": "192.0.2.9",
    },
  );
  expect(facts).toMatchObject({
    questions: [{ query: "a", labels_hex: decoded ? ["61"] : null }],
    assigned: decoded ? [[0, "192.0.2.9"]] : [],
    unattributed: decoded ? [] : ["192.0.2.9"],
    incomplete: !decoded,
  });
});

it("retains large repeated address fields when raw DNS bytes are unavailable", () => {
  const addresses = Array<string>(150_000).fill("192.0.2.1");
  addresses[0] = "192.0.2.2";
  addresses[addresses.length - 1] = "192.0.2.3";
  const result = parseDnsMessageRaw(undefined, { "dns.a": addresses });
  expect(result.incomplete).toBe(true);
  expect(result.unattributed).toHaveLength(addresses.length);
  expect(result.unattributed[0]).toBe("192.0.2.2");
  expect(result.unattributed.at(-1)).toBe("192.0.2.3");
});
