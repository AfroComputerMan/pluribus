import type { Database } from "bun:sqlite";
import type { RunRef } from "./driver";

export type Row = Omit<RunRef, "thread"> & { thread: string | null };

export function workItemRuns(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS work_item_runs(id INTEGER PRIMARY KEY,item INTEGER,driver TEXT,agent TEXT,branch TEXT,thread TEXT,worktree TEXT,started TEXT,ended TEXT)",
  );
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS one_open_run ON work_item_runs(item) WHERE ended IS NULL",
  );
  const get = (id: number) =>
    db.query<Row, [number]>("SELECT * FROM work_item_runs WHERE id=?").get(id)!;
  return {
    get,
    open: (item: number) =>
      db
        .query<Row, [number]>("SELECT * FROM work_item_runs WHERE item=? AND ended IS NULL")
        .get(item),
    add({ item, driver, agent, branch }: Pick<Row, "item" | "driver" | "agent" | "branch">) {
      const { lastInsertRowid } = db.run(
        "INSERT INTO work_item_runs(item,driver,agent,branch,started) VALUES(?,?,?,?,?)",
        [item, driver, agent, branch, new Date().toISOString()],
      );
      return get(Number(lastInsertRowid));
    },
    launched(id: number, thread: string) {
      db.run("UPDATE work_item_runs SET thread=? WHERE id=?", [thread, id]);
    },
    placed(id: number, worktree: string) {
      db.run("UPDATE work_item_runs SET worktree=? WHERE id=? AND worktree IS NULL", [
        worktree,
        id,
      ]);
    },
    end: (id: number) =>
      db.run("UPDATE work_item_runs SET ended=? WHERE id=? AND ended IS NULL", [
        new Date().toISOString(),
        id,
      ]).changes > 0,
  };
}
