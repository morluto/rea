import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const CHARLES = { name: "Charles Proxy", version: "4.6.2" };
const LIMITATION = "reports a response cookie's expires as an HTTP date";

const cookies = (...expiries: readonly unknown[]) =>
  expiries.map((expires, index) => ({
    name: `cookie${String(index)}`,
    value: "a",
    path: "/",
    expires,
  }));

const charlesHar = (
  responses: readonly (readonly object[])[],
  creator: object = CHARLES,
) => {
  const { log } = historicalHar();
  const entry = log.entries[0]!;
  return {
    log: {
      ...log,
      creator,
      entries: responses.map((list) => ({
        ...entry,
        response: { ...entry.response, cookies: list },
      })),
    },
  };
};

const decode = (document: object, sensitiveValues: readonly string[] = []) =>
  decodeHarCapture(JSON.stringify(document), sensitiveValues).records;

const limited = (document: object) =>
  decode(document).map(
    ({ limitations }) =>
      limitations.filter((text) => text.includes(LIMITATION)).length,
  );

it.each([
  "Thu, 09-Mar-2023 13:58:10 GMT",
  "Thu, 01-Jan-1970 00:00:01 GMT",
  "Tue, 02 Mar 2021 20:52:03 GMT",
  "Thu, 18 Jul 2019 06:14:16 -0000",
  "Sunday, 06-Nov-94 08:49:37 GMT",
  "Wednesday, 29 Feb 2024 23:59:59 GMT",
])("retains the Charles cookie expiry %s and says so", (expires) => {
  const document = charlesHar([
    cookies("2026-10-07T13:00:00Z"),
    cookies(expires),
  ]);
  expect(decode(document)[1]?.reported).toMatchObject({
    response: { cookies: [{ name: "cookie0", expires }] },
  });
  expect(limited(document)).toEqual([0, 1]);
});

it("adds one limitation for a response with several cookie dates", () => {
  const document = charlesHar([
    cookies(
      "Thu, 09-Mar-2023 13:58:10 GMT",
      null,
      "Tue, 02 Mar 2021 20:52:03 GMT",
    ),
  ]);
  expect(limited(document)).toEqual([1]);
});

it.each(["4.0", "4.2.6", "4.6.1", "5.2.1"])(
  "names Charles Proxy %s in the limitation",
  (version) => {
    const [record] = decode(
      charlesHar([cookies("Thu, 09-Mar-2023 13:58:10 GMT")], {
        ...CHARLES,
        version,
      }),
    );
    expect(record?.limitations.join(" ")).toContain(
      `declares Charles Proxy ${version} and ${LIMITATION}`,
    );
  },
);

it("adds no limitation for an ISO 8601 or null cookie expiry", () => {
  expect(limited(charlesHar([cookies("2026-10-07T13:00:00Z", null)]))).toEqual([
    0,
  ]);
});

it.each([
  "never",
  "",
  "Thu, 09-Mar-2023",
  "Thu, 09-Mar 2023 13:58:10 GMT",
  "Thu, 09-Mar-2023 99:58:10 GMT",
  "Thu, 31-Feb-2023 13:58:10 GMT",
  "Wed, 29 Feb 2023 13:58:10 GMT",
  "Thu, 00-Mar-2023 13:58:10 GMT",
  "Thursdayx, 09-Mar-2023 13:58:10 GMT",
  "Thurs, 09-Mar-2023 13:58:10 GMT",
  "Thu, 09-Mar-2023 13:58:10 GMT; Secure",
  0,
])("still refuses the Charles cookie expiry %j", (expires) => {
  expect(() =>
    decode(charlesHar([cookies("2026-10-07T13:00:00Z", expires)])),
  ).toThrow(
    expect.objectContaining({
      pointer: "/log/entries/0/response/cookies/1/expires",
    }),
  );
});

it.each([
  { name: "Charles Proxy", version: "4.6.30" },
  { name: "Playwright", version: "1.65.2" },
  { name: "Fixture", version: "4.6.2" },
])("still refuses a cookie date from $name $version", (creator) => {
  expect(() =>
    decode(charlesHar([cookies("Thu, 09-Mar-2023 13:58:10 GMT")], creator)),
  ).toThrow(
    expect.objectContaining({
      pointer: "/log/entries/0/response/cookies/0/expires",
    }),
  );
});

it("still refuses a cookie date on a Charles request cookie", () => {
  const { log } = charlesHar([[]]);
  const entry = log.entries[0]!;
  const request = {
    ...entry.request,
    cookies: cookies("Thu, 09-Mar-2023 13:58:10 GMT"),
  };
  expect(() =>
    decode({ log: { ...log, entries: [{ ...entry, request }] } }),
  ).toThrow(
    expect.objectContaining({
      pointer: "/log/entries/0/request/cookies/0/expires",
    }),
  );
});

it("keeps an explicitly sensitive cookie date out of the report", () => {
  const records = decode(
    charlesHar([cookies("Thu, 09-Mar-2023 13:58:10 GMT")]),
    ["09-Mar-2023"],
  );
  expect(records[0]?.limitations.join(" ")).toContain(LIMITATION);
  expect(JSON.stringify(records)).not.toContain("09-Mar-2023");
});
