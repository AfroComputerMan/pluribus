import { useState } from "react";
import {
  Boxes,
  Bot,
  Clock,
  FileCode,
  Monitor,
  Plug,
  Gauge,
  Target,
  Trash2,
  Plus,
} from "lucide-react";
import { siGithub, siClaude, siModelcontextprotocol } from "simple-icons";
import type { Frame, Run } from "../../packages/protocol";

export function Scores({ run }: { run: Run }) {
  return run.scores?.map((s) => (
    <section className="event" key={s.scorer}>
      <strong>
        {s.scorer} · {s.result}
      </strong>
      <p>{s.reason}</p>
      <blockquote>{s.quote}</blockquote>
    </section>
  ));
}
type Connector = { name: string; url: string; kind: "MCP" | "Custom" };
function Connectors({ data }: { data: Frame }) {
  const key = data.log + "connectors";
  const [custom, change] = useState<Connector[]>(() =>
    JSON.parse(localStorage.getItem(key) || "[]"),
  );
  const [status, set] = useState<Record<string, string>>({});
  const [adding, show] = useState(false);
  function save(next: Connector[]) {
    localStorage.setItem(key, JSON.stringify(next));
    change(next);
  }
  async function check(c: Connector) {
    const mark = (s: string) => set((old) => ({ ...old, [c.url]: s }));
    mark("Checking…");
    try {
      const res = await fetch(c.url, {
        method: c.kind === "MCP" ? "POST" : "HEAD",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        ...(c.kind === "MCP"
          ? {
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
            }
          : {}),
      });
      if (!res.ok) return mark("HTTP " + res.status);
      if (c.kind === "MCP" && !(await res.json()).result) return mark("No ping result");
      mark("Reachable");
    } catch {
      mark("Unavailable or blocked by browser");
    }
  }
  const builtins = [
    {
      name: "GitHub",
      logo: siGithub,
      detail: data.meta.newIssue ? "Issues and pull requests · Read only" : "Sample factory",
    },
    { name: "T3 Code", logo: null, detail: "Open agent threads" },
    { name: "Claude", logo: siClaude, detail: "Manual transcript grading" },
    {
      name: "Model Context Protocol",
      logo: siModelcontextprotocol,
      detail: "Add an HTTP endpoint to check its availability",
    },
  ];
  return (
    <>
      <div className="heading">
        <h1>Connectors</h1>
        <div className="space" />
        <button onClick={() => show(!adding)}>
          <Plus />
          Add connector
        </button>
      </div>
      {adding && (
        <form
          className="add"
          onSubmit={(e) => {
            e.preventDefault();
            const f = e.currentTarget;
            const input = f.elements.namedItem("url") as HTMLInputElement;
            const url = new URL(input.value);
            if (
              url.protocol !== "https:" ||
              url.username ||
              url.password ||
              url.search ||
              url.hash ||
              custom.some((c) => c.url === url.href)
            ) {
              input.setCustomValidity(
                "Use a unique HTTPS endpoint without credentials, query or fragment.",
              );
              input.reportValidity();
              return;
            }
            save([
              ...custom,
              { name: f.titleField.value.trim(), url: url.href, kind: f.kind.value },
            ]);
            show(false);
          }}
        >
          <label>
            Name
            <input name="titleField" required maxLength={60} />
          </label>
          <label>
            Type
            <select name="kind">
              <option>MCP</option>
              <option>Custom</option>
            </select>
          </label>
          <label>
            Endpoint without secrets
            <input
              type="url"
              placeholder="https://"
              name="url"
              required
              onChange={(e) => e.target.setCustomValidity("")}
            />
          </label>
          <button className="primary">Save on this device</button>
        </form>
      )}
      <div className="tiles">
        {builtins.map(({ name, logo, detail }) => (
          <section key={name}>
            <strong>
              {logo ? (
                <svg viewBox="0 0 24 24">
                  <path d={logo.path} fill="currentColor" />
                </svg>
              ) : (
                <Boxes />
              )}
              {name}
            </strong>
            <p>{detail}</p>
          </section>
        ))}
      </div>
      {data.meta.definition?.connectors?.map((c, i) => (
        <div key={i} className="row">
          <svg viewBox="0 0 24 24">
            <path d={siModelcontextprotocol.path} fill="currentColor" />
          </svg>
          <div className="space">
            <b>{c.name}</b>
            <p>{c.description}</p>
          </div>
          <span>MCP · {c.detail}</span>
        </div>
      ))}
      <small>On this device</small>
      {!custom.length && <p>No custom endpoints yet.</p>}
      {custom.map((c) => (
        <div className="row" key={c.url}>
          <Plug />
          <div className="space">
            <b>{c.name}</b>
            <p>
              {c.kind} · {new URL(c.url).hostname}
            </p>
            <span role="status">{status[c.url]}</span>
          </div>
          <button onClick={() => check(c)}>Check connection</button>
          <button
            title="Remove connector"
            onClick={() => save(custom.filter((x) => x.url !== c.url))}
          >
            <Trash2 />
          </button>
        </div>
      ))}
    </>
  );
}

