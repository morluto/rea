import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const SAFARI = { name: "WebKit Web Inspector", version: "605.1.15" };
const ADDRESS = "2606:2800:220:1:248:1893:25c8:1946";
const LIMITATION = "reports an IPv6 serverIPAddress that ends with a dot";

const decode = (
  addresses: readonly unknown[],
  creator: object = SAFARI,
  sensitiveValues: readonly string[] = [],
) => {
  const { log } = historicalHar();
  const entries = addresses.map((serverIPAddress) => ({
    ...log.entries[0]!,
    serverIPAddress,
    _serverPort: 1946,
  }));
  const text = JSON.stringify({ log: { ...log, creator, entries } });
  return { entries, ...decodeHarCapture(text, sensitiveValues) };
};

it.each([
  `${ADDRESS}.80`,
  `${ADDRESS}.65535`,
  "::1.8443",
  "2001:DB8::a.443",
  "::ffff:192.0.2.1.443",
])("retains the Safari server address %s and says so once", (address) => {
  const { entries, records } = decode(["192.0.2.1", address]);
  expect(records.map(({ reported }) => reported)).toEqual(entries);
  expect(
    records.map(
      ({ limitations }) =>
        limitations.filter((text) => text.includes(LIMITATION)).length,
    ),
  ).toEqual([0, 1]);
});

it.each(["605.1.15", "1.0"])(
  "names the declared Safari version %s in the limitation",
  (version) => {
    const { records } = decode([`${ADDRESS}.80`], { ...SAFARI, version });
    expect(records[0]?.limitations.join(" ")).toContain(
      `declares WebKit Web Inspector ${version} and ${LIMITATION}`,
    );
  },
);

it.each([ADDRESS, "::ffff:192.0.2.1", "192.0.2.1"])(
  "adds no limitation for the address %s without a port",
  (address) => {
    const { records } = decode([address]);
    expect(records[0]?.limitations.join(" ")).not.toContain(LIMITATION);
  },
);

it.each([
  `${ADDRESS}.65536`,
  `${ADDRESS}.`,
  `${ADDRESS}.80.80`,
  `${ADDRESS}.0x50`,
  `[${ADDRESS}].80`,
  "fe80::1%en0.80",
  "192.0.2.1.80",
  "example.test.80",
])("refuses the malformed Safari server address %s", (address) => {
  expect(() => decode(["192.0.2.1", address])).toThrow(
    expect.objectContaining({ pointer: "/log/entries/1/serverIPAddress" }),
  );
});

it.each([
  { creator: { ...SAFARI, version: "2.0" } },
  { creator: { name: "WebInspector", version: "537.36" } },
  { creator: { name: "Playwright", version: "1.66.1" } },
  { creator: { name: "fixture", version: "1.0" } },
])("refuses an address with a port from $creator.name", ({ creator }) => {
  expect(() => decode([`${ADDRESS}.80`], creator)).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/serverIPAddress" }),
  );
});

it("keeps an explicitly sensitive server address out of the report", () => {
  const { records } = decode([`${ADDRESS}.80`], SAFARI, [ADDRESS]);
  expect(records[0]?.limitations.join(" ")).toContain(LIMITATION);
  expect(JSON.stringify(records)).not.toContain(ADDRESS);
});
