import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleDashed,
  Folder,
  GitBranch,
  GitPullRequest,
  Bug,
  PenTool,
  Sparkles,
  History,
  Factory,
  SquareCheck,
  MessagesSquare,
  Ellipsis,
  PauseCircle,
  Activity,
  Github,
  ListChecks,
  Plus,
  RefreshCw,
  ScanEye,
  X,
} from "lucide-react";
import {
  columns,
  repoName,
  taskType,
  taskTypes,
  type Action,
  type Frame,
  type Workspace,
} from "../../packages/protocol";
import { dateTime } from "./date";
import "./projects.css";

type Props = { data: Frame; action: (a: Action) => void };
type Project = Workspace["projects"][number];
const taskLink = (id: number) => "#board/" + id;

export function repositoryName(query: string) {
  return query
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/$/, "")
    .replace(/\.git$/, "");
}
export function RepositoryField({
  query,
  choose,
  repos,
  required,
}: {
  query: string;
  choose: (value: string) => void;
  repos: string[];
  required?: boolean;
}) {
  return (
    <>
      <label>
        GitHub repository{!required && " (optional)"}
        <input
          list="project-repositories"
          required={required}
          placeholder="Search or paste a GitHub URL"
          autoCapitalize="none"
          spellCheck={false}
          value={query}
          onChange={(e) => choose(e.target.value)}
        />
        <datalist id="project-repositories">
          {repos.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      </label>
      {query.trim() && !repoName.test(repositoryName(query)) && (
        <small>Use owner/repository or a GitHub repository URL.</small>
      )}
    </>
  );
}
export function GithubSetup({ data, action }: Props) {
  const w = data.workspace!;
  if (new URLSearchParams(location.search).get("factory")?.match(/^\d+$/))
    return <a href="?global#settings">Global GitHub settings</a>;
  const reg = w.registration;
  const org = reg?.repository?.split("/")[0];
  const base = org
    ? "https://github.com/organizations/" + encodeURIComponent(org)
    : "https://github.com";
  return (
    <div className="pm-setup">
      <strong>
        <Github />
        GitHub App
      </strong>
      {reg && !w.install ? (
        <form
          action={base + "/settings/apps/new?state=" + encodeURIComponent(reg.state)}
          method="post"
          target="_blank"
          rel="noreferrer"
        >
          {reg.repository && <span>Choose only {reg.repository} during installation.</span>}
          <input type="hidden" name="manifest" value={reg.manifest} />
          <button className="pm-outline">
            Continue on GitHub <ArrowUpRight />
          </button>
        </form>
      ) : w.connected.length ? (
        <span>Connected · {w.connected.join(", ")}</span>
      ) : w.install ? (
        <a href={w.install} target="_blank" rel="noreferrer">
          Install GitHub App <ArrowUpRight />
        </a>
      ) : (
        <button disabled={w.loading} onClick={() => action({ work: { kind: "register" } })}>
          Register GitHub App
        </button>
      )}
      <button disabled={w.loading} onClick={() => action({ work: { kind: "refresh" } })}>
        <RefreshCw />
        {w.loading ? "Refreshing…" : "Refresh repositories"}
      </button>
    </div>
  );
}

function IssueMode({ project: p, data, action }: Props & { project: Project }) {
  const w = data.workspace!;
  const protectedRepo = w.protected.some((repo) => repo.toLowerCase() === p.repo.toLowerCase());
  const allowed = !!p.repo && !protectedRepo && w.connected.includes(p.repo);
  return (
    <div className="pm-mode">
      <label>
        <input
          type="checkbox"
          checked={p.github}
          disabled={w.loading || (!allowed && !p.github)}
          onChange={(e) =>
            action({ work: { kind: "mode", project: p.id, github: e.target.checked } })
          }
        />
        Create GitHub issues for new tasks
      </label>
      {!allowed && (
        <p>
          {!p.repo
            ? "Local project"
            : protectedRepo
              ? "Read-only repository"
              : "Install the GitHub App on this repository to enable issues."}
        </p>
      )}
    </div>
  );
}

export function ProjectSettings(props: Props) {
  const w = props.data.workspace;
  if (!w) return null;
  return (
    <section className="pm">
      <small>Project settings</small>
      {w.projects.map((p) => (
        <section className="pm-settings" key={p.id}>
          <b>{p.name}</b> {p.repo}
          <IssueMode project={p} {...props} />
        </section>
      ))}
      {!w.projects.length && (
        <a href="#home">
          <Plus />
          Create a project on Home
        </a>
      )}
      <GithubSetup {...props} />
      {w.error && <p role="alert">{w.error}</p>}
    </section>
  );
}

type Live = NonNullable<Frame["cards"]>[number];
type Card = Live | Workspace["tasks"][number];
type Status = (typeof columns)[number];
const keyOf = (run: Live) => "#" + (run.issue?.split("/").pop() || run.id);

const icons = {
  "Bug fix": Bug,
  Design: PenTool,
  Feature: Sparkles,
  Retro: History,
  Factory,
  Task: SquareCheck,
};

function TypePicker({
  task,
  action,
}: {
  task?: Workspace["tasks"][number];
  action: Props["action"];
}) {
  return (
    <label className="pm-associate">
      Task type
      <select
        name="type"
        value={task ? (task.type ?? taskType(task.title)) : undefined}
        onChange={(e) => {
          const type = taskTypes.find((t) => t === e.target.value);
          if (task && type) action({ work: { kind: "type", id: task.id, type } });
        }}
      >
        {!task && <option value="">Detect from title</option>}
        {taskTypes.map((t) => (
          <option key={t}>{t}</option>
        ))}
      </select>
    </label>
  );
}

function Evidence({ run: r }: { run: Live }) {
  const ci = r.ci && (
    <>
      <Activity />
      {r.ci.toLowerCase()}
    </>
  );
  return (
    <>
      {!!r.images?.length && (
        <a
          className="pm-shots"
          draggable={false}
          href={"#run/" + r.id}
          aria-label={"View screenshots for " + r.title}
        >
          {r.images.slice(0, 3).map((src, i) => (
            <img key={i} src={src} loading="lazy" decoding="async" draggable={false} alt="" />
          ))}
        </a>
      )}
      {r.note && (
        <p className="pm-note" title={r.note}>
          <MessagesSquare />
          {r.note.replace(/(^|\n)#{1,6}\s+|[*`]+/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")}
        </p>
      )}
      {r.noteAt && <time>{dateTime(r.noteAt)}</time>}
      {r.branch && (
        <div className="pm-branch" title={r.branch}>
          <GitBranch />
          <code className="truncate">{r.branch}</code>
        </div>
      )}
      {(r.pr || r.ci || r.checks) && (
        <div className="pm-evidence">
          {r.pr && (
            <a href={r.pr} target="_blank" rel="noreferrer">
              <GitPullRequest />
              PR #{r.pr.split("/").pop()}
            </a>
          )}
          {r.checks ? (
            <a href={r.checks} target="_blank" rel="noreferrer" data-ci={r.ci}>
              {ci ?? "Checks"}
              <ArrowUpRight />
            </a>
          ) : (
            ci && <span data-ci={r.ci}>{ci}</span>
          )}
        </div>
      )}
    </>
  );
}

function Board({ data, action, items }: { items: Card[] } & Props) {
  const dragging = useRef<Card | null>(null);
  const [over, highlight] = useState<Status>();
  function move(card: Card, status: Status | "Auto") {
    if (card.status === status) return;
    if ("stage" in card)
      action({ work: { kind: "move", run: card.id, from: card.status, status } });
    else if (status !== "Auto")
      action({ work: { kind: "update", id: card.id, from: card.status, status, text: "" } });
  }
  return (
    <div className="pm-board">
      {columns.map((col, i) => {
        const Icon = [CircleDashed, Circle, ScanEye, CheckCircle2][i];
        const cards = items.filter((c) => c.status === col);
        return (
          <section
            key={col}
            data-over={col === over}
            onDragOver={(e) => {
              if (!dragging.current) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              highlight(col);
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging.current) move(dragging.current, col);
              highlight(undefined);
              dragging.current = null;
            }}
          >
            <strong>
              <Icon />
              {col}
              <code>{cards.length}</code>
            </strong>
            {cards.map((c) => {
              const live = "stage" in c;
              const run = live ? c : data.cards?.find((r) => r.id === c.run);
              const update = !live && c.updates.at(-1);
              const key = live ? keyOf(c) : "#" + c.id;
              const type = c.type ?? taskType(c.title);
              const TypeIcon = icons[type];
              return (
                <div
                  className="pm-card"
                  data-type={type}
                  key={c.id}
                  draggable
                  onDragStart={(e) => {
                    dragging.current = c;
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", key);
                  }}
                  onDragEnd={() => {
                    dragging.current = null;
                    highlight(undefined);
                  }}
                >
                  <a
                    className="pm-title"
                    draggable={false}
                    href={live ? "#run/" + c.id : taskLink(c.id)}
                  >
                    <span>
                      <TypeIcon />
                      {type}
                      <code>{key}</code>
                      {live ? <em>{c.stage}</em> : c.issue && <Github />}
                    </span>
                    <b>{c.title}</b>
                  </a>
                  <label className="pm-move" title={"Move " + key}>
                    <Ellipsis />
                    <select
                      aria-label={"Move " + key + " · " + c.title}
                      value={col}
                      onChange={(e) => move(c, e.target.value as Status | "Auto")}
                    >
                      {columns.map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                      {live && <option value="Auto">Follow factory</option>}
                    </select>
                  </label>
                  {!live && c.creating && (
                    <p className="pm-unconfirmed">GitHub issue unconfirmed</p>
                  )}
                  {update && (
                    <>
                      <p className="pm-note">{update.text}</p>
                      <time>{dateTime(update.at)}</time>
                    </>
                  )}
                  {!live && c.run && (
                    <a className="pm-linked" href={"#run/" + c.run}>
                      <Activity />
                      {run ? keyOf(run) + " · " + run.stage + " · " + run.title : "#" + c.run}
                    </a>
                  )}
                  {run && <Evidence run={run} />}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

export function Projects(props: Props) {
  const { data, action } = props;
  const w = data.workspace;
  const home = data.page === "home";
  const id = Number(data.page.split("/")[1]);
  const task = w?.tasks.find((t) => t.id === id);
  const key = data.log + ":project";
  const [selected, select] = useState(() => Number(localStorage.getItem(key)));
  const project = w?.projects.find((p) => p.id === (task?.project ?? selected));
  const destination = project ?? w?.projects[0];
  const [panel, show] = useState<"project" | "task" | "setup">();
  const [query, choose] = useState("");
  const repo = repositoryName(query);
  const suggested = repoName.test(repo) ? repo.split("/")[1] : "";
  const [pending, wait] = useState<{
    before: Workspace;
    project?: string;
    note?: string;
    status?: Status;
  }>();
  const [edit, setEdit] = useState<{ from: Status; status: Status }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const updateForm = useRef<HTMLFormElement>(null);
  function pick(id: number) {
    localStorage.setItem(key, String(id));
    select(id);
  }
  useEffect(() => {
    if (!w) return;
    if (panel || task) dialog.current?.showModal();
    else dialog.current?.close();
  }, [panel, task, !!w]);
  useEffect(() => {
    if (!w || !pending || w === pending.before) return;
    if (data.error) {
      if (pending.note !== undefined) setEdit(undefined);
      wait(undefined);
      return;
    }
    if (pending.project) {
      const created = w.projects.find((p) => p.name === pending.project);
      if (!created) return;
      pick(created.id);
      show(panel === "setup" ? "task" : undefined);
      choose("");
      if (panel !== "setup") location.hash = "#board";
    } else if (pending.note !== undefined) {
      if (!task) return;
      const start = pending.before.tasks.find((t) => t.id === task.id)?.updates.length;
      const updates = task.updates.slice(start);
      if (
        !updates.length ||
        (pending.status && task.status !== pending.status) ||
        (pending.note &&
          !updates.some((u) => u.text === pending.note || u.text.endsWith(" · " + pending.note)))
      )
        return;
      updateForm.current?.reset();
      setEdit(undefined);
    } else {
      if (!w.lastTask || pending.before.lastTask === w.lastTask) return;
      show(undefined);
      location.hash = taskLink(w.lastTask);
    }
    wait(undefined);
  }, [pending, w, task, data.error, panel]);
  useEffect(() => {
    if (task) {
      localStorage.setItem(key, String(task.project));
      localStorage.setItem(key + ":task", String(task.id));
    }
  }, [task, key]);
  if (!w) return null;
  const tasks = w.tasks.filter((t) => t.project === project?.id);
  const parked = project ? [] : (data.cards?.filter((r) => r.parked) ?? []);
  const items = project ? tasks : (data.cards?.filter((r) => !r.parked) ?? []);
  const done = items.filter((t) => t.status === columns[3]).length;
  const busy = !!pending;
  const selectedTask = tasks.find((t) => t.id === Number(localStorage.getItem(key + ":task")));
  function close() {
    if (id) location.hash = "#board";
    setEdit(undefined);
    show(undefined);
    wait(undefined);
    choose("");
  }
  const picker = (board: boolean) => (
    <select
      aria-label="Project"
      value={board ? (project?.id ?? 0) : destination?.id}
      onChange={(e) => pick(Number(e.target.value))}
    >
      {board && <option value={0}>{data.meta.name} · Factory</option>}
      {w.projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
  return (
    <section className="pm">
      <div className="pm-bar">
        {home ? <h2>Projects</h2> : <h1>Task board</h1>}
        <div className="space" />
        {!home && picker(true)}
        {data.factoryWrites && data.page === "board" && !project && <FactoryTask {...props} />}
        <button className="primary" onClick={() => show(destination ? "task" : "setup")}>
          <Plus />
          New task
        </button>
        {home && (
          <button className="pm-outline" onClick={() => show("project")}>
            <Plus />
            New project
          </button>
        )}
      </div>
      {home ? (
        <>
          <div className="pm-strip">
            <a href="#board" onClick={() => pick(0)}>
              <Activity />
              <div className="space">
                <b className="truncate">{data.meta.name}</b>
                <span>Factory board</span>
              </div>
              <ArrowUpRight />
            </a>
            {w.projects.map((p) => (
              <a key={p.id} href="#board" onClick={() => pick(p.id)}>
                {data.icons?.[p.repo.toLowerCase()] ? (
                  <img width="24" height="24" alt="" src={data.icons[p.repo.toLowerCase()]} />
                ) : (
                  <Folder />
                )}
                <div className="space">
                  <b className="truncate">{p.name}</b>
                  <span className="truncate">{p.repo || "Local project"}</span>
                </div>
                <ArrowUpRight />
              </a>
            ))}
          </div>
          <details className="pm-repos">
            <summary>
              <GitBranch />
              GitHub repositories · {w.repos.length}
              <ChevronDown />
            </summary>
            <GithubSetup {...props} />
            {w.repos.map((r) => (
              <button
                key={r}
                onClick={() => {
                  choose(r);
                  show("project");
                }}
              >
                <GitBranch />
                {r}
                <Plus />
              </button>
            ))}
          </details>
        </>
      ) : (
        <>
          <div className="pm-progress">
            <ListChecks />
            {project
              ? `${done} of ${items.length} done`
              : `${items.length} cards · recent merges included`}
            {project && (
              <progress aria-label="Completed tasks" value={done} max={items.length || 1} />
            )}
            {!project && <span>Moves only change this board.</span>}
            {selectedTask && <a href={taskLink(selectedTask.id)}>Resume #{selectedTask.id}</a>}
          </div>
          {!!parked.length && (
            <details className="pm-parked">
              <summary>
                <PauseCircle />
                Parked · no question ({parked.length})<ChevronDown />
              </summary>
              {parked.map((r) => (
                <a key={r.id} href={"#run/" + r.id}>
                  <code>{keyOf(r)}</code>
                  {r.title}
                </a>
              ))}
            </details>
          )}
          <Board {...props} items={items} />
          {project && (
            <details>
              <summary>
                Project settings
                <ChevronDown />
              </summary>
              <IssueMode project={project} {...props} />
            </details>
          )}
          {!!id && !task && !w.loading && (
            <p>
              Task unavailable. <a href="#board">Back to board</a>
            </p>
          )}
        </>
      )}
      {w.error && !panel && !task && <p role="alert">{w.error}</p>}
      <dialog ref={dialog} aria-labelledby="pm-title" onCancel={close}>
        <div className="pm-bar">
          <h2 id="pm-title">
            {panel === "setup"
              ? "Create a project for your task"
              : panel === "project"
                ? "New project"
                : panel === "task"
                  ? "New task"
                  : task?.title}
          </h2>
          <button aria-label="Close" onClick={close}>
            <X />
          </button>
        </div>
        {panel === "project" || panel === "setup" ? (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const name = String(new FormData(e.currentTarget).get("name")).trim() || suggested;
                if (!name) return;
                if (w.projects.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
                  const input =
                    e.currentTarget.querySelector<HTMLInputElement>('input[name="name"]')!;
                  input.setCustomValidity("Choose a different project name.");
                  input.reportValidity();
                  return;
                }
                wait({ before: w, project: name });
                action({ work: { kind: "project", name, repo } });
              }}
            >
              <RepositoryField query={query} repos={w.repos} choose={choose} />
              <label>
                Project name
                <input
                  name="name"
                  placeholder={suggested}
                  onInput={(e) => e.currentTarget.setCustomValidity("")}
                  required={!suggested}
                  pattern=".*\S.*"
                  maxLength={100}
                />
              </label>
              <button className="primary" disabled={busy || (!!query.trim() && !suggested)}>
                Create project
              </button>
            </form>
            <GithubSetup {...props} />
          </>
        ) : panel === "task" && destination ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const title = String(f.get("title")).trim();
              if (!title) return;
              if (
                destination.github &&
                !confirm(
                  "Create a GitHub issue in " +
                    destination.repo +
                    " with this title and description?",
                )
              )
                return;
              wait({ before: w });
              action({
                work: {
                  kind: "task",
                  project: destination.id,
                  github: destination.github,
                  type: taskTypes.find((t) => t === f.get("type")),
                  title,
                  description: String(f.get("description")).trim(),
                },
              });
            }}
          >
            <label>Project{picker(false)}</label>
            {destination.github && <b>{destination.repo}</b>}
            <label>
              Title
              <input required name="title" pattern=".*\S.*" maxLength={200} />
            </label>
            <TypePicker action={action} />
            <label>
              Description
              <textarea name="description" rows={5} maxLength={6000} />
            </label>
            <button disabled={busy} className="primary">
              {destination.github ? "Create task and GitHub issue" : "Create task"}
            </button>
          </form>
        ) : (
          task && (
            <>
              <p>
                {project?.name} · #{task.id}
              </p>
              {task.creating && (
                <p className="pm-unconfirmed" role="status">
                  Issue creation is unconfirmed. Check GitHub before creating another task.
                </p>
              )}
              {task.issue && (
                <a href={task.issue} target="_blank" rel="noreferrer">
                  <Github />
                  Open issue
                  <ArrowUpRight />
                </a>
              )}
              <div className="prose">{task.description}</div>
              <TypePicker task={task} action={action} />
              <label className="pm-associate">
                Linked factory run
                <select
                  value={task.run ?? ""}
                  onChange={(e) =>
                    action({ work: { kind: "link", id: task.id, run: e.target.value } })
                  }
                >
                  <option value="">No linked run</option>
                  {task.run && !data.cards?.some((r) => r.id === task.run) && (
                    <option value={task.run}>#{task.run}</option>
                  )}
                  {data.cards?.map((r) => (
                    <option key={r.id} value={r.id}>
                      {keyOf(r)} · {r.title}
                    </option>
                  ))}
                </select>
              </label>
              {task.run && (
                <a href={"#run/" + task.run}>
                  Open linked run
                  <ArrowUpRight />
                </a>
              )}
              {data.cards
                ?.filter((r) => r.id === task.run)
                .map((r) => (
                  <section className="pm-run" key={r.id}>
                    <strong>
                      {r.stage} · {r.title}
                    </strong>
                    <Evidence run={r} />
                  </section>
                ))}
              <form
                ref={updateForm}
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  const text = String(f.get("text")).trim();
                  const move =
                    edit && edit.from === task.status && edit.from !== edit.status
                      ? edit
                      : undefined;
                  if (!move && !text) return;
                  wait({ before: w, note: text, status: move?.status });
                  action({ work: { kind: "update", id: task.id, text, ...move } });
                }}
              >
                <label>
                  Status
                  <select
                    key={task.status}
                    disabled={busy}
                    name="status"
                    value={edit?.from === task.status ? edit.status : task.status}
                    onChange={(e) =>
                      setEdit({ from: task.status, status: e.target.value as Status })
                    }
                  >
                    {columns.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
                {edit && edit.from !== task.status && (
                  <p role="status">
                    Status changed to {task.status}. Choose a status again or save just the note.
                  </p>
                )}
                <label>
                  Update
                  <textarea disabled={busy} name="text" rows={3} maxLength={4000} />
                </label>
                <button className="primary" disabled={busy}>
                  Save update
                </button>
              </form>
              <small>Updates</small>
              {[...task.updates].reverse().map((u, i) => (
                <div className="pm-update" key={i}>
                  <time>{dateTime(u.at)}</time>
                  <div className="prose">{u.text}</div>
                </div>
              ))}
            </>
          )
        )}
        {w.error && <p role="alert">{w.error}</p>}
      </dialog>
    </section>
  );
}

function FactoryTask({ data, action }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [ready, setReady] = useState(false);
  const [pending, wait] = useState(false);
  useEffect(() => {
    if (data.error || data.sent) wait(false);
  }, [data.sent, data.error]);
  const label = ready ? "Create issue and start agent" : "Create issue";
  return (
    <>
      <button onClick={() => dialog.current?.showModal()}>New factory task</button>
      <dialog ref={dialog} aria-label="New factory task">
        <button onClick={() => dialog.current?.close()}>Close</button>
        {data.sent ? (
          <a href={data.sent} target="_blank" rel="noreferrer">
            Open created issue ↗
          </a>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (pending || !confirm(label + " in " + data.meta.name + "?")) return;
              const form = new FormData(e.currentTarget);
              wait(true);
              action({
                factoryTask: {
                  title: String(form.get("title")).trim(),
                  description: String(form.get("description")),
                  ready,
                },
              });
            }}
          >
            <label>
              Title
              <input name="title" required pattern=".*\S.*" maxLength={200} />
            </label>
            <label>
              Description
              <textarea name="description" rows={5} maxLength={6000} />
            </label>
            <label className="pm-mode">
              <input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} />
              Ready for agent
            </label>
            <button className="primary" disabled={pending}>
              {pending ? "Creating…" : label}
            </button>
            {data.error && <p role="alert">{data.error}</p>}
          </form>
        )}
      </dialog>
    </>
  );
}
