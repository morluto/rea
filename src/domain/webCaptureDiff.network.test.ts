import { describe, expect, it } from "vitest";
import {
  compareInspectionDimension,
  compareInspections,
} from "../../tests/support/browser/webCaptureComparison.js";

import {
  unselectBodyShapes,
  passiveNetworkCapture,
  withPassiveDroppedEvents,
} from "../../tests/fixtures/passiveNetworkCapture.js";
import type { WebPageInspection } from "./browserObservationSchemas.js";
import { compareWebCapturesInputSchema } from "./webCaptureDiffSchemas.js";

import { maximumResponseMatchWork } from "./webCaptureResponseMatching.js";

const compare = compareInspectionDimension("network");

const redirectCapture = (resourceType: string | null): WebPageInspection => {
  const capture = unselectBodyShapes(passiveNetworkCapture());
  capture.network.requests[0]!.redirects = [
    {
      url: "https://app.example.test/start",
      response_url: "https://app.example.test/start",
      method: "GET",
      resource_type: resourceType,
      status: 302,
      mime_type: "text/html",
      encoded_data_length: 20,
      request_timestamp: 1,
      redirect_event_timestamp: 2,
    },
  ];
  return capture;
};

it.each([
  "service_worker",
  "disk_cache",
  "service_worker_response_source",
] as const)(
  "compares known redirect response source %s without inventing missing facts",
  (field) => {
    const before = redirectCapture("Document");
    Object.assign(before.network.requests[0]!.redirects![0]!, {
      response_source: {
        service_worker: false,
        disk_cache: false,
        service_worker_response_source: "network",
      },
    });
    const after = structuredClone(before);
    Object.assign(after.network.requests[0]!.redirects![0]!, {
      response_source: {
        service_worker: false,
        disk_cache: false,
        service_worker_response_source: "network",
        [field]:
          field === "service_worker_response_source" ? "cache-storage" : true,
      },
    });
    expect(compare(before, after)).toMatchObject({
      status: "changed",
      total_changes: 1,
    });
    Object.assign(after.network.requests[0]!.redirects![0]!, {
      response_source: undefined,
    });
    expect(compare(before, after)).toMatchObject({
      status: "unchanged",
      total_changes: 0,
    });
  },
);

