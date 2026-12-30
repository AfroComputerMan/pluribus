import { dateTime } from "./date";
import { useState } from "react";
import {
  Search,
  CircleDashed,
  MessageCircleQuestion,
  CheckCircle2,
  GitPullRequest,
  Clock,
  PauseCircle,
  ScanEye,
  Bot,
  Workflow,
} from "lucide-react";
import type { Frame, Run } from "../../packages/protocol";

export function age(iso?: string) {
  if (!iso) return "Not tracked";
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return mins < 1
    ? "just now"
    : mins < 60
      ? mins + "m ago"
      : mins < 1440
        ? Math.floor(mins / 60) + "h ago"
        : Math.floor(mins / 1440) + "d ago";
}
export function List({ data }: { data: Frame }) {
  const [query, search] = useState(""),
    [stage, select] = useState("");
  const home = data.page === "home";
  const rows = data.runs.filter(
    (r) =>
      (!stage || stage === r.stage) &&
      [r.title, r.id, r.waiting].join(" ").toLowerCase().includes(query.toLowerCase()),
  );
  const visible = home
    ? rows
        .filter((r) => r.waiting)
        .sort((a, b) => (a.waitingSince || "").localeCompare(b.waitingSince || ""))
    : rows;
  const parked = rows.filter((r) => r.parked);
  function row(r: Run) {
    const i = data.meta.stages.indexOf(r.stage);
    const Icon = r.waiting
      ? MessageCircleQuestion
      : r.parked
        ? PauseCircle
        : r.merged
          ? CheckCircle2
          : [CircleDashed, Bot, Clock, ScanEye, Workflow, GitPullRequest][i] || GitPullRequest;
    const at = home && r.waiting ? r.waitingSince : r.updated || r.merged;
    return (
      <a key={r.id} href={"#run/" + r.id} className="runrow">
        <Icon
          color={
            r.waiting
              ? "var(--gold)"
              : r.merged
                ? "#43ad87"
                : r.parked
                  ? "var(--sub)"
                  : ["#858596", "#4e94da", "#d58438", "#a270de", "#da5892", "#358eac"][i]
          }
        />
        <div className="space">
          <b className={home ? "" : "truncate"}>{r.title}</b>
          {home && r.waiting && r.waiting !== r.stage && <p>{r.waiting}</p>}
        </div>
        <code>#{r.id.split("-")[0]}</code>
        {r.pr && <span className="badge">PR {r.pr.split("/").pop()}</span>}
        <span>{r.stage}</span>
        <time title={at && dateTime(at)}>{age(at)}</time>
      </a>
    );
  }
  return (
    <>
      <div className="heading">
        <h1>{home ? "Waiting on you" : "Runs"}</h1>
        <code>{visible.length}</code>
        <div className="space" />
        <label className="search">
          <Search />
          <input
            aria-label="Search runs"
            type="search"
            placeholder="Search"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
      </div>
      {!home && (
        <div className="chips">
          {["", ...data.meta.stages].map((s) => (
            <button key={s} className={stage === s ? "on" : ""} onClick={() => select(s)}>
              {s || "All"}
            </button>
          ))}
        </div>
      )}
      {visible.map(row)}
      {!visible.length && (
        <p>
          {query || stage ? "No matching runs." : home ? "Nothing waiting on you." : "No runs yet."}
        </p>
      )}
      {home && !!parked.length && (
        <details>
          <summary>Parked · No question ({parked.length})</summary>
          {parked.map(row)}
        </details>
      )}
    </>
  );
}
