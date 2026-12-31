#!/usr/bin/env node

const {
  createTimestamp,
  detectGitOperationState,
  fail,
  fetchOrigin,
  getCurrentBranch,
  getHeadCommit,
  getWorkingTreeStatus,
  gitRemoteBranchExists,
  inspectBranchSyncState,
  loadPolicy,
  logItem,
  logSection,
  printSummaryTable,
  repoRoot,
  runCommand,
  runGitCapture,
  runMutableGit,
  runShellCommand
} = require("./tctbp-core");

const {
  metadataSettings, prepareMetadata, publishMetadata, releaseInfo
} = require("./tctbp-handover-metadata");

const options = parseArgs(process.argv.slice(2));

if (options.list) {
  printUsage(0);
}

main(loadPolicy(), options).catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});

async function main(config, cliOptions) {
  const branch = getCurrentBranch();

  if (branch === "HEAD") {
    fail("Handover stopped because HEAD is detached.");
  }

  const operationStates = detectGitOperationState();
  if (operationStates.length > 0) {
    fail(`Handover stopped because ${operationStates.join(", ")} is already in progress.`);
  }

  logSection("Handover");
  logItem("Repo", repoRoot.split("/").pop() || repoRoot);
  logItem("Branch", branch);
  logItem("Mode", cliOptions.localOnly ? "local-only" : cliOptions.dryRun ? "dry-run" : "live");

  const settings = cliOptions.localOnly ? null : metadataSettings(config, branch);
  if (!cliOptions.localOnly) {
    runRuntimeAdvisory(config, cliOptions.dryRun);
    fetchOrigin(cliOptions.dryRun, true);

    const remoteExistsBefore = gitRemoteBranchExists(branch);
    const syncStateBefore = inspectBranchSyncState(branch, {
      remoteExists: remoteExistsBefore,
      localRef: "HEAD"
    });

    if (syncStateBefore.diverged) {
      fail(`Handover stopped because ${branch} has diverged from origin/${branch}.`);
    }

    if (syncStateBefore.behind > 0) {
      fail(`Handover stopped because ${branch} is behind origin/${branch} by ${syncStateBefore.behind} commit(s).`);
    }
  }

  const { dryRun, localOnly, noContinuation } = cliOptions;
  const metadata = settings && !dryRun ? prepareMetadata(settings) : null;
  if (getWorkingTreeStatus()) {
    runCommand("node", ["scripts/tctbp-run-checkpoint.js"], dryRun, "Run checkpoint step during handover");
  } else {
    console.log("Working tree is already clean; checkpoint step skipped.");
  }

  if (dryRun) {
    if (!noContinuation) console.log("[dry-run] Would create and commit the continuation note.");
    if (!localOnly) console.log(`[dry-run] Would publish the final ${branch} commit.`);
    if (settings) {
      console.log(`[dry-run] Would update ${settings.branch}:${settings.file} and verify both live refs.`);
    }
    console.log("Handover plan complete. No changes made.");
    return;
  }

  // One publication, after every local commit, including the continuation.
  const beforeNote = getHeadCommit();
  assertCheckout(branch, beforeNote);
  if (!noContinuation) {
    writeContinuationNote(config, cliOptions, branch, beforeNote, metadata);
  }
  const commit = getHeadCommit();
  assertCheckout(branch, commit);
  if (localOnly) {
    console.log(`Local handover complete for ${branch} at ${commit}. No remote changes.`);
    return;
  }

  const target = { branch, commit, ...releaseInfo(config, commit) };
  runCommand("node", ["scripts/tctbp-run-publish.js"], false, "Publish final handover commit");
  assertCheckout(branch, commit);
  if (runGitCapture(["rev-parse", `refs/remotes/origin/${branch}`], "Verify published branch") !== commit) {
    fail(`Handover stopped because origin/${branch} differs from ${commit}.`);
  }

  let shared;
  if (metadata) {
    try {
      shared = publishMetadata(metadata, target);
    } catch (error) {
      throw new Error(
        `Handover incomplete after publishing ${branch} at ${commit}. ` +
        `Could not verify ${metadata.branch}. ${error.message}`
      );
    }
  }
  assertCheckout(branch, commit);
  printHandoverSummary(target, shared, noContinuation);
}

