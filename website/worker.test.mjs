import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./worker.mjs";

function assets({ markdownStatus = 200, htmlType = "text/html" } = {}) {
  return {
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        const markdown = url.pathname.endsWith("index.md");
        if (url.pathname === "/missing/")
          return new Response("Missing", { status: 404 });
        if (url.pathname === "/guide")
          return Response.redirect(`${url.origin}/guide/`, 307);
        const headers = {
          "Content-Type": markdown ? "text/plain" : htmlType,
          ETag: markdown ? '"markdown"' : '"html"',
          Link: '<https://rea.tools/.well-known/ard.json>; rel="ard"',
        };
        const status =
          request.headers.get("If-None-Match") === headers.ETag
            ? 304
            : markdown
              ? markdownStatus
              : 200;
        if (status === 304) delete headers["Content-Type"];
        return new Response(
          request.method === "HEAD" || status === 304
            ? null
            : markdown
              ? "# Guide"
              : "<h1>Guide</h1>",
          { headers, status },
        );
      },
    },
  };
}

const fetchAsset = (path, init, assetOptions) =>
  worker.fetch(
    new Request(`https://rea.tools${path}`, init),
    assets(assetOptions),
  );

await test("HTML is the default and explicit Accept preferences select Markdown", async () => {
  for (const [accept, markdown] of [
    [null, false],
    ["*/*", false],
    ["text/html", false],
    ["text/markdown", true],
    ["text/markdown;q=0", false],
    ["text/markdown;q=0.5,text/html", false],
    ["text/markdown,text/html;q=0.5", true],
    ["text/markdown,text/html", false],
    ["TEXT/MARKDOWN; q=1,text/*;q=0.5", true],
    ["text/markdown;q=bad", false],
    ["text/markdown;q=0,*/*;q=1", false],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: accept === null ? {} : { Accept: accept },
    });
    assert.equal(
      response.headers.get("Content-Type"),
      markdown ? "text/markdown; charset=utf-8" : "text/html",
      accept,
    );
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
      accept,
    );
    assert.match(response.headers.get("Vary"), /Accept/);
    assert.match(response.headers.get("Link"), /rel="ard"/);
    assert.match(
      response.headers.get("Link"),
      /<\/guide\/index.md>; rel="alternate"/,
    );
  }
});

await test("HTML media types match regardless of casing and parameters", async () => {
  const response = await fetchAsset(
    "/guide/",
    { headers: { Accept: "text/markdown" } },
    { htmlType: "Text/HTML; charset=utf-8" },
  );
  assert.equal(
    response.headers.get("Content-Type"),
    "text/markdown; charset=utf-8",
  );
  assert.equal(await response.text(), "# Guide");
  assert.match(response.headers.get("Vary"), /Accept/);
  assert.match(
    response.headers.get("Link"),
    /<\/guide\/index\.md>; rel="alternate"/,
  );
});

await test("wildcard Accept ranges participate in Markdown selection", async () => {
  for (const [accept, markdown] of [
    ["text/*,text/html;q=0", true],
    ["*/*;q=1,text/html;q=0", true],
    ["text/*;q=0.8,text/html;q=0.5", true],
    ["text/*", false],
    ["*/*", false],
    ["text/markdown;q=0,text/*;q=1", false],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept },
    });
    assert.equal(
      response.headers.get("Content-Type"),
      markdown ? "text/markdown; charset=utf-8" : "text/html",
      accept,
    );
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
      accept,
    );
  }
});

await test("HEAD and validators use the selected representation", async () => {
  for (const method of ["GET", "HEAD"]) {
    const response = await fetchAsset("/guide/", {
      method,
      headers: { Accept: "text/markdown", "If-None-Match": '"html"' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("ETag"), '"markdown"');
    assert.equal(await response.text(), method === "HEAD" ? "" : "# Guide");
  }
  for (const [accept, tag] of [
    ["text/html", '"html"'],
    ["text/markdown", '"markdown"'],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept, "If-None-Match": tag },
    });
    assert.equal(response.status, 304);
    assert.equal(await response.text(), "");
    assert.match(response.headers.get("Vary"), /Accept/);
  }
});

