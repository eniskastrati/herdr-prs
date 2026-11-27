// GitHub data through the `gh` CLI, for every host it is logged in to (github.com, GHE).
import { exec, readTextFile, home, appHome } from "herdr";
import { readdir } from "fs/promises";

const AVATARS = "cache/prs/avatars";

export async function hosts() {
  const text = await readTextFile(`${home()}/.config/gh/hosts.yml`).catch(() => null);
  const found = (text ?? "").split("\n").map(l => /^([^\s#][^:]*):\s*$/.exec(l)?.[1]).filter(Boolean);
  return found.length ? found : ["github.com"];
}

export async function graphql(host, query, vars = {}) {
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const r = await exec("gh", args, { timeout: 60000 });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch {}
  if (r.code !== 0 || !out?.data) throw new Error(out?.errors?.[0]?.message || r.stderr.trim() || `gh exited ${r.code}`);
  return out.data;
}

export async function rest(host, path) {
  const r = await exec("gh", ["api", "--hostname", host, "--paginate", "--slurp", path], { timeout: 60000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.code}`);
  return JSON.parse(r.stdout).flat();
}

// ---- lists ----

const PR_FIELDS = `
  ... on PullRequest {
    id number title url isDraft state createdAt updatedAt additions deletions changedFiles
    mergeable reviewDecision headRefName baseRefName
    repository { nameWithOwner }
    author { login avatarUrl(size: 40) }
    labels(first: 10) { nodes { name color } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  }`;

const ISSUE_FIELDS = `
  ... on Issue {
    id number title url state createdAt updatedAt
    repository { nameWithOwner }
    author { login avatarUrl(size: 40) }
    labels(first: 10) { nodes { name color } }
    comments { totalCount }
    assignees(first: 5) { nodes { login avatarUrl(size: 40) } }
  }`;

async function search(host, q, fields, first = 50) {
  const data = await graphql(host, `query($q: String!) { search(query: $q, type: ISSUE, first: ${first}) { issueCount nodes { ${fields} } } }`, { q });
  return data.search.nodes.filter(n => n?.number).map(n => normalize(host, n));
}

function normalize(host, n) {
  return {
    ...n, host, key: `${host}/${n.repository.nameWithOwner}#${n.number}`,
    repo: n.repository.nameWithOwner,
    labels: n.labels?.nodes ?? [],
    checks: n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
  };
}

// One search per section, so each can show as soon as it's back. "others" needs the repos
// from the PRs you authored or review; it runs on what the last load knew and again if they changed.
const QUERIES = {
  prs: {
    authored: () => "is:pr is:open archived:false author:@me sort:updated-desc",
    review: () => "is:pr is:open archived:false review-requested:@me sort:updated-desc",
    others: (repos) => repos.length ? `is:pr is:open archived:false sort:updated-desc ${repos.map(r => `repo:${r}`).join(" ")}` : null,
  },
  issues: {
    assigned: () => "is:issue is:open archived:false assignee:@me sort:updated-desc",
    created: () => "is:issue is:open archived:false author:@me sort:updated-desc",
    mentioned: () => "is:issue is:open archived:false mentions:@me sort:updated-desc",
  },
};

export async function loadSection(host, view, id, repos = []) {
  const q = QUERIES[view][id](repos);
  return q ? search(host, q, view === "prs" ? PR_FIELDS : ISSUE_FIELDS, id === "others" ? 30 : 50) : [];
}

// ---- details ----

const ACTOR = `author { login avatarUrl(size: 40) }`;

export async function loadPull(host, repo, number) {
  const [owner, name] = repo.split("/");
  const data = await graphql(host, `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      viewerDefaultMergeMethod squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
      pullRequest(number: $number) {
        id number title url body state isDraft merged mergeable mergeStateStatus createdAt updatedAt
        additions deletions changedFiles headRefName baseRefName isCrossRepository
        headRepositoryOwner { login } ${ACTOR}
        labels(first: 20) { nodes { name color } }
        assignees(first: 10) { nodes { login avatarUrl(size: 40) } }
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login avatarUrl(size: 40) } ... on Team { name } } } }
        latestReviews(first: 20) { nodes { state ${ACTOR} } }
        files(first: 100) { nodes { path viewerViewedState } }
        commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100) { totalCount nodes {
          __typename
          ... on CheckRun { name conclusion status detailsUrl }
          ... on StatusContext { context state targetUrl }
        } } } } } }
        timelineItems(last: 60, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, REVIEW_REQUESTED_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT]) { nodes {
          __typename
          ... on IssueComment { body createdAt url ${ACTOR} }
          ... on PullRequestReview { body state submittedAt url ${ACTOR} comments { totalCount } }
          ... on PullRequestCommit { commit { oid messageHeadline committedDate author { name user { login avatarUrl(size: 40) } } } }
          ... on HeadRefForcePushedEvent { createdAt actor { login } }
          ... on ReviewRequestedEvent { createdAt actor { login } requestedReviewer { ... on User { login } ... on Team { name } } }
          ... on MergedEvent { createdAt actor { login } }
          ... on ClosedEvent { createdAt actor { login } }
          ... on ReopenedEvent { createdAt actor { login } }
          ... on ReadyForReviewEvent { createdAt actor { login } }
          ... on ConvertToDraftEvent { createdAt actor { login } }
        } }
      }
    }
  }`, { owner, name, number });
  const r = data.repository, pr = r.pullRequest;
  const commit = pr.commits.nodes[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts?.nodes ?? [];
  return {
    ...pr, host, repo, kind: "pr",
    mergeMethod: r.viewerDefaultMergeMethod,
    labels: pr.labels.nodes, assignees: pr.assignees.nodes,
    requested: pr.reviewRequests.nodes.map(n => n.requestedReviewer).filter(Boolean),
    reviews: pr.latestReviews.nodes,
    viewed: Object.fromEntries(pr.files.nodes.map(f => [f.path, f.viewerViewedState === "VIEWED"])),
    checks: contexts.map(c => c.__typename === "CheckRun"
      ? { name: c.name, state: c.status !== "COMPLETED" ? "PENDING" : c.conclusion, url: c.detailsUrl }
      : { name: c.context, state: c.state, url: c.targetUrl }),
    checksTotal: commit?.statusCheckRollup?.contexts?.totalCount ?? 0,
    timeline: pr.timelineItems.nodes,
  };
}

export async function loadIssue(host, repo, number) {
  const [owner, name] = repo.split("/");
  const data = await graphql(host, `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { issue(number: $number) {
      id number title url body state createdAt updatedAt ${ACTOR}
      labels(first: 20) { nodes { name color } }
      assignees(first: 10) { nodes { login avatarUrl(size: 40) } }
      timelineItems(last: 60, itemTypes: [ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT, CROSS_REFERENCED_EVENT]) { nodes {
        __typename
        ... on IssueComment { body createdAt url ${ACTOR} }
        ... on ClosedEvent { createdAt actor { login } }
        ... on ReopenedEvent { createdAt actor { login } }
        ... on CrossReferencedEvent { createdAt actor { login } source { ... on PullRequest { number title url } ... on Issue { number title url } } }
      } }
    } }
  }`, { owner, name, number });
  const i = data.repository.issue;
  return { ...i, host, repo, kind: "issue", labels: i.labels.nodes, assignees: i.assignees.nodes, timeline: i.timelineItems.nodes };
}

export const loadFiles = (host, repo, number) => rest(host, `repos/${repo}/pulls/${number}/files?per_page=100`);

export async function setViewed(host, pullId, path, viewed) {
  const op = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  await graphql(host, `mutation($id: ID!, $path: String!) { ${op}(input: { pullRequestId: $id, path: $path }) { clientMutationId } }`, { id: pullId, path });
}

export async function merge(host, repo, number, method) {
  const flag = { SQUASH: "--squash", REBASE: "--rebase" }[method] ?? "--merge";
  const r = await exec("gh", ["pr", "merge", String(number), "--repo", `${host}/${repo}`, flag], { timeout: 120000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
}

// ---- local helpers ----

export function open(url) { return exec("open", [url]); }
export function copy(text) { return exec("sh", ["-c", 'printf %s "$1" | pbcopy', "copy", text]); }

// Avatars are files under the app home, so image() can draw them. Returns the paths now on disk.
const avatarJobs = new Map();
let onDisk = null;
async function cached() {
  if (!onDisk) onDisk = readdir(`${appHome()}/${AVATARS}`).then(names => new Set(names)).catch(() => new Set());
  return onDisk;
}
export async function knownAvatars(host) {
  const names = await cached(), out = {};
  for (const n of names) if (n.startsWith(`${host}-`) && n.endsWith(".png")) out[n.slice(host.length + 1, -4)] = `${AVATARS}/${n}`;
  return out;
}
export async function avatar(host, login, url) {
  if (!login || !url) return null;
  const rel = `${AVATARS}/${host}-${login.replace(/[^\w.-]/g, "_")}.png`;
  if (!avatarJobs.has(rel)) {
    avatarJobs.set(rel, (async () => {
      const abs = `${appHome()}/${rel}`;
      if ((await cached()).has(rel.split("/").pop())) return rel;
      await exec("mkdir", ["-p", `${appHome()}/${AVATARS}`]);
      const r = await exec("curl", ["-sfL", "--max-time", "15", "-o", abs, url]);
      return r.code === 0 ? rel : null;
    })().catch(() => null));
  }
  return avatarJobs.get(rel);
}

// owner/repo per local clone: from the folders of open spaces and ~/Development/*.
export async function localRepos(folders) {
  const dev = await exec("sh", ["-c", 'for d in "$HOME"/Development/*/ "$HOME"/Developer/*/ "$HOME"/src/*/; do [ -d "$d/.git" ] && echo "${d%/}"; done'], { timeout: 10000 }).catch(() => null);
  const all = [...new Set([...folders.filter(Boolean), ...(dev?.stdout.split("\n").filter(Boolean) ?? [])])];
  const found = {};
  for (const folder of all) {
    const top = await exec("git", ["-C", folder, "rev-parse", "--show-toplevel"]).catch(() => null);
    if (top?.code !== 0) continue;
    const root = top.stdout.trim();
    const url = await exec("git", ["-C", root, "remote", "get-url", "origin"]).catch(() => null);
    const m = /(?:@|\/\/)([^/:]+)[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url?.stdout.trim() ?? "");
    if (!m) continue;
    const key = `${m[1].replace(/^[^@]*@/, "")}/${m[2]}`.toLowerCase();
    // The main checkout beats a worktree of it.
    if (!found[key] || !root.includes("/worktrees/")) found[key] = root;
  }
  return found;
}
