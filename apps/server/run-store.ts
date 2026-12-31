import type { Database } from "bun:sqlite";
import type { RunRef } from "./driver";

export type Row = Omit<RunRef, "thread" | "started"> & {
  thread: string | null;
  started: string | null;
};

const lease = 90000;

export function workItemRuns(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS work_item_runs(id INTEGER PRIMARY KEY,item INTEGER,driver TEXT,agent TEXT,branch TEXT,thread TEXT,worktree TEXT,started TEXT,ended TEXT)",
  );
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS one_open_run ON work_item_runs(item) WHERE ended IS NULL",
  );
  const get = (id: number) =>
    db.query<Row, [number]>("SELECT * FROM work_item_runs WHERE id=?").get(id)!;
  const open = (item: number) =>
    db
      .query<Row, [number]>("SELECT * FROM work_item_runs WHERE item=? AND ended IS NULL")
      .get(item);
  return {
    get,
    open,
    reserve({ item, driver, agent, branch }: Pick<Row, "item" | "driver" | "agent" | "branch">) {
      db.run(
        "INSERT INTO work_item_runs(item,driver,agent,branch) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        [item, driver, agent, branch],
      );
      return open(item)!;
    },
    launching(id: number, agent: string) {
      const now = Date.now();
      return (
        db.run(
          "UPDATE work_item_runs SET agent=?, started=? WHERE id=? AND thread IS NULL AND (started IS NULL OR started<?)",
          [agent, new Date(now).toISOString(), id, new Date(now - lease).toISOString()],
        ).changes > 0
      );
    },
    launched(id: number, thread: string) {
      return (
        db.run("UPDATE work_item_runs SET thread=? WHERE id=? AND thread IS NULL", [thread, id])
          .changes > 0
      );
    },
    known: (thread: string) =>
      db.query("SELECT 1 FROM work_item_runs WHERE thread=?").get(thread) !== null,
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
