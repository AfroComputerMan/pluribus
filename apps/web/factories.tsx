import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Factory, Plus, Settings, X } from "lucide-react";
import { type Frame, type Action, repoName } from "../../packages/protocol";
import { age } from "./rows";
import { RepositoryField, repositoryName } from "./projects";
import "./factories.css";

const metrics = [
  ["active", "In progress"],
  ["queued", "Queued"],
  ["waiting", "Needs input"],
  ["merged", "Merged · 30d"],
] as const;

export function FactoryIcon({
  data,
  repo,
  size = 18,
}: {
  data: Frame;
  repo?: string;
  size?: number;
}) {
  const icon = repo && data.icons?.[repo.toLowerCase()];
  return icon ? (
    <img className="factory-icon" width={size} height={size} alt="" src={icon} />
  ) : (
    <Factory />
  );
}

export function Factories({ data, action }: { data: Frame; action: (a: Action) => void }) {
  const rows = data.factories ?? [];
  const live = rows.filter((r) => !r.sample);
  const totals = live.length ? live : rows;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (new URLSearchParams(location.search).has("add-factory")) {
      history.replaceState(null, "", location.pathname + "?global#home");
      dialog.current?.showModal();
    }
  }, []);
  const [query, choose] = useState("");
  const [pending, setPending] = useState("");
  const repo = repositoryName(query);
  const exists = rows.some((f) => f.repo?.toLowerCase() === repo.toLowerCase());
  const valid = repoName.test(repo) && !exists;
  const [failure, fail] = useState("");
  useEffect(() => {
    if (!pending) return;
    if (rows.some((r) => r.repo?.toLowerCase() === pending.toLowerCase())) {
      dialog.current?.close();
      setPending("");
    } else if (data.error) {
      fail(data.error);
      setPending("");
    }
  }, [pending, data]);
  const choices = [
    ...new Set([
      ...(data.workspace?.projects.map((p) => p.repo).filter(Boolean) ?? []),
      ...(data.workspace?.repos ?? []),
    ]),
  ].filter((r) => !rows.some((f) => f.repo === r));
  return (
    <section className="factories">
      <div className="heading">
        <h1>Factories</h1>
        <code>{rows.length}</code>
        <div className="space" />
        <button
          className="primary"
          disabled={!!pending}
          onClick={() => {
            fail("");
            choose("");
            dialog.current?.showModal();
          }}
        >
          <Plus />
          Add factory
        </button>
      </div>
      {live.length > 0 && live.length !== rows.length && <small>Totals exclude sample data</small>}
      {totals.some((r) => r.warning || (!r.sample && !r.updated)) && (
        <small>Totals may be incomplete</small>
      )}
      <div className="factory-totals">
        {metrics.map(([key, title]) => (
          <div key={key}>
            <span>{title}</span>
            <b>{totals.reduce((n, r) => n + r[key], 0)}</b>
          </div>
        ))}
      </div>
      <section className="factory-list">
        {rows.map((r) => {
          return (
            <a key={r.id} href={"?factory=" + r.id + "#home"}>
              <div className="factory-title">
                <FactoryIcon data={data} repo={r.repo} size={36} />
                <div className="space">
                  <strong>{r.name}</strong>
                  <span>{r.repo}</span>
                </div>
                <ArrowUpRight />
              </div>
              <div className="factory-counts">
                {metrics.map(([key, title]) => (
                  <div key={key}>
                    <b>{r[key]}</b>
                    <span>{title}</span>
                  </div>
                ))}
              </div>
              <span className={"factory-status" + (r.warning ? " warn" : "")}>
                <i />
                {r.warning ||
                  (r.sample
                    ? "Sample data"
                    : r.updated
                      ? "Updated " + age(r.updated)
                      : "Syncing GitHub…")}
              </span>
            </a>
          );
        })}
      </section>
      <a className="factory-settings" href="#settings">
        <Settings />
        Global settings
      </a>
      <dialog
        ref={dialog}
        aria-labelledby="new-factory"
        className="pm"
        onClose={() => dialog.current?.querySelector("form")?.reset()}
      >
        <div className="pm-bar">
          <h2 id="new-factory">Add factory</h2>
          <div className="space" />
          <button aria-label="Close" onClick={() => dialog.current?.close()}>
            <X />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid || pending) return;
            const name =
              String(new FormData(e.currentTarget).get("name")).trim() || repo.split("/")[1]!;
            fail("");
            setPending(repo);
            action({ onboard: { name, repo } });
          }}
        >
          <RepositoryField repos={choices} query={query} choose={choose} required />
          {exists && <span role="alert">This repository already has a factory.</span>}
          <label>
            Factory name
            <input name="name" maxLength={100} placeholder={valid ? repo.split("/")[1] : ""} />
          </label>
          <p>
            Sync issues and linked pull requests into a separate board. Agents and GitHub writes
            stay off.
          </p>
          {failure && <span role="alert">{failure}</span>}
          <button className="primary" disabled={!valid || !!pending}>
            {pending ? "Connecting…" : "Create factory"}
          </button>
        </form>
      </dialog>
    </section>
  );
}