describe("partial response metadata in repeated requests", () => {
  it("reports an exhausted response comparison as unknown while retaining independently proven changes", () => {
    const before = unselectBodyShapes(passiveNetworkCapture(["/a", "/a"]));
    const source = (service_worker: boolean | null) => ({
      service_worker,
      disk_cache: null,
      service_worker_response_source: null,
    });
    before.network.requests[0]!.response_source = source(null);
    before.network.requests[1]!.response_source = source(false);
    const after = structuredClone(before);
    after.network.requests[0]!.response_source = source(true);
    for (const [a, b] of [
      [before, after],
      [after, before],
    ] as const) {
      const limited = compareInspections(a, b, 1);
      expect(limited.dimensions.network).toMatchObject({
        status: "unknown",
        total_changes: 0,
      });
      expect(limited.response_matching).toMatchObject({
        limited: true,
        work_limit: 1,
        recovery: {
          action: "increase_parameter",
          parameter: "max_response_match_work",
          maximum: maximumResponseMatchWork,
        },
      });
      expect(
        compareInspections(a, b, maximumResponseMatchWork).dimensions.network
          .status,
      ).toBe("unchanged");
    }
    after.network.requests.push(
      unselectBodyShapes(passiveNetworkCapture(["/extra"])).network
        .requests[0]!,
    );
    const result = compareInspections(before, after, 1);
    expect(result.dimensions.network).toMatchObject({
      status: "changed",
      changes: [{ change: "added" }],
    });
    expect(result.response_matching?.limited).toBe(true);
  });

  it("keeps redirect facts with their final response and ordered hop", () => {
    const before = redirectCapture("Document");
    const first = before.network.requests[0]!;
    const second = structuredClone(first);
    second.request_id = "second";
    first.status = 200;
    second.status = 201;
    first.redirects[0]!.response_source = {
      service_worker: false,
      disk_cache: null,
      service_worker_response_source: null,
    };
    before.network.requests.push(second);
    const after = structuredClone(before);
    after.network.requests.reverse();
    expect(compare(before, after).status).toBe("unchanged");
    after.network.requests[0]!.redirects[0]!.response_source =
      first.redirects[0]!.response_source;
    after.network.requests[1]!.redirects[0]!.response_source!.service_worker = true;
    expect(compare(before, after)).toMatchObject({
      status: "changed",
      changes: [{ change: "modified" }],
    });
  });

  it.each(["response", "redirect"] as const)(
    "keeps status and source on the same repeated %s sample",
    (location) => {
      const capture = (
        rows: readonly (readonly [number, boolean | null])[],
      ) => {
        const result = redirectCapture("Document");
        const template = result.network.requests[0]!;
        result.network.requests = rows.map(([status, serviceWorker], index) => {
          const request = structuredClone(template);
          request.request_id = String(index);
          const response =
            location === "response" ? request : request.redirects[0]!;
          response.status = status;
          response.response_source = {
            service_worker: serviceWorker,
            disk_cache: null,
            service_worker_response_source: null,
          };
          return request;
        });
        return result;
      };
      const before = capture([
        [200, false],
        [201, null],
      ]);
      const changed = capture([
        [200, true],
        [201, false],
      ]);
      for (const [left, right] of [
        [before, changed],
        [changed, before],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "changed",
          changes: [{ change: "modified" }],
        });
      const compatible = capture([
        [201, true],
        [200, false],
      ]);
      expect(compare(before, compatible)).toMatchObject({
        status: "unchanged",
      });

      // The wildcard can take either peer; the known sample needs the false one.
      const flexible = capture([
        [200, null],
        [200, false],
      ]);
      const peers = capture([
        [200, false],
        [200, true],
      ]);
      expect(compare(flexible, peers)).toMatchObject({ status: "unchanged" });
      expect(compare(peers, flexible)).toMatchObject({ status: "unchanged" });
      // Two known samples compete for one peer despite each having a candidate.
      const competing = capture([
        [200, false],
        [200, false],
        [201, null],
      ]);
      const insufficient = capture([
        [200, null],
        [200, true],
        [201, false],
      ]);
      expect(compare(competing, insufficient)).toMatchObject({
        status: "changed",
      });

      before.completeness.dropped_events.network_requests = 1;
      expect(compare(before, changed)).toMatchObject({ status: "changed" });
      changed.completeness.dropped_events.network_requests = 1;
      expect(compare(before, changed)).toMatchObject({ status: "unknown" });
    },
  );

  it.each(["response", "redirect"] as const)(
    "retains known %s values and counts across unknown peers",
    (location) => {
      for (const field of [
        "service_worker",
        "disk_cache",
        "service_worker_response_source",
      ] as const) {
        const known =
          field === "service_worker_response_source" ? "network" : false;
        const other =
          field === "service_worker_response_source" ? "cache-storage" : true;
        const capture = (values: readonly (string | boolean | null)[]) => {
          const result = redirectCapture("Document");
          const template = result.network.requests[0]!;
          result.network.requests = values.map((value, index) => {
            const request = structuredClone(template);
            request.request_id = `request-${String(index)}`;
            const response =
              location === "response" ? request : request.redirects![0]!;
            response.response_source = {
              service_worker: null,
              disk_cache: null,
              service_worker_response_source: null,
              [field]: value,
            };
            return request;
          });
          return result;
        };
        for (const [left, right, changed] of [
          [[null, known], [other, other], true],
          [[null, known], [other, known], false],
          [[known, known, null], [known, other, other], true],
          [[known, known, null], [known, other, null], false],
          [[null, known], [known, null], false],
        ] as const) {
          const before = capture(left);
          const after = capture(right);
          for (const [a, b] of [
            [before, after],
            [after, before],
          ]) {
            expect(compare(a!, b!)).toMatchObject({
              status: changed ? "changed" : "unchanged",
              total_changes: changed ? 1 : 0,
            });
          }
          before.completeness.unavailable_sections.push("network_requests");
          for (const [a, b] of [
            [before, after],
            [after, before],
          ] as const)
            expect(compare(a, b)).toMatchObject({
              status: changed ? "changed" : "unknown",
              total_changes: changed ? 1 : 0,
            });
          after.completeness.unavailable_sections.push("network_requests");
          expect(compare(before, after)).toMatchObject({
            status: "unknown",
            total_changes: 0,
          });
        }
        // Additional observations on the complete side can be missing from the partial peer.
        const partial = capture([null, known]);
        partial.completeness.unavailable_sections.push("network_requests");
        const more = capture([known, known, known]);
        for (const [a, b] of [
          [partial, more],
          [more, partial],
        ] as const)
          expect(compare(a, b)).toMatchObject({
            status: "unknown",
            total_changes: 0,
          });
      }
    },
  );
});

