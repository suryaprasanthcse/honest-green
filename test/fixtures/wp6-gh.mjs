import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

const root = dirname(process.argv[1]);
const args = process.argv.slice(2);
const statePath = join(root, "github.json");
const state = JSON.parse(readFileSync(statePath, "utf8"));
const task = join(root, "tasks", "a3a12c09fa38");
const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`./services/${name}.json`, import.meta.url), "utf8"),
  );
const option = (name) => args[args.indexOf(name) + 1];
const fork = "suryaprasanthcse/arrow";
const when = "2026-12-19T10:00:00Z";
if (
  process.env.GH_TOKEN !== "fixture-credential-42" ||
  args.some((arg) => arg.includes(process.env.GH_TOKEN))
)
  throw new Error("Credential boundary");
const targeted =
  args.some((arg) => arg.startsWith(`repos/${fork}/`)) ||
  args.includes(`https://github.com/${fork}.git`) ||
  option("--repo") === fork;
if (!targeted) throw new Error("Wrong repository");

function respond(action, value) {
  state.calls.push(action);
  const kill = state.kill === action;
  if (kill) state.kill = null;
  writeFileSync(`${statePath}.tmp`, JSON.stringify(state), { flush: true });
  renameSync(`${statePath}.tmp`, statePath);
  if (kill) process.kill(process.ppid, "SIGKILL");
  else process.stdout.write(JSON.stringify(value));
}

if (args.includes("push")) {
  const intent = JSON.parse(
    readFileSync(join(task, "09-pr.intent.json"), "utf8"),
  );
  state.pushes += 1;
  if (!args.includes(`${intent.head_sha}:refs/heads/${intent.branch}`))
    throw new Error("Push differs from intent");
  respond("push", {});
} else if (args[0] === "api") {
  if (args.some((arg) => arg.endsWith("/git/ref/heads/master"))) {
    const ref = fixture("gh-ref-master");
    if (state.commit) ref.object.sha = state.commit.sha;
    respond("main", ref);
  } else {
    if (!state.commit) throw new Error("No merge commit");
    respond("commit", state.commit);
  }
} else if (args[1] === "list") respond("list", state.pr ? [state.pr] : []);
else if (args[1] === "view") respond("view", state.pr);
else if (args[1] === "create") {
  const intent = JSON.parse(
    readFileSync(join(task, "09-pr.intent.json"), "utf8"),
  );
  state.creates += 1;
  if (
    state.creates !== 1 ||
    state.pr ||
    intent.body !== option("--body") ||
    intent.branch !== option("--head")
  )
    throw new Error("Duplicate or changed create");
  state.pr = {
    ...fixture("gh-pr-closed"),
    body: intent.body,
    title: option("--title"),
    headRefName: intent.branch,
    headRefOid: intent.head_sha,
    createdAt: when,
    state: "OPEN",
  };
  respond("create", state.pr.url);
} else if (args[1] === "merge") {
  const intent = JSON.parse(
    readFileSync(join(task, "12-merge.intent.json"), "utf8"),
  );
  state.merges += 1;
  if (
    state.merges !== 1 ||
    state.pr.state !== "OPEN" ||
    option("--match-head-commit") !== state.pr.headRefOid ||
    option("--body") !== `Honest-Green-Key: ${intent.idem}` ||
    option("--subject") !== intent.subject ||
    !args.includes("--squash")
  )
    throw new Error("Duplicate or changed squash");
  state.commit = {
    ...fixture("gh-merge-commit"),
    message: `${intent.subject}\n\n${option("--body")}`,
    parents: [intent.base_sha],
  };
  Object.assign(state.pr, {
    state: "MERGED",
    mergeCommit: { oid: state.commit.sha },
    mergedAt: when,
  });
  respond("merge", {});
} else throw new Error("Unexpected fake gh operation");