await test("missing Markdown keeps HTML, and asset redirects and missing routes survive", async () => {
  const html = await fetchAsset(
    "/guide/",
    {
      headers: { Accept: "text/markdown" },
    },
    { markdownStatus: 404 },
  );
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("Content-Type"), "text/html");
  assert.equal(html.headers.get("ETag"), '"html"');
  assert.equal(await html.text(), "<h1>Guide</h1>");
  for (const [path, status] of [
    ["/guide", 307],
    ["/missing/", 404],
  ]) {
    const response = await fetchAsset(path, {
      headers: { Accept: "text/markdown" },
    });
    assert.equal(response.status, status);
  }
});

await test("an HTML fallback for the sidecar is not Markdown", async () => {
  for (const accept of ["text/markdown", "text/html"]) {
    const env = assets();
    const fetch = env.ASSETS.fetch;
    env.ASSETS.fetch = async (request) =>
      request.url.endsWith(".md")
        ? new Response(request.method === "HEAD" ? null : "Fallback", {
            headers: { "Content-Type": "Text/HTML; charset=utf-8" },
          })
        : fetch(request);
    const response = await worker.fetch(
      new Request("https://rea.tools/guide/", { headers: { Accept: accept } }),
      env,
    );
    assert.equal(await response.text(), "<h1>Guide</h1>");
    assert.equal(response.headers.get("Content-Type"), "text/html");
    assert.doesNotMatch(response.headers.get("Link"), /text\/markdown/);
  }
});

await test("bodyless sidecars keep the guide", async () => {
  for (const status of [204, 205]) {
    for (const accept of ["text/html", "text/markdown"]) {
      const env = assets();
      const fetch = env.ASSETS.fetch;
      env.ASSETS.fetch = (request) =>
        request.url.endsWith(".md")
          ? new Response(null, { status })
          : fetch(request);
      const init = { headers: { Accept: accept } };
      const request = new Request("https://rea.tools/guide/", init);
      const response = await worker.fetch(request, env);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "<h1>Guide</h1>");
      assert.doesNotMatch(response.headers.get("Link"), /markdown/);
    }
  }
});

await test("HTML validators still work when the Markdown sidecar is missing", async () => {
  for (const accept of ["text/html", "text/markdown"]) {
    const response = await fetchAsset(
      "/guide/",
      {
        headers: { Accept: accept, "If-None-Match": '"html"' },
      },
      { markdownStatus: 404 },
    );
    assert.equal(response.status, 304);
    assert.equal(response.headers.get("ETag"), '"html"');
    assert.equal(response.headers.get("Vary"), null);
    assert.equal(await response.text(), "");
  }
});

await test("methods other than GET and HEAD skip Markdown negotiation", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const calls = [];
    const env = {
      ASSETS: {
        async fetch(request) {
          const body = request.body === null ? null : await request.text();
          calls.push({
            method: request.method,
            ifMatch: request.headers.get("If-Match"),
            body,
          });
          const preconditionFailed =
            request.headers.get("If-Match") === '"html"';
          return new Response(preconditionFailed ? null : body, {
            status: preconditionFailed ? 412 : 200,
            headers: { ETag: '"html"', Allow: "GET, HEAD" },
          });
        },
      },
    };
    const response = await worker.fetch(
      new Request("https://rea.tools/guide/", {
        method,
        body: "payload",
        headers: {
          Accept: "text/markdown",
          "If-Match": '"html"',
          "Content-Type": "text/plain",
        },
      }),
      env,
    );
    assert.equal(response.status, 412, method);
    assert.equal(response.headers.get("ETag"), '"html"', method);
    assert.equal(response.headers.get("Allow"), "GET, HEAD", method);
    assert.equal(await response.text(), "");
    assert.deepEqual(calls, [{ method, ifMatch: '"html"', body: "payload" }]);
  }
});

