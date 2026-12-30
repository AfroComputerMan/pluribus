import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  House,
  ChartNoAxesCombined,
  ListFilter,
  Workflow,
  Boxes,
  Plus,
  PanelLeft,
  Sun,
  Moon,
  Plug,
  Pin,
  History,
  ChevronRight,
  ArrowUpRight,
  Search,
  MessageCircleQuestion,
  GitPullRequest,
  Users,
  Clock3,
  Target,
  Sparkles,
  Gauge,
  FileCode,
  Settings,
  Layers,
  Check,
  LockKeyhole,
} from "lucide-react";
import type { Frame, Run } from "../../packages/protocol";
import { connect } from "./connection";
import { Metrics, Blueprint } from "./views";
import "./app.css";

const nav = [
  ["Metrics", ChartNoAxesCombined],
  ["Runs", Layers],
  ["Blueprint", Workflow],
  ["Workers", Users],
  ["Automations", Clock3],
  ["Scorers", Target],
  ["Self-improvement", Sparkles],
  ["Benchmarks", Gauge],
  ["Factory definition", FileCode],
  ["Factory settings", Settings],
] as const;
const root = createRoot(document.getElementById("root")!);
const route = () => location.hash.slice(1) || "home";
let current: Frame | undefined,
  status = "";
const client = connect((view, message) => {
  if (!view && current && message === "Connecting…" && route() !== "connect") return;
  current = view;
  status = message;
  const r = view?.runs[0];
  if (view?.page.startsWith("run/") && r) {
    const key = view.log + "recent";
    const entries: [string, string][] = JSON.parse(localStorage.getItem(key) || "[]");
    localStorage.setItem(
      key,
      JSON.stringify([[r.id, r.title], ...entries.filter(([id]) => id !== r.id)].slice(0, 6)),
    );
  }
  render();
});
function render() {
  const page = route();
  root.render(
    page === "connect" || !current ? (
      <Connect status={status} />
    ) : (
      <Shell data={current} status={status} />
    ),
  );
}
function visit() {
  if (route() === "connect") return render();
  if (!/^(runs|home|blueprint|metrics|run\/.+)$/.test(route())) {
    location.hash = "home";
    return;
  }
  client.visit(route());
  render();
}
window.onhashchange = visit;
document.documentElement.dataset.theme =
  localStorage.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
