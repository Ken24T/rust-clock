"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { repoRoot, getReleaseTagPattern, gitRefExists, readVersionSource } = require("./tctbp-core");

// Throw on every failed Git operation so the temporary worktree is always released.
function git(args, cwd = repoRoot) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function metadataSettings(config, workBranch) {
  const policy = config.handover;
  if (!policy?.updateMetadataBranchOnSuccessfulHandover) return null;

  const { metadataBranch: branch, metadataFile: file, metadataBranchUpdateStrategy: strategy } = policy;
  if (strategy !== "secondary-worktree") {
    throw new Error(`Unsupported handover metadata strategy: ${strategy}`);
  }
  if (!branch || branch === workBranch || branch.startsWith("-")) {
    throw new Error("Handover needs a separate metadata branch.");
  }
  git(["check-ref-format", `refs/heads/${branch}`]);
  if (!file || !/^[\w./-]+$/.test(file) || file.split("/").some(
    part => !part || [".", "..", ".git"].includes(part.toLowerCase())
  )) {
    throw new Error("Handover metadata must use a safe repository-relative file path.");
  }
  return { branch, file };
}

function releaseInfo(config, commit) {
  const { version, error } = readVersionSource(config);
  if (error) throw new Error(error);
  // Rust Clock also has local safety tags, which can be closer than a release.
  const pattern = getReleaseTagPattern(config);
  const tag = git(["tag", "--merged", commit, "--sort=-version:refname"])
    .split("\n").find(name => pattern.test(name)) || null;
  return { version, tag };
}

function liveHeads(branches) {
  const refs = branches.map(branch => `refs/heads/${branch}`);
  const lines = git(["ls-remote", "--refs", "origin", ...refs]);
  const heads = new Map(lines.split("\n").filter(Boolean).map(line => {
    const [id, ref] = line.split("\t");
    return [ref, id];
  }));
  return refs.map(ref => heads.get(ref) || null);
}

function checkTip(branch, expected, actual) {
  if (actual !== expected) {
    throw new Error(`origin/${branch} mismatch. Expected ${expected}, found ${actual || "no branch"}.`);
  }
}

function readState(commit, file) {
  if (!commit) return {};
  const entry = git(["ls-tree", commit, "--", file]);
  if (!entry) return {};
  if (!/^100(644|755) blob /.test(entry)) {
    throw new Error(`Expected a regular handover metadata file at ${file}.`);
  }
  const data = JSON.parse(git(["show", `${commit}:${file}`]));
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Invalid handover metadata at ${file}.`);
  }
  return data;
}

// A narrow fetch refspec can leave this tracking ref stale even after a push.
function syncMetadataRef(branch, expected) {
  const ref = `refs/remotes/origin/${branch}`;
  if (gitRefExists(ref) && git(["rev-parse", ref]) === expected) return;
  git(["fetch", "--no-tags", "origin", `refs/heads/${branch}:${ref}`]);
  checkTip(branch, expected, git(["rev-parse", ref]));
}

function prepareMetadata(settings) {
  const { branch, file } = settings;
  const [parent] = liveHeads([branch]);
  if (parent) syncMetadataRef(branch, parent);
  return { ...settings, parent, previous: readState(parent, file) };
}

function createMetadataCommit({ parent, file }, state) {
  // Never switch the user's branch or touch an existing metadata checkout.
  const base = parent || state.commit;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tctbp-handover-"));
  let added = false;
  try {
    git(["worktree", "add", "--quiet", "--detach", dir, base]);
    added = true;
    let target = dir;
    for (const part of file.split("/")) {
      target = path.join(target, part);
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Refusing symlink in handover metadata path ${file}.`);
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(state, null, 2) + "\n");
    git(["add", "--", file], dir);
    git(["commit", "-m", `handover: update resume target for ${state.branch}`, "--", file], dir);
    const tip = git(["rev-parse", "HEAD"], dir);
    if (git(["diff", "--name-only", base, tip], dir) !== file ||
        !isDeepStrictEqual(readState(tip, file), state)) {
      throw new Error("The metadata commit differs from the intended handover record.");
    }
    return tip;
  } finally {
    // Only this private detached worktree is disposable, even if its commit failed.
    if (added) git(["worktree", "remove", "--force", dir]);
    else fs.rmdirSync(dir);
  }
}

function publishMetadata(metadata, target) {
  const { branch, parent, previous, file } = metadata;
  const [workTip, metadataTip] = liveHeads([target.branch, branch]);
  checkTip(target.branch, target.commit, workTip);
  checkTip(branch, parent, metadataTip);

  const state = { ...previous, ...target };
  let tip = parent;
  if (!parent || !isDeepStrictEqual(previous, state) || !Number.isFinite(Date.parse(previous.updatedAt))) {
    state.updatedAt = new Date().toISOString();
    tip = createMetadataCommit(metadata, state);
    git(["push", "--no-follow-tags", "origin", `${tip}:refs/heads/${branch}`]);
  }

  // Read both remote refs in one advertisement and inspect the exact published object.
  const [published, shared] = liveHeads([target.branch, branch]);
  checkTip(target.branch, target.commit, published);
  checkTip(branch, tip, shared);
  syncMetadataRef(branch, shared);
  if (!isDeepStrictEqual(readState(shared, file), state)) {
    throw new Error(`Published ${branch}:${file} does not match the final ${target.branch} commit.`);
  }
  return { branch, file, tip, changed: tip !== parent };
}

module.exports = { metadataSettings, releaseInfo, prepareMetadata, publishMetadata };
