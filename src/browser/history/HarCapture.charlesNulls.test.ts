import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

interface EntryOverrides {
  readonly request?: object;
  readonly response?: object;
}

const charlesHar = (
  overrides: EntryOverrides = {},
  creator = { name: "Charles Proxy", version: "4.6.3" },
) => {
  const fixture = historicalHar();
  const entry = fixture.log.entries[0]!;
  return {
    log: {
      ...fixture.log,
      creator,
      entries: [
        {
          ...entry,
          request: { ...entry.request, ...overrides.request },
          response: { ...entry.response, ...overrides.response },
        },
      ],
    },
  };
};

const decode = (document: object) =>
  decodeHarCapture(JSON.stringify(document), []);

const limited = (document: object) =>
  decode(document).records.map(({ limitations }) =>
    limitations.some((text) => text.includes("reports null where HAR")),
  );

const reportedAt = (value: unknown, pointer: string) =>
  pointer
    .slice(1)
    .split("/")
    .reduce<unknown>((parent, key) => Reflect.get(Object(parent), key), value);

const cookie = { name: "session", value: "a", path: "/" };

const NULL_TEXT: readonly (EntryOverrides & { readonly pointer: string })[] = [
  {
    pointer: "/request/postData/mimeType",
    request: { method: "POST", postData: { mimeType: null, text: "a=1" } },
  },
  { pointer: "/response/statusText", response: { statusText: null } },
  { pointer: "/response/redirectURL", response: { redirectURL: null } },
  {
    pointer: "/response/content/mimeType",
    response: { content: { size: 0, mimeType: null } },
  },
  {
    pointer: "/response/cookies/0/domain",
    response: { cookies: [{ ...cookie, domain: null }] },
  },
  {
    pointer: "/response/cookies/0/comment",
    response: { cookies: [{ ...cookie, comment: null }] },
  },
];

it.each(NULL_TEXT)(
  "retains a Charles Proxy null at $pointer and says so",
  ({ pointer, ...overrides }) => {
    const document = charlesHar(overrides);
    const [record] = decode(document).records;
    expect(reportedAt(record?.reported, pointer)).toBeNull();
    expect(record?.redactions.map((row) => row.pointer)).not.toContain(pointer);
    expect(limited(document)).toEqual([true]);
  },
);

it("retains every null of one Charles Proxy entry under one limitation", () => {
  const [record] = decode(
    charlesHar({
      request: NULL_TEXT[0]!.request!,
      response: {
        statusText: null,
        redirectURL: null,
        content: { size: 0, mimeType: null },
        cookies: [
          { ...cookie, domain: null, comment: null },
          { ...cookie, domain: null, comment: null },
        ],
      },
    }),
  ).records;
  expect(record?.reported).toMatchObject({
    request: { postData: { mimeType: null } },
    response: {
      statusText: null,
      redirectURL: null,
      content: { mimeType: null },
      cookies: [
        { domain: null, comment: null },
        { domain: null, comment: null },
      ],
    },
  });
  expect(
    record?.limitations.filter((text) => text.includes("reports null where")),
  ).toHaveLength(1);
});

it.each(NULL_TEXT)(
  "still refuses a null at $pointer from another producer",
  ({ pointer, ...overrides }) => {
    const creator = { name: "Fixture", version: "4.6.3" };
    expect(() => decode(charlesHar(overrides, creator))).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("must be string"),
        pointer: `/log/entries/0${pointer}`,
      }),
    );
  },
);

it.each([
  "4.0",
  "4.1.3",
  "4.2",
  "4.2.1",
  "4.2.6",
  "4.2.7",
  "4.2.8",
  "4.5.5",
  "4.5.6",
  "4.6.1",
  "4.6.2",
  "4.6.3",
  "4.6.4",
  "5.2.1",
])("names Charles Proxy %s in the limitation", (version) => {
  const [record] = decode(
    charlesHar(
      { response: { redirectURL: null } },
      { name: "Charles Proxy", version },
    ),
  ).records;
  expect(record?.limitations.join(" ")).toContain(
    `declares Charles Proxy ${version} and reports null where HAR requires text`,
  );
});

it("adds the limitation only to the records that have a null", () => {
  const { log } = charlesHar();
  const entries = [
    ...log.entries,
    ...charlesHar({ response: { redirectURL: null } }).log.entries,
  ];
  expect(limited({ log: { ...log, entries } })).toEqual([false, true]);
});

it("adds no limitation for a null cookie expires, which the schema allows", () => {
  const cookies = [{ ...cookie, expires: null }];
  expect(limited(charlesHar({ response: { cookies } }))).toEqual([false]);
});

it.each([
  { name: "Charles Proxy", version: "3.11" },
  { name: "Charles Proxy", version: "4.6.30" },
  { name: "charles proxy", version: "4.6.3" },
  { name: "Playwright", version: "1.65.2" },
])("still refuses a null redirectURL from $name $version", (creator) => {
  expect(() =>
    decode(charlesHar({ response: { redirectURL: null } }, creator)),
  ).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/response/redirectURL" }),
  );
});

it.each([
  { response: { httpVersion: null }, pointer: "/response/httpVersion" },
  { response: { redirectURL: 0 }, pointer: "/response/redirectURL" },
  { response: { content: null }, pointer: "/response/content" },
  { response: { cookies: {} }, pointer: "/response/cookies" },
  { response: { cookies: [null] }, pointer: "/response/cookies/0" },
  {
    response: { cookies: [{ ...cookie, value: null }] },
    pointer: "/response/cookies/0/value",
  },
  {
    response: { cookies: [{ ...cookie, expires: "never" }] },
    pointer: "/response/cookies/0/expires",
  },
  { request: { url: null }, pointer: "/request/url" },
  { request: { postData: null }, pointer: "/request/postData" },
  {
    request: { cookies: [{ ...cookie, domain: null }] },
    pointer: "/request/cookies/0/domain",
  },
])(
  "still refuses a malformed Charles Proxy value at $pointer",
  ({ pointer, ...overrides }) => {
    expect(() => decode(charlesHar(overrides))).toThrow(
      expect.objectContaining({ pointer: `/log/entries/0${pointer}` }),
    );
  },
);

it.each(["request", "response"])("locates a null Charles Proxy %s", (side) => {
  const { log } = charlesHar();
  const entries = [{ ...log.entries[0]!, [side]: null }];
  expect(() => decode({ log: { ...log, entries } })).toThrow(
    expect.objectContaining({ pointer: `/log/entries/0/${side}` }),
  );
});
