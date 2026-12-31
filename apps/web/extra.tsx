import { useState } from "react";
import {
  Cpu,
  Boxes,
  Bot,
  Clock,
  FileCode,
  Monitor,
  Gauge,
  Target,
  Trash2,
  Plus,
} from "lucide-react";
import { siGithub, siAnthropic, siModelcontextprotocol } from "simple-icons";
import { GithubSetup, ProjectSettings } from "./projects";
import { dateTime, retroTitle } from "./date";
import type { Action, Frame, Run } from "../../packages/protocol";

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
type Controls = { data: Frame; action: (a: Action) => void };
function Connectors({ data, action }: Controls) {
  const [adding, show] = useState(false);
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
            action({ add: { name: f.titleField.value.trim(), url: f.url.value.trim() } });
            show(false);
          }}
        >
          <label>
            Name
            <input name="titleField" required pattern="[a-zA-Z0-9_].*" maxLength={60} />
          </label>
          <label>
            Endpoint without secrets
            <input
              type="url"
              placeholder="https://"
              name="url"
              required
              maxLength={1500}
              pattern="https://.+"
            />
          </label>
          <button className="primary">Save on server</button>
        </form>
      )}
      <p>Custom endpoints are shared across devices. Factory agents do not use them yet.</p>
      {!data.integrations && <p>Connector configuration unavailable.</p>}
      {data.error && <p role="alert">{data.error}</p>}
      <div className="tiles">
        {data.integrations?.map(({ name, state, custom }) => {
          const logo =
            name === "GitHub"
              ? siGithub
              : name === "Anthropic"
                ? siAnthropic
                : siModelcontextprotocol;
          return (
            <section key={name}>
              <strong>
                {name === "OpenAI" ? (
                  <Cpu />
                ) : name === "T3 Code" ? (
                  <Boxes />
                ) : (
                  <svg viewBox="0 0 24 24">
                    <path d={logo.path} fill="currentColor" />
                  </svg>
                )}
                {name}
              </strong>
              <p role="status">{state}</p>
              {custom && (
                <>
                  <button onClick={() => action({ check: name })}>Check connection</button>
                  <button
                    title="Remove connector"
                    onClick={() => {
                      if (confirm("Remove " + name + " from this server?"))
                        action({ remove: name });
                    }}
                  >
                    <Trash2 />
                  </button>
                </>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}

export function Extra({
  data,
  name,
  revoke,
  action,
}: Controls & {
  name: string;
  revoke: (id: number) => void;
}) {
  const { page, meta, runs } = data;
  const global = name === "Global settings";
  const def = global ? undefined : meta.definition;
  if (page === "connectors") return <Connectors data={data} action={action} />;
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
      {page.startsWith("self-improvement") ? (
        meta.proposals?.length ? (
          meta.proposals.map((r, i) => (
            <details key={i} open={page === "self-improvement/" + i}>
              <summary>{retroTitle(r)}</summary>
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
          {global ? (
            <GithubSetup data={data} action={action} />
          ) : (
            <ProjectSettings data={data} action={action} />
          )}
          <small>Paired devices</small>
          {data.devices?.map((d) => (
            <div className="row" key={d.id}>
              <Monitor />
              <div className="space">
                {d.name.startsWith("Win32 · Chrome") ? "Chrome on Windows" : d.name} · #{d.id}
                {d.current ? " · This device" : ""}
                <p>
                  Last seen {d.seen ? dateTime(d.seen) : "unknown"} · Expires {dateTime(d.expires)}
                </p>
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
