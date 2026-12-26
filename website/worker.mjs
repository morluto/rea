function mediaType(response) {
  return response.headers
    .get("Content-Type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
}

function splitOutsideQuotes(value, separator) {
  const parts = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quoted && char === "\\") {
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === separator && !quoted) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function prefersMarkdown(accept) {
  const ranges = splitOutsideQuotes((accept ?? "").toLowerCase(), ",")
    .map((range) => {
      const [type, ...parameters] = splitOutsideQuotes(range.trim(), ";");
      let quality;
      let charset;
      let parametersMatch = true;
      for (const parameter of parameters) {
        const separator = parameter.indexOf("=");
        if (separator < 0) {
          const token = parameter.trim();
          if (token === "q" || (token && quality === undefined)) return null;
          continue;
        }
        const name = parameter.slice(0, separator).trim();
        const value = parameter.slice(separator + 1).trim();
        if (name === "q") {
          if (quality !== undefined) return null;
          if (!/^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/u.test(value))
            return null;
          quality = Number(value);
        } else if (name === "charset") {
          charset =
            value.startsWith('"') && value.endsWith('"')
              ? value.slice(1, -1).replace(/\\(.)/gu, "$1")
              : value;
        } else if (quality === undefined) {
          parametersMatch = false;
        }
      }
      return {
        type: type.trim(),
        charset,
        q: quality === undefined ? 1 : quality,
        parametersMatch,
      };
    })
    .filter((range) => range !== null);
  const quality = (types) => {
    for (const match of types) {
      const matches = ranges.filter(
        (range) =>
          range.type === match &&
          range.parametersMatch &&
          (range.charset === undefined || range.charset === "utf-8"),
      );
      if (matches.length) {
        const specific = matches.filter((range) => range.charset !== undefined);
        return Math.max(
          ...(specific.length ? specific : matches).map((range) => range.q),
        );
      }
    }
    return 0;
  };
  const markdown = quality(["text/markdown", "text/*", "*/*"]);
  return markdown > 0 && markdown > quality(["text/html", "text/*", "*/*"]);
}

function varyOnAccept(response) {
  const vary = new Set(
    (response.headers.get("Vary") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (![...vary].some((s) => s.toLowerCase() === "accept" || s === "*"))
    vary.add("Accept");
  response.headers.set("Vary", [...vary].join(", "));
  return response;
}

function advertiseMarkdown(response, path) {
  response.headers.append(
    "Link",
    `<${path}>; rel="alternate"; type="text/markdown"`,
  );
  return varyOnAccept(response);
}

async function discard(response) {
  try {
    await response?.body?.cancel();
  } catch (error) {
    console.warn("Unused asset cancellation failed", error);
  }
}

const htmlFallback = async (original, request, probeChanged, env) => {
  if (!probeChanged) return original;
  await discard(original);
  return env.ASSETS.fetch(request);
};

async function fetchSidecar(env, request) {
  try {
    return await env.ASSETS.fetch(request);
  } catch (error) {
    console.warn("Markdown asset lookup failed", error);
    return null;
  }
}

const multipartRanges = (response) =>
  response?.status === 206 && mediaType(response) === "multipart/byteranges";

const rangeHidesType = (response) =>
  response?.status === 206 &&
  (!mediaType(response) || multipartRanges(response));

async function lookupMarkdown(env, markdown, request, useMarkdown) {
  const candidate = await fetchSidecar(
    env,
    useMarkdown
      ? new Request(markdown, request)
      : new Request(markdown, { method: "HEAD" }),
  );
  const metadata =
    useMarkdown &&
    ([304, 412, 416].includes(candidate?.status) || rangeHidesType(candidate))
      ? await fetchSidecar(env, new Request(markdown, { method: "HEAD" }))
      : candidate;
  if (metadata !== candidate) await discard(metadata);
  if (
    !metadata?.ok ||
    [204, 205].includes(metadata.status) ||
    mediaType(metadata) === "text/html"
  ) {
    await discard(candidate);
    return {
      unavailable:
        !metadata ||
        [408, 429].includes(metadata.status) ||
        metadata.status >= 500,
    };
  }
  return { candidate };
}

export default {
  async fetch(request, env) {
    if (!["GET", "HEAD"].includes(request.method))
      return env.ASSETS.fetch(request);
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/") && !url.pathname.endsWith(".html"))
      return env.ASSETS.fetch(request);
    const useMarkdown = prefersMarkdown(request.headers.get("Accept"));
    const probe = new Request(request);
    let probeChanged = false;
    if (useMarkdown) {
      for (const name of [
        "If-None-Match",
        "If-Modified-Since",
        "If-Match",
        "If-Unmodified-Since",
        "If-Range",
        "Range",
      ]) {
        probeChanged ||= probe.headers.has(name);
        probe.headers.delete(name);
      }
    }
    const original = await env.ASSETS.fetch(probe);
    if (
      !probeChanged &&
      (rangeHidesType(original) || [412, 416].includes(original.status))
    )
      return varyOnAccept(new Response(original.body, original));
    const originalType = mediaType(original);
    const isHtml =
      originalType === "text/html" ||
      (originalType === undefined && original.status === 304);
    if (![200, 206, 304].includes(original.status) || !isHtml)
      return htmlFallback(original, request, probeChanged, env);
    const markdown = new URL(url);
    markdown.pathname = url.pathname.endsWith("/")
      ? `${url.pathname}index.md`
      : url.pathname.slice(0, -5) + ".md";
    const { candidate, unavailable } = await lookupMarkdown(
      env,
      markdown,
      request,
      useMarkdown,
    );
    if (!candidate) {
      const html = await htmlFallback(original, request, probeChanged, env);
      return unavailable ? varyOnAccept(new Response(html.body, html)) : html;
    }
    const response = new Response(
      useMarkdown ? candidate.body : original.body,
      useMarkdown ? candidate : original,
    );
    if (useMarkdown) {
      await discard(original);
      if (candidate.status < 400 && !multipartRanges(candidate))
        response.headers.set("Content-Type", "text/markdown; charset=utf-8");
    } else {
      await discard(candidate);
    }
    return advertiseMarkdown(response, markdown.pathname);
  },
};
