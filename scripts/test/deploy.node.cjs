"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const profile = require("../../.github/TCTBP.json");

const runner = path.resolve(__dirname, "../tctbp-run-deploy.js");
const userTarget = "linux-user-local";
const note = ["--no-docs-impact", "Isolated runner test"];

function fixture(t, configure = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clock deploy "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "checkout");
  const origin = path.join(dir, "origin.git");
  const env = {
    ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, "config"), TCTBP_REPO_ROOT: root,
    GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_COUNT: "0",
    GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0"
  };
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (file, text) => {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  };
  const run = (code, ...args) => {
    const result = spawnSync(process.execPath, [runner, ...args], { cwd: root, env, encoding: "utf8" });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, code, output);
    assert.doesNotMatch(output, /branch 'undefined'/);
    if (code) assert.doesNotMatch(output, /completed successfully/i);
    return output;
  };

  const policy = structuredClone(profile);
  // Mark each gate without invoking Cargo or writing to a personal profile.
  policy.profile.commands = { test: "echo verify >> .git/steps" };
  policy.deploy.buildCommand = "echo build >> .git/steps";
  configure(policy.deploy, policy.deploy.targets[userTarget]);
  write(".github/TCTBP.json", JSON.stringify(policy));
  write(".gitignore", "/target\n");
  for (const file of ["scripts/install-linux-user-local.sh", "installer/linux/rust-clock-launcher.sh", "assets/rust-clock.desktop"]) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, "../..", file), dest);
  }
  git("init", "--bare", "--initial-branch=development", origin);
  git("init", "--initial-branch=development");
  git("remote", "add", "origin", origin);
  git("add", "-A");
  git("commit", "-m", "fixture");
  git("push", "-u", "origin", "development");
  const steps = () => {
    const file = path.join(root, ".git/steps");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map(s => s.trim()) : [];
  };
  return { dir, root, git, write, run, steps, reject: (...args) => run(1, userTarget, ...note, ...args) };
}

