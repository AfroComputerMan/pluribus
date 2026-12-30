import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { run, type Factory, type Run } from "../../packages/protocol";

const labels: Record<string, [string, string]> = {
  "needs-info": ["Needs info", "More information requested."],
  "ready-for-human": ["Human review", "Ready for a human decision."],
  "ci-wait": ["CI", "Waiting for checks."],
  "agent-working": ["Engineering", "An agent claimed the issue."],
  "ready-for-agent": ["Queued", "Ready for an agent to claim."],
};
const query = `query($owner:String!, $name:String!) {
  repository(owner:$owner,name:$name) {
    open:issues(first:100,states:OPEN,labels:${JSON.stringify(Object.keys(labels))},orderBy:{field:UPDATED_AT,direction:DESC}) {totalCount nodes{...work}}
    closed:issues(first:100,states:CLOSED,orderBy:{field:UPDATED_AT,direction:DESC}) {nodes{...work}}
  }
}
fragment work on Issue {
  number title labels(first:20){nodes{name}}
  timelineItems(last:50,itemTypes:[LABELED_EVENT]){nodes{...on LabeledEvent{createdAt label{name}}}}
  comments(last:50){nodes{createdAt body}}
  closedByPullRequestsReferences(first:3,includeClosedPrs:true){nodes{
    number headRefName mergedAt body comments(last:50){nodes{createdAt body}}
  }}
}`;

type Note = { body: string; createdAt: string };
type Issue = {
  number: number;
  title: string;
  labels: { nodes: { name: string }[] };
  timelineItems: { nodes: { label: { name: string }; createdAt: string }[] };
  comments: { nodes: Note[] };
  closedByPullRequestsReferences: {
    nodes: {
      number: number;
      headRefName: string;
      mergedAt: string | null;
      body: string;
      comments: { nodes: Note[] };
    }[];
  };
};

