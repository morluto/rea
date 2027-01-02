import assert from "node:assert/strict";

export function assertStableCaptureScripts(before, after, difference) {
  const pageSignatures = (inspection) =>
    inspection.scripts.items
      .map(
        ({
          script_key,
          url,
          cdp_hash,
          length,
          is_module,
          language,
          source_map_url,
        }) =>
          JSON.stringify([
            script_key,
            url,
            cdp_hash,
            length,
            is_module,
            language,
            source_map_url,
          ]),
      )
      .sort();
  assert.deepEqual(
    pageSignatures(before),
    pageSignatures(after),
    "Real Chrome changed observed page script identities or metadata",
  );
  for (const inspection of [before, after])
    assert.ok(
      inspection.completeness.attach_limited_sections.includes("workers"),
      "Passive capture must retain its worker-discovery boundary",
    );
  assert.equal(difference.status, "unknown");
  assert.equal(difference.total_changes, 0);
  assert.deepEqual(difference.changes, []);
}

function sourceMapSummary(sourceMaps) {
  return {
    status: sourceMaps.status,
    requested: sourceMaps.requested,
    processed: sourceMaps.processed,
    dropped: sourceMaps.dropped,
    items: sourceMaps.items.map((item) => ({
      status: item.status,
      declaredUrl: item.declared_url,
      sources: item.original_sources.map(({ source }) => source),
      edgeSpecifiers: item.original_module_edges.map(({ specifier }) =>
        specifier.slice(0, 256),
      ),
      mappings: item.mappings.length,
      limitation: item.limitation,
    })),
  };
}

export function assertObservation(result, origin) {
  assertObservationInventory(result, origin);
  assertObservationEvents(result);
  assertObservationPrivacy(result);
  assertObservationMetadata(result, origin);
}

function assertObservationInventory(result, origin) {
  if (result.target.origin !== origin)
    throw new Error("Real Chrome target origin was not preserved exactly");
  if (result.frames.length < 1 || result.dom.nodes.length < 1)
    throw new Error(
      `Real Chrome DOM/frame observation was empty: ${JSON.stringify({ frames: result.frames.length, domTotal: result.dom.total_nodes, domReturned: result.dom.nodes.length, limitations: result.limitations })}`,
    );
  if (result.accessibility.nodes.length < 1)
    throw new Error("Real Chrome accessibility observation was empty");
  if (
    result.accessibility.text_capture.status !== "not_approved" ||
    result.accessibility.nodes.some(
      (node) => node.name !== null || node.description !== null,
    )
  )
    throw new Error("Accessibility text was retained without approval");
  if (!result.scripts.items.some((script) => script.url.includes("/app.js")))
    throw new Error("Real Chrome script metadata was missing");
  if (!result.resources.some((resource) => resource.url.includes("/app.js")))
    throw new Error("Real Chrome resource metadata was missing");
}

function assertObservationEvents(result) {
  if (!result.network.requests.some((request) => request.url.includes("/api")))
    throw new Error(
      "Real Chrome attach-window network observation was missing",
    );
  const initiatedRequest = result.network.requests.find((request) =>
    request.url.includes("/api"),
  );
  if (
    !initiatedRequest?.initiator.url?.includes("/app.js") ||
    initiatedRequest.initiator.line === null ||
    initiatedRequest.initiator.column === null
  )
    throw new Error("Real Chrome script initiator stack was not normalized");
  if (result.console.events.length < 1)
    throw new Error(
      "Real Chrome attach-window console observation was missing",
    );
  if (
    !result.network.websocket_connections.some(
      (connection) => connection.events.length > 0,
    )
  )
    throw new Error("Real Chrome WebSocket metadata was missing");
}

function assertObservationPrivacy(result) {
  if (
    result.console.events.some(
      (event) => event.text_capture.status !== "not_approved",
    ) ||
    result.network.requests.some(
      (request) => request.body_shapes.status !== "not_approved",
    ) ||
    result.network.websocket_connections.some((connection) =>
      connection.events.some((event) => event.payload_shape !== null),
    )
  )
    throw new Error(
      "Sensitive text or payload shapes were retained without approval",
    );
}

function assertObservationMetadata(result, origin) {
  assertFormDestinations(result);
  if (
    !result.metadata.dom_urls.some(
      ({ attribute, url }) =>
        attribute === "href" && url === `${origin}/assets/guide`,
    )
  )
    throw new Error(
      "Real Chrome relative DOM URL did not use the document base",
    );
  if (!result.storage.local_storage_keys.includes("rea-storage-key"))
    throw new Error("Real Chrome local-storage key inventory was missing");
  if (
    result.storage.content_fingerprints.filter(
      ({ scope }) => scope === "cookie",
    ).length !== 2
  )
    throw new Error(
      "Real Chrome root and current-page cookie fingerprints were missing",
    );
  if (!result.storage.indexed_db_names.includes("rea-browser-db"))
    throw new Error("Real Chrome IndexedDB name inventory was missing");
  if (!result.storage.cache_names.includes("rea-browser-cache"))
    throw new Error("Real Chrome cache name inventory was missing");
  if (
    !result.metadata.responses.some(({ csp }) =>
      csp.directives.some(({ name }) => name === "default-src"),
    ) ||
    !result.metadata.agent_hints.some(
      ({ declaration }) => declaration === "service-desc",
    )
  )
    throw new Error("Real Chrome safe response metadata was missing");
}

