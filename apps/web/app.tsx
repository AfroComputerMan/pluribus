import { List, age } from "./rows";
import { Extra, Scores } from "./extra";
import { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  House,
  ChartNoAxesCombined,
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
  MessageCircleQuestion,
  Users,
  Clock3,
  Target,
  Sparkles,
  Gauge,
  FileCode,
  Settings,
  Layers,
  LockKeyhole,
} from "lucide-react";
import type { Frame, Run } from "../../packages/protocol";
import { connect, defaultAddress } from "./connection";
import { Blueprint } from "./blueprint";
import { Metrics } from "./views";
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
  ["Connectors", Plug],
  ["Factory definition", FileCode],
  ["Factory settings", Settings],
] as const;
const slug = (label: string) => label.toLowerCase().replace("factory ", "");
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
  if (!/^(home|run\/.+)$/.test(route()) && !nav.some(([label]) => slug(label) === route())) {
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
          <input name="address" type="url" required defaultValue={defaultAddress()} />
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
  const dialog = useRef<HTMLDialogElement>(null);
  const [ping, check] = useState(0);
  const [reply, respond] = useState("");
  useEffect(() => {
    if (!ping) return;
    if (data.pong === ping) {
      respond("Server responded in " + (Date.now() - ping) + " ms");
      return;
    }
    const timer = setTimeout(() => respond("No response within 8 seconds"), 8000);
    return () => clearTimeout(timer);
  }, [ping, data.pong]);
  function testConnection() {
    const now = Date.now();
    check(now);
    respond("Checking…");
    client.action({ ping: now });
    dialog.current?.showModal();
  }
  const [open, toggle] = useState(false);
  const [dark, theme] = useState(document.documentElement.dataset.theme === "dark");
  const run = page.startsWith("run/") ? runs[0] : undefined;
  const name = page.startsWith("run/")
    ? "Runs"
    : nav.find(([label]) => slug(label) === page)?.[0] || "Home";
  const [, refresh] = useState(0);
  useEffect(() => {
    const id = setInterval(() => refresh((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, []);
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
          {nav.map(([label, Icon]) => (
            <a key={label} className={name === label ? "on" : ""} href={"#" + slug(label)}>
              <Icon />
              {label}
            </a>
          ))}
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
          <a href={"#" + slug(name)}>{name}</a>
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
          <button title="Check connection" className="state" onClick={testConnection}>
            <i className={status ? "warn" : ""} />
            {status || (meta.updated ? "Updated " + age(meta.updated) : "Live")}
          </button>
          <dialog ref={dialog}>
            <h1>Connection check</h1>
            <p role="status">{reply}</p>
            <p>{meta.updated ? "Source updated " + age(meta.updated) : meta.name}</p>
            <button onClick={() => dialog.current?.close()}>Close</button>
            <a href="#connect">Connect to another server</a>
          </dialog>
        </header>
        {meta.warning && <div className="notice">{meta.warning}</div>}
        <article key={page}>
          {page === "metrics" ? (
            <Metrics data={data} />
          ) : page === "blueprint" ? (
            <>
              <h1 className="sr">Blueprint</h1>
              <Blueprint data={data} />
            </>
          ) : run ? (
            <Detail run={run} grading={data.grading} />
          ) : page.startsWith("run/") ? (
            <p>
              Run unavailable. <a href="#runs">All runs</a>
            </p>
          ) : page === "home" || page === "runs" ? (
            <List data={data} />
          ) : (
            <Extra data={data} name={name} revoke={(revoke) => client.action({ revoke })} />
          )}
        </article>
      </main>
    </div>
  );
}
function Detail({ run: r, grading }: { run: Run; grading?: string }) {
  return (
    <>
      <h1>{r.title}</h1>
      <div className="detail">
        <section>
          <small>Timeline</small>
          {r.workers?.length ? <p className="workers">Workers · {r.workers.join(" · ")}</p> : null}
          {r.events.map((e, i) => (
            <div key={i} className={"event " + (e.gate ? "gate" : "")}>
              <strong>
                {e.gate ? <MessageCircleQuestion /> : <Workflow />}
                {e.stage}
                {e.worker && " · " + e.worker}
                {e.role && " · " + e.role}
              </strong>
              {e.at && <time>{new Date(e.at).toLocaleString()}</time>}
              {e.duration != null && (
                <time>
                  {" "}
                  · {Math.floor(e.duration / 60)}m {Math.round(e.duration % 60)}s
                </time>
              )}
              <p className="prose">{e.text}</p>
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
            ["List price", r.cost != null ? "$" + r.cost.toFixed(2) : null],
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
              ["Pull request" + (r.pr ? " #" + r.pr.split("/").pop() : ""), r.pr],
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
          <button
            className="primary"
            disabled={!!grading?.startsWith("Grading")}
            onClick={() => {
              if (
                confirm(
                  "Send the displayed transcript to your Claude subscription to grade this run?",
                )
              )
                client.action({ grade: r.id });
            }}
          >
            Grade run
          </button>
          {grading && <p role="status">{grading}</p>}
          <Scores run={r} />
        </aside>
      </div>
    </>
  );
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => console.warn("Offline shell unavailable"));
}
