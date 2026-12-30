import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type Action =
  | { kind: "answer"; issue: number; questionId: string; question: string; answer: string }
  | { kind: "issue"; title: string; description: string; ready: boolean };
type Note = {
  id: string;
  body: string;
  createdAt: string;
  author?: { login: string; __typename: string };
};
type Review = Note & { state: string; submittedAt: string; comments: { nodes: Note[] } };
type Issue = {
  id: string;
  number: number;
  state: string;
  labels: { nodes: { name: string }[] };
  comments: { nodes: Note[] };
  closedByPullRequestsReferences: {
    nodes: { headRefName: string; comments: { nodes: Note[] }; reviews: { nodes: Review[] } }[];
  };
};

const unavailable =
  "Factory bot login unavailable or expired. Keep the draft and check GitHub before retrying.";
async function bot(query: string, variables: object) {
  const root = dirname(process.env.AGENTS_ENV_FILE || join(homedir(), ".config/agents/env"));
  const dir = join(root, "factory-github-app/gh");
  if (!existsSync(join(dir, "hosts.yml"))) throw Error(unavailable);
  try {
    const proc = Bun.spawn(["gh", "api", "graphql", "--hostname", "github.com", "--input", "-"], {
      env: {
        PATH: process.env.PATH,
        HOME: homedir(),
        GH_CONFIG_DIR: dir,
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
      },
      stdin: Buffer.from(JSON.stringify({ query, variables })),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 15000,
    });
    const result = await new Response(proc.stdout).json();
    if ((await proc.exited) || result.errors || !result.data) throw Error();
    return result.data;
  } catch {
    throw Error(unavailable);
  }
}
const query = `query($owner:String!,$name:String!,$number:Int!,$answer:Boolean!){
 repository(owner:$owner,name:$name){
 id databaseId nameWithOwner
 label(name:"ready-for-agent") @skip(if:$answer){id}
 issue(number:$number) @include(if:$answer){
 id number state labels(first:100){nodes{name}}
 comments(last:50){nodes{id body createdAt author{login __typename}}}
 closedByPullRequestsReferences(first:5,includeClosedPrs:true){nodes{
 headRefName comments(last:50){nodes{id body createdAt author{login __typename}}}
 reviews(last:30){nodes{id body state submittedAt author{login __typename} comments(first:30){nodes{id body createdAt author{login __typename}}}}}
 }}
 }
 }
}`;
function clean(s: string) {
  return s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replaceAll("\r\n", "\n")
    .trim();
}
function answer(issue: Issue, action: Extract<Action, { kind: "answer" }>, rules: string) {
  const prefix = rules.match(/^export T3_ANSWER_RULE=.*?"([^"\r\n]+ answered in T3:)"/m)?.[1];
  if (!prefix) throw Error("Factory answer format unavailable.");
  if (
    !issue?.id ||
    issue.number !== action.issue ||
    issue.state !== "OPEN" ||
    !issue.labels.nodes.some((l) => ["needs-info", "ready-for-human"].includes(l.name))
  )
    throw Error("Issue is no longer waiting.");
  const marker = "<!-- factory:handover -->";
  const notes = issue.comments.nodes.map((n) => ({ ...n, pr: false }));
  for (const pr of issue.closedByPullRequestsReferences.nodes) {
    const own = pr.headRefName
      .split("/")
      .at(-1)
      ?.startsWith("issue-" + issue.number + "-");
    const reviews = pr.reviews.nodes
      .filter((r) => r.state !== "PENDING")
      .flatMap((r) => [
        ...(r.state === "COMMENTED" && !r.body.trim() ? [] : [{ ...r, createdAt: r.submittedAt }]),
        ...r.comments.nodes,
      ]);
    for (const n of [...pr.comments.nodes, ...reviews]) {
      const ref = n.body.match(/<!-- factory:(?:answer|question)-for (\d+) -->/)?.[1];
      if (ref ? Number(ref) === issue.number : own) notes.push({ ...n, pr: true });
    }
  }
  const handover = notes
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .findLast((n) => n.body.includes(marker));
  const question = clean(action.question);
  if (
    !handover ||
    handover.id !== action.questionId ||
    !question ||
    question !== clean(handover.body)
  )
    throw Error("Question changed. Reload before sending.");
  if (
    notes.some(
      (n) =>
        n.createdAt > handover.createdAt &&
        !n.body.includes(marker) &&
        !n.body.includes("<!-- factory:evidence -->") &&
        (n.author?.__typename !== "Bot" ||
          n.body.startsWith(prefix) ||
          (!n.pr && n.author.login === handover.author?.login)),
    )
  )
    throw Error("Question already answered. Reload before sending.");
  const reply = action.answer.trim();
  if (!reply || /<!--\s*factory:/i.test(reply))
    throw Error("Enter an answer without factory markers.");
  return `${prefix}\n\n${question.replace(/^/gm, "> ")}\n\n${reply}\n\n<!-- factory:answer-for ${issue.number} -->`;
}

export async function factoryWrite(
  target: { repo: string; id: number },
  action: Action,
  allowed: () => boolean,
  gh = bot,
  rules?: string,
): Promise<string> {
  if (process.env.FACTORY_WRITES !== "1") throw Error("Factory writes disabled.");
  if (!Number.isSafeInteger(target.id) || target.id <= 0 || !/^[-\w]+\/[\w.-]+$/.test(target.repo))
    throw Error("Invalid repository.");
  const [owner, name] = target.repo.split("/");
  const isAnswer = action.kind === "answer";
  if (
    isAnswer
      ? !Number.isSafeInteger(action.issue) || action.issue <= 0
      : action.kind !== "issue" || !action.title.trim() || typeof action.ready !== "boolean"
  )
    throw Error("Invalid factory action.");
  const { repository: r } = await gh(query, {
    owner,
    name,
    number: isAnswer ? action.issue : 1,
    answer: isAnswer,
  });
  if (
    !r?.id ||
    r.databaseId !== target.id ||
    r.nameWithOwner?.toLowerCase() !== target.repo.toLowerCase()
  )
    throw Error("Factory repository changed.");
  const write = (mutation: string, input: object) => {
    if (!allowed()) throw Error("Access changed. Nothing was sent.");
    return gh(mutation, { input });
  };
  let url: string;
  if (isAnswer) {
    const body = answer(
      r.issue,
      action,
      rules ??
        (await Bun.file(join(process.env.FACTORY_PATH!, "lib.sh"))
          .text()
          .catch(() => "")),
    );
    const result = await write(
      "mutation($input:AddCommentInput!){addComment(input:$input){commentEdge{node{url}}}}",
      { subjectId: r.issue.id, body },
    );
    url = result.addComment?.commentEdge?.node?.url;
  } else {
    if (action.ready && !r.label?.id) throw Error("Missing ready-for-agent label.");
    const result = await write(
      "mutation($input:CreateIssueInput!){createIssue(input:$input){issue{url}}}",
      {
        repositoryId: r.id,
        title: action.title.trim(),
        body: action.description,
        ...(action.ready ? { labelIds: [r.label.id] } : {}),
      },
    );
    url = result.createIssue?.issue?.url;
  }
  if (!url?.startsWith("https://github.com/" + r.nameWithOwner + "/issues/"))
    throw Error("Check GitHub before retrying. No issue link returned.");
  return url;
}
