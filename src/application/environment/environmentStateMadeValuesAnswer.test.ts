import { describe, expect, it } from "vitest";
import type { TimedCaptureRow } from "../../../tests/fixtures/analysisView.js";
import { bookClock } from "../../../tests/fixtures/environmentStateWrites.js";
import type { JsonObject } from "../../domain/analysisView/environmentStateRules.js";
import type { JsonValue } from "../../domain/jsonValue.js";

import {
  BULK_TASK_ROWS,
  CHOSEN_ID_TASK_ROWS,
  COUNTED_TASK_ROWS,
  THREE_COUNTED_TASK_ROWS,
} from "../../../tests/fixtures/environmentStateMadeValues.js";
import {
  objectBody,
  servedFrom,
  type Served,
} from "../../../tests/fixtures/environmentStateServing.js";

const createTask = (tasks: Served, title: string) =>
  objectBody(
    tasks.answer("post_projects_tasks_by_id", { id: "5", body: { title } })
      .body,
  );
const readTask = (tasks: Served, receipt: JsonObject) =>
  objectBody(
    tasks.answer("get_tasks_by_id", { id: String(receipt["id"]) }).body,
  );

const countedTasks = (edit: (task: JsonObject) => JsonObject) =>
  servedFrom(
    THREE_COUNTED_TASK_ROWS.map(([method, path, response, ...rest]) => [
      method,
      path,
      Array.isArray(response)
        ? response.map((task) => edit(objectBody(task)))
        : edit(objectBody(response)),
      ...rest,
    ]),
  );

describe("served creates that count and make values", () => {
  it("numbers created tasks on from the recorded counter and makes each one's subscription", () => {
    const tasks = servedFrom(COUNTED_TASK_ROWS);
    expect(tasks.state.writes.get("post_projects_tasks_by_id")).toMatchObject({
      served: true,
      checked_record_ordinals: [4, 7],
    });
    const first = createTask(tasks, "Restock the fog-horn spares");
    const second = createTask(tasks, "Paint the gallery rail");
    expect(first).toMatchObject({ index: 15, identifier: "#15" });
    expect(second).toMatchObject({ index: 16, identifier: "#16" });
    expect(second["id"]).not.toEqual(first["id"]);
    expect(readTask(tasks, first)["subscription"]).toMatchObject({
      id: 21,
      entity: "task",
      entity_id: first["id"],
      created: bookClock(9),
    });
    expect(readTask(tasks, second)["subscription"]).toMatchObject({
      id: 22,
      entity: "task",
      entity_id: second["id"],
      created: bookClock(10),
    });
  });

  it("links a made object to the id the caller chose", () => {
    const tasks = servedFrom(CHOSEN_ID_TASK_ROWS);
    tasks.answer("post_projects_tasks_by_id", {
      id: "5",
      body: { id: 99, title: "Restock the fog-horn spares" },
    });
    const read = objectBody(tasks.answer("get_tasks_by_id", { id: "99" }).body);
    expect(read["subscription"]).toMatchObject({ entity_id: 99 });
  });

  it("answers bulk creates in their envelope and honors the requested project", () => {
    const tasks = servedFrom(BULK_TASK_ROWS);
    expect(
      tasks.state.writes.get("post_projects_tasks_bulk_by_id"),
    ).toMatchObject({
      served: true,
      body: { envelope: "tasks" },
    });
    const body = objectBody(
      tasks.answer("post_projects_tasks_bulk_by_id", {
        id: "5",
        body: { tasks: [{ title: "Restock the fog-horn spares" }] },
      }).body,
    );
    expect(body["tasks"]).toMatchObject([
      { title: "Restock the fog-horn spares", index: 15, identifier: "#15" },
    ]);
    const other = objectBody(
      tasks.answer("post_projects_tasks_bulk_by_id", {
        id: "7",
        body: { tasks: [{ title: "Paint the gallery rail" }] },
      }).body,
    );
    expect(other["tasks"]).toMatchObject([{ project_id: 7 }]);
  });
});

it.each([
  ["999", "1000"],
  ["099", "100"],
])("keeps another book's padding after %s becomes %s", (before, after) => {
  const first = { id: 1, title: "Sun", version: before };
  const second = { id: 2, title: "Moon", version: "009" };
  const sky = { ...first, title: "Sky", version: after };
  const cloud = { ...second, title: "Cloud", version: "010" };
  const books = servedFrom([
    ["GET", "/api/books", [first, second]],
    ["GET", "/api/books/1", first],
    ["GET", "/api/books/2", second],
    ["PATCH", "/api/books/1", sky, 200, { title: sky.title }],
    ["GET", "/api/books/1", sky],
    ["GET", "/api/books", [sky, second]],
    ["PATCH", "/api/books/2", cloud, 200, { title: cloud.title }],
    ["GET", "/api/books/2", cloud],
    ["GET", "/api/books", [sky, cloud]],
  ]);
  const update = books.answer("patch_books_by_id", {
    id: "2",
    body: { title: "Star" },
  });
  expect(update.body).toEqual({ ...cloud, title: "Star" });
  expect(books.answer("get_books_by_id", { id: "2" }).body).toEqual(
    update.body,
  );
});

