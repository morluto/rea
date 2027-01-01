import { expect, it } from "vitest";
import {
  ArtifactStreamLifecycle,
  decodedArtifactMemberSource,
} from "./OwnedArtifactStream.js";

it("retires an idle decoded source on reader shutdown", () => {
  const owner = new ArtifactStreamLifecycle("test");
  const member = owner.member(undefined);
  member.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const source = decodedArtifactMemberSource(member, async function* () {
    yield Buffer.from("unread");
  });
  source.on("error", () => undefined);
  owner.close();
  expect(source.destroyed).toBe(true);
  source.destroy();
});