visit();
function Connect({ status }: { status: string }) {
  return (
    <main className="pair">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          history.replaceState(null, "", "#home");
          client.visit("home");
          client.pair(form.address.value.trim(), form.code.value.trim());
        }}
      >
        <div className="brand">
          <Boxes /> Pluribus
        </div>
        <h1>Connect to a server</h1>
        <label>
          Server address
          <input
            name="address"
            type="url"
            required
            defaultValue={localStorage.address || location.origin}
          />
        </label>
        <label>
          Pairing code
          <input
            name="code"
            autoComplete="off"
            required
            type="password"
            placeholder="One-time code from your server"
          />
        </label>
        <button className="primary">
          <LockKeyhole />
          Connect
        </button>
        <div role="status">{status}</div>
        {current && <a href="#home">Back to factory</a>}
      </form>
    </main>
  );
}
function Shell({ data, status }: { data: Frame; status: string }) {
  const { runs, page, meta } = data;
  const [open, toggle] = useState(false);
  const [dark, theme] = useState(document.documentElement.dataset.theme === "dark");
  const run = page.startsWith("run/") ? runs[0] : undefined;
  const name = page.startsWith("run/") ? "Runs" : page[0].toUpperCase() + page.slice(1);
  const key = data.log;
  const read = (k: string): [string, string][] => JSON.parse(localStorage.getItem(key + k) || "[]");
  const [pins, setPins] = useState(() => read("pins"));
  const pinned = pins.some(([id]) => id === run?.id);
  const recent = read("recent");

  const links = (list: [string, string][]) =>
    list.map(([id, title]) => (
      <a href={"#run/" + id} key={id}>
        <span className="truncate">{title}</span>
      </a>
    ));
  return (
    <div className={"layout " + (open ? "toggle" : "")}>
      <nav
        onClick={(e) => {
          if ((e.target as Element).closest("a") && matchMedia("(max-width:1000px)").matches)
            toggle(false);
        }}
      >
        <section className="rail">
          <a title="Home" className={page === "home" ? "on" : ""} href="#home">
            <House />
          </a>
          <hr />
          <a title={meta.name} href="#runs" className="avatar">
            {meta.name[0]}
          </a>
          <div className="space" />
          <button
            title="Switch theme"
            onClick={() => {
              document.documentElement.dataset.theme = localStorage.theme = dark ? "light" : "dark";
              theme(!dark);
            }}
          >
            {dark ? <Sun /> : <Moon />}
          </button>
          <a title="Connect to server" href="#connect">
            <Plug />
          </a>
        </section>
        <section className="side">
          <strong>
            <Boxes />
            {meta.name}
          </strong>
          {meta.newIssue ? (
            <a href={meta.newIssue} target="_blank" rel="noreferrer">
              <Plus />
              New run
            </a>
          ) : (
            <button disabled>
              <Plus />
              New run
            </button>
          )}
          {nav.map(([label, Icon], i) =>
            i < 3 ? (
              <a
                key={label}
                className={name === label ? "on" : ""}
                href={"#" + label.toLowerCase()}
              >
                <Icon />
                {label}
              </a>
            ) : (
              <button key={label} disabled>
                <Icon />
                {label}
              </button>
            ),
          )}
          <hr />
          <small>
            <Pin />
            Pinned
          </small>
          {links(pins)}
          <small>
            <History />
            Recents
          </small>
          {links(recent)}
        </section>
      </nav>
      {open && <button className="shade" aria-label="Close menu" onClick={() => toggle(false)} />}
      <main>
        <header>
          <button title="Toggle navigation" onClick={() => toggle(!open)}>
            <PanelLeft />
          </button>
          <span className="truncate">{meta.name}</span>
          <ChevronRight />
          <a href={"#" + name.toLowerCase()}>{name}</a>
          {run && (
            <>
              <ChevronRight />
              <code>#{run.id.split("-")[0]}</code>
              <button
                title={pinned ? "Unpin" : "Pin"}
                onClick={() => {
                  const next: [string, string][] = pinned
                    ? pins.filter(([id]) => id !== run.id)
                    : [[run.id, run.title], ...pins];
                  setPins(next);
                  localStorage.setItem(key + "pins", JSON.stringify(next));
                }}
              >
                <Pin fill={pinned ? "currentColor" : "none"} />
              </button>
            </>
          )}
          <div className="space" />
          <a className="state" href="#connect">
            <i className={status ? "warn" : ""} />
            {status || "Live"}
          </a>
        </header>
        {meta.warning && <div className="notice">{meta.warning}</div>}
        <article key={page}>
          {page === "metrics" ? (
            <Metrics data={data} />
          ) : page === "blueprint" ? (
            <Blueprint data={data} />
          ) : run ? (
            <Detail run={run} />
          ) : page.startsWith("run/") ? (
            <p>
              Run unavailable. <a href="#runs">All runs</a>
            </p>
          ) : (
            <List data={data} />
          )}
        </article>
      </main>
    </div>
  );
}
function List({ data }: { data: Frame }) {
  const [search, filter] = useState("");
  const [stage, select] = useState("");
  const home = data.page === "home";
  const rows = data.runs.filter(
    (r) =>
      (!stage || r.stage === stage) &&
      (r.title + " " + r.id + " " + (r.waiting || "")).toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <>
      <div className="heading">
        <h1>{home ? "Waiting on you" : "Runs"}</h1>
        <code>{rows.length}</code>
      </div>
      <div className="tools">
        <label>
          <Search />
          <input
            type="search"
            aria-label="Search runs"
            placeholder="Search"
            value={search}
            onChange={(e) => filter(e.target.value)}
          />
        </label>
        <label>
          <ListFilter />
          <select aria-label="Stage" value={stage} onChange={(e) => select(e.target.value)}>
            <option value="">All stages</option>
            {data.meta.stages.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      </div>
      {rows.map((r) => (
        <a className="row" key={r.id} href={"#run/" + r.id}>
          <span className={"icon " + (r.waiting ? "amber" : "")}>
            {r.waiting ? <MessageCircleQuestion /> : r.merged ? <Check /> : <GitPullRequest />}
          </span>
          <div className="space">
            <b>{r.title}</b>
            <div className="sub">
              {home
                ? r.waiting
                : [r.lane, r.pr && "PR #" + r.pr.split("/").pop(), r.merged?.slice(0, 10)]
                    .filter(Boolean)
                    .join(" · ")}
            </div>
          </div>
          <code>#{r.id.split("-")[0]}</code>
          <span className="badge">{r.stage}</span>
          <ChevronRight />
        </a>
      ))}
      {!rows.length && (
        <p>
          {search || stage
            ? "No matching runs."
            : home
              ? "Nothing waiting on you."
              : "No runs yet."}
        </p>
      )}
    </>
  );
}
function Detail({ run: r }: { run: Run }) {
  return (
    <>
      <h1>{r.title}</h1>
      <div className="detail">
        <section>
          <small>Timeline</small>
          {r.events.map((e, i) => (
            <div key={i} className={"event " + (e.gate ? "gate" : "")}>
              <strong>
                {e.gate ? <MessageCircleQuestion /> : <Workflow />}
                {e.stage}
              </strong>
              {e.at && <time>{new Date(e.at).toLocaleString()}</time>}
              <p>{e.text}</p>
              {e.gate && r.issue && (
                <a href={r.issue} target="_blank" rel="noreferrer">
                  Respond on issue <ArrowUpRight />
                </a>
              )}
            </div>
          ))}
        </section>
        <aside>
          <small>Details</small>
          {[
            ["Stage", r.stage],
            ["Lane", r.lane],
            ["Turns", r.turns],
            ["Review rounds", r.rounds],
            ["Spend", r.cost != null ? "$" + r.cost.toFixed(2) : null],
          ].map(([label, value]) => (
            <div key={label}>
              {label}
              <b>{value ?? "Not tracked"}</b>
            </div>
          ))}
          {(
            [
              ["T3 Code", r.thread],
              ["Issue", r.issue],
              ["Pull request", r.pr],
            ] as const
          ).map(([label, url]) =>
            url ? (
              <a key={label} href={url} target="_blank" rel="noreferrer">
                {label}
                <ArrowUpRight />
              </a>
            ) : (
              <div key={label}>
                {label}
                <span>Not tracked</span>
              </div>
            ),
          )}
        </aside>
      </div>
    </>
  );
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => console.warn("Offline shell unavailable"));
}
