import { expect, it } from "vitest";
import { createAuditdLogDecoder } from "./auditdLog.js";
import { createKubernetesAuditLogDecoder } from "./kubernetesAuditLog.js";

const limit = 64 * 1024;

it.each([
  {
    name: "auditd",
    line: "type=SYSCALL msg=audit(1748451600.321:7): pid=1",
    create: createAuditdLogDecoder,
    counts: { record_count: 2, malformed_line_count: 1 },
  },
  {
    name: "Kubernetes",
    line: '{"auditID":"one","stage":"ResponseComplete","verb":"get"}',
    create: (size: number) => createKubernetesAuditLogDecoder(size, limit),
    counts: {
      event_count: 2,
      oversized_line_count: 1,
      malformed_line_count: 0,
      events: [
        {
          stages: [
            { source_range: { offset: 1, length: limit } },
            { source_range: { offset: 2 * limit + 4 } },
          ],
        },
      ],
    },
  },
])(
  "$name frames raw chunks at the line limit and flushes a final line once",
  ({ line, create, counts }) => {
    const chunks = [
      Buffer.from("\n"),
      Buffer.from(line.padEnd(limit - 1)),
      Buffer.from("\r\n"),
      Buffer.from(line.padEnd(limit)),
      Buffer.from("\r\n"),
      Buffer.from(line),
    ];
    const decoder = create(
      chunks.reduce((size, chunk) => size + chunk.length, 0),
    );
    if (!decoder.ok) throw new Error(decoder.error.message);
    for (const chunk of chunks) {
      expect(decoder.value.write(chunk).ok).toBe(true);
      chunk.fill(0);
    }
    const image = structuredClone(decoder.value.finish());
    expect(image).toMatchObject({
      ok: true,
      value: {
        metadata: {
          line_count: 4,
          trailing_bytes: Buffer.byteLength(line),
          ...counts,
        },
      },
    });
    expect(decoder.value.finish()).toEqual(image);
  },
);