await test("non-page downloads use one conditional fetch", async () => {
  for (const method of ["GET", "HEAD"]) {
    const env = assets();
    const fetch = env.ASSETS.fetch;
    const calls = [];
    env.ASSETS.fetch = async (request) => {
      calls.push(request);
      return fetch(request);
    };
    const request = new Request("https://rea.tools/assets/demo.zip?v=1", {
      method,
      headers: {
        Accept: "text/markdown",
        "If-None-Match": '"html"',
        Range: "bytes=0-99",
      },
    });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 304);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.get("Range"), "bytes=0-99");
    assert.equal(calls[0].headers.get("If-None-Match"), '"html"');
  }
});

await test("a Markdown preference keeps validators on responses without a Markdown route", async () => {
  for (const path of ["/guide/page", "/assets/site.webmanifest"]) {
    const response = await fetchAsset(path, {
      headers: { Accept: "text/markdown", "If-None-Match": '"html"' },
    });
    assert.equal(response.status, 304, path);
  }
  const fresh = await fetchAsset("/guide/page", {
    headers: { Accept: "text/markdown" },
  });
  assert.equal(fresh.status, 200);
  assert.equal(await fresh.text(), "<h1>Guide</h1>");
});

await test("invalid Accept quality values drop only their own range", async () => {
  for (const accept of [
    "text/markdown;q=bad, text/html;q=0, */*;q=1",
    "text/markdown;q=1.5, text/html;q=0, */*;q=1",
    "text/markdown;q=-0.1, text/html;q=0, */*;q=1",
    "text/markdown;q=, text/html;q=0, */*;q=1",
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept },
    });
    assert.equal(
      response.headers.get("Content-Type"),
      "text/markdown; charset=utf-8",
      accept,
    );
    assert.equal(await response.text(), "# Guide", accept);
  }
});

await test("an Accept quality parameter without a value does not select Markdown", async () => {
  const response = await fetchAsset("/guide/", {
    headers: { Accept: "text/markdown;q, text/html;q=0.2" },
  });
  assert.equal(response.headers.get("Content-Type"), "text/html");
  assert.equal(await response.text(), "<h1>Guide</h1>");
});

await test("quoted Accept parameters do not split media ranges", async () => {
  for (const [accept, markdown] of [
    ['text/html; note="a,b"; q=0.1, text/markdown; q=0.5', true],
    ['text/markdown; note="a,b"; q=0.1, text/html; q=0.5', false],
    ['text/html; note="a;q=0.9"; q=0.6, text/markdown; q=0.5', true],
    ['text/html; note="a\\"b,c"; q=0.1, text/markdown; q=0.5', true],
    [
      'text/markdown; q=0.9; note="x;charset=iso-8859-1;", text/html; q=0.5',
      true,
    ],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept },
    });
    assert.equal(
      response.headers.get("Content-Type"),
      markdown ? "text/markdown; charset=utf-8" : "text/html",
      accept,
    );
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
      accept,
    );
  }
});

await test("Accept media parameters must match the selected representation", async () => {
  for (const [accept, markdown] of [
    ["text/markdown;charset;q=0.9, text/html;q=0.5", false],
    ["text/html;level;q=0.9, text/markdown;q=0.5", true],
    ["text/markdown;;q=0.9, text/html;q=0.5", true],
    ["text/markdown;q=0.9;extension, text/html;q=0.5", true],
    ["text/html;level=1;q=0.9, text/markdown;q=0.5", true],
    ["text/markdown;level=1;q=0.9, text/html;q=0.5", false],
    ["text/*;level=1;q=0.9, text/html;q=0.1", false],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept },
    });
    assert.equal(
      response.headers.get("Content-Type"),
      markdown ? "text/markdown; charset=utf-8" : "text/html",
      accept,
    );
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
      accept,
    );
  }
});