it("withholds an update that removes padding from a counter", () => {
  const first = { id: 1, title: "Sun", version: "009" };
  const second = { id: 2, title: "Moon", version: "001" };
  const changed = { ...first, title: "Sky", version: "10" };
  const books = servedFrom([
    ["GET", "/api/books", [first, second]],
    ["GET", "/api/books/1", first],
    ["GET", "/api/books/2", second],
    ["PATCH", "/api/books/1", changed, 200, { title: changed.title }],
    ["GET", "/api/books/1", changed],
    ["GET", "/api/books", [changed, second]],
  ]);
  expect(books.state.writes.get("patch_books_by_id")).toMatchObject({
    served: false,
    reason: "unexplained-change",
  });
});

it("reads a created book by its zero-padded sequence id", () => {
  const a = { id: "001", title: "Sun" };
  const b = { id: "002", title: "Moon" };
  const c = { id: "003", title: "Cloud" };
  const d = { id: "004", title: "Sea" };
  const books = servedFrom([
    ["GET", "/api/books", [a, b]],
    ["GET", "/api/books/001", a],
    ["GET", "/api/books/002", b],
    ["POST", "/api/books", c, 201, { title: c.title }],
    ["GET", "/api/books/003", c],
    ["GET", "/api/books", [a, b, c]],
    ["POST", "/api/books", d, 201, { title: d.title }],
    ["GET", "/api/books/004", d],
    ["GET", "/api/books", [a, b, c, d]],
  ]);
  const made = books.answer("post_books", { body: { title: "Sky" } });
  expect(made.body).toEqual({ id: "003", title: "Sky" });
  expect(books.answer("get_books_by_id", { id: "003" }).body).toEqual(
    made.body,
  );
});

it.each(["index", "subscription"])(
  "preserves zero padding in the %s counter",
  (field) => {
    const tasks = countedTasks((task) => {
      if (field === "index") {
        const index = String(task["index"]).padStart(3, "0");
        return { ...task, index, identifier: `#${index}` };
      }
      if (task["subscription"] === null) return task;
      const subscription = objectBody(task["subscription"]);
      const id = String(subscription["id"]).padStart(4, "0");
      return { ...task, subscription: { ...subscription, id } };
    });
    const receipt = createTask(tasks, "Replace the wick");
    if (field === "index") {
      expect(receipt).toMatchObject({ index: "015", identifier: "#015" });
    } else {
      expect(readTask(tasks, receipt)).toMatchObject({
        subscription: { id: "0021" },
      });
    }
  },
);

it("keeps counters for slash-bearing made object paths independent", () => {
  const tasks = countedTasks((task) => {
    if (task["subscription"] === null)
      return { ...task, "subscription/entry": null };
    const subscription = objectBody(task["subscription"]);
    const { id, ...fields } = subscription;
    if (typeof id !== "number") throw new Error("Expected a subscription id");
    return {
      ...task,
      subscription: { ...fields, "entry/id": id },
      "subscription/entry": { ...fields, id: id + 100 },
    };
  });
  const create = (title: string) => readTask(tasks, createTask(tasks, title));
  expect(create("Check the lantern")).toMatchObject({
    subscription: { "entry/id": 21 },
    "subscription/entry": { id: 121 },
  });
  expect(create("Replace the wick")).toMatchObject({
    subscription: { "entry/id": 22 },
    "subscription/entry": { id: 122 },
  });
});

it("keeps a collection sequence independent of a field containing its path", () => {
  const other = "index /api/tasks";
  const withOtherField = (value: JsonValue | undefined): JsonValue => {
    if (Array.isArray(value)) return value.map(withOtherField);
    const task = objectBody(value);
    return { ...task, [other]: Number(task["id"]) + 100 };
  };
  const tasks = servedFrom(
    COUNTED_TASK_ROWS.map<TimedCaptureRow>(
      ([method, path, response, ...rest]) => {
        const observed = withOtherField(response);
        if (method !== "POST") return [method, path, observed, ...rest];
        const [status, request, ...timing] = rest;
        if (status === undefined)
          throw new Error("Expected a recorded POST status");
        const task = objectBody(observed);
        return [
          method,
          path,
          task,
          status,
          {
            ...objectBody(request),
            [other]: task[other]!,
            ...(task["index"] === 15 ? { index: 15 } : {}),
          },
          ...timing,
        ];
      },
    ),
  );
  expect(tasks.state.writes.get("post_projects_tasks_by_id")).toMatchObject({
    served: true,
    rules: expect.arrayContaining([
      expect.objectContaining({
        field: "index",
        rule: "sequence",
        scope: "collection",
        sent: true,
      }),
    ]),
  });
  const result = objectBody(
    tasks.answer("post_projects_tasks_by_id", {
      id: "5",
      body: { title: "Test the signal lamp", index: 7, [other]: 999 },
    }).body,
  );
  expect(result).toMatchObject({ index: 7, [other]: 999 });
});
