import type { Database } from "bun:sqlite";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { taskType, run, type Factory, type Run } from "../../packages/protocol";

const labels: Record<string, [string, string]> = {
  "needs-info": ["Needs info", "More information requested."],
  "ready-for-human": ["Human review", "Ready for a human decision."],
  "ci-wait": ["CI", "Waiting for checks."],
  "agent-working": ["Engineering", "An agent claimed the issue."],
  "ready-for-agent": ["Queued", "Ready for an agent to claim."],
};
const query = (
  generic: boolean,
) => `query($owner:String!, $name:String!, $after:String, $backfill:Boolean!, $since:DateTime) {
  repository(owner:$owner,name:$name) {
    databaseId
    open:issues(first:100,states:OPEN${generic ? "" : ",labels:" + JSON.stringify(Object.keys(labels))},orderBy:{field:UPDATED_AT,direction:DESC}) @skip(if:$backfill) {totalCount nodes{...work}}
    closed:issues(first:100,after:$after,filterBy:{since:$since},states:CLOSED,orderBy:{field:UPDATED_AT,direction:DESC}) {pageInfo{hasNextPage endCursor} nodes{...work}}
  }
}
fragment work on Issue {
  number title updatedAt labels(first:20){nodes{name}}
  timelineItems(last:50,itemTypes:[LABELED_EVENT]){nodes{...on LabeledEvent{createdAt label{name}}}}
  comments(last:50){nodes{id createdAt body author{login}}}
  closedByPullRequestsReferences(first:3,includeClosedPrs:true){nodes{
    number state headRefName mergedAt commits(last:1){nodes{commit{statusCheckRollup{state}}}} body comments(last:50){nodes{id createdAt body author{login}}}
  }}
}`;

type Note = { id?: string; body: string; createdAt: string; author?: { login: string } | null };
type Issue = {
  number: number;
  title: string;
  updatedAt: string;
  labels: { nodes: { name: string }[] };
  timelineItems: { nodes: { label: { name: string }; createdAt: string }[] };
  comments: { nodes: Note[] };
  closedByPullRequestsReferences: {
    nodes: {
      number: number;
      headRefName: string;
      state: string;
      commits?: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
      mergedAt: string | null;
      body: string;
      comments: { nodes: Note[] };
    }[];
  };
};

type Event = Run["events"][number];
function byTime(a: Event, b: Event) {
  return (a.at ?? "9999").localeCompare(b.at ?? "9999");
}
function timeline(events: Run["events"]) {
  events.sort(byTime);
  return events.map((e, i) => {
    const next = events[i + 1]?.at;
    return e.at && next ? { ...e, duration: (Date.parse(next) - Date.parse(e.at)) / 1000 } : e;
  });
}

