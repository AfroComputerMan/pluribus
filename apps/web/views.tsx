import { useState, useRef } from "react";
import { Minus, Plus, Maximize, CalendarDays } from "lucide-react";
import type { Frame, Run } from "../../packages/protocol";

export function Metrics({ data }: { data: Frame }) {
  const [days, range] = useState(30);
  const [tab, select] = useState(0);
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(Date.now() - (days - i - 1) * 86400000).toISOString().slice(0, 10),
  );
  const rows = data.runs.filter((r) => dates.includes(r.merged!.slice(0, 10)));
  const metrics = [
    ["Spend", "Reported cost", (r: Run) => r.cost],
    ["Efficiency", "Mean hours to merge", (r: Run) => r.hours],
    ["Productivity", "Merged pull requests", () => 1],
    ["Scorers", "Graded runs", () => undefined],
    [
      "Autonomy",
      "Merges without handovers",
      (r: Run) => (r.handovers == null ? undefined : Number(!r.handovers)),
    ],
  ] as const;
  const [, label, measure] = metrics[tab];
  function summarize(list: Run[]) {
    const values = list.map(measure).filter((n): n is number => n != null);
    const sum = values.reduce((a, b) => a + b, 0);
    return values.length
      ? tab === 1
        ? sum / values.length
        : tab === 4
          ? (sum * 100) / values.length
          : sum
      : undefined;
  }
  const fmt = (n?: number) =>
    n == null
      ? "Not tracked"
      : (tab === 0 ? "$" : "") +
        n.toLocaleString("en", {
          maximumFractionDigits: 2,
          minimumFractionDigits: tab === 0 ? 2 : 0,
        }) +
        (tab === 4 ? "%" : "");
  const values = dates.map((d) => summarize(rows.filter((r) => r.merged!.startsWith(d))));
  const max = Math.max(0, ...values.map((v) => v ?? 0));
  return (
    <>
      <div className="heading">
        <h1>Metrics</h1>
        <div className="space" />
        <label>
          <CalendarDays />
          <select aria-label="Date range" value={days} onChange={(e) => range(+e.target.value)}>
            {[7, 30, 90].map((n) => (
              <option value={n} key={n}>
                Last {n} days
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="tabs">
        {metrics.map(([name], i) => (
          <button className={i === tab ? "active" : ""} onClick={() => select(i)} key={name}>
            {name}
          </button>
        ))}
      </div>
      <section className="chart">
        <small>{label}</small>
        <h2>{fmt(summarize(rows))}</h2>
        {rows.some((r) => measure(r) != null) && (
          <>
            <code>{fmt(max)} peak</code>
            <div className="bars">
              {values.map((v, i) => (
                <div
                  key={dates[i]}
                  title={dates[i] + " · " + fmt(v)}
                  aria-label={dates[i] + " · " + fmt(v)}
                  style={{ height: v == null ? 0 : Math.max(1, (100 * v) / (max || 1)) + "%" }}
                />
              ))}
            </div>
            <div className="axis">
              <code>{dates[0]}</code>
              <code>{dates.at(-1)}</code>
            </div>
          </>
        )}
        <p>
          {rows.filter((r) => measure(r) != null).length} of {rows.length} recent merges with data ·
          UTC
        </p>
      </section>
      <small>Recent merges</small>
      {rows.map((r) => (
        <a className="row" key={r.id} href={"#run/" + r.id}>
          <code>{r.merged?.slice(5, 10)}</code>
          <b className="space">{r.title}</b>
          <code>{fmt(summarize([r]))}</code>
        </a>
      ))}
    </>
  );
}
export function Blueprint({ data }: { data: Frame }) {
  const { stages, edges } = data.meta;
  const [zoom, set] = useState(1);
  const [pos, move] = useState({ x: 0, y: 0 });
  const drag = useRef({ x: 0, y: 0 });
  const scale = (d: number) => set((z) => Math.max(0.45, Math.min(2, z + d)));
  const points = new Map(stages.map((s, i) => [s, { y: 56 + 88 * i }]));
  return (
    <>
      <div className="heading">
        <h1>Blueprint</h1>
        <div className="space" />
        <button title="Zoom out" onClick={() => scale(-0.1)}>
          <Minus />
        </button>
        <code>{Math.round(zoom * 100)}%</code>
        <button title="Zoom in" onClick={() => scale(0.1)}>
          <Plus />
        </button>
        <button
          title="Reset view"
          onClick={() => {
            set(1);
            move({ x: 0, y: 0 });
          }}
        >
          <Maximize />
        </button>
      </div>
      <div
        className="canvas"
        onWheel={(e) => scale(e.deltaY > 0 ? -0.1 : 0.1)}
        onPointerDown={(e) => {
          drag.current = { x: e.clientX - pos.x, y: e.clientY - pos.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            move({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y });
        }}
      >
        <svg
          width="320"
          style={{
            height: stages.length * 88 + 60,
            transform: "translate(" + pos.x + "px," + pos.y + "px) scale(" + zoom + ")",
          }}
        >
          <defs>
            <marker
              id="arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto"
            >
              <path d="M0 0L10 5L0 10Z" fill="currentColor" />
            </marker>
          </defs>
          {edges.map(([a, b]) => {
            const from = points.get(a)!,
              to = points.get(b)!;
            const adjacent = to.y - from.y === 88;
            const side = to.y > from.y ? 1 : -1;
            const x = 160 + side * 91;
            const bend = x + side * (26 + Math.abs(to.y - from.y) / 10);
            return (
              <path
                key={a + b}
                d={
                  adjacent
                    ? `M160 ${from.y + 24}v40`
                    : `M${x} ${from.y} C${bend} ${from.y} ${bend} ${to.y} ${x} ${to.y}`
                }
                stroke="currentColor"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow)"
              />
            );
          })}
          {[...points].map(([s, { y }]) => (
            <g key={s} transform={"translate(69 " + (y - 24) + ")"}>
              <rect width="182" height="48" rx="8" />
              <text x="14" y="29">
                {s}
              </text>
              <text className="count" textAnchor="end" x="166" y="29">
                {data.runs.filter((r) => r.stage === s).length}
              </text>
            </g>
          ))}
        </svg>
      </div>
      <small>Transitions · {edges.length}</small>
      <div className="edges">
        {edges.map(([a, b]) => (
          <code key={a + b}>
            {a} → {b}
          </code>
        ))}
      </div>
    </>
  );
}
