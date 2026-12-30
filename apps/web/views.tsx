import { date } from "./date";
import "./metrics.css";
import { useState } from "react";
import { CalendarDays, ListFilter } from "lucide-react";
import type { Frame, Run } from "../../packages/protocol";

const localDay = (s: string) => new Date(s).toDateString();
const fmt = (v?: number, unit = "", axis = false) =>
  v == null
    ? "Not tracked"
    : (unit === "$" ? "$" : "") +
      v.toLocaleString("en", {
        maximumFractionDigits: 2,
        minimumFractionDigits: unit === "$" && !axis ? 2 : 0,
      }) +
      (unit === "$" ? "" : unit);
type Stat = [string, (r: Run) => number | undefined, string?, ("mean" | "sum")?];
function value(rows: Run[], [, get, , method]: Stat) {
  const values = rows.map(get).filter((v): v is number => v != null);
  if (values.length)
    return values.reduce((s, v) => s + v, 0) / (method === "mean" ? values.length : 1);
}
function Trend({
  stat,
  dates,
  groups,
  coverage,
}: {
  stat: Stat;
  dates: Date[];
  groups: Run[][];
  coverage: number;
}) {
  const [active, set] = useState<number>();
  const values = groups.map((g, i) =>
    g.length ? value(g, stat) : +dates[i] >= coverage && stat[3] !== "mean" ? 0 : undefined,
  );
  const peak = Math.max(1, ...values.map((n) => n ?? 0));
  const step = Math.max(2, 10 ** Math.floor(Math.log10(peak)));
  const max = Math.ceil(peak / step) * step;
  const width = 600 / values.length;
  const point = (v: number, i: number) => [width * (i + 0.5), 135 - (130 * v) / max].join(",");
  const pieces: string[][] = [];
  values.forEach((v, i) => {
    if (v == null) return;
    if (values[i - 1] == null) pieces.push([]);
    pieces.at(-1)!.push(point(v, i));
  });
  return (
    <section className="plot">
      <b>{stat[0]}</b>
      <small>
        {active != null && dates[active]
          ? date(dates[active]) + " · " + fmt(values[active], stat[2])
          : fmt(value(groups.flat(), stat), stat[2])}
      </small>
      <div className="curve">
        <div className="ticks">
          {[max, max / 2, 0].map((v) => (
            <code key={v}>{fmt(v, stat[2], true)}</code>
          ))}
        </div>
        <div className="space">
          <svg
            viewBox="0 0 600 140"
            preserveAspectRatio="none"
            role="img"
            aria-label={stat[0]}
            onPointerLeave={() => set(undefined)}
          >
            {pieces.map((line, i) => (
              <g key={i}>
                <polygon
                  points={
                    line[0].split(",")[0] +
                    ",135 " +
                    line.join(" ") +
                    " " +
                    line.at(-1)!.split(",")[0] +
                    ",135"
                  }
                  fill="currentColor"
                  opacity=".17"
                />
                <polyline
                  points={line.join(" ")}
                  fill="none"
                  vectorEffect="non-scaling-stroke"
                  stroke="currentColor"
                  strokeWidth="1.7"
                />
              </g>
            ))}
            {values.map((v, i) => (
              <g key={i} onPointerMove={() => set(i)} onClick={() => set(i)}>
                {v != null &&
                  (i === active || (values[i - 1] == null && values[i + 1] == null)) && (
                    <path
                      d={`M${point(v, i)}h0`}
                      vectorEffect="non-scaling-stroke"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeWidth={6}
                    />
                  )}
                <rect
                  x={width * i}
                  y={0}
                  width={width}
                  height={136}
                  style={{
                    stroke: "none",
                    fill: v == null ? "var(--sub)" : "transparent",
                    opacity: 0.18,
                  }}
                />
              </g>
            ))}
          </svg>
          <div className="axis">
            {[0, Math.floor(dates.length / 2), dates.length - 1].map((i) => (
              <code key={i}>{date(dates[i])}</code>
            ))}
          </div>
        </div>
      </div>
      {values.includes(undefined) && <p>Shaded days have no recorded value.</p>}
    </section>
  );
}
export function Metrics({ data }: { data: Frame }) {
  const [days, range] = useState(30),
    [tab, select] = useState(0),
    [lane, setLane] = useState(""),
    [model, setModel] = useState("");
  const dates = Array.from({ length: days }, (_, i) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - days + 1 + i);
    return d;
  });
  const filtered = data.runs.filter(
    (r) => (!lane || r.lane === lane) && (!model || r.model === model),
  );
  const groups = dates.map((d) =>
    filtered.filter((r) => r.merged && localDay(r.merged) === d.toDateString()),
  );
  const rows = groups.flat();
  const issues = new Map(rows.map((r) => [r.issue ?? r.id, r]));
  const handovers = (r: Run) => (issues.get(r.issue ?? r.id) === r ? r.handovers : undefined);
  const free = (n?: number) => (n == null ? undefined : n ? 0 : 100);
  const price: Stat = [data.meta.costLabel || "List price", (r) => r.cost, "$"],
    per: Stat = ["Cost per priced PR", (r) => r.cost, "$", "mean"],
    hours: Stat = ["Hours to merge", (r) => r.hours, "h", "mean"],
    turns: Stat = ["Turns per PR", (r) => r.turns, "", "mean"],
    rounds: Stat = ["Review rounds per PR", (r) => r.rounds, "", "mean"],
    merged: Stat = ["Merged PRs", () => 1],
    handover: Stat = ["Handovers", handovers],
    auto: Stat = ["No handover", (r) => free(handovers(r)), "%", "mean"],
    priced: Stat = ["Priced PRs", (r) => Number(r.cost != null)],
    graded: Stat = ["Graded PRs", (r) => (r.scores ? 1 : undefined)],
    pass = (name: string): Stat => [
      name,
      (r) => {
        const s = r.scores?.find((v) => v.scorer === name);
        return !s || s.result === "unknown" ? undefined : Number(s.result === "pass") * 100;
      },
      "%",
      "mean",
    ];
  const tabs: [string, Stat[]][] = [
    ["Spend", [price, per, priced, merged]],
    ["Efficiency", [hours, turns, rounds, per]],
    ["Productivity", [merged, hours, turns, rounds]],
    ["Scorers", [graded, pass("tests-run"), pass("task-compliance")]],
    ["Autonomy", [auto, handover, rounds, merged]],
  ];
  const stats = tabs[tab][1];
  const coverage = Date.parse(data.meta.coverageStart || "");
  return (
    <div className="metrics">
      <div className="metricTop">
        <h1>Metrics</h1>
        <div className="tabs">
          {tabs.map(([t], i) => (
            <button key={t} className={i === tab ? "active" : ""} onClick={() => select(i)}>
              {t}
            </button>
          ))}
        </div>
      </div>
      <div className="filters">
        <ListFilter />
        {(["lane", "model"] as const).map((k) => (
          <label key={k}>
            <select
              aria-label={k}
              value={k === "lane" ? lane : model}
              onChange={(e) => (k === "lane" ? setLane : setModel)(e.target.value)}
            >
              <option value="">All {k}s</option>
              {[...new Set(data.runs.flatMap((r) => (r[k] ? [r[k]] : [])))].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        ))}
        <label>
          <CalendarDays />
          <select aria-label="Date range" value={days} onChange={(e) => range(+e.target.value)}>
            {[7, 30, 90].map((n) => (
              <option key={n} value={n}>
                Last {n} days
              </option>
            ))}
          </select>
        </label>
      </div>
      {(!Number.isFinite(coverage) || coverage > +dates[0]) && (
        <p>
          Partial history ·{" "}
          {data.meta.coverageStart ? "coverage begins " + date(coverage) : "coverage start unknown"}
        </p>
      )}
      <div className="figures">
        {stats.map((stat) => (
          <section key={stat[0]}>
            <b>{stat[0]}</b>
            <h2>{fmt(value(rows, stat), stat[2])}</h2>
            <small>
              {rows.filter((r) => stat[1](r) != null).length} of{" "}
              {stat === auto || stat === handover ? issues.size + " issues" : rows.length + " PRs"}{" "}
              tracked
            </small>
          </section>
        ))}
      </div>
      {tab === 3 && !rows.some((r) => r.scores) ? (
        <p>No scored merges for these filters. Open a run to grade it.</p>
      ) : (
        <div className="plots">
          {stats.slice(0, 3).map((stat) => (
            <Trend key={stat[0]} stat={stat} groups={groups} dates={dates} coverage={coverage} />
          ))}
          {(["lane", "model"] as const).map((k) => {
            const parts = [...new Set(rows.map((r) => r[k]))]
              .map((name) => ({
                name,
                v: value(
                  rows.filter((r) => r[k] === name),
                  stats[0],
                ),
              }))
              .sort((a, b) => (b.v ?? 0) - (a.v ?? 0));
            return (
              <section key={k}>
                <b>
                  {stats[0][0]} by {k}
                </b>
                {parts.map(({ name, v }) => (
                  <div key={name ?? ""} className="breakdown">
                    <span>{name || "Not tracked"}</span>
                    <code>{fmt(v, stats[0][2])}</code>
                    <i style={{ width: (100 * (v ?? 0)) / (parts[0].v || 1) + "%" }} />
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      )}
      <small>Merged PRs</small>
      {rows.reverse().map((r) => (
        <a className="row" key={r.id} href={r.historyOnly ? r.pr : "#run/" + r.id}>
          <code>{date(r.merged!)}</code>
          <b className="space">{r.title}</b>
          <code>{fmt(stats[0] === auto ? free(r.handovers) : stats[0][1](r), stats[0][2])}</code>
        </a>
      ))}
    </div>
  );
}