await test("Markdown Accept ranges require a matching charset", async () => {
  for (const [accept, markdown] of [
    ["text/markdown; charset=iso-8859-1; q=1, text/html; q=0.5", false],
    ['text/markdown; charset="utf-8"; q=0.9, text/html; q=0.8', true],
    ['text/markdown; charset="utf\\-8"; q=0.9, text/html; q=0.5', true],
    ["text/markdown; q=0.9; charset=iso-8859-1, text/html; q=0.5", false],
    [
      "text/markdown; charset=utf-8; q=0.4, text/markdown; q=0.9, text/html; q=0.5",
      false,
    ],
    [
      "text/markdown; charset=iso-8859-1; q=1, text/*; q=0.4, text/html; q=0.5",
      false,
    ],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept },
    });
    assert.equal(
      response.headers.get("Content-Type"),
      markdown ? "text/markdown; charset=utf-8" : "text/html",
      accept,
    );
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
      accept,
    );
  }
});

await test("Accept charset constraints and specificity apply to HTML ranges too", async () => {
  for (const [accept, markdown] of [
    [
      "text/markdown; charset=utf-8; q=0.5, text/html; charset=iso-8859-1; q=0.9",
      true,
    ],
    [
      "text/markdown; charset=utf-8; q=0.9, text/html; charset=iso-8859-1; q=0.8",
      true,
    ],
    [
      "text/markdown; charset=utf-8; q=0.5, text/*; charset=iso-8859-1; q=0.9",
      true,
    ],
    [
      "text/html; charset=utf-8; q=0.4, text/html; q=0.9, text/markdown; q=0.5",
      true,
    ],
    [
      "text/markdown; charset=utf-8; q=0.8, text/html; charset=UTF-8; q=0.9",
      false,
    ],
    ["text/markdown; q=0.5, text/html; q=0.9", false],
  ]) {
    const response = await fetchAsset(
      "/guide/",
      { headers: { Accept: accept } },
      { htmlType: "text/html; charset=utf-8" },
    );
    assert.equal(
      response.headers.get("Content-Type"),
      markdown ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
      accept,
    );
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
      accept,
    );
  }
});

await test("conditional sidecar responses require an actual Markdown asset", async () => {
  for (const [condition, status] of [
    [{ "If-None-Match": '"fallback"' }, 304],
    [{ "If-Match": '"html"' }, 412],
    [{ Range: "bytes=10-" }, 416],
  ]) {
    for (const type of ["text/html", "text/markdown"]) {
      const env = assets();
      const fetch = env.ASSETS.fetch;
      const [header, value] = Object.entries(condition)[0];
      const htmlConditions = [];
      let metadataReleased = false;
      env.ASSETS.fetch = async (request) => {
        if (!request.url.endsWith(".md")) {
          htmlConditions.push(request.headers.get(header));
          if (request.headers.has("Range"))
            return new Response("/h1>", {
              status: 206,
              headers: { "Content-Type": "text/html" },
            });
          return fetch(request);
        }
        if (request.method === "HEAD") {
          assert.equal(request.headers.has(header), false);
          return new Response(
            new ReadableStream({
              cancel() {
                metadataReleased = true;
              },
            }),
            { headers: { "Content-Type": type } },
          );
        }
        return new Response(null, { status });
      };
      const response = await worker.fetch(
        new Request("https://rea.tools/guide/", {
          headers: { Accept: "text/markdown", ...condition },
        }),
        env,
      );
      const fallback = type === "text/html";
      assert.equal(metadataReleased, true);
      assert.deepEqual(htmlConditions, fallback ? [null, value] : [null]);
      assert.equal(
        response.status,
        fallback ? (status === 416 ? 206 : 200) : status,
      );
      assert.equal(response.headers.get("Vary"), fallback ? null : "Accept");
      assert.equal(
        response.headers.get("Link")?.includes("text/markdown") ?? false,
        !fallback,
      );
    }
  }
});