it("refuses a captured request without its redirect list", () => {
  const capture = unselectBodyShapes(passiveNetworkCapture());
  const { redirects: _redirects, ...request } = capture.network.requests[0]!;
  const malformed = {
    ...capture,
    network: { ...capture.network, requests: [request] },
  };
  expect(
    compareWebCapturesInputSchema.safeParse({
      before: { inspection: malformed },
      after: { inspection: capture },
    }).success,
  ).toBe(false);
});

describe("nullable redirect resource types", () => {
  it.each([true, false])(
    "retains uncertainty when a redirect type is omitted (reversed=%s)",
    (reversed) => {
      const before = redirectCapture("Document");
      const after = structuredClone(before);
      after.network.requests[0]!.redirects[0]!.resource_type = null;
      const [left, right] = reversed
        ? ([after, before] as const)
        : ([before, after] as const);
      expect(compare(left, right)).toMatchObject({
        status: "unknown",
        total_changes: 0,
        changes: [],
      });
    },
  );

  it.each(["Document", "Fetch"])(
    "keeps a known redirect type %s comparable",
    (resourceType) => {
      const before = redirectCapture("Document");
      const after = structuredClone(before);
      after.network.requests[0]!.redirects[0]!.resource_type = resourceType;
      expect(compare(before, after)).toMatchObject({
        status: resourceType === "Document" ? "unchanged" : "changed",
        total_changes: resourceType === "Document" ? 0 : 1,
      });
    },
  );

  it("retains proven HTTP membership with incomplete redirect metadata", () => {
    const before = unselectBodyShapes(passiveNetworkCapture([]));
    const after = redirectCapture(null);
    expect(compare(before, after)).toMatchObject({
      status: "changed",
      total_changes: 1,
      changes: [{ change: "added" }],
    });
  });
});

describe("response sources with incomplete network metadata", () => {
  it("retains a known source change without declaring incomplete redirects equal", () => {
    const before = redirectCapture(null);
    before.network.requests[0]!.response_source = {
      service_worker: false,
      disk_cache: false,
      service_worker_response_source: "network",
    };
    const after = structuredClone(before);
    after.network.requests[0]!.response_source!.service_worker = true;
    expect(compare(before, after)).toMatchObject({
      status: "changed",
      total_changes: 1,
    });
    delete after.network.requests[0]!.response_source;
    expect(compare(before, after)).toMatchObject({
      status: "unknown",
      total_changes: 0,
    });
    before.network.requests[0]!.redirects![0]!.resource_type = "Document";
    after.network.requests[0]!.redirects![0]!.resource_type = "Document";
    expect(compare(before, after)).toMatchObject({
      status: "unchanged",
      total_changes: 0,
    });
  });

  it("does not use response sources to establish an unknown request identity", () => {
    const before = redirectCapture("Document");
    before.network.requests[0]!.response_source = {
      service_worker: false,
      disk_cache: false,
      service_worker_response_source: "network",
    };
    const after = structuredClone(before);
    before.network.requests[0]!.resource_type = null;
    after.network.requests[0]!.response_source!.service_worker = true;
    expect(compare(before, after)).toMatchObject({
      status: "unknown",
      total_changes: 0,
    });
  });
});