function runsFor(issue: Issue, closed: boolean, base: string): Run[] {
  const { number, title } = issue;
  const tags = issue.labels.nodes.map((l) => l.name);
  const stage = closed
    ? "Merged"
    : labels[Object.keys(labels).find((l) => tags.includes(l)) ?? ""]?.[0];
  if (!stage) return [];
  const waiting = stage === "Needs info" || stage === "Human review";
  const events: Run["events"] = issue.timelineItems.nodes.flatMap(({ label, createdAt }) =>
    Object.hasOwn(labels, label.name)
      ? [{ stage: labels[label.name]![0], text: labels[label.name]![1], at: createdAt }]
      : [],
  );
  const claim = events.find((e) => e.stage === "Engineering")?.at;
  if (closed && !claim) return [];
  const prs = issue.closedByPullRequestsReferences.nodes;
  const own =
    prs.find((p) => p.headRefName.split("/").at(-1)?.startsWith(`issue-${number}-`)) ?? prs[0];
  const notes = [
    ...issue.comments.nodes,
    ...prs.flatMap((p) =>
      p.comments.nodes.filter((c) => {
        const owner = c.body.match(/<!-- factory:question-for (\d+) -->/)?.[1];
        return owner ? owner === String(number) : p === own;
      }),
    ),
  ]
    .filter((c) => c.body.includes("<!-- factory:handover -->"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const lines =
    notes
      .at(-1)
      ?.body.split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith("<!--")) ?? [];
  const pick = (lines.find((l) => l.startsWith("**My pick:**")) ?? lines[0])
    ?.replaceAll("**", "")
    .slice(0, 500);
  const lane =
    ["local-model", "desktop", "design"].find((l) => tags.includes(l)) ??
    (claim ? "engineer" : undefined);
  return (closed ? prs.filter((p) => p.mergedAt) : [own]).map((p) => {
    const merged = closed ? (p?.mergedAt ?? undefined) : undefined;
    const history = [...events];
    if (merged && p) history.push({ stage, text: `Merged #${p.number}`, at: merged });
    else if (history.at(-1)?.stage !== stage) history.push({ stage, text: stage });
    if (waiting)
      history[history.length - 1] = {
        stage,
        text: pick ?? stage,
        gate: true,
        at: notes.at(-1)?.createdAt ?? history.at(-1)?.at,
      };
    const raw = p?.body?.match(/^<!-- agent-run (\{.*\})\s*-->\s*$/m)?.[1];
    type Agent = { name: string; agent: string; costUsd?: number; turns?: number };
    let agents: Agent[] = [];
    if (raw) {
      try {
        agents = JSON.parse(raw).agents.filter((a: Agent) => a.agent !== "delegated");
      } catch {
        agents = [];
      }
    }
    const main = agents.find((a) => a?.name === "main");
    const priced = agents.length > 0 && agents.every((a) => Number.isFinite(a?.costUsd));
    return run.parse({
      id: merged && p && p !== own ? `${number}-${p.number}` : String(number),
      title,
      stage,
      lane,
      merged,
      issue: `${base}/issues/${number}`,
      pr: p ? `${base}/pull/${p.number}` : undefined,
      waiting: waiting ? (pick ?? stage) : undefined,
      events: history,
      cost: priced ? agents.reduce((v, a) => v + a.costUsd!, 0) : undefined,
      turns: Number.isFinite(main?.turns) ? main?.turns : undefined,
      rounds: p?.comments.nodes.filter((c) => /^VERDICT:/m.test(c.body)).length,
      hours: claim && merged ? (Date.parse(merged) - Date.parse(claim)) / 3600000 : undefined,
      handovers: notes.filter((c) => !c.body.includes("<!-- factory:class align -->")).length,
    });
  });
}

async function command(...cmd: string[]) {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", timeout: 45000 });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw Error("Source unavailable");
  return out.trim();
}

export async function kira(path: string, db: Database, read = command): Promise<Factory> {
  const remote = await read("git", "-C", path, "remote", "get-url", "origin");
  const repo = remote.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
  if (!repo) throw Error("Expected a GitHub origin for the factory checkout");
  const [owner, name] = repo.split("/") as [string, string];
  const base = "https://github.com/" + repo;
  const warnings: string[] = [];
  db.run(
    "CREATE TABLE IF NOT EXISTS kira_cache (key TEXT PRIMARY KEY, updated INTEGER, data TEXT, stale INTEGER)",
  );
  async function cached<T>(
    source: string,
    ttl: number,
    pull: () => Promise<T>,
    empty: T,
  ): Promise<T> {
    const key = repo + ":" + source;
    const row = db.query("SELECT * FROM kira_cache WHERE key=?").get(key) as {
      updated: number;
      data: string;
      stale: number;
    } | null;
    let data: T = row ? JSON.parse(row.data) : empty;
    let stale = row?.stale;
    if (!row || Date.now() - row.updated > (stale ? 60000 : ttl)) {
      try {
        data = await pull();
        stale = 0;
      } catch {
        stale = 1;
      }
      db.run("INSERT OR REPLACE INTO kira_cache VALUES (?,?,?,?)", [
        key,
        Date.now(),
        JSON.stringify(data),
        stale,
      ]);
    }
    if (stale) warnings.push(source + " unavailable. Data may be out of date.");
    return data;
  }
  const { runs, truncated } = await cached(
    "GitHub",
    300000,
    async () => {
      const json = JSON.parse(
        await read(
          "gh",
          "api",
          "graphql",
          "-f",
          "owner=" + owner,
          "-f",
          "name=" + name,
          "-f",
          "query=" + query,
        ),
      );
      if (json.errors) throw Error("Partial response");
      const { open, closed } = json.data.repository;
      const active: Run[] = open.nodes.flatMap((i: Issue) => runsFor(i, false, base));
      const history: Run[] = closed.nodes.flatMap((i: Issue) => runsFor(i, true, base));
      return {
        runs: [...active, ...new Map(history.map((r) => [r.pr, r])).values()],
        truncated: open.totalCount > open.nodes.length,
      };
    },
    { runs: [] as Run[], truncated: false },
  );
  if (truncated) warnings.push("Showing the 100 most recently updated open issues.");
  const links = await cached<Record<string, string>>(
    "T3",
    600000,
    async () => {
      const threads: { threadId: string; link: string }[] = JSON.parse(
        await read("t3", "thread", "list", "--project", path, "--json"),
      );
      return Object.fromEntries(
        threads
          .filter((t) => /^https:\/\/app\.t3\.codes\/threads\//.test(t.link))
          .map((t) => [t.threadId, t.link]),
      );
    },
    {},
  );
  const sessions = process.env.FACTORY_SESSIONS ?? join(homedir(), ".omp/factory-sessions");
  for (const r of runs) {
    const dir = join(sessions, "issue-" + r.id.split("-")[0]);
    for (const file of r.waiting ? [dir + ".questions", dir + "/thread"] : [dir + "/thread"]) {
      const id = await Bun.file(file)
        .text()
        .catch(() => "");
      if (Object.hasOwn(links, id.trim())) {
        r.thread = links[id.trim()];
        break;
      }
    }
  }
  return {
    name: name.charAt(0).toUpperCase() + name.slice(1),
    newIssue: base + "/issues/new?labels=ready-for-agent",
    stages: ["Queued", "Engineering", "Needs info", "CI", "Human review", "Merged"],
    edges: [
      ["Queued", "Engineering"],
      ["Engineering", "Needs info"],
      ["Needs info", "Queued"],
      ["Engineering", "CI"],
      ["CI", "Engineering"],
      ["CI", "Human review"],
      ["Human review", "Engineering"],
      ["CI", "Merged"],
    ],
    runs,
    warning: warnings.join(" ") || undefined,
  };
}
