import { Client } from "@modelcontextprotocol/client";

export class OwnedMcpClient extends Client {
  override close(): Promise<void> {
    const closing = super.close();
    void closing.catch(() => undefined);
    return closing;
  }
}