describe("HTTP response and redirect facts", () => {
  it("compares known status, media type and bytes while preserving unknown fields", () => {
    const before = redirectCapture("Document");
    const retimed = structuredClone(before);
    retimed.network.requests[0]!.redirects[0]!.request_timestamp = 10;
    retimed.network.requests[0]!.redirects[0]!.redirect_event_timestamp = 20;
    expect(compare(before, retimed)).toMatchObject({ status: "unchanged" });
    const unknown = { status: "unknown", total_changes: 0, changes: [] };
    const modified = {
      status: "changed",
      total_changes: 1,
      changes: [{ change: "modified" }],
    };
    for (const [field, value] of [
      ["status", 307],
      ["mime_type", "application/xml"],
      ["encoded_data_length", 101],
    ] as const) {
      for (const hop of [false, true]) {
        const update = (next: typeof value | null) => {
          const edited = structuredClone(before);
          const request = edited.network.requests[0]!;
          Object.assign(hop ? request.redirects[0]! : request, {
            [field]: next,
          });
          return edited;
        };
        const missing = update(null);
        for (const [left, right] of [
          [before, missing],
          [missing, before],
          [missing, missing],
        ] as const)
          expect(compare(left, right)).toMatchObject(unknown);
        expect(compare(before, update(value))).toMatchObject(modified);
      }
    }
    before.network.requests[0]!.redirects[0]!.status = null;
    const changed = structuredClone(before);
    changed.network.requests[0]!.status = 204;
    expect(compare(before, changed)).toMatchObject(modified);
  });

  it("compares repeated responses by correlated facts rather than request IDs or order", () => {
    const before = unselectBodyShapes(passiveNetworkCapture(["/a", "/a"]));
    const second = before.network.requests[1]!;
    second.status = 201;
    second.encoded_data_length = 20;
    const reversed = structuredClone(before);
    reversed.network.requests.reverse();
    reversed.network.requests[0]!.request_id = "different-1";
    reversed.network.requests[1]!.request_id = "different-2";
    expect(compare(before, reversed)).toMatchObject({ status: "unchanged" });

    const swapped = structuredClone(reversed);
    swapped.network.requests[0]!.encoded_data_length = 10;
    swapped.network.requests[1]!.encoded_data_length = 20;
    const modified = {
      status: "changed",
      total_changes: 1,
      changes: [{ change: "modified" }],
    };
    expect(compare(before, swapped)).toMatchObject(modified);

    const unknown = { status: "unknown", total_changes: 0, changes: [] };
    second.encoded_data_length = null;
    // The first sample still proves (200, 10), which neither peer can match.
    expect(compare(before, swapped)).toMatchObject(modified);
    second.encoded_data_length = 20;
    second.status = null;
    second.mime_type = null;
    swapped.network.requests[0]!.encoded_data_length = 30;
    expect(compare(before, swapped)).toMatchObject(modified);
    before.completeness.attach_limited_sections.push("network_requests");
    swapped.completeness.attach_limited_sections.push("network_requests");
    expect(compare(before, swapped)).toMatchObject(unknown);
  });
});

describe("passive network inventory changes", () => {
  it.each(["websocket_connections", "websocket_frames"] as const)(
    "does not infer duplicate WebSocket inventory changes from dropped %s",
    (kind) => {
      const before = unselectBodyShapes(passiveNetworkCapture());
      before.network.websocket_connections = [
        {
          request_id: "ws-one",
          url: "wss://app.example.test/live",
          events: [],
        },
      ];
      const after = structuredClone(before);
      after.network.websocket_connections.push({
        request_id: "ws-two",
        url: "wss://app.example.test/live",
        events: [],
      });
      const limited = withPassiveDroppedEvents(before, { [kind]: 1 });
      for (const [left, right] of [
        [limited, after],
        [after, limited],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "unknown",
          total_changes: 0,
          changes: [],
        });
      expect(compare(before, after)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change: "modified" }],
      });
    },
  );

  it.each(["complete", "dropped", "truncated", "unavailable"] as const)(
    "uses %s HTTP coverage to compare repeated request counts",
    (coverage) => {
      const one = unselectBodyShapes(passiveNetworkCapture());
      const two = unselectBodyShapes(passiveNetworkCapture(["/a", "/a"]));
      let limited = structuredClone(one);
      if (coverage === "dropped")
        limited = withPassiveDroppedEvents(limited, { network_requests: 1 });
      else if (coverage === "truncated")
        limited.completeness.truncated_sections.push("network_requests");
      else if (coverage === "unavailable")
        limited.completeness.unavailable_sections.push("network_requests");

      const expected =
        coverage === "complete"
          ? {
              status: "changed",
              total_changes: 1,
              changes: [{ change: "modified" }],
            }
          : { status: "unknown", total_changes: 0, changes: [] };
      expect(compare(limited, two)).toMatchObject(expected);
      expect(compare(two, limited)).toMatchObject(expected);

      // A partial inventory can still contain more equal samples than the
      // complete peer. Matching sets of values would lose this contradiction.
      const retainedTwo = {
        ...limited,
        network: { ...limited.network, requests: two.network.requests },
      };
      expect(compare(one, retainedTwo)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change: "modified" }],
      });
    },
  );

  it("keeps request absence proof independent of WebSocket inventory and response metadata", () => {
    const before = passiveNetworkCapture([]);
    const after = passiveNetworkCapture(["/added"]);
    for (const capture of [before, after]) {
      capture.completeness.attach_limited_sections.push(
        "websocket_connections",
        "websocket_frames",
      );
      for (const request of capture.network.requests) {
        request.status = null;
        request.mime_type = null;
        request.encoded_data_length = null;
      }
    }
    for (const [left, right, change] of [
      [before, after, "added"],
      [after, before, "removed"],
    ] as const)
      expect(compare(left, right)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change }],
      });
    expect(compare(after, after)).toMatchObject({
      status: "unknown",
      total_changes: 0,
    });
  });
});

