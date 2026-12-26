import type {
  CallToolResult,
  Request,
  RequestMethod,
  RequestOptions,
  ResultTypeMap,
  StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { OwnedMcpClient } from "../process/OwnedMcpClient.js";

const isSchema = (
  value: RequestOptions | StandardSchemaV1 | undefined,
): value is StandardSchemaV1 =>
  typeof value === "object" && value !== null && "~standard" in value;

export class StructuredContentMcpClient extends OwnedMcpClient {
  readonly #toolResult: StandardSchemaV1<unknown, CallToolResult> = {
    "~standard": {
      version: 1,
      vendor: "rea-mcp-structured-content",
      validate: (input) => {
        const parsed = this._wireCodec().validateResult("tools/call", input);
        if (!parsed.ok)
          return {
            issues: [
              {
                message:
                  parsed.reason === "invalid"
                    ? parsed.message
                    : "not-in-era: tools/call",
              },
            ],
          };
        if (
          typeof input === "object" &&
          input !== null &&
          Object.hasOwn(input, "structuredContent")
        )
          return {
            value: {
              ...parsed.value,
              structuredContent: (input as { structuredContent: unknown })
                .structuredContent,
            },
          };
        return { value: parsed.value };
      },
    },
  };

  override request<Method extends RequestMethod>(
    request: { method: Method; params?: Record<string, unknown> },
    options?: RequestOptions,
  ): Promise<ResultTypeMap[Method]>;
  override request<Schema extends StandardSchemaV1>(
    request: Request,
    resultSchema: Schema,
    options?: RequestOptions,
  ): Promise<StandardSchemaV1.InferOutput<Schema>>;
  override request(
    request: Request,
    schemaOrOptions?: RequestOptions | StandardSchemaV1,
    options?: RequestOptions,
  ): Promise<unknown> {
    if (isSchema(schemaOrOptions))
      return super.request(request, schemaOrOptions, options);
    if (request.method === "tools/call")
      return super.request(request, this.#toolResult, schemaOrOptions);
    return super.request(
      request as { method: RequestMethod; params?: Record<string, unknown> },
      schemaOrOptions,
    );
  }
}
