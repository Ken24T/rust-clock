#!/usr/bin/env node

const { captureBranchSnapshots, printPostTriggerStatusReport } = require("./tctbp-status-report");
const {
  createTimestamp,
  fail,
  getCurrentBranch,
  getHeadCommit,
  getTagsPointingAtHead,
  getWorkingTreeStatus,
  gitRemoteTagExists,
  gitRefExists,
  inspectBranchSyncState,
  loadPolicy,
  logItem,
  logSection,
  printDirtySummary,
  repoRoot,
  resolveBranchModel,
  resolveTarget,
  runBuildGate,
  runGitCapture,
  runMutableGit,
  runShellCommand,
  runVerificationGates,
  stopIfBehindOrDiverged
} = require("./tctbp-core");

const options = parseArgs(process.argv.slice(2));
const policy = loadPolicy();

if (options.list) {
  printUsage(0);
}

if (!options.target) {
  console.error("Missing deploy target.");
  printUsage(1);
}

if (!options.docsNoteKind || !options.docsNote) {
  console.error("Exactly one docs-impact note is required. Use --docs-updated \"<reason>\" or --no-docs-impact \"<reason>\".");
  printUsage(1);
}

const resolvedTarget = resolveTarget(policy.deploy.targets, options.target);

if (!resolvedTarget) {
  console.error(`Unknown deploy target '${options.target}'.`);
  printUsage(1);
}

main(policy, resolvedTarget, options);

function requiredBranch(key, target) {
  const branch = target.expectedBranch;
  if (typeof branch !== "string" || !branch.trim() || branch !== branch.trim()) {
    fail(`Configure deploy.targets.${key}.expectedBranch in .github/TCTBP.json before deploying.`);
  }
  return branch;
}

function installPlan(key, target) {
  const { installCommand, installCommands, postDeployChecks = [] } = target;
  if (installCommand === undefined && installCommands === undefined && !target.postDeployChecks) {
    return null; // Branch-backed target with no local installation.
  }
  const commands = installCommand === undefined ? installCommands : [installCommand];
  const isCommandList = list => Array.isArray(list) && list.every(item => typeof item === "string" && item.trim());
  if ((installCommand !== undefined && installCommands !== undefined) ||
      !isCommandList(commands) || !commands.length || !isCommandList(postDeployChecks)) {
    fail(`Check deploy.targets.${key} in .github/TCTBP.json. Specify one installCommand or a non-empty installCommands list and valid postDeployChecks.`);
  }
  return { commands, checks: postDeployChecks };
}