describe("unknown WebSocket opcode evidence", () => {
  const captureWithWebSocketFrames = (
    events: WebPageInspection["network"]["websocket_connections"][number]["events"],
  ): WebPageInspection => {
    const capture = unselectBodyShapes(passiveNetworkCapture([]));
    capture.network.websocket_connections.push({
      request_id: "capture-local-socket-id",
      url: "wss://app.example.test/live",
      events: structuredClone(events),
    });
    return capture;
  };

  it("does not compare an unknown opcode as a real continuation frame", () => {
    const malformed = captureWithWebSocketFrames([
      {
        direction: "received",
        opcode: null,
        payload_bytes: null,
        payload_shape: null,
      },
    ]);
    const observedZero = captureWithWebSocketFrames([
      {
        direction: "received",
        opcode: 0,
        payload_bytes: 0,
        payload_shape: { format: "binary", json_shape: null },
      },
    ]);

    for (const [before, after] of [
      [malformed, observedZero],
      [observedZero, malformed],
    ] as const)
      expect(compare(before, after)).toMatchObject({
        status: "unknown",
        total_changes: 0,
        changes: [],
      });
  });

  it("still compares known payload facts in a stream with another unknown frame", () => {
    const before = captureWithWebSocketFrames([
      {
        direction: "received",
        opcode: null,
        payload_bytes: null,
        payload_shape: null,
      },
      {
        direction: "sent",
        opcode: 1,
        payload_bytes: 3,
        payload_shape: { format: "text", json_shape: null },
      },
    ]);
    const after = structuredClone(before);
    after.network.websocket_connections[0]!.events[1]!.payload_bytes = 4;

    expect(compare(before, after)).toMatchObject({
      status: "changed",
      total_changes: 1,
      changes: [{ change: "modified" }],
    });
  });
});

