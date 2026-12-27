import { describe, expect, it } from "vitest";

import {
  DONE_CLOCK_ROWS,
  FEWER_MEMBERS_ROWS,
  NUMBERED_THEN_BLANK_ROWS,
  NUMBERED_UNLESS_SENT_ROWS,
  OWNER_CLEARED_THEN_NAMED_ROWS,
  OWNER_NAMED_THEN_CLEARED_ROWS,
  PUT_CLEARS_ROWS,
} from "../../../tests/fixtures/environmentStateVariedCalls.js";
import { servedFrom } from "../../../tests/fixtures/environmentStateServing.js";

describe("served writes whose calls send different members", () => {
  it("keeps a sent order and continues the sequence after its bundle is removed", () => {
    const bundles = servedFrom(NUMBERED_UNLESS_SENT_ROWS);
    expect(
      bundles.answer("post_bundles", { body: { name: "Echo" } }).body,
    ).toMatchObject({ name: "Echo", order: 2 });
    expect(
      bundles.answer("post_bundles", { body: { name: "Foxtrot", order: 9 } })
        .body,
    ).toMatchObject({
      name: "Foxtrot",
      order: 9,
    });
    const explicit = bundles.store
      .ofType("/api/bundles")
      .find((entity) => entity.fields["order"] === 9);
    if (explicit === undefined) throw new Error("Expected order 9 to be held");
    bundles.store.remove(explicit);
    expect(
      bundles.store.entity(explicit.type, explicit.collection, explicit.id),
    ).toBeUndefined();
    expect(
      bundles.answer("post_bundles", { body: { name: "Golf" } }).body,
    ).toMatchObject({ name: "Golf", order: 10 });
  });

  const referenced = {
    clear: "1",
    set: "2",
    sent: { ownerId: 4 },
    owner: { id: 4, name: "Bo" },
  };
  it.each([
    [
      "scalar owner",
      PUT_CLEARS_ROWS,
      { clear: "2", set: "1", sent: { owner: 3 }, owner: 3 },
    ],
    ["named first", OWNER_NAMED_THEN_CLEARED_ROWS, referenced],
    ["cleared first", OWNER_CLEARED_THEN_NAMED_ROWS, referenced],
  ] as const)(
    "clears omitted owners and persists the supplied owner on PUT (%s)",
    (_case, rows, { clear, set, sent, owner }) => {
      const tags = servedFrom(rows);
      const put = (
        id: string,
        body: { name: string; ownerId?: number; owner?: number },
        expected: typeof owner | null,
      ) => {
        const stored = { name: body.name, owner: expected };
        const result = tags.answer("put_tags_by_id", { id, body });
        expect(result.body).toMatchObject(stored);
        expect(tags.answer("get_tags_by_id", { id }).body).toMatchObject(
          stored,
        );
      };
      put(clear, { name: "Receipts" }, null);
      put(set, { name: "Unassigned" }, null);
      put(set, { name: "Mail", ...sent }, owner);
    },
  );

  it("answers an update with its clock spelled as the recorded answer and stores it as reads spell it", () => {
    const tasks = servedFrom(DONE_CLOCK_ROWS);
    expect(
      tasks.answer("patch_tasks_by_id", { id: "1", body: { done: true } }).body,
    ).toMatchObject({ done_at: "2026-10-17T18:00:08.000000000Z" });
    expect(tasks.answer("get_tasks_by_id", { id: "1" }).body).toMatchObject({
      done_at: "2026-10-17T18:00:08Z",
    });
  });

  it("serves an update that sends only the member every recorded update sent", () => {
    const contacts = servedFrom(FEWER_MEMBERS_ROWS);
    expect(
      contacts.answer("put_contacts_by_id", {
        id: "1",
        body: { email: "ada.f@example.test" },
      }).body,
    ).toMatchObject({ name: "Ada Finch", email: "ada.f@example.test" });
    expect(
      contacts.refusal("put_contacts_by_id", {
        id: "2",
        body: { city: "Kumasi" },
      }),
    ).toMatchObject({
      message: expect.stringContaining("email"),
    });
  });

  it("numbers a created bundle that leaves its order out, though a recorded create sent it empty", () => {
    const bundles = servedFrom(NUMBERED_THEN_BLANK_ROWS);
    expect(
      bundles.answer("post_bundles", { body: { name: "Echo" } }).body,
    ).toMatchObject({ name: "Echo", order: "2" });
  });
});