export function Extra({
  data,
  name,
  revoke,
}: {
  data: Frame;
  name: string;
  revoke: (id: number) => void;
}) {
  const { page, meta, runs } = data;
  const def = meta.definition;
  if (page === "connectors") return <Connectors data={data} />;
  const entries =
    page === "workers"
      ? def?.workers
      : page === "automations"
        ? def?.automations
        : page === "benchmarks"
          ? def?.benchmarks
          : page === "scorers"
            ? def?.scorers
            : undefined;
  const Icon =
    page === "workers"
      ? Bot
      : page === "automations"
        ? Clock
        : page === "benchmarks"
          ? Gauge
          : Target;
  return (
    <>
      <div className="heading">
        <h1>{name}</h1>
        {entries && <code>{entries.length}</code>}
      </div>
      {def?.warning && <div className="notice">{def.warning}</div>}
      {page === "self-improvement" ? (
        meta.proposals?.length ? (
          meta.proposals.map((r, i) => (
            <details key={i}>
              <summary>
                {r.title} · {new Date(r.at).toLocaleDateString()}
              </summary>
              <p className="prose">{r.text}</p>
            </details>
          ))
        ) : (
          <p>No retrospectives or evaluations yet.</p>
        )
      ) : !def ? (
        <p>No definition loaded.</p>
      ) : null}
      {entries?.map((e) => (
        <section className="row" key={e.name}>
          <Icon />
          <div className="space">
            <b>{e.name}</b>
            <p>{e.description}</p>
          </div>
          <span>{e.detail}</span>
          {page === "benchmarks" && <b>{e.result || "No results yet"}</b>}
        </section>
      ))}
      {page === "benchmarks" && !entries?.length && <p>No benchmark suites defined.</p>}
      {page === "scorers" && (
        <>
          <small>Results</small>
          {!runs.length && <p>No grades yet. Open a run to grade its transcript.</p>}
          {runs.map((r) => (
            <section key={r.id}>
              <a href={"#run/" + r.id}>{r.title}</a>
              <Scores run={r} />
            </section>
          ))}
        </>
      )}
      {def && (page === "definition" || page === "settings") && (
        <>
          <strong>
            <Boxes />
            {def.name} · {def.version}
          </strong>
          <p>{def.description}</p>
          {def.repositories.map((repo) => (
            <p key={repo}>{repo}</p>
          ))}
        </>
      )}
      {page === "definition" &&
        def?.files.map((f) => (
          <div className="row" key={f}>
            <FileCode />
            {f}
          </div>
        ))}
      {page === "settings" && (
        <>
          <small>Paired devices</small>
          {data.devices?.map((d) => (
            <div className="row" key={d.id}>
              <Monitor />
              <div className="space">
                {d.name} · #{d.id}
                {d.current ? " · This device" : ""}
                <p>Expires {new Date(d.expires).toLocaleDateString()}</p>
              </div>
              <button
                onClick={() => {
                  if (confirm("Revoke this device? It will need to pair again.")) revoke(d.id);
                }}
              >
                Revoke
              </button>
            </div>
          ))}
        </>
      )}
    </>
  );
}