describe("passive network coverage uncertainty", () => {
  it.each(["unavailable", "partial", "truncated"] as const)(
    "retains complete request additions/removals with %s selected shapes",
    (coverage) => {
      const before = passiveNetworkCapture(["/a"]);
      const after = passiveNetworkCapture(["/a", "/b"]);
      const shape = {
        root_type: "object" as const,
        node_count: 1,
        max_depth_observed: 0,
        properties: [],
      };
      for (const capture of [before, after]) {
        if (coverage === "truncated")
          capture.completeness.truncated_sections.push("json_body_shapes");
        else capture.completeness.unavailable_sections.push("json_body_shapes");
        for (const request of capture.network.requests) {
          if (coverage !== "unavailable") request.body_shapes.request = shape;
          if (coverage === "truncated") request.body_shapes.response = shape;
          request.body_shapes.status =
            coverage === "truncated" ? "included" : coverage;
        }
      }
      for (const [left, right, change] of [
        [before, after, "added"],
        [after, before, "removed"],
      ] as const)
        expect(compare(left, right)).toEqual({
          status: "changed",
          total_changes: 1,
          changes: [{ identity: expect.stringMatching(/^net_/u), change }],
          reason: null,
        });
      expect(compare(after, after)).toMatchObject({
        status: "unknown",
        total_changes: 0,
      });
      const complete = passiveNetworkCapture(["/a"]);
      complete.network.requests[0]!.body_shapes = {
        status: "included",
        request: shape,
        response: shape,
      };
      expect(compare(complete, before)).toMatchObject({
        status: "unknown",
        total_changes: 0,
        changes: [],
      });
      before.network.requests[0]!.status = 503;
      expect(compare(complete, before)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change: "modified" }],
      });
    },
  );

  it.each([
    "attach_limited_sections",
    "unavailable_sections",
    "truncated_sections",
    "policy_filtered_sections",
  ] as const)(
    "does not infer request absence when its inventory is %s",
    (section) => {
      const before = passiveNetworkCapture();
      const after = passiveNetworkCapture(["/a", "/b"]);
      before.completeness[section].push("network_requests");
      for (const [left, right] of [
        [before, after],
        [after, before],
      ])
        expect(compare(left!, right!)).toMatchObject({
          status: "unknown",
          total_changes: 0,
        });
      after.network.requests[0]!.status = 503;
      expect(compare(before, after)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change: "modified" }],
      });
    },
  );

  it("does not promote unavailable shapes to a modification and preserves unselected-shape behavior", () => {
    const before = passiveNetworkCapture();
    const after = structuredClone(before);
    after.network.requests[0]!.body_shapes = {
      status: "included",
      request: {
        root_type: "object",
        node_count: 1,
        max_depth_observed: 0,
        properties: [],
      },
      response: {
        root_type: "string",
        node_count: 1,
        max_depth_observed: 0,
        properties: [],
      },
    };
    expect(compare(before, after)).toMatchObject({
      status: "unknown",
      total_changes: 0,
    });
    before.completeness.excluded.push({
      section: "json_body_shapes",
      reason: "not_approved",
      count: null,
    });
    expect(compare(before, after)).toMatchObject({
      status: "unchanged",
      total_changes: 0,
    });
  });
});

describe("independent WebSocket inventory evidence", () => {
  it.each(["attachment", "websocket_connections", "websocket_frames"] as const)(
    "keeps %s WebSocket limits separate from HTTP inventory",
    (coverage) => {
      let before = unselectBodyShapes(passiveNetworkCapture());
      if (coverage === "attachment")
        before.completeness.attach_limited_sections.push(
          "websocket_connections",
        );
      else before = withPassiveDroppedEvents(before, { [coverage]: 1 });
      const after = structuredClone(before);
      after.network.websocket_connections.push({
        request_id: "ws",
        url: "wss://app.example.test/live",
        events: [],
      });
      const unknown = { status: "unknown", total_changes: 0, changes: [] };
      expect(compare(before, after)).toMatchObject(unknown);
      expect(compare(after, before)).toMatchObject(unknown);
      after.network.requests.push(
        unselectBodyShapes(passiveNetworkCapture(["/b"])).network.requests[0]!,
      );
      for (const [left, right, change] of [
        [before, after, "added"],
        [after, before, "removed"],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "changed",
          total_changes: 1,
          changes: [{ identity: expect.stringMatching(/^net_/u), change }],
        });
    },
  );

  it.each(["attachment", "drop"] as const)(
    "retains complete WebSocket membership when an HTTP %s limits inventory",
    (coverage) => {
      let before = unselectBodyShapes(passiveNetworkCapture());
      if (coverage === "attachment")
        before.completeness.attach_limited_sections.push("network_requests");
      else before = withPassiveDroppedEvents(before, { network_requests: 1 });
      const after = structuredClone(before);
      after.network.websocket_connections.push({
        request_id: "ws",
        url: "wss://app.example.test/live",
        events: [],
      });
      for (const [left, right, change] of [
        [before, after, "added"],
        [after, before, "removed"],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "changed",
          total_changes: 1,
          changes: [{ identity: expect.stringMatching(/^ws_/u), change }],
        });
    },
  );

  it("does not turn missing WebSocket payload facts into membership changes", () => {
    const before = passiveNetworkCapture();
    before.network.websocket_connections.push({
      request_id: "ws",
      url: "wss://app.example.test/live",
      events: [
        {
          direction: "sent",
          opcode: 1,
          payload_bytes: 4,
          payload_shape: { format: "text", json_shape: null },
        },
      ],
    });
    const after = structuredClone(before);
    const event = after.network.websocket_connections[0]!.events[0]!;
    event.payload_bytes = null;
    event.payload_shape = null;
    expect(compare(before, after)).toMatchObject({
      status: "unknown",
      total_changes: 0,
    });
    after.network.requests.push({
      ...passiveNetworkCapture(["/b"]).network.requests[0]!,
      request_id: "request-b",
    });
    expect(compare(before, after)).toMatchObject({
      status: "changed",
      total_changes: 1,
      changes: [{ identity: expect.stringMatching(/^net_/u), change: "added" }],
    });
  });
});

