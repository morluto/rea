import { expect, it } from "vitest";
import { scanOtlpNumbers } from "./scanOtlpNumbers.js";

it("charges malformed entries to the raw prefix before scanning numeric attributes", () => {
  const attributes = () =>
    [
      null,
      { key: "kept", value: { intValue: 1 } },
      { key: "omitted", value: { intValue: 1 } },
    ] as const;
  const resourceEntries = [
    { key: "service.name", value: { stringValue: "test" } },
    ...attributes(),
  ] as const;
  const spanEntries = attributes();
  const document = {
    resourceSpans: [
      {
        resource: { attributes: resourceEntries },
        scopeSpans: [
          {
            spans: [
              {
                traceId: "1".repeat(32),
                spanId: "2".repeat(16),
                attributes: spanEntries,
              },
            ],
          },
        ],
      },
    ],
  };
  const text = JSON.stringify(document).replaceAll(
    '"intValue":1',
    '"intValue":1.0000000000000001',
  );
  const lossy = scanOtlpNumbers(text, document, () => false, {
    max_spans: 1,
    max_attributes: 2,
  });
  expect(lossy(spanEntries[1].value, "intValue")).toBe(true);
  expect(lossy(spanEntries[2].value, "intValue")).toBe(false);
  expect(lossy(resourceEntries[2].value, "intValue")).toBe(true);
  expect(lossy(resourceEntries[3].value, "intValue")).toBe(false);
});