function runsFor(issue: Issue, closed: boolean, base: string, generic = false): Run[] {
  const { number, title } = issue;
  const tags = issue.labels.nodes.map((l) => l.name);
  const past = issue.timelineItems.nodes.map((e) => e.label.name);
  const prs = issue.closedByPullRequestsReferences.nodes;
  const matching = generic
    ? prs
    : prs.filter((p) => p.headRefName.split("/").at(-1)?.startsWith(`issue-${number}-`));
  const own = matching.find((p) => p.state === "OPEN") ?? matching[0] ?? prs[0];
  const stage = closed
    ? "Merged"
    : (labels[Object.keys(labels).find((l) => tags.includes(l)) ?? ""]?.[0] ??
      (generic ? (own?.state === "OPEN" ? "Review" : "Queued") : undefined));
  if (!stage) return [];
  const held = stage === "Needs info" || stage === "Human review";
  const events: Run["events"] = issue.timelineItems.nodes.flatMap(({ label, createdAt }) =>
    Object.hasOwn(labels, label.name)
      ? [{ stage: labels[label.name]![0], text: labels[label.name]![1], at: createdAt }]
      : [],
  );
  const claim = events.find((e) => e.stage === "Engineering")?.at;
  const comments = [
    ...issue.comments.nodes,
    ...prs.flatMap((p) =>
      p.comments.nodes.filter((c) => {
        const owner = c.body.match(/<!-- factory:question-for (\d+) -->/)?.[1];
        return owner ? owner === String(number) : p === own;
      }),
    ),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const notes = comments.filter((c) => c.body.includes("<!-- factory:handover -->"));
  const plain = (c: Note) => c.body.replace(/<!--[\s\S]*?-->/g, "").trim();
  const update = comments.findLast(
    (c) =>
      (c.author?.login.endsWith("-factory-agent") ||
        c.body.includes("<!-- factory:handover -->") ||
        /^VERDICT:/m.test(c.body)) &&
      !/^(?:.+ answered in T3:|<!-- factory:(?:assumptions|evidence) -->)/.test(c.body) &&
      plain(c),
  );
  const question = held ? notes.at(-1) : undefined;
  const waiting = !!question;
  const summary = update && plain(update);
  const note =
    summary?.match(/^VERDICT:.+/m)?.[0] ??
    summary
      ?.replace(/^(?:#+ .*|\*{0,2}(?:Reviewer|Reviewed head|Head SHA):.*|[-=]{3,})$/gim, "")
      .trim();
  const lines =
    notes
      .at(-1)
      ?.body.split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith("<!--")) ?? [];
  const pick = (lines.find((l) => l.startsWith("**My pick:**")) ?? lines[0])
    ?.replaceAll("**", "")
    .slice(0, 500);
  const lane = past.includes("local-model")
    ? "local"
    : past.includes("desktop")
      ? "desktop"
      : past.includes("design")
        ? "designer"
        : claim
          ? "engineer"
          : undefined;
  return (closed ? matching.filter((p) => p.mergedAt) : [own]).map((p) => {
    const pr = p ? `${base}/pull/${p.number}` : undefined;
    const merged = closed ? (p?.mergedAt ?? undefined) : undefined;
    const reviews = p?.comments.nodes.filter((c) => /^VERDICT:/m.test(c.body)) ?? [];
    const history = [...events];
    for (const review of reviews)
      history.push({
        stage: "Review",
        text: review.body.match(/^VERDICT:.*/m)![0],
        worker: "Reviewer",
        at: review.createdAt,
      });
    history.sort(byTime);
    const last = history.at(-1);
    const currentStage =
      stage === "Engineering" && last?.stage === "Review" && /VERDICT:\s*APPROVE/.test(last.text)
        ? "Review"
        : stage;
    if (merged && p) history.push({ stage, text: `Merged #${p.number}`, at: merged });
    else if (history.at(-1)?.stage !== currentStage)
      history.push({ stage: currentStage, text: currentStage, at: issue.updatedAt });
    if (question)
      history[history.length - 1] = {
        stage,
        text: plain(question),
        gate: true,
        at: question.createdAt,
      };
    const raw = p?.body
      ?.split(/^## Agent run\r?$/m)
      .at(-1)
      ?.match(/^<!-- agent-run (\{.*\})\s*-->\s*$/m)?.[1];
    type Agent = {
      models?: string[];
      name: string;
      agent: string;
      costUsd?: number;
      turns?: number;
    };
    let agents: Agent[] = [];
    if (raw) {
      try {
        const rows = JSON.parse(raw).agents;
        if (Array.isArray(rows)) agents = rows;
      } catch {
        agents = [];
      }
    }
    const main = agents.find((a) => a?.name === "main");
    const billed = agents.filter((a) => a?.agent !== "delegated");
    const priced = billed.length > 0 && billed.every((a) => Number.isFinite(a?.costUsd));
    return run.parse({
      id: merged && p && p !== own ? `${number}-${p.number}` : String(number),
      title,
      stage: currentStage,
      type:
        tags.includes("design") || lane === "designer"
          ? "Design"
          : tags.includes("bug")
            ? "Bug fix"
            : tags.includes("feature")
              ? "Feature"
              : taskType(title),
      lane,
      model:
        Array.isArray(main?.models) && typeof main.models.at(-1) === "string"
          ? main.models.at(-1)
          : undefined,
      workers: agents.map((a) => a?.name).filter((n) => typeof n === "string"),
      updated: issue.updatedAt,
      waitingSince: question?.createdAt,
      questionId: question?.id ?? question?.createdAt,
      parked: held && !waiting,
      merged,
      issue: `${base}/issues/${number}`,
      pr,
      branch: p?.headRefName,
      checks: pr && pr + "/checks",
      ci: p?.commits?.nodes[0]?.commit.statusCheckRollup?.state,
      note: note?.slice(0, 500),
      noteAt: update?.createdAt,
      waiting: waiting ? (pick ?? stage) : undefined,
      events: timeline(history),
      cost: priced ? billed.reduce((v, a) => v + a.costUsd!, 0) : undefined,
      turns: Number.isFinite(main?.turns) ? main?.turns : undefined,
      rounds: p ? reviews.length : undefined,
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

function cache(db: Database, repo: string, warnings: string[]) {
  db.run(
    "CREATE TABLE IF NOT EXISTS source_cache (key TEXT PRIMARY KEY, updated INTEGER, data TEXT, stale INTEGER)",
  );
  return async function cached<T>(
    source: string,
    ttl: number,
    pull: (previous: T) => Promise<T>,
    empty: T,
  ): Promise<T> {
    const key = repo + ":" + source;
    const row = db.query("SELECT * FROM source_cache WHERE key=?").get(key) as {
      updated: number;
      data: string;
      stale: number;
    } | null;
    let data: T = row ? JSON.parse(row.data) : empty;
    let stale = row?.stale;
    if (!row || Date.now() - row.updated > (stale ? 60000 : ttl)) {
      try {
        data = await pull(data);
        stale = 0;
      } catch {
        stale = 1;
      }
      db.run("INSERT OR REPLACE INTO source_cache VALUES (?,?,?,?)", [
        key,
        Date.now(),
        JSON.stringify(data),
        stale,
      ]);
    }
    if (stale) warnings.push(source + " unavailable. Data may be out of date.");
    return data;
  };
}

export async function detail(path: string, db: Database, r: Run, read = command): Promise<Run> {
  const match = r.issue?.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)$/);
  if (!match) return r;
  const [, owner, name, number] = match;
  const pr = r.pr?.match(/\/pull\/(\d+)$/)?.[1];
  const warnings: string[] = [];
  const cached = cache(db, path + ":" + r.id + ":" + (r.merged ?? "active"), warnings);
  const ttl = r.merged ? Infinity : 60000;
  const notes = await cached<Run["events"]>(
    "GitHub",
    ttl,
    async () => {
      const q = `query($owner:String!, $name:String!) { repository(owner:$owner,name:$name){
      issue(number:${number}){body createdAt comments(last:50){nodes{body createdAt}}}
      ${pr ? `pullRequest(number:${pr}){comments(last:50){nodes{body createdAt}}}` : ""}
    }}`;
      const response = JSON.parse(
        await read(
          "gh",
          "api",
          "graphql",
          "-f",
          "owner=" + owner,
          "-f",
          "name=" + name,
          "-f",
          "query=" + q,
        ),
      );
      if (response.errors) throw Error("Partial response");
      const { issue, pullRequest } = response.data.repository;
      const messages: Run["events"] = [
        { stage: "Request", at: issue.createdAt, text: issue.body || r.title, role: "user" },
      ];
      const comments: Note[] = [...issue.comments.nodes, ...(pullRequest?.comments.nodes ?? [])];
      for (const c of comments) {
        const target = c.body.match(/<!-- factory:question-for (\d+) -->/)?.[1];
        if (target && target !== number) continue;
        if (c.body.includes("<!-- factory:handover -->"))
          messages.push({ stage: "Handover", gate: true, at: c.createdAt, text: c.body });
        else if (/^VERDICT:/m.test(c.body))
          messages.push({ stage: "Review", worker: "Reviewer", at: c.createdAt, text: c.body });
      }
      return messages;
    },
    [],
  );
  const id = r.thread?.match(/^https:\/\/app\.t3\.codes\/threads\/[^/]+\/([\w%:-]+)$/)?.[1];
  const thread = id
    ? await cached<Run["events"]>(
        "T3 messages v2 " + id,
        ttl,
        async () => {
          const { messages, error } = JSON.parse(
            await read(
              "t3",
              "thread",
              "show",
              decodeURIComponent(id),
              "--messages",
              "100",
              "--json",
            ),
          );
          if (error) throw Error("Thread unavailable");
          type Message = {
            role: string;
            text: string;
            timestamp?: string;
            createdAt?: string;
            updatedAt?: string;
          };
          return messages.flatMap((m: Message) => {
            if (
              !["user", "assistant"].includes(m.role) ||
              typeof m.text !== "string" ||
              !m.text.trim()
            )
              return [];
            const date = m.timestamp ?? m.createdAt ?? m.updatedAt;
            return [
              {
                stage: "Thread",
                role: m.role,
                text: m.text,
                at: date && Number.isFinite(Date.parse(date)) ? date : undefined,
              },
            ];
          });
        },
        [],
      )
    : [];
  const evidence = notes.filter(
    (n) => !n.gate || !r.waitingSince || (n.at && n.at < r.waitingSince),
  );
  const stages = r.events.filter(
    (e) => !evidence.some((n) => n.at === e.at && (n.stage === e.stage || (n.gate && e.gate))),
  );
  return {
    ...r,
    events: [
      ...timeline([...stages, ...evidence]),
      ...thread,
      ...warnings.map((text) => ({
        stage: "Source",
        text: text.split(" ")[0] + " messages could not be refreshed.",
      })),
    ],
  };
}

async function localReports(sessions: string, path: string, base: string, read: typeof command) {
  const proposals: NonNullable<Factory["proposals"]> = [];
  const rows: Run[] = [];
  const windows: { start: string; end: string }[] = [];
  const evaluations = join(sessions, "evaluations");
  const files = await readdir(evaluations).catch(() => []);
  const merges = new Map<string, string>();
  if (files.some((f) => f.endsWith("-metrics.json"))) {
    const log = await read(
      "git",
      "-C",
      path,
      "log",
      "--first-parent",
      "--pretty=%cI %s",
      "origin/dev",
    ).catch(() => "");
    for (const [, date, pr, issue] of log.matchAll(
      /^(\S+) Merge pull request #(\d+) from \S+\/issue-(\d+)-/gm,
    ))
      merges.set(`${issue}-${pr}`, new Date(date!).toISOString());
  }
  for (const file of files.filter((f) => f.endsWith("-metrics.json"))) {
    const data = await Bun.file(join(evaluations, file))
      .json()
      .catch(() => null);
    if (!Array.isArray(data?.agents?.prs)) continue;
    const initial = rows.length;
    for (const p of data.agents.prs) {
      const merged = merges.get(`${p?.issue}-${p?.pr}`);
      if (!merged) continue;
      const row = run.safeParse({
        id: String(p.issue) + "-" + p.pr,
        title: "PR #" + p.pr,
        stage: "Merged",
        historyOnly: true,
        merged,
        issue: base + "/issues/" + p.issue,
        pr: base + "/pull/" + p.pr,
        events: [],
        model: p.model ?? undefined,
        lane: p.lane,
        turns: p.turns ?? undefined,
        hours: p.hours ?? undefined,
        rounds: p.review_rounds ?? undefined,
        handovers: p.handovers ?? undefined,
        cost: p.cost_usd ?? undefined,
      });
      if (row.success) rows.push(row.data);
    }
    if (rows.length - initial === data.agents.prs.length) {
      const report = await Bun.file(join(evaluations, file.replace("-metrics.json", ".md")))
        .text()
        .catch(() => "");
      const window = report.match(/^window: (\S+) to (\S+)/m);
      if (window?.[1] && window[2]) windows.push({ start: window[1], end: window[2] });
    }
  }
  for (const dir of [evaluations, join(sessions, "retros")]) {
    for (const file of (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".md"))) {
      const doc = await Bun.file(join(dir, file))
        .text()
        .catch(() => "");
      const at = doc.match(/^window: .* to (\S+)/m)?.[1];
      const title = doc.match(/^# (.*)/m)?.[1];
      const text = doc
        .split(/^## /m)
        .slice(1)
        .filter((s) =>
          /^(Findings|Filed and commented|Goals|What I found|Carried over|Lessons without)/.test(s),
        )
        .join("\n")
        .trim();
      if (at && Number.isFinite(Date.parse(at)) && title && text)
        proposals.push({ at, title, text });
    }
  }
  return { proposals: proposals.sort((a, b) => b.at.localeCompare(a.at)), rows, windows };
}

export async function readFactory(
  path: string | { repo: string; id: number },
  db: Database,
  read = command,
  sessions = process.env.FACTORY_SESSIONS ?? join(homedir(), ".omp/factory-sessions"),
): Promise<Factory> {
  const generic = typeof path !== "string";
  const repo = generic
    ? path.repo
    : (await read("git", "-C", path, "remote", "get-url", "origin")).match(
        /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/,
      )?.[1];
  if (!repo) throw Error("Expected a GitHub origin for the factory checkout");
  const [owner, name] = repo.split("/") as [string, string];
  const base = "https://github.com/" + repo;
  const warnings: string[] = [];
  const cached = cache(db, repo + ":3", warnings);
  type Page = {
    active: Run[];
    history: Run[];
    truncated: boolean;
    updated?: string;
    coverageStart?: string;
    after?: string;
  };
  const empty: Page = { active: [], history: [], truncated: false };
  async function page(after?: string, since?: string): Promise<Page> {
    const json = JSON.parse(
      await read(
        "gh",
        "api",
        "graphql",
        "-f",
        "owner=" + owner,
        "-f",
        "name=" + name,
        "-F",
        "backfill=" + !!after,
        ...(after ? ["-f", "after=" + after] : []),
        ...(since ? ["-f", "since=" + since] : []),
        "-f",
        "query=" + query(generic),
      ),
    );
    if (json.errors) throw Error("Partial response");
    if (generic && json.data.repository.databaseId !== path.id) throw Error("Repository changed");
    const { open, closed } = json.data.repository;
    return {
      active: after ? [] : open.nodes.flatMap((i: Issue) => runsFor(i, false, base, generic)),
      history: closed.nodes.flatMap((i: Issue) => runsFor(i, true, base, generic)),
      truncated: !!open && open.totalCount > open.nodes.length,
      updated: new Date().toISOString(),
      coverageStart: closed.nodes.at(-1)?.updatedAt,
      after: closed.pageInfo?.hasNextPage ? closed.pageInfo.endCursor : undefined,
    };
  }
  const latest = await cached(
    "GitHub",
    60000,
    async (prior) => {
      const since = prior.updated
        ? new Date(Date.parse(prior.updated) - 300000).toISOString()
        : undefined;
      const next = await page(undefined, since);
      if (!since || next.after) return next;
      const history = new Map([...prior.history, ...next.history].map((r) => [r.pr, r]));
      return {
        ...next,
        history: [...history.values()],
        coverageStart: prior.coverageStart,
        after: prior.after,
      };
    },
    empty,
  );
  if (latest.truncated) warnings.push("Showing the 100 most recently updated open issues.");
  const archive = await cached<Page>(
    "Merge history",
    60000,
    async (prior) => {
      if (!prior.updated || (latest.coverageStart && prior.updated < latest.coverageStart))
        return { ...latest, active: [] };
      if (
        !prior.after ||
        !prior.coverageStart ||
        Date.parse(prior.coverageStart) < Date.now() - 32 * 86400000
      )
        return prior;
      const next = await page(prior.after);
      return { ...next, history: [...prior.history, ...next.history] };
    },
    empty,
  );
  if (
    archive.after &&
    archive.coverageStart &&
    Date.parse(archive.coverageStart) >= Date.now() - 30 * 86400000
  )
    warnings.push("Loading older merges. The 30-day total is still updating.");
  const emptyReports = { rows: [], proposals: [], windows: [] };
  const local = generic
    ? emptyReports
    : await cached("Reports", 300000, () => localReports(sessions, path, base, read), emptyReports);
  let coverageStart = archive.coverageStart ?? latest.coverageStart;
  for (const { start, end } of (local.windows ?? []).sort((a, b) =>
    b.start.localeCompare(a.start),
  )) {
    if (coverageStart && end >= coverageStart && start < coverageStart) coverageStart = start;
  }
  const history = new Map(
    [...local.rows, ...archive.history, ...latest.history].map((r) => [r.pr, r]),
  );
  const runs = [...latest.active];
  const ids = new Set(runs.map((r) => r.id));
  for (const row of history.values()) {
    if (ids.has(row.id)) row.id = row.id.split("-")[0] + "-" + row.pr?.split("/").at(-1);
    ids.add(row.id);
    runs.push(row);
  }
  const links: Record<string, string> = generic
    ? {}
    : await cache(db, repo + ":2", warnings)<Record<string, string>>(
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
  for (const r of runs) {
    if (generic || r.historyOnly) continue;
    const dir = join(sessions, "issue-" + r.id.split("-")[0]);
    if (!r.merged) {
      const markers = [".live", ".parked", ".questions"];
      for (const marker of markers) {
        const stamp = await stat(dir + marker).catch(() => null);
        if (!stamp || stamp.mtimeMs <= Date.parse(r.updated ?? latest.updated ?? "")) continue;
        r.updated = stamp.mtime.toISOString();
        if (marker === ".questions" || r.parked || r.waiting) continue;
        const stage = marker === ".parked" ? "CI" : "Engineering";
        if (stage !== r.stage) {
          r.stage = stage;
          r.events.push({
            stage,
            text: stage === "CI" ? "Waiting for checks." : "Engineer session active.",
            at: r.updated,
          });
        }
      }
    }
    for (const file of r.waiting ? [dir + ".questions", dir + "/thread"] : [dir + "/thread"]) {
      const id = (
        await Bun.file(file)
          .text()
          .catch(() => "")
      ).trim();
      if (Object.hasOwn(links, id)) {
        r.thread = links[id];
        break;
      }
    }
  }
  runs.sort(
    (a, b) =>
      (a.waitingSince ?? "9999").localeCompare(b.waitingSince ?? "9999") ||
      (b.updated ?? "").localeCompare(a.updated ?? ""),
  );
  return {
    name: name.charAt(0).toUpperCase() + name.slice(1),
    newIssue: base + (generic ? "/issues/new" : "/issues/new?labels=ready-for-agent"),
    updated: latest.updated,
    coverageStart,
    proposals: local.proposals,
    costLabel: "List price · USD",
    mergedStage: "Merged",
    stages: ["Queued", "Engineering", "Needs info", "Review", "CI", "Human review", "Merged"],
    edges: [
      ["Queued", "Engineering"],
      ["Engineering", "Needs info"],
      ["Needs info", "Queued"],
      ["Engineering", "Review"],
      ["Review", "Engineering"],
      ["Review", "CI"],
      ["CI", "Engineering"],
      ["CI", "Human review"],
      ["Human review", "Engineering"],
      ["CI", "Merged"],
    ],
    runs,
    warning: warnings.join(" ") || undefined,
  };
}