describe("repeated HTTP request identity uncertainty", () => {
  it.each([true, false])(
    "keeps repeated-request regrouping unknown when one type is missing (shapes selected=%s)",
    (selected) => {
      const before = passiveNetworkCapture(["/a", "/a"]);
      const after = structuredClone(before);
      after.network.requests[1]!.resource_type = null;
      if (!selected)
        for (const capture of [before, after]) unselectBodyShapes(capture);
      for (const [left, right] of [
        [before, after],
        [after, before],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "unknown",
          total_changes: 0,
          changes: [],
        });
    },
  );

  it("does not assign observed content to an ambiguous type bucket", () => {
    const before = unselectBodyShapes(passiveNetworkCapture(["/a", "/a"]));
    before.network.requests[1]!.resource_type = null;
    before.network.requests[1]!.status = 503;
    const after = structuredClone(before);
    after.network.requests[0]!.status = 503;
    after.network.requests[1]!.status = 200;
    for (const [left, right] of [
      [before, after],
      [after, before],
    ] as const)
      expect(compare(left, right)).toMatchObject({
        status: "unknown",
        total_changes: 0,
        changes: [],
      });
  });
});

describe("nullable HTTP request identities", () => {
  it.each([true, false])(
    "keeps known/unknown resource-type matches uncertain (shapes selected=%s)",
    (selected) => {
      const before = passiveNetworkCapture();
      const after = structuredClone(before);
      after.network.requests[0]!.resource_type = null;
      if (!selected)
        for (const capture of [before, after]) unselectBodyShapes(capture);
      for (const [left, right] of [
        [before, after],
        [after, before],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "unknown",
          total_changes: 0,
          changes: [],
          reason: expect.stringContaining("request identity"),
        });
    },
  );

  it("does not prove equality from two unknown request types", () => {
    const capture = unselectBodyShapes(passiveNetworkCapture());
    capture.network.requests[0]!.resource_type = null;
    expect(compare(capture, structuredClone(capture))).toMatchObject({
      status: "unknown",
      total_changes: 0,
      reason: expect.stringContaining("request identity"),
    });
  });

  it("does not assign an unknown type to one of multiple same-method/URL candidates", () => {
    const before = unselectBodyShapes(passiveNetworkCapture(["/a", "/a"]));
    before.network.requests[1]!.resource_type = "Fetch";
    const after = structuredClone(before);
    after.network.requests[1]!.resource_type = null;
    for (const [left, right] of [
      [before, after],
      [after, before],
    ] as const)
      expect(compare(left, right)).toMatchObject({
        status: "unknown",
        total_changes: 0,
      });
  });

  it.each([
    ["/b", "GET"],
    ["/a", "POST"],
  ])(
    "retains a distinct %s %s request beside ambiguous identities",
    (path, method) => {
      const before = unselectBodyShapes(passiveNetworkCapture());
      const after = unselectBodyShapes(passiveNetworkCapture(["/a", path]));
      after.network.requests[0]!.resource_type = null;
      after.network.requests[1]!.method = method;
      for (const [left, right, change] of [
        [before, after, "added"],
        [after, before, "removed"],
      ] as const)
        expect(compare(left, right)).toMatchObject({
          status: "changed",
          total_changes: 1,
          changes: [{ identity: expect.stringMatching(/^net_/u), change }],
        });
    },
  );

  it("uses a complete empty peer inventory to prove absence despite an unknown type", () => {
    const empty = unselectBodyShapes(passiveNetworkCapture([]));
    const observed = unselectBodyShapes(passiveNetworkCapture());
    observed.network.requests[0]!.resource_type = null;
    for (const [left, right, change] of [
      [empty, observed, "added"],
      [observed, empty, "removed"],
    ] as const)
      expect(compare(left, right)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change }],
      });
    expect(compare(empty, empty)).toMatchObject({
      status: "unchanged",
      total_changes: 0,
    });
  });

  it("retains definite type changes and independently observed metadata changes", () => {
    const before = unselectBodyShapes(passiveNetworkCapture());
    const changedType = structuredClone(before);
    changedType.network.requests[0]!.resource_type = "Fetch";
    expect(compare(before, changedType)).toMatchObject({
      status: "changed",
      total_changes: 2,
      changes: expect.arrayContaining([
        expect.objectContaining({ change: "added" }),
        expect.objectContaining({ change: "removed" }),
      ]),
    });
    before.network.requests.push({
      ...passiveNetworkCapture(["/b"]).network.requests[0]!,
      resource_type: null,
    });
    const changedStatus = structuredClone(before);
    changedStatus.network.requests[0]!.status = 503;
    expect(compare(before, changedStatus)).toMatchObject({
      status: "changed",
      total_changes: 1,
      changes: [{ change: "modified" }],
    });
  });
});

