const MEDIA_TYPE_ESSENCE =
  /^[A-Za-z0-9!#$%&'*+.^_`|~-]+\/[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;

const JSON_LIKE_TEXT = new Set(["text/plain", "text/markdown"]);

export const mediaTypeEssence = (reported: string): string | null => {
  const separator = reported.indexOf(";");
  let start = 0;
  let end = separator < 0 ? reported.length : separator;
  while (start < end && (reported[start] === " " || reported[start] === "\t"))
    start += 1;
  while (
    end > start &&
    (reported[end - 1] === " " || reported[end - 1] === "\t")
  )
    end -= 1;
  const essence = reported.slice(start, end);
  return MEDIA_TYPE_ESSENCE.test(essence) ? essence.toLowerCase() : null;
};

export const isJson = (essence: string | null): boolean =>
  essence === "application/json" ||
  (essence !== null &&
    essence.startsWith("application/") &&
    essence.endsWith("+json"));

export const isJsonLike = (essence: string | null): boolean =>
  isJson(essence) || (essence !== null && JSON_LIKE_TEXT.has(essence));