function assertCheckout(branch, commit) {
  if (getCurrentBranch() !== branch || getHeadCommit() !== commit ||
      detectGitOperationState().length || getWorkingTreeStatus()) {
    fail(`Handover stopped. Expected a clean ${branch} at ${commit}.`);
  }
}

function printHandoverSummary({ branch, commit, version, tag }, shared, noContinuation) {
  printSummaryTable([
    {
      origin: `origin/${branch}`, local: `${branch} @ ${commit}`, status: "In sync",
      actions: noContinuation ? "Used existing HEAD." : "Included continuation note."
    },
    {
      origin: tag || "n/a", local: version, status: "Last release tag", actions: "Unchanged."
    },
    {
      origin: shared ? `origin/${shared.branch}` : "n/a", local: shared?.tip || "n/a",
      status: "Metadata branch", actions: shared ? (shared.changed ? "Published." : "Already current.") : "Disabled."
    },
    {
      origin: shared?.file || "n/a", local: shared ? commit : "n/a",
      status: "Resume target", actions: shared ? `Verified against live origin/${branch}.` : "Disabled."
    },
    {
      origin: `origin/${branch}`, local: "clean", status: "Final baseline", actions: "Handover verified."
    }
  ]);
  console.log(`Handover workflow complete for ${branch} at ${commit}.`);
}

