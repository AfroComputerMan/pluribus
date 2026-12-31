import { Factories, FactoryIcon } from "./factories";
import { Projects } from "./projects";
import Markdown from "react-markdown";
import { dateTime, retroTitle } from "./date";
import { List, age } from "./rows";
import { Extra, Scores } from "./extra";
import { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  House,
  Plus,
  ChartNoAxesCombined,
  Workflow,
  Boxes,
  Kanban,
  PanelLeft,
  Sun,
  Moon,
  Plug,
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
  ["Task board", Kanban],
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
const slug = (label: string) => label.toLowerCase().replace(/^(factory|task) /, "");
const root = createRoot(document.getElementById("root")!);
const githubSetup = () => {
  const params = new URLSearchParams(location.search);
  return params.get("setup") === "github" || params.get("installed") === "github";
};
const route = () => (githubSetup() ? "settings" : location.hash.slice(1) || "home");
let current: Frame | undefined,
  status = "";
let lastReply = 0;
const client = connect((view, message) => {
  if (view && !message) lastReply = Date.now();
  if (!view && current && message === "Connecting…" && route() !== "connect") return;
  if (view?.page === "settings" && view.workspace && githubSetup()) {
    history.replaceState(null, "", location.pathname + "#settings");
    client.action({ work: { kind: view.workspace.install ? "refresh" : "register" } });
  }
  current = view;
  status = message;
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
  if (
    !/^(home|self-improvement\/\d+|board\/\d+|run\/.+)$/.test(route()) &&
    !nav.some(([label]) => slug(label) === route())
  ) {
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
          if (!githubSetup()) {
            history.replaceState(null, "", "#home");
            client.visit("home");
          }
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
  const selected = new URLSearchParams(location.search).get("factory");
  const global = !selected && (page === "home" || page === "settings");
  const active = global ? undefined : data.factories?.find((f) => f.id === (selected ?? "main"));
  const title = global ? "Pluribus" : meta.name;
  const dialog = useRef<HTMLDialogElement>(null);
  const [ping, check] = useState(0);
  const [reply, respond] = useState("");
  useEffect(() => {
    if (!ping) return;
    if (data.pong === ping) {
      respond("Server responded in " + (Date.now() - ping) + " ms");
      check(0);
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
  const name = global
    ? page === "home"
      ? "Factories"
      : "Global settings"
    : page.startsWith("run/")
      ? "Runs"
      : nav.find(([label]) => slug(label) === page.split("/")[0])?.[0] || "Home";
  const [, refresh] = useState(0);
  useEffect(() => {
    const id = setInterval(() => refresh((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, []);
  const stale = !!meta.updated && Date.now() - Date.parse(meta.updated) > 6 * 60000;
  const alert = !!status || (!global && (stale || !!meta.warning?.includes("Source offline")));
  const automatic = useRef(false);
  useEffect(() => {
    if (alert) {
      automatic.current = true;
      respond(status || "Factory data is older than expected.");
      dialog.current?.showModal();
    } else if (automatic.current) {
      dialog.current?.close();
      automatic.current = false;
    }
  }, [alert, status]);
  useEffect(() => {
    let timer: number;
    let sent = 0;
    const interval = window.setInterval(() => {
      if (document.hidden || status || dialog.current?.open) return;
      sent = Date.now();
      client.action({ heartbeat: true });
      timer = window.setTimeout(() => {
        if (!document.hidden && lastReply < sent) {
          respond("No response within 8 seconds");
          dialog.current?.showModal();
        }
      }, 8000);
    }, 30000);
    return () => {
      clearInterval(interval);
      clearTimeout(timer);
    };
  }, [status]);
  return (
    <div className={"layout " + (open ? "toggle" : "")}>
      <nav
        onClick={(e) => {
          if ((e.target as Element).closest("a") && matchMedia("(max-width:1000px)").matches)
            toggle(false);
        }}
      >
        <section className="rail">
          <a title="Home" className={global && page === "home" ? "on" : ""} href="?global#home">
            <House />
          </a>
          <hr />
          {data.factories?.map((f) => (
            <a
              key={f.id}
              title={f.name}
              aria-label={f.name}
              aria-current={active === f || undefined}
              href={"?factory=" + f.id + "#home"}
            >
              {f.repo && data.icons?.[f.repo.toLowerCase()] ? (
                <FactoryIcon data={data} repo={f.repo} size={23} />
              ) : (
                <span className="avatar">{f.name[0]}</span>
              )}
            </a>
          ))}
          <a title="Add factory" aria-label="Add factory" href="?add-factory#home">
            <Plus />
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
            {active ? <FactoryIcon data={data} repo={active.repo} size={21} /> : <Boxes />}
            {title}
          </strong>
          {global ? (
            <>
              <a href="#home" className={page === "home" ? "on" : ""}>
                <House />
                Factories
              </a>
              <a href="#settings" className={page === "settings" ? "on" : ""}>
                <Settings />
                Global settings
              </a>
              <hr />
              {data.factories?.map((f) => (
                <a key={f.id} href={"?factory=" + f.id + "#home"}>
                  <FactoryIcon data={data} repo={f.repo} />
                  {f.name}
                </a>
              ))}
            </>
          ) : (
            <>
              <a href="#home" className={page === "home" ? "on" : ""}>
                <Boxes />
                Overview
              </a>
              {nav.map(([label, Icon]) => (
                <a key={label} className={name === label ? "on" : ""} href={"#" + slug(label)}>
                  <Icon />
                  {label}
                </a>
              ))}
              <hr />
              <small>
                <MessageCircleQuestion />
                Questions · {data.questions?.length ?? 0}
              </small>
              {data.questions?.map((q) => (
                <a key={q.id} href={"#run/" + q.id} title={q.title}>
                  <span className="truncate">{q.title}</span>
                </a>
              ))}
              <small>
                <Kanban />
                Active tasks
              </small>
              {data.tasks?.map((t) => (
                <a key={t.id} href={"#board/" + t.id}>
                  <span className="truncate">{t.title}</span>
                </a>
              ))}
              {data.active?.slice(0, 3).map((t) => (
                <a key={t.id} href={"#run/" + t.id} title={t.title}>
                  <span className="truncate">{t.title}</span>
                  <code>{t.stage}</code>
                </a>
              ))}
              <small>
                <Target />
                Evaluations
              </small>
              {data.evaluations?.map((r, i) => (
                <a key={i} href={"#self-improvement/" + i}>
                  <span className="truncate">{retroTitle(r)}</span>
                </a>
              ))}
            </>
          )}
        </section>
      </nav>
      {open && <button className="shade" aria-label="Close menu" onClick={() => toggle(false)} />}
      <main>
        <header>
          <button title="Toggle navigation" onClick={() => toggle(!open)}>
            <PanelLeft />
          </button>
          <span className="truncate">{title}</span>
          <ChevronRight />
          <a href={"#" + (global ? page : slug(name))}>{name}</a>
          {run && (
            <>
              <ChevronRight />
              <code>#{run.id.split("-")[0]}</code>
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
            <button
              onClick={() => {
                client.retry();
                respond("Retrying…");
                dialog.current?.close();
              }}
            >
              Retry
            </button>
            <button onClick={() => dialog.current?.close()}>Close</button>
            <a href="#connect">Connect to another server</a>
          </dialog>
        </header>
        {!global && meta.warning && <div className="notice">{meta.warning}</div>}
        <article key={page}>
          {global && page === "home" ? (
            <Factories data={data} action={client.action} />
          ) : page === "metrics" ? (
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
          ) : page === "home" || page === "runs" || page.startsWith("board") ? (
            <>
              {page !== "runs" && <Projects data={data} action={client.action} />}
              {!page.startsWith("board") && <List data={data} />}
            </>
          ) : (
            <Extra
              action={client.action}
              data={data}
              name={name}
              revoke={(revoke) => client.action({ revoke })}
            />
          )}
        </article>
      </main>
    </div>
  );
}
function Message({ text }: { text: string }) {
  return (
    <div className="message-body">
      <Markdown
        skipHtml
        allowedElements={[
          "a",
          "p",
          "strong",
          "em",
          "code",
          "pre",
          "ol",
          "ul",
          "li",
          "br",
          "blockquote",
        ]}
        unwrapDisallowed
        components={{
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            ) : (
              <>{children}</>
            ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
function Gallery({ images }: { images: string[] }) {
  const modal = useRef<HTMLDialogElement>(null);
  const [selected, choose] = useState<number>();
  const [large, setLarge] = useState<string>();
  const preview = current?.preview;
  useEffect(() => {
    if (preview) setLarge(preview);
  }, [preview]);
  return (
    <section className="gallery">
      <small>Design references</small>
      <div>
        {images.map(
          (image, i) =>
            image && (
              <button
                key={i}
                onClick={() => {
                  if (selected !== i) {
                    choose(i);
                    setLarge(undefined);
                    client.action({ image: i });
                  }
                  modal.current?.showModal();
                }}
              >
                <img src={image} alt={"Design reference " + (i + 1)} />
              </button>
            ),
        )}
      </div>
      <dialog ref={modal}>
        <button onClick={() => modal.current?.close()}>Close</button>
        {selected !== undefined && (
          <img alt={"Design reference " + (selected + 1)} src={large ?? images[selected]} />
        )}
      </dialog>
    </section>
  );
}
function Detail({ run: r, grading }: { run: Run; grading?: string }) {
  const question = r.waiting ? r.events.findLast((e) => e.gate) : undefined;
  const thread = r.events.filter((e) => e.stage === "Thread");
  function card(e: Run["events"][number], i: number) {
    return (
      <div key={i} className={"event " + (e.gate ? "gate" : "")}>
        <strong>
          {e.gate ? <MessageCircleQuestion /> : <Workflow />}
          {e.stage === "Thread" && e.role ? (e.role === "user" ? "User" : "Assistant") : e.stage}
          {e.worker && " · " + e.worker}
        </strong>
        {e.at && <time>{dateTime(e.at)}</time>}
        {e.duration != null && (
          <time>
            {" "}
            · {Math.floor(e.duration / 60)}m {Math.floor(e.duration % 60)}s
          </time>
        )}
        <Message text={e.text} />
        {e.gate && r.issue && (
          <a href={r.issue} target="_blank" rel="noreferrer">
            Respond on issue <ArrowUpRight />
          </a>
        )}
      </div>
    );
  }
  return (
    <>
      <h1>{r.title}</h1>
      <div className="detail">
        <section>
          {r.waiting && (
            <Answer
              key={r.id}
              run={r}
              saved={current?.draft}
              question={question?.text ?? r.waiting}
            />
          )}
          {r.note && !r.waiting && (
            <section className="event">
              <strong>Latest update</strong>
              {r.noteAt && <time>{dateTime(r.noteAt)}</time>}
              <Message text={r.note} />
            </section>
          )}
          {r.images?.length ? <Gallery images={r.images} /> : null}
          <small>Timeline</small>
          {r.workers?.length ? <p className="workers">Workers · {r.workers.join(" · ")}</p> : null}
          {r.events.filter((e) => e.stage !== "Thread" && e !== question).map(card)}
          {thread.length > 0 && (
            <section>
              <small>T3 Code messages</small>
              {thread.map(card)}
            </section>
          )}
        </section>
        <aside>
          <small>Details</small>
          {[
            ["Stage", r.stage],
            ["Branch", r.branch],
            ["CI", r.ci],
            ["Lane", r.lane],
            ["Turns", r.turns],
            ["Review rounds", r.rounds],
            ["List price", r.cost != null ? "$" + r.cost.toFixed(2) : null],
          ].map(
            ([label, value]) =>
              value != null && (
                <div key={label}>
                  {label}
                  <b>{value}</b>
                </div>
              ),
          )}
          {(
            [
              ["T3 Code", r.thread],
              ["Issue", r.issue],
              ["Checks", r.checks],
              ["Pull request" + (r.pr ? " #" + r.pr.split("/").pop() : ""), r.pr],
            ] as const
          ).map(
            ([label, url]) =>
              url && (
                <a key={label} href={url} target="_blank" rel="noreferrer">
                  {label}
                  <ArrowUpRight />
                </a>
              ),
          )}
          {(r.pr || r.thread || r.merged) && (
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
          )}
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

function Answer({ run, saved, question }: { run: Run; saved?: string; question: string }) {
  const [text, edit] = useState<string>();
  const [copied, copy] = useState("");
  const value = text ?? saved ?? "";
  const [sending, send] = useState(false);
  useEffect(() => {
    if (current?.sent || current?.error || status) send(false);
  }, [current?.sent, current?.error, status]);
  const [editing, start] = useState(run.questionId);
  const changed = text !== undefined && editing !== run.questionId;

  return (
    <section className="answer">
      <strong>
        <MessageCircleQuestion />
        Waiting on you
      </strong>
      <Message text={question} />
      <label>
        Your answer
        <textarea
          rows={4}
          maxLength={6000}
          value={value}
          onChange={(e) => {
            if (text === undefined) start(run.questionId);
            edit(e.target.value);
            copy("");
          }}
          placeholder="Write your answer…"
        />
      </label>
      <button
        className="primary"
        disabled={changed || value === (saved ?? "") || !!status}
        onClick={() =>
          client.action({ draft: { id: run.id, questionId: run.questionId, text: value } })
        }
      >
        Save draft
      </button>
      {changed ? (
        <p role="alert">
          The question changed. Your text is still here.
          <button onClick={() => start(run.questionId)}>Use for this question</button>
        </p>
      ) : (
        current?.error && <p role="alert">{current.error}</p>
      )}
      {current?.sent ? (
        <a target="_blank" rel="noreferrer" href={current.sent}>
          Answer posted ↗
        </a>
      ) : current?.factoryWrites ? (
        <button
          disabled={changed || sending || !!status || !value.trim()}
          onClick={() => {
            if (!confirm("Post your answer to the factory issue?")) return;
            send(true);
            client.action({
              draft: { id: run.id, questionId: run.questionId, text: value, send: true },
            });
          }}
        >
          {sending ? "Sending…" : "Send answer"}
        </button>
      ) : (
        saved && saved === value && <p>Saved in Pluribus. Not sent.</p>
      )}
      {run.issue && (
        <>
          <button
            disabled={!value}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(value);
                copy("Copied. Paste into the issue to send.");
              } catch {
                copy("Select and copy your answer manually.");
              }
            }}
          >
            Copy answer
          </button>
          <a href={run.issue + "#new_comment_field"} target="_blank" rel="noreferrer">
            Open issue <ArrowUpRight />
          </a>
        </>
      )}
      <p role="status">{copied}</p>
    </section>
  );
}
