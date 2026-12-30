import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Box,
  BoxSelect,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CodeXml,
  Cpu,
  Map,
  Maximize2,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  Navigation,
  PanelRight,
  Plus,
  X,
} from "lucide-react";
import type { Frame, Run } from "../../packages/protocol";
import "./blueprint.css";

const colors = ["var(--sub)", "#429cf5", "#f58a28", "#e84b9b", "#a766ed", "#21aa96"];
const date = (s: string) =>
  new Date(s).toLocaleDateString(undefined, { day: "numeric", month: "short" });

export function Blueprint({ data: { meta, runs } }: { data: Frame }) {
  const { stages, edges, coverageStart, mergedStage } = meta;
  const workers = meta.definition?.workers ?? [];
  const foreman = workers.find((w) => w.detail.startsWith("foreman"));
  const rows = runs.filter(
    (r) =>
      !r.historyOnly &&
      !(r.merged && coverageStart && Date.parse(r.merged) < Date.parse(coverageStart)),
  );
  const waiting = rows.filter((r) => r.waiting);
  const [show, setShow] = useState(() => !globalThis.matchMedia?.("(max-width: 760px)").matches);
  const [tab, setTab] = useState<"overview" | "runs">("overview");
  const [filter, setFilter] = useState<string>();
  const [review, expand] = useState(false);
  const [dismissed, dismiss] = useState(0);
  const [zoom, scale] = useState(1);
  const [pos, move] = useState({ x: 0, y: 0 });
  const drag = useRef({ x: 0, y: 0 });
  const canvas = useRef<HTMLDivElement>(null);
  const [size, resize] = useState({ width: 500, height: 650 });
  useEffect(() => {
    if (!canvas.current) return;
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect));
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [stages.length]);
  const focus = (stage?: string) => {
    setShow(true);
    setTab("runs");
    setFilter(stage);
  };
  const adjust = (factor: number) => scale((z) => Math.max(0.5, Math.min(3, z * factor)));
  const reset = () => {
    scale(1);
    move({ x: 0, y: 0 });
  };
  if (stages.length < 3) return <p>No delivery stages defined.</p>;
  const end = stages.length - 1;
  let y = 0;
  const nodes = stages.map((name, i) => {
    const items = rows.filter((r) => r.stage === name);
    const height =
      34 +
      (items.length > 126 ? Math.ceil(items.length / 36) * 6 : Math.ceil(items.length / 18) * 13);
    const node = {
      name,
      items,
      x: i === 0 || i === end ? 26 : 182,
      y,
      height,
      Icon: i === 0 ? MessageSquarePlus : i === end ? CircleCheck : BoxSelect,
      color: i === end ? "var(--sub)" : colors[i % colors.length],
    };
    y += height + (i === 0 ? 86 : i === end - 1 ? 92 : 26);
    return node;
  });
  const total = nodes[end].y + nodes[end].height;
  const fit = Math.min(1.22, size.width / 480, size.height / total);
  const selected = nodes.find((n) => n.name === filter);
  const links = (items: Run[]) =>
    items.map((r) => (
      <a key={r.id} href={"#run/" + r.id}>
        <span
          className="bp-pixel"
          style={{
            background: r.waiting ? "#f4bc15" : nodes.find((n) => n.name === r.stage)?.color,
          }}
        />
        <span className="truncate">{r.title}</span>
        <ArrowUpRight />
      </a>
    ));
  const period = coverageStart ? "Since " + date(coverageStart) : "Loaded runs";
  return (
    <div className="bp" aria-label="Blueprint">
      <div
        className="bp-map"
        ref={canvas}
        onWheel={(e) => adjust(e.deltaY > 0 ? 0.9 : 1.1)}
        onPointerDown={(e) => {
          if ((e.target as Element).closest("button,a")) return;
          drag.current = { x: e.clientX - pos.x, y: e.clientY - pos.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            move({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y });
        }}
      >
        <div
          className="bp-flow"
          style={{
            width: 480,
            height: total,
            transform: `translate(${pos.x}px,${pos.y}px) scale(${zoom * fit})`,
          }}
        >
          <div
            className="bp-container"
            style={{ top: nodes[1].y - 33, bottom: nodes[end].height + 65 }}
          >
            <b>
              <Box /> Delivery <span>{end - 1} nested stages</span>
            </b>
            {foreman && <span>Orchestrated by {foreman.name}</span>}
          </div>
          <svg className="bp-links" aria-hidden="true">
            <defs>
              <marker
                id="bp-head"
                viewBox="0 0 10 10"
                orient="auto"
                markerWidth="6"
                markerHeight="6"
                refX="10"
                refY="5"
              >
                <path d="M0 0L10 5L0 10Z" fill="currentColor" />
              </marker>
            </defs>
            {edges.map(([a, b]) => {
              const i = stages.indexOf(a),
                j = stages.indexOf(b);
              const s = nodes[i],
                t = nodes[j];
              if (!s || !t) return null;
              const x = s.x + 120,
                base = s.y + s.height;
              const from = s.y + 16,
                to = t.y + 4 + 6 * (i - j);
              const side = 179 - (i - j) * 9;
              let d;
              if (i === 0) d = `M${x} ${base} c0 26 156 16 156 53`;
              else if (j === end)
                d = `M422 ${from} H450 V${t.y - 76} Q450 ${t.y - 62} 436 ${t.y - 62} H160 Q146 ${t.y - 62} 146 ${t.y - 48}`;
              else if (j === 0)
                d = `M182 ${from} H116 V${nodes[0].height + 16} H68 V${nodes[0].height}`;
              else if (j === i + 1) d = `M${x} ${base} V${t.y}`;
              else if (j > i) d = `M422 ${from} H438 V${t.y + 16} H422`;
              else d = `M182 ${from} H${side} V${to} H182`;
              return (
                <path
                  key={a + b}
                  d={d}
                  markerEnd="url(#bp-head)"
                  stroke="currentColor"
                  fill="none"
                />
              );
            })}
            <path
              d={`M146 ${nodes[end].y - 16}v16`}
              stroke="currentColor"
              markerEnd="url(#bp-head)"
            />
          </svg>
          <a className="bp-recap" href="#metrics" style={{ top: nodes[end].y - 48 }}>
            <Box />
            Recap <span>{period}</span>
          </a>
          {nodes.map(({ x, y, height, items, name, Icon, color }) => (
            <div
              key={name}
              className="bp-node"
              style={{ left: x, top: y, height }}
              data-selected={show && tab === "runs" && filter === name}
            >
              <button title={name} onClick={() => focus(name)}>
                <Icon style={{ color }} />
                {name}
                <span>
                  {items.length} {items.length === 1 ? "run" : "runs"}
                  {name === mergedStage && coverageStart && " · " + period}
                </span>
              </button>
              <div className="bp-dots" data-dense={items.length > 126}>
                {items.map((r) => (
                  <a
                    key={r.id}
                    href={"#run/" + r.id}
                    title={r.title}
                    aria-label={r.title}
                    style={{ background: r.waiting ? "#f4bc15" : r.parked ? "var(--sub)" : color }}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
      <button
        className="bp-map-toggle"
        title="Toggle overview"
        onClick={() => {
          setShow(!show || tab === "runs");
          setTab("overview");
        }}
      >
        <Map />
      </button>
      <div className="bp-mode">
        <button title="Fit blueprint" onClick={reset}>
          <MousePointer2 />
        </button>
        <a href="#definition" title="Factory definition">
          <CodeXml />
        </a>
      </div>
      {!show && (
        <button className="bp-open" title="Show panel" onClick={() => setShow(true)}>
          <PanelRight />
        </button>
      )}
      {show && (
        <section className="bp-panel">
          <div className="bp-top">
            <button aria-pressed={tab === "overview"} onClick={() => setTab("overview")}>
              Overview
            </button>
            <button aria-pressed={tab === "runs"} onClick={() => focus()}>
              Runs
            </button>
            <button title="Hide panel" onClick={() => setShow(false)}>
              <PanelRight />
            </button>
          </div>
          {tab === "overview" ? (
            <>
              <details open>
                <summary>
                  Stages<span>{nodes.length}</span>
                  <ChevronDown />
                </summary>
                {nodes.map(({ name, Icon, color, items }, i) => (
                  <div key={name}>
                    {i === 1 && (
                      <b>
                        <Box />
                        Delivery
                      </b>
                    )}
                    {i === end && (
                      <a href="#metrics">
                        <Box />
                        Recap
                        <ArrowUpRight />
                      </a>
                    )}
                    <button
                      className={i > 0 && i < end ? "bp-inner" : ""}
                      onClick={() => focus(name)}
                    >
                      <Icon style={{ color }} />
                      {name}
                      <span>
                        {items.length}
                        {name === mergedStage && coverageStart && " · " + period}
                      </span>
                    </button>
                  </div>
                ))}
              </details>
              <details open>
                <summary>
                  Transitions<span>{edges.length}</span>
                  <ChevronDown />
                </summary>
                {edges.map(([a, b]) => (
                  <button key={a + b} onClick={() => focus(b)}>
                    <Navigation />
                    {a} → {b}
                  </button>
                ))}
              </details>
              <details open>
                <summary>
                  Workers<span>{workers.length}</span>
                  <ChevronDown />
                </summary>
                {workers.map((w) => (
                  <a key={w.name} href="#workers" title={w.description}>
                    <Cpu />
                    {w.name}
                  </a>
                ))}
              </details>
            </>
          ) : (
            <>
              <div className="bp-filter">
                {selected?.name ?? "All stages"} · {selected?.items.length ?? rows.length}
                {selected && (
                  <button title="Clear stage" onClick={() => focus()}>
                    <X />
                  </button>
                )}
              </div>
              {(selected?.items ?? rows).length ? (
                links(selected?.items ?? rows)
              ) : (
                <p>No runs in this stage.</p>
              )}
            </>
          )}
        </section>
      )}
      {waiting.length > 0 && dismissed !== waiting.length && (
        <section className="bp-review">
          <div>
            <button onClick={() => expand(!review)} aria-expanded={review}>
              <i className="bp-pixel" />
              {waiting.length} {waiting.length === 1 ? "requires" : "require"} human review
              {review ? <ChevronDown /> : <ChevronUp />}
            </button>
            <button title="Dismiss review bar" onClick={() => dismiss(waiting.length)}>
              <X />
            </button>
          </div>
          {review && links(waiting)}
        </section>
      )}
      <div className="bp-controls">
        <button title="Zoom out" onClick={() => adjust(0.8)}>
          <Minus />
        </button>
        <button title="Zoom in" onClick={() => adjust(1.25)}>
          <Plus />
        </button>
        <button title="Reset view" onClick={reset}>
          <Maximize2 />
        </button>
      </div>
    </div>
  );
}