function writeContinuationNote(config, cliOptions, branch, commit, metadata) {
  const fs = require("fs");
  const path = require("path");
  // ── Gather git context ────────────────────────────────────────────────

  const sessionStartRef = resolveSessionStartRef(metadata?.previous, branch);

  const gitLog = runGitCaptureSilent(
    ["log", "--oneline", "--no-decorate", `${sessionStartRef}..HEAD`],
    repoRoot
  );
  const commitList = gitLog
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // --stat scales its bars to the terminal width. Use actual counts and full paths.
  const changes = runGitCaptureSilent(
    ["diff", "--numstat", "-z", "--no-renames", `${sessionStartRef}..HEAD`],
    repoRoot
  ).split("\0").filter(Boolean).map(entry => {
    const [added, removed, ...name] = entry.split("\t");
    const file = name.join("\t").replace(/[\r\n\t]/g, " ").replaceAll("|", "\\|");
    return { file, added, removed };
  });

  // Extract meaningful commit messages (non-checkpoint, non-handover)
  const meaningfulCommits = commitList.filter((c) => {
    const msg = c.slice(c.indexOf(" ") + 1).toLowerCase();
    return !msg.startsWith("checkpoint:") && !msg.startsWith("handover:");
  });

  // ── Assemble document ─────────────────────────────────────────────────

  const timestamp = createTimestamp();
  const dateStr = new Date().toISOString().replace("T", " ").slice(0, 19);
  const continuationDir = path.join(repoRoot, ".tctbp", "continuation");
  fs.mkdirSync(continuationDir, { recursive: true });

  let fileName = `${timestamp}-handover.md`;
  for (let counter = 1; fs.existsSync(path.join(continuationDir, fileName)); counter++) {
    fileName = `${timestamp}-handover-${counter}.md`;
  }
  const filePath = path.join(continuationDir, fileName);

  // Files touched table
  let filesTable = "No files changed this session.";
  if (changes.length > 0) {
    filesTable = "| File | Change |\n| --- | --- |\n";
    for (const { file, added, removed } of changes) {
      const stat = added === "-" ? "Binary" : `+${added} −${removed}`;
      filesTable += `| \`${file}\` | ${stat} |\n`;
    }
  }

  // Checkpoint log (compact)
  let checkpoints = "No commits this session.";
  if (commitList.length > 0) {
    checkpoints = "| Commit | Message |\n| --- | --- |\n";
    for (const c of commitList) {
      const firstSpace = c.indexOf(" ");
      const sha = firstSpace > 0 ? c.slice(0, firstSpace) : c;
      const msg = firstSpace > 0 ? c.slice(firstSpace + 1) : "";
      checkpoints += `| \`${sha}\` | ${msg.replaceAll("|", "\\|")} |\n`;
    }
  }

  // Resolve note: --note takes priority, then --note-file, then auto-generate
  let copilotNote = cliOptions.note || "";
  if (!copilotNote.trim() && cliOptions.noteFile) {
    copilotNote = fs.readFileSync(cliOptions.noteFile, "utf8").trim();
    console.log(`Session note loaded from ${cliOptions.noteFile}`);
  }

  const summarySection = copilotNote.trim()
    ? copilotNote.trim()
    : buildAutoSummary(commitList, meaningfulCommits, changes, sessionStartRef);

  const content = [
    `# Handover Continuation — ${dateStr.slice(0, 10)}`,
    "",
    `Generated by TCTBP handover on ${dateStr} UTC.`,
    "",
    "## Session Summary",
    "",
    summarySection.trimEnd(),
    "",
    "## Files Touched",
    "",
    filesTable.trimEnd(),
    "",
    "## Checkpoint Log",
    "",
    checkpoints.trimEnd(),
    "",
    "## Branch & Commit Context",
    "",
    `- **Branch:** ${branch}`,
    `- **Last commit:** ${commit} (before this note)`,
    "- **Working tree:** clean",
    `- **Session range:** ${sessionStartRef}..${commit.slice(0, 12)}`,
    ""
  ].join("\n");

  fs.writeFileSync(filePath, content, { flag: "wx" });

  console.log(`\nContinuation file: .tctbp/continuation/${fileName}`);
  console.log(`Auto-generated from git: ${commitList.length} commits, ${changes.length} files`);

  // Prune old continuation files, keeping the most recent N
  const maxFiles = Math.max(1, config.handover?.maxContinuationFiles ?? 5);
  pruneContinuationFiles(continuationDir, maxFiles, fileName);

  const directory = ".tctbp/continuation/";
  runMutableGit(["add", "--", directory], false, "Stage the continuation note");
  runMutableGit(["commit", "-m", "handover: continuation note", "--", directory], false, "Commit the continuation note");
  const parent = runGitCapture(["rev-parse", "HEAD^"], "Resolve continuation parent");
  const saved = runGitCapture(["show", `HEAD:${directory}${fileName}`], "Verify committed continuation");
  if (parent !== commit || saved !== content.trim()) {
    fail("Handover stopped because the continuation commit could not be verified.");
  }
}

/**
 * Prune old continuation files, keeping only the most recent `maxFiles`.
 * Files are sorted by name (timestamped), so oldest sort first.
 */
function pruneContinuationFiles(continuationDir, maxFiles, currentFile) {
  const fs = require("fs");
  const path = require("path");

  let files = [];
  try {
    files = fs.readdirSync(continuationDir)
      .filter((name) => name.endsWith(".md") && name !== currentFile)
      .sort();
  } catch (_) {
    return; // directory doesn't exist yet
  }

  if (files.length < maxFiles) return;

  const toDelete = files.slice(0, files.length - maxFiles + 1);

  for (const name of toDelete) {
    const filePath = path.join(continuationDir, name);
    try {
      fs.unlinkSync(filePath);
      console.log(`Pruned old continuation: .tctbp/continuation/${name}`);
    } catch (e) {
      console.log(`⚠️  Could not prune ${name}: ${e.message}`);
    }
  }

  if (toDelete.length > 0) {
    console.log(`Pruned ${toDelete.length} old continuation file(s) — kept ${maxFiles} most recent.`);
  }
}