export function assertCacheStorageInventory(
  result,
  origin,
  { entries = true, fingerprints = false } = {},
) {
  const storage = result.storage;
  const expected = [
    {
      cache: "rea-browser-cache",
      path: "/cache-shared-entry",
      status: 200,
      statusText: "REA cache OK",
      contentType: "application/json",
    },
    {
      cache: "rea-browser-cache-peer",
      path: "/cache-shared-entry",
      status: 201,
      statusText: "REA cache Created",
      contentType: "text/plain",
    },
    {
      cache: "rea-browser-cache-peer",
      path: "/cache-no-content-type",
      status: 202,
      statusText: "REA cache No Type",
      contentType: null,
    },
  ];
  if (
    result.target.origin !== origin ||
    storage.origin !== origin ||
    storage.values_redacted !== true ||
    storage.cache_names.length !== 2 ||
    !["rea-browser-cache", "rea-browser-cache-peer"].every((cache) =>
      storage.cache_names.includes(cache),
    )
  )
    throw new Error("Real Chrome owned Cache Storage inventory was missing");

  const exclusions = result.completeness.excluded.filter(
    ({ section }) => section === "cache_storage_entries",
  );
  if (entries) {
    if (
      storage.cache_entries.length !== expected.length ||
      exclusions.length !== 0 ||
      [
        "policy_filtered_sections",
        "attach_limited_sections",
        "truncated_sections",
        "unavailable_sections",
      ].some((field) =>
        result.completeness[field].includes("cache_storage_entries"),
      )
    )
      throw new Error(
        "Real Chrome Cache Storage entry metadata coverage was incomplete",
      );
    const metadataFields = [
      "cache",
      "request_url",
      "request_method",
      "response_status",
      "response_status_text",
      "response_type",
      "response_time",
      "request_header_names",
      "response_header_names",
      "content_type",
    ].sort();
    for (const fixture of expected) {
      const matches = storage.cache_entries.filter(
        (entry) =>
          entry.cache === fixture.cache &&
          entry.request_url === `${origin}${fixture.path}` &&
          entry.request_method === "GET",
      );
      const entry = matches[0];
      if (
        matches.length !== 1 ||
        JSON.stringify(Object.keys(entry).sort()) !==
          JSON.stringify(metadataFields) ||
        entry.response_status !== fixture.status ||
        entry.response_status_text !== fixture.statusText ||
        entry.response_type !== "default" ||
        !Number.isFinite(entry.response_time) ||
        entry.content_type !== fixture.contentType ||
        JSON.stringify(
          entry.request_header_names.map((name) => name.toLowerCase()).sort(),
        ) !== JSON.stringify(["accept", "x-rea-cache-request"]) ||
        JSON.stringify(
          entry.response_header_names.map((name) => name.toLowerCase()).sort(),
        ) !==
          JSON.stringify(
            fixture.contentType === null
              ? ["x-rea-cache-response"]
              : ["content-type", "x-rea-cache-response"],
          )
      )
        throw new Error(
          `Real Chrome Cache Storage entry metadata did not match ${fixture.cache}:${fixture.path}`,
        );
    }
  } else if (
    storage.cache_entries.length !== 0 ||
    !result.completeness.policy_filtered_sections.includes(
      "cache_storage_entries",
    ) ||
    !exclusions.some(({ reason }) => reason === "not_approved")
  )
    throw new Error("Unselected Cache Storage entries were not omitted");

  if (fingerprints) {
    const cacheFingerprints = storage.content_fingerprints.filter(
      ({ scope }) => scope === "cache_entry",
    );
    if (
      storage.fingerprint_algorithm !== "sha256" ||
      storage.fingerprints_complete !== true ||
      storage.content_fingerprints.length === 0 ||
      storage.content_fingerprints.some(
        (item) =>
          item.complete !== true ||
          !/^[a-f0-9]{64}$/u.test(item.identity_sha256) ||
          !/^[a-f0-9]{64}$/u.test(item.value_sha256 ?? ""),
      ) ||
      cacheFingerprints.length !== expected.length ||
      new Set(cacheFingerprints.map(({ identity_sha256 }) => identity_sha256))
        .size !== expected.length
    )
      throw new Error("Selected Cache Storage fingerprints were incomplete");
  } else if (
    storage.content_fingerprints.length !== 0 ||
    storage.fingerprints_complete !== false
  )
    throw new Error("Cache metadata capture retained unselected fingerprints");

  const serialized = JSON.stringify(result);
  for (const canary of [
    "rea-cache-body-canary",
    "rea-cache-request-header-canary",
    "rea-cache-response-header-canary",
    "rea-cache-content-type-canary",
  ])
    if (serialized.includes(canary))
      throw new Error(`Cache Storage metadata retained a raw value: ${canary}`);
}

