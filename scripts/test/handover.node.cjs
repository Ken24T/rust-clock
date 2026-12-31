"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const profile = require("../../.github/TCTBP.json");
const { metadataBranch, metadataFile } = profile.handover;
const runner = "scripts/tctbp-run-handover.js";

function fixture(t, { existing = true, policy = {}, invalid = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clock handover "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "checkout");
  const origin = path.join(dir, "origin.git");
  const env = {
    ...process.env, TCTBP_REPO_ROOT: root, HOME: dir, TMPDIR: dir,
    GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_COUNT: "0",
    GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0"
  };
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
  const remote = (...args) => git("--git-dir", origin, ...args);
  const write = (name, text) => {
    const dest = path.join(root, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  };
  const commit = message => {
    git("add", "-A");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  fs.mkdirSync(root);
  git("init", "--bare", "--initial-branch=development", origin);
  git("init", "--initial-branch=development");
  git("remote", "add", "origin", origin);
  fs.cpSync(path.join(__dirname, ".."), path.join(root, "scripts"), { recursive: true });
  const handover = { ...profile.handover, ...policy };
  write(".github/TCTBP.json", JSON.stringify({ ...profile, handover }));
  write("Cargo.toml", '[package]\nname = "test"\nversion = "1.5.5"\n');
  const initial = commit("initial");
  git("tag", "1.5.5");
  git("push", "-u", "origin", "development", "1.5.5");
  if (existing) {
    git("switch", "-c", handover.metadataBranch);
    write(handover.metadataFile, invalid ? "bad json" : JSON.stringify({
      branch: "development", commit: initial, version: "1.5.5", tag: "1.5.5", extra: "retain"
    }));
    write("metadata-only", "retain me");
    commit("initial shared state");
    git("push", "-u", "origin", handover.metadataBranch);
    git("switch", "development");
  }
  const run = (...args) => {
    const result = spawnSync(process.execPath, [runner, ...args], { cwd: root, env, encoding: "utf8" });
    return { code: result.status, text: result.stdout + result.stderr };
  };
  const hook = (location, name, script) => fs.writeFileSync(
    path.join(location === "remote" ? origin : path.join(root, ".git"), "hooks", name),
    "#!/bin/sh\n" + script + "\n", { mode: 0o755 }
  );
  const state = () => JSON.parse(remote("show", `${handover.metadataBranch}:${handover.metadataFile}`));
  const success = (...args) => {
    const result = run(...args);
    assert.equal(result.code, 0, result.text);
    return result.text;
  };
  const failure = (...args) => {
    const result = run(...args);
    assert.equal(result.code, 1, result.text);
    assert.doesNotMatch(result.text, /Handover workflow complete|Handover verified|Ready to resume/i);
    return result.text;
  };
  return { dir, root, git, remote, write, commit, state, success, failure, hook, initial };
}

test("checkpoint and continuation precede publication and the shared full commit", t => {
  const f = fixture(t);
  const meta = f.remote("rev-parse", metadataBranch);
  f.write("feature", "new work");
  f.commit("implement feature");
  f.git("tag", "safety/development-snapshot");
  f.write("extra", "unfinished");
  const output = f.success("--note", "Keep the window placement.");
  const head = f.git("rev-parse", "HEAD");
  assert.equal(f.remote("rev-parse", "development"), head);
  assert.equal(f.remote("log", "-1", "--format=%s", head), "handover: continuation note");
  assert.match(f.remote("log", "-1", "--format=%s", head + "^"), /^checkpoint:/);
  const note = f.remote("diff", "--name-only", head + "^", head);
  assert.match(note, /^\.tctbp\/continuation\/.*-handover\.md$/);
  assert.match(f.remote("show", head + ":" + note), /Keep the window placement\./);
  const state = f.state();
  assert.deepEqual(state, {
    branch: "development", commit: head, extra: "retain", tag: "1.5.5", version: "1.5.5", updatedAt: state.updatedAt
  });
  assert.ok(Number.isFinite(Date.parse(state.updatedAt)));
  assert.equal(f.remote("diff", "--name-only", meta, metadataBranch), metadataFile);
  assert.equal(f.remote("show", metadataBranch + ":metadata-only"), "retain me");
  assert.equal(f.git("branch", "--show-current"), "development");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.match(output, new RegExp("Handover workflow complete for development at " + head));
  assert.match(output, /Verified against live origin\/development/);
  assert.equal(f.git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
});

test("the new automatic continuation survives pruning and reports full change counts", t => {
  const f = fixture(t, { policy: { maxContinuationFiles: 1 } });
  f.write(".tctbp/continuation/29990101-000000-handover.md", "Future timestamp\n");
  f.write("changed.txt", "line\n".repeat(120));
  f.commit("work | detail");
  f.success();
  const head = f.remote("rev-parse", "development");
  assert.equal(f.state().commit, head);
  const note = f.remote("ls-tree", "-r", "--name-only", head, "--", ".tctbp/continuation");
  assert.doesNotMatch(note, /29990101|\n/);
  const text = f.remote("show", head + ":" + note);
  assert.match(text, /Text changes added 121 lines and removed 0/);
  assert.ok(text.includes("work \\| detail"));
});

test("no-continuation initialises configured metadata and repeats without another commit", t => {
  const branch = "handover/shared";
  const f = fixture(t, { existing: false, policy: { metadataBranch: branch, metadataFile: "state/next.json" } });
  f.write("reviewed.md", "already reviewed");
  const head = f.commit("reviewed continuation");
  f.success("--no-continuation");
  assert.equal(f.state().commit, head);
  const shared = f.remote("rev-parse", branch);
  f.success("--no-continuation");
  assert.equal(f.remote("rev-parse", branch), shared);
  assert.equal(f.git("rev-parse", "HEAD"), head);
});

test("local-only and dry-run never change origin or a registered metadata worktree", t => {
  const f = fixture(t);
  const refs = f.remote("show-ref");
  const other = path.join(f.dir, "existing");
  f.git("worktree", "add", other, metadataBranch);
  fs.writeFileSync(path.join(other, metadataFile), "user draft");
  f.write("unstaged", "keep");
  assert.match(f.success("--note", "Preview", "--dry-run"), /Would update tctbp\/handover-state/);
  assert.equal(f.git("status", "--porcelain"), "?? unstaged");
  assert.equal(f.git("rev-parse", "HEAD"), f.initial);
  const noteFile = path.join(f.dir, "note.md");
  fs.writeFileSync(noteFile, "Local narrative");
  f.success("--note-file", noteFile, "--local-only");
  assert.equal(f.remote("show-ref"), refs);
  const head = f.git("rev-parse", "HEAD");
  assert.notEqual(head, f.initial);
  f.success("--no-continuation");
  assert.equal(f.state().commit, head);
  assert.equal(fs.readFileSync(path.join(other, metadataFile), "utf8"), "user draft");
});

test("disabled metadata leaves the shared ref alone", t => {
  const f = fixture(t, { policy: { updateMetadataBranchOnSuccessfulHandover: false } });
  const tip = f.remote("rev-parse", metadataBranch);
  f.success("--note", "Only the work branch.");
  assert.equal(f.remote("rev-parse", metadataBranch), tip);
  assert.equal(f.remote("rev-parse", "development"), f.git("rev-parse", "HEAD"));
});

test("a single-branch clone can read the final record via its origin ref", t => {
  const f = fixture(t);
  f.git("config", "remote.origin.fetch", "+refs/heads/development:refs/remotes/origin/development");
  f.success("--note", "Narrow fetch configuration.");
  const remoteTip = f.remote("rev-parse", metadataBranch);
  assert.equal(f.git("rev-parse", `refs/remotes/origin/${metadataBranch}`), remoteTip);
  assert.equal(f.state().commit, f.git("rev-parse", "HEAD"));
});

test("a changed metadata record fails verification and releases the temporary worktree", t => {
  const f = fixture(t);
  const tip = f.remote("rev-parse", metadataBranch);
  f.hook("local", "pre-commit", `
    if test -f ${metadataFile}; then
      echo '{}' > ${metadataFile}
      git add -- ${metadataFile}
    fi`);
  assert.match(f.failure("--note", "Check exact content"), /differs from the intended handover record/);
  assert.equal(f.remote("rev-parse", metadataBranch), tip);
  assert.equal(f.git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
});

test("malformed shared metadata blocks publication before the note commit", t => {
  const f = fixture(t, { invalid: true });
  const refs = f.remote("show-ref");
  f.failure("--note", "Do not publish");
  assert.equal(f.remote("show-ref"), refs);
  assert.equal(f.git("rev-parse", "HEAD"), f.initial);
});

test("a rejected continuation commit cannot publish anything", t => {
  const f = fixture(t);
  const refs = f.remote("show-ref");
  f.hook("local", "pre-commit", "exit 1");
  assert.match(f.failure("--note", "Blocked"), /Commit the continuation note failed/);
  assert.equal(f.remote("show-ref"), refs);
  assert.match(f.git("status", "--porcelain"), /continuation/);
});

test("a rejected work branch push leaves the saved target untouched", t => {
  const f = fixture(t);
  const refs = f.remote("show-ref");
  f.hook("remote", "pre-receive", "exit 1");
  assert.match(f.failure("--note", "Rejected"), /Publish final handover commit failed/);
  assert.equal(f.remote("show-ref"), refs);
  assert.notEqual(f.git("rev-parse", "HEAD"), f.initial);
});

test("a rejected metadata push reports partial publication and permits repair", t => {
  const f = fixture(t);
  f.hook("remote", "update", 'test "$1" != refs/heads/tctbp/handover-state');
  assert.match(f.failure("--note", "Partial"), /Handover incomplete after publishing development/);
  const published = f.remote("rev-parse", "development");
  assert.notEqual(published, f.initial);
  assert.equal(f.state().commit, f.initial);
  f.hook("remote", "update", "exit 0");
  f.success("--no-continuation");
  assert.equal(f.state().commit, published);
});

for (const moved of ["development", metadataBranch]) {
  test(`fresh verification catches a post-receive change to ${moved}`, t => {
    const f = fixture(t);
    f.hook("remote", "post-receive", `
      read old new ref
      if test "$ref" = refs/heads/tctbp/handover-state; then
        git update-ref refs/heads/${moved} refs/heads/${moved}^
      fi`);
    assert.match(f.failure("--note", "Concurrent change"), /mismatch/);
  });
}