/**
 * Build an auto-generated summary from git context when no --note is provided.
 * Uses meaningful commit messages as the primary narrative content.
 */
function buildAutoSummary(commitList, meaningfulCommits, changes, sessionStartRef) {
  if (!commitList.length) return "No commits in this session range.";

  const parts = ["Generated from the Git history.", "", "### Work done this session", ""];
  for (const entry of meaningfulCommits.length ? meaningfulCommits : commitList) {
    parts.push(`- ${entry.slice(entry.indexOf(" ") + 1)}`);
  }

  const directories = new Map();
  let added = 0;
  let removed = 0;
  for (const change of changes) {
    const dir = change.file.includes("/") ? change.file.split("/")[0] + "/" : "(root)";
    directories.set(dir, (directories.get(dir) || 0) + 1);
    if (change.added !== "-") {
      added += Number(change.added);
      removed += Number(change.removed);
    }
  }
  parts.push("", `${commitList.length} commit(s) across ${changes.length} file(s) since \`${sessionStartRef}\`.`,
    `Text changes added ${added} lines and removed ${removed}.`);
  if (directories.size) {
    parts.push("", "### By Directory", "", "| Directory | Files |", "| --- | --- |");
    for (const [dir, count] of [...directories].sort()) parts.push(`| \`${dir}\` | ${count} |`);
  }
  return parts.join("\n");
}

function resolveSessionStartRef(previous, branch) {
  if (previous?.branch === branch && /^[a-f0-9]{40,64}$/.test(previous.commit)) {
    const base = runGitCaptureSilent(["merge-base", previous.commit, "HEAD"], repoRoot);
    if (base === previous.commit) return base;
  }
  // Try the last shipped tag first, then HEAD~20, then the root commit.
  const { spawnSync } = require("child_process");
  const tagResult = spawnSync("git", ["describe", "--tags", "--abbrev=0"], {
    cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  });
  const tag = (tagResult.stdout || "").trim();
  if (tag) return tag;

  // No tags — try 20 commits back
  const checkResult = spawnSync("git", ["rev-parse", "--verify", "HEAD~20"], {
    cwd: repoRoot, stdio: "ignore"
  });
  if (checkResult.status === 0) return "HEAD~20";

  // Very young repo — use the root commit
  return "HEAD~1";
}

function runGitCaptureSilent(args, cwd) {
  const { spawnSync } = require("child_process");
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.status !== 0) return "";
  return (result.stdout || "").trim();
}

function runRuntimeAdvisory(config, dryRun) {
  const advisory = config && config.handover && config.handover.runtimeAdvisory;
  const command = advisory && typeof advisory.executionCommand === "string" ? advisory.executionCommand.trim() : "";

  if (!command) {
    return;
  }

  runShellCommand(command, dryRun, "Run handover runtime advisory");
}

function parseArgs(argv) {
  const parsed = {
    dryRun: false,
    list: false,
    localOnly: false,
    noContinuation: false,
    note: null,
    noteFile: null
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }

    if (arg === "--list") {
      parsed.list = true;
      continue;
    }

    if (arg === "--local-only") {
      parsed.localOnly = true;
      continue;
    }

    if (arg === "--no-continuation") {
      parsed.noContinuation = true;
      continue;
    }

    if (arg === "--note" || arg === "--note-file") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        fail(`${arg} requires a value.`);
      }
      if (arg === "--note-file") {
        parsed.noteFile = argv[++i];
      } else {
        const start = ++i;
        while (argv[i + 1] && !argv[i + 1].startsWith("--")) i++;
        parsed.note = argv.slice(start, i + 1).join(" ");
      }
      continue;
    }

    fail(`Unknown option '${arg}'.`);
  }

  return parsed;
}

function printUsage(exitCode) {
  console.log("Usage: node scripts/tctbp-run-handover.js [--dry-run] [--local-only] [--no-continuation] [--note \"<markdown>\"] [--note-file <path>] [--list]");
  process.exit(exitCode);
}
