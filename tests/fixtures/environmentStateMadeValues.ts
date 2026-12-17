import type { JsonObject } from "../../src/domain/analysisView/environmentStateRules.js";
import type { TimedCaptureRow } from "./analysisView.js";
import { bookClock } from "./environmentStateWrites.js";

interface TaskOptions {
  readonly clocked?: boolean;
  readonly sentId?: boolean;
  /** A third create, whose subscription names this task rather than its own. */
  readonly thirdSubscribes?: number;
  readonly thirdCreate?: boolean;
  /** The first create's `identifier`, when not `#` and its index. */
  readonly firstIdentifier?: string;
  readonly listsSubscriptions?: boolean;
  readonly staleThird?: boolean;
}

const seed = (id: number, index: number, clocked: boolean): JsonObject => ({
  id,
  title: `Seeded task ${String(id)}`,
  project_id: 5,
  index,
  identifier: `#${String(index)}`,
  subscription: null,
  ...(clocked ? { created: "2026-10-01T09:00:00Z" } : {}),
});

const taskRows = (options: TaskOptions = {}): TimedCaptureRow[] => {
  const clocked = options.clocked ?? true;
  const seeds = [seed(1, 1, clocked), seed(2, 2, clocked)];
  const made = (
    id: number,
    index: number,
    title: string,
    row: number,
    identifier = `#${String(index)}`,
  ): JsonObject => ({
    id,
    title,
    project_id: 5,
    index,
    identifier,
    subscription: null,
    ...(clocked ? { created: bookClock(row) } : {}),
  });
  const subscribed = (
    task: JsonObject,
    subscription: number,
    row: number,
    entity = task["id"]!,
  ): JsonObject => ({
    ...task,
    subscription: {
      id: subscription,
      entity: "task",
      entity_id: entity,
      created: bookClock(row),
    },
  });
  const first = made(
    20,
    15,
    "Replace the lens gasket",
    2,
    options.firstIdentifier,
  );
  const second = made(21, 16, "Log the fog-signal tests", 5);
  const sent = (task: JsonObject) => ({
    ...(options.sentId === true ? { id: task["id"]! } : {}),
    title: task["title"]!,
  });
  const firstRead = subscribed(first, 21, 2);
  const secondRead = subscribed(second, 22, 5);
  const listed = (task: JsonObject): JsonObject => {
    if (options.listsSubscriptions !== false) return task;
    const { subscription: _subscription, ...rest } = task;
    return rest;
  };
  return [
    ["GET", "/api/tasks", seeds.map(listed)],
    ["GET", "/api/tasks/1", seeds[0]!],
    ["POST", "/api/projects/5/tasks", first, 201, sent(first)],
    ["GET", "/api/tasks/20", firstRead],
    ["GET", "/api/tasks", [...seeds, firstRead].map(listed)],
    ["POST", "/api/projects/5/tasks", second, 201, sent(second)],
    ["GET", "/api/tasks/21", secondRead],
    ["GET", "/api/tasks", [...seeds, firstRead, secondRead].map(listed)],
    ...(options.thirdCreate !== true &&
    options.thirdSubscribes === undefined &&
    options.staleThird !== true
      ? []
      : thirdRows(
          made(22, 17, "Paint the gallery rail", 8),
          subscribed(
            made(22, 17, "Paint the gallery rail", 8),
            23,
            options.staleThird === true ? 4 : 8,
            options.thirdSubscribes,
          ),
          [...seeds, firstRead, secondRead].map(listed),
          listed,
          sent,
        )),
  ];
};

const thirdRows = (
  third: JsonObject,
  read: JsonObject,
  before: readonly JsonObject[],
  listed: (task: JsonObject) => JsonObject,
  sent: (task: JsonObject) => JsonObject,
): TimedCaptureRow[] => [
  ["POST", "/api/projects/5/tasks", third, 201, sent(third)],
  ["GET", "/api/tasks/22", read],
  ["GET", "/api/tasks", [...before, listed(read)]],
];

export const COUNTED_TASK_ROWS: readonly TimedCaptureRow[] = taskRows();

export const THREE_COUNTED_TASK_ROWS: readonly TimedCaptureRow[] = taskRows({
  thirdCreate: true,
});

/** As COUNTED_TASK_ROWS, through a bulk path whose body and answer wrap the one task in `tasks`. */
export const BULK_TASK_ROWS: readonly TimedCaptureRow[] = COUNTED_TASK_ROWS.map(
  (row) =>
    row[0] === "POST"
      ? [
          "POST",
          `${row[1]}/bulk`,
          { tasks: [row[2]!] },
          201,
          { tasks: [row[4]!] },
        ]
      : row,
);

export const ONE_TASK_ROWS: readonly TimedCaptureRow[] =
  COUNTED_TASK_ROWS.slice(0, 5);

export const UNCLOCKED_TASK_ROWS: readonly TimedCaptureRow[] = taskRows({
  clocked: false,
});

export const CHOSEN_ID_TASK_ROWS: readonly TimedCaptureRow[] = taskRows({
  sentId: true,
});

export const MISLINKED_TASK_ROWS: readonly TimedCaptureRow[] = taskRows({
  thirdSubscribes: 21,
  listsSubscriptions: false,
});

export const RESPELLED_TASK_ROWS: readonly TimedCaptureRow[] = taskRows({
  firstIdentifier: "TASK-15",
});

export const STALE_MADE_TASK_ROWS: readonly TimedCaptureRow[] = taskRows({
  staleThird: true,
});
