import { describe, expect, it } from "vitest";

import {
  LATER_BULK_ROWS,
  LATER_FIELD_ROWS,
  OMITTED_FLAG_ROWS,
  SOFT_DELETED_ANSWER_ROWS,
  SOFT_DELETED_QUERY_ROWS,
  SOFT_DELETED_ROWS,
  STALE_DELETE_ANSWER_ROWS,
  STALE_BULK_DELETE_ROWS,
} from "../../../tests/fixtures/environmentStateLaterReads.js";
import { servedFrom } from "../../../tests/fixtures/environmentStateServing.js";

const ada = { id: 1, name: "Ada Finch", deleted: false };
const deletedAda = { ...ada, deleted: true };
const getAda = (contacts: ReturnType<typeof servedFrom>) =>
  contacts.answer("get_contacts_by_id", { id: "1" }).body;

describe("served writes modelled on later reads", () => {
  it("keeps an initially deleted item readable without treating it as live", () => {
    const deleted = { id: 4, name: "Gone", deleted: true };
    const rows = [
      ...SOFT_DELETED_ROWS.slice(0, 4),
      ["GET", "/api/contacts/4", deleted] as const,
      ...SOFT_DELETED_ROWS.slice(4),
    ];
    const contacts = servedFrom(rows);
    expect(contacts.answer("get_contacts_by_id", { id: "4" }).body).toEqual(
      deleted,
    );
    expect(
      contacts.store.entity("/api/contacts", "/api/contacts", "4"),
    ).toBeUndefined();
    expect(contacts.answer("get_contacts").body).toMatchObject({
      total: 3,
      list: [ada, { id: 2 }, { id: 3 }],
    });
    expect(contacts.call("delete_contacts_by_id", { id: "4" }).ok).toBe(false);
    const snapshot = contacts.store.snapshot();
    expect(contacts.store.replace(snapshot).ok).toBe(true);
    expect(contacts.answer("get_contacts_by_id", { id: "4" }).body).toEqual(
      deleted,
    );
    const held = snapshot.rea_state.entities.find(
      (entity) => entity.id === "4",
    )!;
    expect(
      contacts.store.insert(
        { ...held, fields: { ...held.fields, deleted: false } },
        0,
      ).ok,
    ).toBe(true);
    expect(
      contacts.store
        .snapshot()
        .rea_state.entities.filter((entity) => entity.id === "4"),
    ).toHaveLength(1);
    expect(contacts.store.byteLength()).toBe(
      Buffer.byteLength(JSON.stringify(contacts.store.snapshot())),
    );
    contacts.store.reset();
    expect(
      contacts.store.entity("/api/contacts", "/api/contacts", "4"),
    ).toBeUndefined();
    expect(contacts.answer("get_contacts_by_id", { id: "4" }).body).toEqual(
      deleted,
    );
    const noWrites = servedFrom(rows.slice(0, 5));
    expect(noWrites.answer("get_contacts_by_id", { id: "4" }).body).toEqual(
      deleted,
    );
  });
  it("removes a soft-deleted contact from lists and still answers its item read", () => {
    const contacts = servedFrom(SOFT_DELETED_ROWS);
    contacts.answer("delete_contacts_by_id", { id: "1" });
    expect(contacts.answer("get_contacts").body).toMatchObject({
      total: 2,
      list: [
        { id: 2, name: "Mina Okafor" },
        { id: 3, name: "Rui Castellanos" },
      ],
    });
    expect(getAda(contacts)).toEqual(deletedAda);
    contacts.store.reset();
    expect(getAda(contacts)).toEqual(ada);
    contacts.store.removeAll(contacts.store.startedWith("/api/contacts"));
    expect(contacts.refusal("get_contacts_by_id", { id: "1" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("holds no /api/contacts entity 1"),
    });
  });

  it.each([
    ["query-only tombstones", SOFT_DELETED_QUERY_ROWS, true],
    ["live records without a flag", OMITTED_FLAG_ROWS, true],
    ["a deleted response", SOFT_DELETED_ANSWER_ROWS, deletedAda],
    ["a stale response", STALE_DELETE_ANSWER_ROWS, ada],
  ] as const)("reads a soft deletion with %s", (_label, rows, expected) => {
    const contacts = servedFrom(rows);
    const reply = contacts.answer("delete_contacts_by_id", { id: "1" });
    expect(reply.body).toEqual(expected);
    expect(getAda(contacts)).toEqual(deletedAda);
  });

  it("answers an update of an initial entity without the field only created entities show", () => {
    const tasks = servedFrom(LATER_FIELD_ROWS);
    const body = tasks.answer("patch_tasks_by_id", {
      id: "1",
      body: { done: true },
    }).body;
    expect(body).toEqual({ id: 1, title: "Trim the wicks", done: true });
  });

  it("answers a bulk update of an initial entity without the field only created entities show", () => {
    const tasks = servedFrom(LATER_BULK_ROWS);
    const body = tasks.answer("patch_tasks", {
      body: [{ id: 1, done: true }],
    }).body;
    expect(body).toEqual([{ id: 1, title: "Trim the wicks", done: true }]);
  });
});

it.each([
  ["item", SOFT_DELETED_ROWS, "delete_contacts_by_id", { id: "1" }],
  ["bulk", STALE_BULK_DELETE_ROWS, "delete_contacts", { body: [{ id: 1 }] }],
] as const)(
  "invalidates the deletion flag override after a served %s delete",
  (kind, rows, tool, args) => {
    const contacts = servedFrom(rows);
    const { rea_state } = contacts.store.snapshot();
    const display = {
      tool: "get_contacts_by_id",
      fields: { deleted: false, name: "Item display" },
    };
    const entities = rea_state.entities.map((entity) =>
      entity.id === "1" ? { ...entity, view_fields: [display] } : entity,
    );
    const replaced = contacts.store.replace({
      rea_state: { ...rea_state, entities },
    });
    if (!replaced.ok) throw replaced.error;
    expect(getAda(contacts)).toMatchObject(display.fields);
    const reply = contacts.answer(tool, args);
    expect(reply.body).toEqual(kind === "bulk" ? [ada] : true);
    expect(getAda(contacts)).toMatchObject({
      id: 1,
      name: "Item display",
      deleted: true,
    });
  },
);