await test("temporary sidecar failures keep HTML cache entries scoped to Accept", async () => {
  for (const vary of ["Origin", "Origin, accept", "*"]) {
    const env = assets({ markdownStatus: 503 });
    const fetch = env.ASSETS.fetch;
    env.ASSETS.fetch = async (request) => {
      const response = await fetch(request);
      if (!request.url.endsWith(".md")) response.headers.set("Vary", vary);
      return response;
    };
    const response = await worker.fetch(
      new Request("https://rea.tools/guide/", {
        headers: { Accept: "text/html" },
      }),
      env,
    );
    assert.equal(
      response.headers.get("Vary"),
      vary === "Origin" ? "Origin, Accept" : vary,
    );
    assert.doesNotMatch(response.headers.get("Link"), /text\/markdown/);
    assert.equal(await response.text(), "<h1>Guide</h1>");
  }
});

await test("a failed Markdown lookup preserves the page and its validators", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const failure = new Error("sidecar unavailable");
  for (const [accept, method, validator, status] of [
    ["text/html", "GET", null, 200],
    ["text/markdown", "HEAD", null, 200],
    ["text/markdown", "GET", '"html"', 304],
  ]) {
    const env = assets();
    const fetch = env.ASSETS.fetch;
    env.ASSETS.fetch = async (request) => {
      if (request.url.endsWith(".md")) throw failure;
      return fetch(request);
    };
    const headers = new Headers({ Accept: accept });
    if (validator) headers.set("If-None-Match", validator);
    const response = await worker.fetch(
      new Request("https://rea.tools/guide/", { method, headers }),
      env,
    );
    assert.deepEqual(warn.mock.calls.at(-1).arguments, [
      "Markdown asset lookup failed",
      failure,
    ]);
    warn.mock.resetCalls();
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Vary"), "Accept");
    assert.equal(response.headers.get("ETag"), '"html"');
    assert.doesNotMatch(response.headers.get("Link"), /text\/markdown/);
    assert.equal(
      await response.text(),
      method === "GET" && status === 200 ? "<h1>Guide</h1>" : "",
    );
  }
});

await test("a failed Markdown metadata probe releases the conditional response", async () => {
  const env = assets();
  const fetch = env.ASSETS.fetch;
  let canceled = false;
  const body = new ReadableStream({
    cancel() {
      canceled = true;
    },
  });
  const candidate = new Response(body, { status: 412 });
  env.ASSETS.fetch = async (request) => {
    if (!request.url.endsWith(".md")) return fetch(request);
    if (request.method === "HEAD") throw new Error("metadata unavailable");
    return candidate;
  };
  const response = await worker.fetch(
    new Request("https://rea.tools/guide/", {
      headers: { Accept: "text/markdown", "If-Match": '"html"' },
    }),
    env,
  );
  assert.equal(canceled, true);
  assert.equal(response.headers.get("Vary"), "Accept");
  assert.equal(await response.text(), "<h1>Guide</h1>");
});

await test("a failed page fetch still propagates the original error", async () => {
  const failure = new Error("page unavailable");
  const env = {
    ASSETS: {
      async fetch() {
        throw failure;
      },
    },
  };
  await assert.rejects(
    worker.fetch(new Request("https://rea.tools/guide/"), env),
    (error) => error === failure,
  );
});