function main(config, targetInfo, cliOptions) {
  const { key, target } = targetInfo;
  const expectedBranch = requiredBranch(key, target);
  const install = installPlan(key, target);
  const requireSync = config.deploy.requireSyncedBranch || target.requireSyncedBranchBeforeDeployAction;
  const branch = getCurrentBranch();

  if (branch === "HEAD") {
    fail("Deploy stopped because HEAD is detached.");
  }

  if (branch !== expectedBranch) {
    fail(`Deploy target '${key}' requires branch '${expectedBranch}', but the current branch is '${branch}'.`);
  }

  const sourceCommit = getHeadCommit();
  const preflightStatus = getWorkingTreeStatus();
  const hasLocalChanges = preflightStatus.length > 0;

  if (hasLocalChanges && (config.deploy.requireCleanTree || target.requireCleanTreeBeforeDeployAction)) {
    fail(`Deploy target '${key}' requires a clean working tree before deployment.`);
  }

  logSection(`Deploy ${key}`);
  logItem("Branch", branch);
  logItem("Docs impact", `${cliOptions.docsNoteKind === "docs-updated" ? "Docs updated" : "No docs impact"}: ${cliOptions.docsNote}`);
  logItem("Mode", cliOptions.dryRun ? "dry-run" : "live");

  const remoteRef = `refs/remotes/origin/${expectedBranch}`;
  const remoteBranchLabel = `origin/${expectedBranch}`;

  runMutableGit(["fetch", "--prune", "origin"], cliOptions.dryRun, "Fetch origin before deploy preflight");

  let remoteExists = gitRefExists(remoteRef);
  let remoteState = inspectBranchSyncState(expectedBranch, { remoteExists, localRef: "HEAD" });

  stopIfBehindOrDiverged(remoteState, remoteBranchLabel, "Deploy");
  stopIfUnpublishedOrAhead(target, key, remoteExists, remoteState, remoteBranchLabel, requireSync);

  if (key === "production") {
    const shippedTags = getTagsPointingAtHead(config);

    if (shippedTags.length === 0) {
      fail("Deploy stopped because main HEAD is not tagged with a shipped release tag.");
    }

    const publishedShippedTag = findPublishedReleaseTag(shippedTags);

    if (!publishedShippedTag) {
      fail("Deploy stopped because the shipped release tag on HEAD is not published to origin.");
    }

    logItem("Release tag", publishedShippedTag);
  }

  const reportBranches = getStatusReportBranches(config, [expectedBranch]);
  const preTriggerSnapshot = captureBranchSnapshots(repoRoot, reportBranches);

  runVerificationGates(config, cliOptions.dryRun);
  runBuildGate(config, cliOptions.dryRun);

  if (getCurrentBranch() !== expectedBranch || getHeadCommit() !== sourceCommit) {
    fail("Deploy stopped because the branch or commit changed during verification or build.");
  }

  if (target.stopIfVerificationOrBuildChangesWorkingTree !== false && !cliOptions.dryRun) {
    const postGateStatus = getWorkingTreeStatus();

    if (postGateStatus !== preflightStatus) {
      fail(
        "Deploy stopped because the verification/build steps changed the working tree. Inspect those changes before attempting a deploy sync."
      );
    }
  } else if (target.stopIfVerificationOrBuildChangesWorkingTree !== false) {
    console.log("[dry-run] Would stop if verification/build changed the working tree before sync.");
  }

  if (hasLocalChanges) {
    if (!target.allowCommitBeforeDeploy) {
      fail(`Deploy target '${key}' does not allow a pre-deploy sync commit.`);
    }

    if (!cliOptions.allowDirtySync) {
      fail(
        "Deploy stopped because the working tree is dirty. Review the pending changes, create a checkpoint if needed, then rerun with --allow-dirty-sync to publish them intentionally."
      );
    }

    printDirtySummary(preflightStatus, "Deploy sync summary", "These paths will be staged into the deploy sync commit:");

    if (cliOptions.checkpointBeforeDirtySync) {
      createLocalCheckpointSnapshot(config, key, cliOptions.dryRun);
    }

    runMutableGit(["add", "-A"], cliOptions.dryRun, "Stage the deploy sync commit");
    runMutableGit(
      ["commit", "-m", cliOptions.commitMessage || target.defaultPreDeployCommitMessage],
      cliOptions.dryRun,
      "Create the deploy sync commit"
    );
  } else if (cliOptions.checkpointBeforeDirtySync) {
    console.log("No dirty working tree changes were present, so no checkpoint snapshot was created.");
  }

  remoteExists = gitRefExists(remoteRef);
  remoteState = inspectBranchSyncState(expectedBranch, { remoteExists, localRef: "HEAD" });
  stopIfBehindOrDiverged(remoteState, remoteBranchLabel, "Deploy");
  stopIfUnpublishedOrAhead(target, key, remoteExists, remoteState, remoteBranchLabel, requireSync);

  if (!remoteExists) {
    if (!target.allowFirstPublishBeforeDeploy) {
      fail(`Deploy target '${key}' does not allow first publication to ${remoteBranchLabel}.`);
    }

    runMutableGit(["push", "-u", "origin", expectedBranch], cliOptions.dryRun, `Publish ${expectedBranch} to ${remoteBranchLabel}`);
  } else if (remoteState.ahead > 0) {
    if (!target.allowPushBeforeDeploy) {
      fail(`Deploy target '${key}' does not allow publishing local commits before deployment.`);
    }

    runMutableGit(["push", "origin", expectedBranch], cliOptions.dryRun, `Push ${expectedBranch} to ${remoteBranchLabel}`);
  } else {
    console.log(`${remoteBranchLabel} is already up to date; no deploy sync push is needed.`);
  }

  // A release build can outlast the fetched view of origin.
  if (requireSync && !cliOptions.dryRun) {
    const live = runGitCapture(
      ["ls-remote", "--exit-code", "--refs", "origin", `refs/heads/${expectedBranch}`],
      `Verify ${remoteBranchLabel} before deployment`
    );
    if (live.split("\t")[0] !== sourceCommit) {
      fail(`Deploy stopped because ${remoteBranchLabel} changed during verification or build.`);
    }
  }

  if (install) {
    for (const command of install.commands) {
      runShellCommand(command, cliOptions.dryRun, `Install ${key}`);
    }
    for (const check of install.checks) {
      runShellCommand(check, cliOptions.dryRun, `Verify ${key}`);
    }
  } else {
    runRuntimePublishStep(config, key, expectedBranch, cliOptions.dryRun);
    logDeployMechanismMessage(key);
  }

  printPostTriggerStatusReport({
    repoRoot,
    title: cliOptions.dryRun ? "Post-deploy dry-run status report" : "Post-deploy status report",
    outcome: cliOptions.dryRun ? `Dry run only; no refs were changed for deploy ${key}.` : `Deploy ${key} completed successfully.`,
    currentBranch: getCurrentBranch(),
    branchNames: reportBranches,
    beforeSnapshot: preTriggerSnapshot,
    branchActions: install
      ? { [expectedBranch]: `${cliOptions.dryRun ? "Previewed" : "Ran"} ${key}.` }
      : getDeployStatusActions(config, expectedBranch),
    extraItems: [{ label: "Deployment source", value: `${remoteBranchLabel} @ ${getHeadCommit()}` }],
    // Validation notes are manual instructions. Only postDeployChecks are executable.
    nextSteps: target.postDeployValidation || (install ? [] : getDeployNextSteps(expectedBranch))
  });
}

