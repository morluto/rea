import { expect, it } from "vitest";

import {
  analysisViewCaptureEvidence,
  captureParent,
  environmentManifestCaptureFixture,
} from "../../../tests/fixtures/analysisView.js";
import { projectView } from "../../../tests/fixtures/projectAnalysisView.js";
import type { JsonValue } from "../jsonValue.js";

const samples: readonly {
  readonly path: string;
  readonly response: JsonValue;
  readonly statuses: readonly number[];
  readonly contentTypes?: readonly string[];
}[] = [
  ...[null, "malformed", 0, false, []].map((content, index) => ({
    path: `/empty-${index}`,
    response: { status: 204, content },
    statuses: [204],
  })),
  {
    path: "/partial-mime",
    response: {
      status: "malformed",
      content: { mimeType: "application/json", text: false },
    },
    statuses: [],
    contentTypes: ["application/json"],
  },
  {
    path: "/partial-status",
    response: {
      status: 204,
      content: { mimeType: false, text: 123, encoding: [] },
    },
    statuses: [204],
  },
  {
    path: "/reset",
    response: { status: 205, content: "malformed" },
    statuses: [205],
  },
  {
    path: "/unknown-body",
    response: { status: 200, content: "malformed" },
    statuses: [200],
  },
];

it("keeps each usable response fact beside a malformed one", () => {
  const parent = captureParent(
    analysisViewCaptureEvidence(
      environmentManifestCaptureFixture(
        samples.map(({ path, response }) => ({
          request: { method: "DELETE", url: `https://response.test${path}` },
          response,
        })),
      ),
    ),
  );
  const expected = samples.map(({ path, statuses, contentTypes = [] }) =>
    expect.objectContaining({
      method: "DELETE",
      path_template: path,
      statuses,
      content_types: contentTypes,
    }),
  );
  expect(projectView(parent, { kind: "api-surface" })).toMatchObject({
    groups: expected,
  });
  expect(projectView(parent, { kind: "environment-manifest" })).toMatchObject({
    tools: expected.slice(0, -1),
    excluded: [expect.objectContaining({ path_template: "/unknown-body" })],
  });
});

it("previews only the headline fields of a HAR record and keeps the rest in the complete view", () => {
  const payload = "extension-payload";
  const reported = {
    startedDateTime: "2026-10-20T09:00:00Z",
    name: { payload },
    type: payload,
    request: {
      method: "GET",
      url: "https://response.test/",
      reason: { payload },
    },
    response: { status: 200, method: payload },
  };
  const parent = captureParent(
    analysisViewCaptureEvidence(environmentManifestCaptureFixture([reported])),
  );
  const view = { kind: "capture", offset: 0, limit: 1 };
  const preview = projectView(parent, { ...view, detail: "preview" });
  expect(preview).toMatchObject({
    items: [
      {
        reported: {
          startedDateTime: reported.startedDateTime,
          request: { method: "GET", url: reported.request.url },
          response: { status: 200 },
        },
      },
    ],
  });
  expect(JSON.stringify(preview)).not.toContain(payload);
  expect(projectView(parent, { ...view, detail: "complete" })).toMatchObject({
    items: [{ reported }],
  });
});
