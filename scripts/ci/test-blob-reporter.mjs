import { ReportersMap } from "vitest/node";

function blobProjects(projects) {
  const servers = new Set();
  return projects.map((project) => {
    if (servers.has(project.vite))
      return Object.create(project, { vite: { value: { environments: {} } } });
    servers.add(project.vite);
    return project;
  });
}

function reportModules(modules) {
  const copies = new Map();
  const empty = { annotations: [], artifacts: [], benchmarks: [] };
  const fields = Object.keys(empty);
  function copy(task) {
    if (copies.has(task)) return copies.get(task);
    const row = { ...task };
    copies.set(task, row);
    if (task.file) row.file = copy(task.file);
    if (task.suite) row.suite = copy(task.suite);
    if (task.type === "suite") row.tasks = task.tasks.map(copy);
    else
      for (const field of fields) {
        if (Array.isArray(task[field]) && task[field].length === 0)
          row[field] = empty[field];
      }
    return row;
  }
  return modules.map((module) =>
    Object.create(module, { task: { value: copy(module.task) } }),
  );
}

export default class TestBlobReporter extends ReportersMap.blob {
  onInit(ctx) {
    super.onInit(
      Object.create(ctx, {
        projects: { get: () => blobProjects(ctx.projects) },
      }),
    );
  }
  onTestRunEnd(modules, errors) {
    return super.onTestRunEnd(reportModules(modules), errors);
  }
}
