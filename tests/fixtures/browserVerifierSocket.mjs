import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createConnection } from "node:net";

import { startBrowserVerifierSite } from "../../scripts/fixtures/browser-verifier-site.mjs";

const site = await startBrowserVerifierSite();
const port = Number(new URL(site.origin).port);
const accepted = Promise.withResolvers();
const sockets = channel("net.server.socket");
const onSocket = ({ socket }) => {
  if (socket.localPort === port) accepted.resolve(socket);
};
sockets.subscribe(onSocket);
const client = createConnection(port, "127.0.0.1");
try {
  const [peer] = await Promise.all([accepted.promise, once(client, "connect")]);
  assert.equal(peer.destroyed, false);
  assert.equal(peer.bytesRead, 0);
  const closed = once(client, "close");
  await site.close();
  assert.equal(peer.destroyed, true);
  await closed;
  assert.equal(client.bytesWritten, 0);
  assert.equal(client.bytesRead, 0);
  console.log("accepted headerless socket closed");
} finally {
  sockets.unsubscribe(onSocket);
  client.destroy();
}