describe("passive dropped-event inventory coverage", () => {
  it.each([
    "network_requests",
    "websocket_connections",
    "websocket_frames",
  ] as const)(
    "cannot prove network equality after dropped %s even when shapes are unselected",
    (kind) => {
      const before = withPassiveDroppedEvents(
        unselectBodyShapes(passiveNetworkCapture()),
        { [kind]: 1 },
      );
      expect(before.completeness.truncated_sections).toEqual([]);
      expect(compare(before, structuredClone(before))).toMatchObject({
        status: "unknown",
        total_changes: 0,
      });
    },
  );

  it("keeps HTTP comparison complete despite unrelated event drops", () => {
    const before = withPassiveDroppedEvents(
      unselectBodyShapes(passiveNetworkCapture()),
      {
        console_events: 1,
        scripts: 1,
        timeline_events: 1,
        webmcp_tools: 1,
      },
    );
    const after = unselectBodyShapes(passiveNetworkCapture(["/a", "/b"]));
    expect(compare(before, before)).toMatchObject({
      status: "unchanged",
      total_changes: 0,
    });
    for (const [left, right, change] of [
      [before, after, "added"],
      [after, before, "removed"],
    ] as const)
      expect(compare(left, right)).toMatchObject({
        status: "changed",
        total_changes: 1,
        changes: [{ change }],
      });
  });
});

it.each(["response", "redirect"] as const)(
  "does not turn omitted %s samples into a response-source change",
  (location) => {
    for (const field of [
      "service_worker",
      "disk_cache",
      "service_worker_response_source",
    ] as const) {
      const known =
        field === "service_worker_response_source" ? "network" : false;
      const other =
        field === "service_worker_response_source" ? "cache-storage" : true;
      const make = (values: readonly (boolean | string)[]) => {
        const capture = redirectCapture("Document");
        const template = capture.network.requests[0]!;
        capture.network.requests = values.map((value, index) => {
          const request = structuredClone(template);
          request.request_id = `sample-${index}`;
          (location === "response"
            ? request
            : request.redirects![0]!
          ).response_source = {
            service_worker: null,
            disk_cache: null,
            service_worker_response_source: null,
            [field]: value,
          };
          return request;
        });
        return capture;
      };
      for (const [left, right] of [
        [[known, other], [other]],

        [
          [known, other],
          [other, other],
        ],
      ] as const) {
        const before = make(left);
        const after = make(right);
        expect(compare(before, after)).toMatchObject({
          status: "changed",
          total_changes: 1,
        });
        for (const limit of ["dropped", "truncated", "unavailable"] as const)
          for (const side of ["before", "after", "both"] as const) {
            const a = structuredClone(before);
            const b = structuredClone(after);
            for (const capture of side === "both"
              ? [a, b]
              : [side === "before" ? a : b]) {
              if (limit === "dropped")
                capture.completeness.dropped_events.network_requests = 1;
              else if (limit === "truncated")
                capture.completeness.truncated_sections.push(
                  "network_requests",
                );
              else
                capture.completeness.unavailable_sections.push(
                  "network_requests",
                );
            }
            for (const [first, second] of [
              [a, b],
              [b, a],
            ] as const) {
              const proven =
                side === "before" || (side === "after" && right.length > 1);
              expect(compare(first, second)).toMatchObject({
                status: proven ? "changed" : "unknown",
                total_changes: proven ? 1 : 0,
              });
            }
          }
      }
    }
  },
);