function runRuntimePublishStep(config, targetKey, expectedBranch, dryRun) {
  const template =
    config.deploy && typeof config.deploy.runtimePublishCommand === "string"
      ? config.deploy.runtimePublishCommand.trim()
      : "";

  if (!template) {
    return;
  }

  const command = template
    .replace(/\{target\}/g, targetKey)
    .replace(/\{branch\}/g, expectedBranch);

  runShellCommand(command, dryRun, `Publish local ${targetKey} runtime bundle`);
}

// All core functions imported above — no local redefinitions needed.
// inspectRemoteState replaced with inspectBranchSyncState from core.
// printDirtySyncSummary replaced with printDirtySummary from core.
// runMutableGit, classifyStatusLine imported from core.

function findPublishedReleaseTag(tags) {
  for (const tag of tags) {
    if (gitRemoteTagExists(tag)) {
      return tag;
    }
  }

  return null;
}

function stopIfUnpublishedOrAhead(target, key, remoteExists, remoteState, remoteBranchLabel, requireSync) {
  if (!remoteExists && !target.allowFirstPublishBeforeDeploy) {
    fail(`Deploy target '${key}' requires an existing ${remoteBranchLabel}.`);
  }

  if (remoteState.ahead > 0 && !target.allowPushBeforeDeploy) {
    fail(`Deploy target '${key}' requires ${remoteBranchLabel} to be current before deployment.`);
  }

  if (requireSync && (!remoteExists || remoteState.ahead > 0)) {
    fail(`Deploy target '${key}' requires a clean, already-published ${remoteBranchLabel}.`);
  }
}

function createLocalCheckpointSnapshot(config, targetKey, dryRun) {
  const checkpointConfig = config.checkpoint || {};
  const checkpointBranch = `checkpoint/deploy-${targetKey}-${createTimestamp()}`;
  const checkpointMessage =
    typeof checkpointConfig.defaultCommitMessage === "string" && checkpointConfig.defaultCommitMessage.trim().length > 0
      ? `${checkpointConfig.defaultCommitMessage} before deploy ${targetKey}`
      : `checkpoint: preserve local working state before deploy ${targetKey}`;

  if (dryRun) {
    console.log(`[dry-run] Create local checkpoint branch '${checkpointBranch}' with message '${checkpointMessage}'.`);
    return;
  }

  runMutableGit(["add", "-A"], false, "Stage the local checkpoint snapshot");

  const checkpointTree = runGitCapture(["write-tree"], "Write checkpoint snapshot tree");
  const checkpointParent = runGitCapture(["rev-parse", "HEAD"], "Resolve checkpoint snapshot parent");
  const checkpointCommit = runGitCapture(
    ["commit-tree", checkpointTree, "-p", checkpointParent, "-m", checkpointMessage],
    "Create checkpoint snapshot commit"
  );

  runMutableGit(["branch", checkpointBranch, checkpointCommit], false, `Create local checkpoint branch ${checkpointBranch}`);
  console.log(`Created local checkpoint branch '${checkpointBranch}' at ${checkpointCommit}.`);
}