await test("multipart page ranges vary by representation", async () => {
  const env = assets();
  const fetch = env.ASSETS.fetch;
  const type = "multipart/byteranges; boundary=parts";
  const body = [
    "--parts",
    "Content-Range: bytes 0-0/14",
    "",
    "<",
    "--parts",
    "Content-Range: bytes 3-4/14",
    "",
    ">G",
    "--parts--",
    "",
  ].join("\r\n");
  env.ASSETS.fetch = async (request) => {
    if (!request.headers.has("Range") || request.url.endsWith(".md"))
      return fetch(request);
    return new Response(body, {
      status: 206,
      headers: { "Content-Type": type, Vary: "Origin" },
    });
  };
  const markdown = await worker.fetch(
    new Request("https://rea.tools/guide/", {
      headers: { Accept: "text/markdown", Range: "bytes=0-0,3-4" },
    }),
    env,
  );
  assert.equal(await markdown.text(), "# Guide");
  assert.equal(markdown.headers.get("Vary"), "Accept");
  for (const path of ["/guide/", "/guide.html", "/image.png"]) {
    const response = await worker.fetch(
      new Request("https://rea.tools" + path, {
        headers: { Accept: "text/html", Range: "bytes=0-0,3-4" },
      }),
      env,
    );
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("Content-Type"), type);
    assert.equal(
      response.headers.get("Vary"),
      path === "/image.png" ? "Origin" : "Origin, Accept",
    );
    assert.equal(await response.text(), body);
  }
});

await test("multipart Markdown ranges retain their boundary and verify the sidecar", async () => {
  const type = "Multipart/ByteRanges; boundary=parts";
  const body = [
    "--parts",
    "Content-Range: bytes 0-0/7",
    "",
    "#",
    "--parts",
    "Content-Range: bytes 2-3/7",
    "",
    "Gu",
    "--parts--",
    "",
  ].join("\r\n");
  for (const fallback of [false, true]) {
    const env = assets();
    const fetch = env.ASSETS.fetch;
    env.ASSETS.fetch = async (request) => {
      if (!request.url.endsWith(".md")) return fetch(request);
      if (request.method === "HEAD")
        return new Response(null, {
          headers: { "Content-Type": fallback ? "text/html" : "text/plain" },
        });
      return new Response(body, {
        status: 206,
        headers: { "Content-Type": type },
      });
    };
    const response = await worker.fetch(
      new Request("https://rea.tools/guide/", {
        headers: { Accept: "text/markdown", Range: "bytes=0-0,2-3" },
      }),
      env,
    );
    assert.equal(response.status, fallback ? 200 : 206);
    assert.equal(
      response.headers.get("Content-Type"),
      fallback ? "text/html" : type,
    );
    assert.equal(await response.text(), fallback ? "<h1>Guide</h1>" : body);
  }
});

await test("a failed discard cannot replace the selected representation", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const [accept, discardedType, markdown] of [
    ["text/markdown", "text/html", false],
    ["text/markdown", "text/html", true],
    ["text/html", "text/markdown", false],
  ]) {
    const env = assets();
    const fetch = env.ASSETS.fetch;
    let canceled = false;
    env.ASSETS.fetch = async (request) => {
      if (request.url.endsWith(".md") === markdown) return fetch(request);
      return new Response(
        new ReadableStream({
          cancel() {
            canceled = true;
            throw new Error("asset stream already disconnected");
          },
        }),
        { headers: { "Content-Type": discardedType } },
      );
    };
    const response = await worker.fetch(
      new Request("https://rea.tools/guide/", {
        headers: { Accept: accept },
      }),
      env,
    );
    assert.equal(canceled, true);
    if (accept === "text/html") {
      assert.equal(response.headers.get("Vary"), "Accept");
      assert.match(response.headers.get("Link"), /text\/markdown/);
    }
    assert.equal(
      warn.mock.calls.at(-1).arguments[0],
      "Unused asset cancellation failed",
    );
    warn.mock.resetCalls();
    assert.equal(
      await response.text(),
      markdown ? "# Guide" : "<h1>Guide</h1>",
    );
  }
});

await test("retryable sidecar responses cannot cache HTML across Accept values", async () => {
  for (const markdownStatus of [408, 429]) {
    for (const accept of ["text/html", "text/markdown"]) {
      const response = await fetchAsset(
        "/guide/",
        { headers: { Accept: accept, "If-None-Match": '"html"' } },
        { markdownStatus },
      );
      assert.equal(response.status, 304);
      assert.equal(response.headers.get("Vary"), "Accept");
      assert.doesNotMatch(response.headers.get("Link"), /text\/markdown/);
    }
  }
});

