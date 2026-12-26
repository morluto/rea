import { isIPv6 } from "node:net";
import { z } from "zod";

export const normalizeHttpHostname = (host: string): string | undefined => {
  const unbracketed =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipv6 = isIPv6(unbracketed);
  if (
    /[\s\x00-\x1F\x7F%\x2F\x5C?#@]/u.test(host) ||
    /[^\P{Cf}\u200C\u200D]/u.test(host) ||
    (!ipv6 && host.includes(":"))
  )
    return undefined;
  try {
    const hostname = new URL(`http://${ipv6 ? `[${unbracketed}]` : host}`)
      .hostname;
    return ipv6 || /^[a-z0-9._-]+$/u.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
};

export const httpHostnameSchema = z
  .string()
  .transform((source, context) => {
    const hostname = normalizeHttpHostname(source);
    if (hostname !== undefined) return hostname;
    context.addIssue({
      code: "custom",
      message:
        "Expected a host name or IP address without URL components or ports",
    });
    return z.NEVER;
  })
  .brand<"HttpHostname">();

export type HttpHostname = z.infer<typeof httpHostnameSchema>;