test("list and dry-run use all three configured development targets without executing any steps", t => {
  const f = fixture(t);
  const list = f.run(0, "--list");
  const before = f.git("show-ref");
  for (const key of ["linux-local-runtime", userTarget, "windows-installer"]) {
    const target = profile.deploy.targets[key];
    assert.ok(list.includes(`${key}: branch 'development'`));
    const preview = f.run(0, key, ...note, "--dry-run");
    assert.match(preview, /origin\/development @ [a-f0-9]{40}/);
    for (const command of [...(target.installCommands || [target.installCommand]), ...(target.postDeployChecks || [])]) {
      assert.ok(preview.includes(command), preview);
    }
    assert.doesNotMatch(preview, /No separate deployment command|git push/);
  }
  assert.deepEqual(f.steps(), []);
  assert.equal(f.git("show-ref"), before);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("an absent or blank branch names the profile key and fails before verification", t => {
  for (const branch of [undefined, "  "]) {
    const f = fixture(t, (_, target) => { target.expectedBranch = branch; });
    assert.match(f.reject(), /deploy\.targets\.linux-user-local\.expectedBranch/);
    assert.match(f.run(1, "--list"), /expectedBranch/);
    assert.deepEqual(f.steps(), []);
  }
});

test("malformed installation or check lists stop before any gate", t => {
  for (const fields of [{ installCommands: [] }, { installCommand: "echo conflicting" }, { postDeployChecks: "invalid" }]) {
    const f = fixture(t, (_, target) => Object.assign(target, fields));
    assert.match(f.reject(), /deploy\.targets\.linux-user-local.*installCommands/);
    assert.deepEqual(f.steps(), []);
  }
});

test("wrong branch, detached HEAD and dirty checkout cannot trigger a deploy", t => {
  const f = fixture(t);
  f.git("switch", "-c", "other");
  assert.match(f.reject(), /requires branch 'development'.*'other'/);
  f.git("switch", "--detach");
  assert.match(f.reject(), /HEAD is detached/);
  f.git("switch", "development");
  f.write("unsaved", "keep");
  assert.match(f.reject("--allow-dirty-sync"), /clean working tree/);
  assert.equal(f.git("status", "--porcelain"), "?? unsaved");
  assert.deepEqual(f.steps(), []);
});

test("unpublished and behind commits fail before the gates even if a target allows a push", t => {
  const f = fixture(t, (_, target) => { target.allowPushBeforeDeploy = true; });
  const first = f.git("rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-m", "ahead");
  assert.match(f.reject(), /already-published origin\/development/);
  assert.equal(f.git("rev-parse", "origin/development"), first);
  f.git("push", "origin", "development");
  f.git("switch", "-c", "earlier", first);
  f.git("branch", "-m", "development", "later");
  f.git("branch", "-m", "development");
  assert.match(f.reject(), /behind origin\/development/);
  assert.deepEqual(f.steps(), []);
});

test("a changed checkout or remote during the build blocks installation", t => {
  for (const [command, expected] of [
    ["git switch -c moved", /branch or commit changed/],
    ["git commit --allow-empty -m moved", /branch or commit changed/],
    ["echo dirty > dirty", /changed the working tree/],
    ["git --git-dir=../origin.git update-ref refs/heads/development refs/heads/next", /origin\/development changed/]
  ]) {
    const f = fixture(t, (deploy, target) => {
      deploy.buildCommand = command;
      target.installCommands = ["echo install >> .git/steps"];
    });
    f.git("switch", "-c", "next");
    f.git("commit", "--allow-empty", "-m", "concurrent change");
    f.git("push", "origin", "next");
    f.git("switch", "development");
    assert.match(f.reject(), expected);
    assert.deepEqual(f.steps(), ["verify"]);
  }
});

test("per-user deployment runs the real installer and checks with a disposable home", { skip: process.platform !== "linux" }, t => {
  const f = fixture(t);
  const binary = "target/release/rust-clock";
  f.write(binary, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(path.join(f.root, binary), 0o755);
  const head = f.git("rev-parse", "HEAD");
  const output = f.run(0, userTarget, ...note);
  assert.match(output, /Installed launcher:/);
  assert.match(output, /Deploy linux-user-local completed successfully/);
  assert.deepEqual(f.steps(), ["verify", "build"]);
  assert.deepEqual(fs.readFileSync(path.join(f.dir, ".local/libexec/rust-clock/rust-clock")), fs.readFileSync(path.join(f.root, binary)));
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("rev-parse", "origin/development"), head);
});

test("a single install command runs before checks and manual notes stay informational", t => {
  const f = fixture(t, (_, target) => {
    delete target.installCommands;
    target.installCommand = "echo install >> .git/steps";
    target.postDeployChecks = ["echo check >> .git/steps"];
    target.postDeployValidation = ["echo manual >> .git/steps"];
  });
  assert.match(f.run(0, userTarget, ...note), /echo manual/);
  assert.deepEqual(f.steps(), ["verify", "build", "install", "check"]);
});

test("a failed installer or check stops the workflow and suppresses success", t => {
  for (const failInstall of [true, false]) {
    const f = fixture(t, (_, target) => {
      target.installCommands = [failInstall ? "exit 7" : "echo install >> .git/steps"];
      target.postDeployChecks = ["exit 8", "echo unreachable >> .git/steps"];
    });
    assert.match(f.reject(), failInstall ? /Install linux-user-local failed.*7/ : /Verify linux-user-local failed.*8/);
    assert.deepEqual(f.steps(), failInstall ? ["verify", "build"] : ["verify", "build", "install"]);
  }
});

test("an interrupted build cannot install an older executable", { skip: process.platform === "win32" }, t => {
  const f = fixture(t, (deploy, target) => {
    deploy.buildCommand = "kill -TERM $$";
    target.installCommands = ["echo install >> .git/steps"];
  });
  assert.match(f.reject(), /Runtime build gate failed with signal SIGTERM/);
  assert.deepEqual(f.steps(), ["verify"]);
});