function parseArgs(argv) {
  const parsed = {
    target: null,
    dryRun: false,
    list: false,
    allowDirtySync: false,
    checkpointBeforeDirtySync: false,
    docsNoteKind: null,
    docsNote: null,
    commitMessage: null
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    switch (arg) {
      case "--dry-run":
        parsed.dryRun = true;
        break;
      case "--list":
        parsed.list = true;
        break;
      case "--allow-dirty-sync":
        parsed.allowDirtySync = true;
        break;
      case "--checkpoint-before-dirty-sync":
        parsed.checkpointBeforeDirtySync = true;
        break;
      case "--docs-updated":
      case "--no-docs-impact": {
        const value = argv[index + 1];

        if (!value || value.startsWith("--")) {
          fail(`${arg} requires a quoted reason.`);
        }

        if (parsed.docsNoteKind) {
          fail("Provide only one docs-impact flag.");
        }

        parsed.docsNoteKind = arg === "--docs-updated" ? "docs-updated" : "no-docs-impact";
        parsed.docsNote = value;
        index += 1;
        break;
      }
      case "--commit-message": {
        const value = argv[index + 1];

        if (!value || value.startsWith("--")) {
          fail("--commit-message requires a quoted commit message.");
        }

        parsed.commitMessage = value;
        index += 1;
        break;
      }
      default:
        if (arg.startsWith("--")) {
          fail(`Unknown option '${arg}'.`);
        }

        if (parsed.target) {
          fail(`Unexpected extra argument '${arg}'.`);
        }

        parsed.target = arg;
        break;
    }
  }

  return parsed;
}

function printUsage(exitCode) {
  const targets = policy.deploy.targets;
  const targetList = Object.keys(targets).join("|");
  console.log(
    "Usage: node scripts/tctbp-run-deploy.js <" +
      targetList +
      "> [--dry-run] [--docs-updated \"<reason>\" | --no-docs-impact \"<reason>\"] [--allow-dirty-sync] [--checkpoint-before-dirty-sync] [--commit-message \"<message>\"] [--list]"
  );

  console.log("Configured targets:");
  for (const [key, target] of Object.entries(targets)) {
    const aliases = target.aliases && target.aliases.length > 0 ? ` (aliases: ${target.aliases.join(", ")})` : "";
    console.log(`- ${key}: branch '${requiredBranch(key, target)}'${aliases}`);
  }

  process.exit(exitCode);
}

function getStatusReportBranches(config, extraBranches) {
  const branchModel = resolveBranchModel(config);
  return Array.from(
    new Set([...branchModel.significantBranches, ...(extraBranches || [])])
  );
}

function getDeployStatusActions(config, expectedBranch) {
  const branchModel = resolveBranchModel(config);
  const workingBranch = branchModel.workingBranch || "development";
  const preProductionBranch = branchModel.preProductionBranch || "staging";
  const productionBranch = branchModel.productionBranch;
  const actions = {};

  actions[workingBranch] = expectedBranch === workingBranch ? "Development local platform target can pick up origin/development." : "No change to development.";
  actions[preProductionBranch] = expectedBranch === preProductionBranch ? "Review candidate is current; confirm the review URL and environment." : "No change to review.";
  actions[productionBranch] =
    expectedBranch === productionBranch
      ? "Published shipped main state is the production deploy source; confirm the live environment."
      : "No change to production.";

  return actions;
}

function getDeployNextSteps(expectedBranch) {
  if (expectedBranch === "development") {
    return ["Confirm the development local platform target has picked up origin/development."];
  }

  if (expectedBranch === "staging") {
    return [
      "Confirm the review URL or endpoint is serving the expected candidate.",
      "Collect review feedback or return to development for the next slice."
    ];
  }

  return ["Confirm the production environment is serving the expected shipped release tag from main."];
}

function logDeployMechanismMessage(targetKey) {
  if (targetKey === "production") {
    console.log(
      "No separate deployment command is configured for this repo; use the production local platform target against the already-published shipped main state."
    );
    return;
  }

  console.log(
    `No separate deployment command is configured for this repo; publishing the branch is the deploy trigger for the local ${targetKey} target.`
  );
}

// logSection, logItem, fail, escapeRegExp — imported from core.