export function assertFormDestinations(
  result,
  documentUrl = result.target.url,
) {
  const destinations = result.metadata.dom_urls.filter(
    ({ attribute }) => attribute === "action" || attribute === "formaction",
  );
  if (
    destinations.length !== 4 ||
    destinations.some(({ url }) => url !== documentUrl)
  )
    throw new Error(
      `Real Chrome form destinations did not use the current document URL: ${JSON.stringify({ expected: documentUrl, target: result.target.url, destinations })}`,
    );
}

export function assertBundleAnalysis(result) {
  if (
    result.capture.scripts_analyzed < 1 ||
    !result.observations.routes.some(({ value }) =>
      value.includes("/verified-route"),
    ) ||
    !result.observations.endpoints.some(({ value }) => value.includes("/api"))
  )
    throw new Error("Real Chrome static bundle findings were missing");
  if (
    result.observations.source_maps.status !== "partial" ||
    !result.observations.source_maps.items.some(
      ({ status, original_sources, original_module_edges, mappings }) =>
        status === "included" &&
        original_sources.some(({ source }) =>
          source.includes("/src/main.ts"),
        ) &&
        original_module_edges.some(
          ({ specifier }) => specifier === "./dependency.ts",
        ) &&
        mappings.length > 0,
    )
  )
    throw new Error(
      `Real Chrome approved source-map reconstruction was missing: ${JSON.stringify(sourceMapSummary(result.observations.source_maps))}`,
    );
  if (
    !result.observations.source_maps.items.some(
      ({ declared_url, status, artifact, mappings }) =>
        declared_url.endsWith("/bad.js.map") &&
        status === "invalid" &&
        artifact === null &&
        mappings.length === 0,
    )
  )
    throw new Error(
      `Real Chrome malformed-map isolation was missing: ${JSON.stringify(sourceMapSummary(result.observations.source_maps))}`,
    );
  if (
    !result.observations.source_maps.items.some(
      ({ declared_url, status, limitation, mappings }) =>
        declared_url.endsWith("/expanded.js.map") &&
        status === "fetch_failed" &&
        limitation.includes("Expanded source-map evidence") &&
        mappings.length === 0,
    )
  )
    throw new Error(
      `Real Chrome expanded-map omission was missing: ${JSON.stringify(sourceMapSummary(result.observations.source_maps))}`,
    );
  if (
    !result.observations.source_maps.items.some(
      ({ declared_url, status, mappings }) =>
        declared_url.endsWith("/overflow.js.map") &&
        status === "invalid" &&
        mappings.length === 0,
    )
  )
    throw new Error(
      `Real Chrome overflowing-map isolation was missing: ${JSON.stringify(sourceMapSummary(result.observations.source_maps))}`,
    );
}

export function assertSensitiveShapes(result) {
  const request = result.network.requests.find(
    (item) =>
      item.url.includes("/api") &&
      item.body_shapes.request?.properties.some(
        ({ path }) =>
          path.length === 1 &&
          path[0].kind === "property" &&
          path[0].name === "token",
      ) &&
      item.body_shapes.response?.properties.some(
        ({ path }) =>
          path.length === 1 &&
          path[0].kind === "property" &&
          path[0].name === "secret",
      ),
  );
  if (request === undefined)
    throw new Error("Real Chrome JSON request/response shapes were missing");
  if (
    !result.network.requests.some(
      (item) =>
        item.url.endsWith("/slow-json") &&
        item.body_shapes.status === "partial" &&
        item.body_shapes.request !== null &&
        item.body_shapes.response === null,
    ) ||
    !result.completeness.unavailable_sections.includes("json_body_shapes")
  )
    throw new Error(
      "Real Chrome unfinished JSON bodies were not reported as unavailable",
    );
  const consoleText = result.console.events.flatMap(
    (event) => event.text_capture.values,
  );
  if (
    !consoleText.some(({ text }) =>
      text.includes("authorization=Bearer console-secret-value"),
    )
  )
    throw new Error("Real Chrome selected console text was not preserved");
  if (
    !result.network.websocket_connections.some((connection) =>
      connection.events.some(
        (event) =>
          event.payload_shape?.format === "json" &&
          event.payload_shape.json_shape?.properties.some(
            ({ path }) =>
              path.length === 1 &&
              path[0].kind === "property" &&
              path[0].name === "token",
          ),
      ),
    )
  )
    throw new Error("Real Chrome WebSocket JSON shape was missing");
  const serialized = JSON.stringify({
    console: result.console,
    network: result.network,
  });
  for (const secret of [
    "request-body-secret-value",
    "response-secret-value",
    "request-secret-value",
    "websocket-secret-value",
  ])
    if (serialized.includes(secret))
      throw new Error(`Approved shape capture retained raw value: ${secret}`);
}
