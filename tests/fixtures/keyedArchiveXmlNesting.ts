export const deeplyNestedXmlPlist = (depth: number): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0">\n' +
  "<dict><key>k</key>".repeat(depth) +
  "<string>x</string>" +
  "</dict>".repeat(depth) +
  "\n</plist>\n";

export const deepestDictionaryValue = (value: unknown): unknown => {
  let cursor = value;
  while (
    cursor !== null &&
    typeof cursor === "object" &&
    !Array.isArray(cursor) &&
    "k" in cursor
  ) {
    cursor = (cursor as Record<string, unknown>).k;
  }
  return cursor;
};
