import type { Database } from "bun:sqlite";
import { workItem, type WorkItem } from "../../packages/protocol";
import { transition, type Policy, type WorkItemEvent } from "./work-item";

const request = workItem.pick({ title: true, kind: true, issue: true });
type Result = { item: WorkItem } | { rejected: string } | { conflict: true };
type Row = Omit<WorkItem, "waitingOnYou"> & { waitingOnYou: number };

export function workItems(db: Database, changed: (item: WorkItem) => void = () => {}) {
  const report = (item: WorkItem) => queueMicrotask(() => changed(item));
  db.run(
    "CREATE TABLE IF NOT EXISTS work_items(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,issue TEXT UNIQUE COLLATE NOCASE,stage TEXT,waitingOnYou INTEGER DEFAULT 0,specApprovedBy TEXT,pr TEXT,version INTEGER DEFAULT 1,updated TEXT)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS work_item_events(id INTEGER PRIMARY KEY,item INTEGER,event TEXT,fromStage TEXT,toStage TEXT,actor TEXT,name TEXT,at TEXT)",
  );
  const read = (row: Row): WorkItem => ({ ...row, waitingOnYou: !!row.waitingOnYou });
  const get = (id: number) =>
    db.query<Row, [number]>("SELECT * FROM work_items WHERE id=?").all(id).map(read)[0];
  const save = db.transaction(
    (id: number, version: number, event: WorkItemEvent, policy: Policy): Result => {
      const old = get(id);
      if (old?.version !== version) return { conflict: true };
      const result = transition(old, event, policy);
      if ("rejected" in result) return result;
      const { stage, waitingOnYou, specApprovedBy, pr } = result.item;
      const at = new Date().toISOString();
      db.run(
        "UPDATE work_items SET stage=?,waitingOnYou=?,specApprovedBy=?,pr=?,version=version+1,updated=? WHERE id=?",
        [stage, Number(waitingOnYou), specApprovedBy, pr, at, id],
      );
      db.run(
        "INSERT INTO work_item_events(item,event,fromStage,toStage,actor,name,at) VALUES(?,?,?,?,?,?,?)",
        [id, event.type, old.stage, stage, event.by.kind, event.by.name, at],
      );
      return { item: get(id)! };
    },
  ).immediate;
  return {
    get,
    find: (issue: string) =>
      db.query<Row, [string]>("SELECT * FROM work_items WHERE issue=?").all(issue).map(read)[0],
    open: () =>
      db
        .query<Row, []>(
          "SELECT * FROM work_items WHERE stage NOT IN ('done','cancelled') ORDER BY id",
        )
        .all()
        .map(read),
    add(input: Pick<WorkItem, "title" | "kind" | "issue">) {
      const { title, kind, issue } = request.parse(input);
      const { lastInsertRowid } = db.run(
        "INSERT INTO work_items(title,kind,issue,stage,updated) VALUES(?,?,?,'inbox',?)",
        [title, kind, issue, new Date().toISOString()],
      );
      const item = get(Number(lastInsertRowid))!;
      report(item);
      return item;
    },
    apply({ id, version }: Pick<WorkItem, "id" | "version">, event: WorkItemEvent, policy: Policy) {
      const result = save(id, version, event, policy);
      if ("item" in result) report(result.item);
      return result;
    },
  };
}