await test("HTML precondition and range errors vary with the requested representation", async () => {
  for (const [condition, status] of [
    [{ "If-Match": '"markdown"' }, 412],
    [{ Range: "bytes=30-" }, 416],
  ]) {
    const env = assets();
    const fetch = env.ASSETS.fetch;
    env.ASSETS.fetch = async (request) => {
      if (
        request.url.endsWith("/guide/") &&
        request.headers.has(Object.keys(condition)[0])
      )
        return new Response(null, { status, headers: { Vary: "Origin" } });
      if (request.headers.has("Range"))
        return new Response("end", {
          status: 206,
          headers: { "Content-Range": "bytes 30-32/33" },
        });
      return fetch(request);
    };
    const request = (accept) =>
      worker.fetch(
        new Request("https://rea.tools/guide/", {
          headers: { Accept: accept, ...condition },
        }),
        env,
      );
    const html = await request("text/html");
    const markdown = await request("text/markdown");
    assert.equal(markdown.status, status === 412 ? 200 : 206);
    assert.equal(await markdown.text(), status === 412 ? "# Guide" : "end");
    assert.equal(html.status, status);
    assert.equal(html.headers.get("Vary"), "Origin, Accept");
  }
});

await test("duplicate weights invalidate only the affected Accept range", async () => {
  for (const [accept, body] of [
    ["text/markdown;q=1;q=0, text/html;q=0.5", "<h1>Guide</h1>"],
    ["text/html;q=1;Q=0, text/markdown;q=0.5", "# Guide"],
    ["text/markdown;q=0;q=1, text/html;q=0, */*;q=1", "# Guide"],
    ["text/markdown;q=1;q, text/html;q=0.5", "<h1>Guide</h1>"],
  ]) {
    const response = await fetchAsset("/guide/", {
      headers: { Accept: accept },
    });
    assert.equal(await response.text(), body, accept);
  }
});

function untypedRange(accept, fallback = false) {
  const env = assets();
  const fetch = env.ASSETS.fetch;
  env.ASSETS.fetch = async (request) => {
    const sidecar = request.url.endsWith(".md");
    if (!request.headers.has("Range")) {
      if (!sidecar) return fetch(request);
      assert.equal(request.method, "HEAD");
      assert.equal(request.headers.has("If-Range"), false);
      return new Response(null, {
        headers: { "Content-Type": fallback ? "text/html" : "text/plain" },
      });
    }
    assert.equal(request.headers.get("If-Range"), '"saved"');
    const body = sidecar
      ? fallback
        ? "<p>Oops"
        : "# Guide"
      : "<h1>Guide</h1>";
    return new Response(new TextEncoder().encode(body.slice(0, 4)), {
      status: 206,
      headers: { "Content-Range": `bytes 0-3/${body.length}`, Vary: "Origin" },
    });
  };
  return worker.fetch(
    new Request("https://rea.tools/guide/", {
      headers: { Accept: accept, Range: "bytes=0-3", "If-Range": '"saved"' },
    }),
    env,
  );
}

await test("a page range without a media type still varies by Accept", async () => {
  const response = await untypedRange("text/html");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("Vary"), "Origin, Accept");
  assert.equal(response.headers.get("Content-Type"), null);
  assert.equal(await response.text(), "<h1>");
});

await test("a range without a media type needs an independent Markdown check", async () => {
  for (const fallback of [true, false]) {
    const response = await untypedRange("text/markdown", fallback);
    assert.equal(response.status, 206);
    assert.equal(await response.text(), fallback ? "<h1>" : "# Gu");
    assert.equal(
      response.headers.get("Content-Range"),
      fallback ? "bytes 0-3/14" : "bytes 0-3/7",
    );
    assert.equal(
      response.headers.get("Content-Type"),
      fallback ? null : "text/markdown; charset=utf-8",
    );
  }
});
