#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLaneCheck } from '../bootstrap/check-lanes.mjs';
import { isValidRepoName, validateConfig } from '../core/config.mjs';
import { findSkillFile, resolveReviewScript } from '../core/skills.mjs';
import {
  buildBootstrapArgs,
  buildLaneEntry,
  buildSystemdUnits,
  buildWorkflowYaml,
  createStarterConfig,
  loadGlobalLanesDoc,
  resolveSetupUser,
  runAsync,
  upsertLaneViaDelegateSetup,
} from './lib.mjs';
import {
  formatDisplayPath,
  printBanner,
  printBox,
  printError,
  printHeader,
  printInfo,
  printSuccess,
  printWarn,
  promptInput,
  promptYesNo,
  selectMany,
  selectOne,
  withSpinner,
} from './ui.mjs';

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

const EFFORT_CHOICES = {
  agy: ['high', 'medium', 'low'],
  claude: ['high', 'medium', 'low', 'xhigh', 'max', 'ultracode'],
  copilot: ['high', 'medium', 'low', 'xhigh', 'max'],
  codex: ['high', 'medium', 'low'],
  grok: ['high', 'medium', 'low'],
};

const HELP = `setup — interactive setup wizard for debate-review-factory

Usage:
  node setup/wizard.mjs [--config <path>] [--skip-bootstrap] [--skip-systemd] [--help]

What it does:
  1. Ensures \`debate-review\` and \`delegate-skills\` are installed (unless --skip-bootstrap)
  2. Discovers installed CLIs and lets you pick or create ANY two reviewer lanes/models
  3. Configures profiles (\`comment\`/\`block\`, \`onTooLarge\`), identity (\`gh\` or \`github-app\`), and repos (\`poll\`/\`ci\`/\`both\`)
  4. Saves config after confirmation and prints systemd / background / CI deployment next steps
`;

function parseArgs(argv) {
  const opts = {
    skipBootstrap: false,
    skipSystemd: false,
    configPath: process.env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--skip-bootstrap') {
      opts.skipBootstrap = true;
    } else if (arg === '--skip-systemd') {
      opts.skipSystemd = true;
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new Error('missing value for --config');
      opts.configPath = path.resolve(argv[++i]);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

function runBootstrapIfNeeded(skipBootstrap, configPath) {
  if (skipBootstrap) return;
  const script = path.resolve('bootstrap', 'install.mjs');
  const res = spawnSync(process.execPath, [...buildBootstrapArgs(script, configPath), '--for-setup'], { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error('Bootstrap check failed; fix the issue above and re-run setup.');
  }
}

async function discoverReviewCapableClis() {
  const discoverScript = findSkillFile('delegate-setup', path.join('scripts', 'discover.mjs'));
  if (!discoverScript) throw new Error('delegate-setup/scripts/discover.mjs not found (run `npm run bootstrap`)');
  return withSpinner(
    'Discovering installed read-only reviewer CLIs...',
    async () => {
      const res = await runAsync(process.execPath, [discoverScript], { encoding: 'utf8', timeout: 60_000 });
      if (res.error) {
        throw new Error(`Failed to run discover.mjs: ${res.error.message}`);
      }
      if (res.status !== 0 || !res.stdout) {
        throw new Error(`Failed to run discover.mjs: ${res.stderr || `exit ${res.status}`}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        throw new Error(`discover.mjs returned invalid JSON: ${err.message}${res.stderr ? ` (${res.stderr.trim()})` : ''}`);
      }
      return (parsed.discovered || []).filter((item) => item.supports?.includes('readOnly'));
    },
    {
      successText: (found) => `Discovered ${found.length} read-only reviewer CLI(s)${found.length ? `: ${found.map((c) => c.key).join(', ')}` : ''}`,
      failText: 'Failed to discover reviewer CLIs',
    }
  );
}

async function loadGlobalLanes() {
  const configScript = findSkillFile('delegate-setup', path.join('scripts', 'config.mjs'));
  if (!configScript) throw new Error('delegate-setup/scripts/config.mjs not found (run `npm run bootstrap`)');
  return withSpinner(
    'Loading global delegate-skills lanes...',
    async () => {
      const doc = loadGlobalLanesDoc(configScript);
      return { configScript, lanes: doc.lanes };
    },
    {
      successText: ({ lanes }) => `Loaded ${Object.keys(lanes).length} global lane(s)`,
      failText: 'Failed to load global lanes',
    }
  );
}

async function loadModelsForCli(cli) {
  const base = cli.models?.values || [];
  if (cli.key === 'opencode' && cli.models?.truncated && cli.path) {
    return withSpinner(
      'Loading full OpenCode model list...',
      async () => {
        const res = await runAsync(cli.path, ['models'], { encoding: 'utf8', timeout: 20_000 });
        if (res.status === 0 && res.stdout) {
          const full = res.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => /^[^/\s]+\/[^\s]+$/.test(line));
          if (full.length > 0) return [...new Set(full)];
        }
        return base;
      },
      {
        successText: (models) => `Loaded ${models.length} OpenCode model(s)`,
        failText: 'Could not load full OpenCode model list; using cached subset',
      }
    );
  }
  return base;
}

async function pickModel(cli) {
  const values = await loadModelsForCli(cli);
  if (values.length === 0) {
    return promptInput(
      `Model for ${cli.key}${cli.key === 'opencode' ? ' (provider/model, required)' : ' (optional, enter to skip)'}`,
      '',
      cli.key === 'opencode'
        ? (v) => (v.includes('/') && v.indexOf('/') > 0 && /[^/]/.test(v.slice(v.indexOf('/') + 1)) ? null : 'OpenCode requires provider/model')
        : null
    );
  }

  const options = [
    ...values.map((m) => ({ label: m, value: m })),
    { label: '(type custom model name...)', value: '__custom__' },
  ];

  const picked = await selectOne({
    title: `Choose model for ${cli.key} (${values.length} available)`,
    options,
    searchable: values.length > 8,
  });

  if (picked !== '__custom__') return picked;

  return promptInput(
    `Custom model for ${cli.key}${cli.key === 'opencode' ? ' (provider/model)' : ''}`,
    '',
    cli.key === 'opencode'
      ? (v) => (v.includes('/') && v.indexOf('/') > 0 && /[^/]/.test(v.slice(v.indexOf('/') + 1)) ? null : 'OpenCode requires provider/model')
      : (v) => (v.length > 0 ? null : 'model cannot be empty')
  );
}

async function pickDial(cli) {
  let effort = '';
  let variant = '';
  if (cli.supports.includes('variant')) {
    variant = await selectOne({
      title: `Reasoning variant for ${cli.key}`,
      options: [
        { label: '(default / none)', value: '' },
        { label: 'high', value: 'high' },
        { label: 'medium', value: 'medium' },
        { label: 'low', value: 'low' },
        { label: 'minimal', value: 'minimal' },
        { label: 'max', value: 'max' },
      ],
    });
  } else if (cli.supports.includes('effort')) {
    const choices = EFFORT_CHOICES[cli.key] || ['high', 'medium', 'low'];
    effort = await selectOne({
      title: `Reasoning effort for ${cli.key}`,
      options: [
        { label: '(default / none)', value: '' },
        ...choices.map((c) => ({ label: c, value: c })),
      ],
    });
  }
  return { effort, variant };
}

async function selectOrCreateLane(roleLabel, { clis, configScript, lanes, excludeLane = null }) {
  while (true) {
    const capableKeys = new Set(clis.map((c) => c.key));
    const compatibleNames = Object.keys(lanes).filter(
      (name) => name !== excludeLane && capableKeys.has(lanes[name]?.implementer)
    );
    const defaultName = roleLabel === 'main' ? 'review-main' : 'review-debate';

    if (compatibleNames.length > 0) {
      const options = [
        ...compatibleNames.map((name) => {
          const l = lanes[name];
          const dial = l.variant ? `, variant=${l.variant}` : l.effort ? `, effort=${l.effort}` : '';
          return {
            label: `Use existing lane "${name}" (${l.implementer}${l.model ? `, ${l.model}` : ''}${dial})`,
            value: { action: 'use', name },
          };
        }),
        { label: `Create or update a lane for ${roleLabel}`, value: { action: 'create' } },
      ];

      const matchIdx = compatibleNames.indexOf(defaultName);
      const initialIndex = matchIdx !== -1 ? matchIdx : options.length - 1;
      const choice = await selectOne({
        title: `Choose ${roleLabel} lane`,
        options,
        initialIndex,
      });
      if (choice.action === 'use') {
        return { laneName: choice.name, lanes };
      }
    } else {
      console.log(`\nNo compatible read-only lanes available for ${roleLabel} — creating "${defaultName}".`);
    }

    const laneName = await promptInput(
      `Lane name for ${roleLabel}`,
      defaultName,
      (v) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) {
          return 'must start with alphanumeric and use only A-Z, a-z, 0-9, ., _, -';
        }
        if (excludeLane && v === excludeLane) {
          return `must be different from main lane "${excludeLane}"`;
        }
        return null;
      }
    );

    const cli = await selectOne({
      title: `Choose reviewer CLI for "${laneName}"`,
      options: clis.map((c) => ({
        label: `${c.key} (${c.version || 'installed'}${c.authenticated === true ? ', logged in' : ''})`,
        value: c,
      })),
    });

    const model = cli.supports.includes('model') ? await pickModel(cli) : '';
    const { effort, variant } = await pickDial(cli);
    const entry = buildLaneEntry({ implementer: cli.key, model, effort, variant });

    console.log(`\nPreview lane "${laneName}": ${JSON.stringify(entry)}`);
    console.log('(Lanes live in ~/.config/delegate-skills/config.json so `review-pr.mjs` can use them when cloning any target repo.)');
    if (await promptYesNo(`Save lane "${laneName}"?`, true)) {
      const updatedLanes = upsertLaneViaDelegateSetup({ delegateConfigScript: configScript, laneName, laneEntry: entry });
      console.log(`✓ Saved lane "${laneName}"`);
      return { laneName, lanes: updatedLanes };
    }

    if (!(await promptYesNo(`Re-pick ${roleLabel} lane instead?`, true))) {
      throw new Error('Lane setup cancelled by user.');
    }
  }
}

async function getGhLogin() {
  return withSpinner(
    'Checking GitHub CLI login...',
    async () => {
      const res = await runAsync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8', timeout: 15_000 });
      return res.status === 0 ? res.stdout.trim() : '';
    },
    {
      successText: (login) => (login ? `Authenticated with gh as @${login}` : 'gh CLI is not logged in (optional if using GitHub App)'),
    }
  );
}

async function listGhRepos() {
  return withSpinner(
    'Fetching GitHub repositories via gh...',
    async () => {
      const res = await runAsync('gh', ['repo', 'list', '--limit', '50', '--json', 'nameWithOwner'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (res.status !== 0 || !res.stdout) return [];
      try {
        return JSON.parse(res.stdout).map((r) => r.nameWithOwner).filter(Boolean);
      } catch {
        return [];
      }
    },
    {
      successText: (repos) => (repos.length > 0 ? `Found ${repos.length} GitHub repository(ies)` : 'No repositories returned by gh repo list'),
    }
  );
}

function expandHome(filePath) {
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

async function configureIdentity(currentIdentity) {
  const mode = await selectOne({
    title: 'GitHub authentication mode',
    options: [
      { label: 'gh CLI account (default — uses `gh auth login` on this VPS)', value: 'gh' },
      { label: 'GitHub App (optional — bot identity + Checks API `neutral` status)', value: 'github-app' },
    ],
    initialIndex: currentIdentity?.mode === 'github-app' ? 1 : 0,
  });

  if (mode === 'gh') return { mode: 'gh' };

  const validatePositiveId = (v) => (/^[1-9][0-9]*$/.test(v) ? null : 'must be a positive integer ID');
  const appId = await promptInput('GitHub App ID', currentIdentity?.appId || '', validatePositiveId);
  const installationId = await promptInput('GitHub App Installation ID', currentIdentity?.installationId || '', validatePositiveId);

  const rawKeyPath = await promptInput(
    'Absolute path to .pem private key',
    currentIdentity?.privateKeyPath || '',
    (v) => {
      const resolved = expandHome(v);
      if (!path.isAbsolute(resolved)) return 'must be an absolute path (or ~/...)';
      try {
        const st = fs.statSync(resolved);
        if (!st.isFile()) return 'path is not a file';
        fs.accessSync(resolved, fs.constants.R_OK);
        return null;
      } catch (err) {
        return `unreadable key file: ${err.message}`;
      }
    }
  );
  return { mode: 'github-app', appId, installationId, privateKeyPath: expandHome(rawKeyPath) };
}

async function configureProfile(existingProfiles, { clis, configScript, initialLanes, reviewScript: configuredReviewScript = null }) {
  let lanes = initialLanes;
  const existingNames = Object.keys(existingProfiles);
  let profileName = '';

  if (existingNames.length > 0) {
    const choice = await selectOne({
      title: 'Choose profile to configure',
      options: [
        ...existingNames.map((name) => {
          const p = existingProfiles[name];
          return {
            label: `Edit "${name}" (${p.mainLane} vs ${p.debateLane}, ${p.onFindings})`,
            value: name,
          };
        }),
        { label: 'Create a new profile', value: '__new__' },
      ],
    });
    if (choice !== '__new__') {
      profileName = choice;
    }
  }

  if (!profileName) {
    let suggested = 'default';
    if (existingProfiles[suggested]) {
      let n = 2;
      while (existingProfiles[`profile-${n}`]) n += 1;
      suggested = `profile-${n}`;
    }
    profileName = await promptInput(
      'Profile name (lowercase letters, digits, hyphens)',
      suggested,
      (v) => (PROFILE_NAME_RE.test(v) ? null : 'must match ^[a-z0-9][a-z0-9-]{0,40}$')
    );
  }

  const prevProfile = existingProfiles[profileName] || {};

  const mainSel = await selectOrCreateLane('main', { clis, configScript, lanes });
  lanes = mainSel.lanes;
  const debateSel = await selectOrCreateLane('debate', {
    clis,
    configScript,
    lanes,
    excludeLane: mainSel.laneName,
  });
  lanes = debateSel.lanes;

  const onFindings = await selectOne({
    title: `When P0/P1 findings exist for profile "${profileName}"`,
    options: [
      { label: 'comment — post review comment only (never block merge)', value: 'comment' },
      { label: 'block — post review comment + set failing GitHub status', value: 'block' },
    ],
    initialIndex: prevProfile.onFindings === 'block' ? 1 : 0,
  });

  const onTooLarge = await selectOne({
    title: `When a PR exceeds maxChangedFiles for profile "${profileName}"`,
    options: [
      { label: 'warn — skip review, post split advice comment, set non-blocking status (success / neutral)', value: 'warn' },
      { label: 'block — skip review, post split advice comment, set failure status', value: 'block' },
    ],
    initialIndex: prevProfile.onTooLarge === 'block' ? 1 : 0,
  });

  const commentOnTooLarge = await promptYesNo('Post a PR comment advising to split huge PRs?', prevProfile.commentOnTooLarge ?? true);

  const contested = await selectOne({
    title: `When the debate refutes a finding but the main reviewer keeps it (profile "${profileName}")`,
    options: [
      { label: 'skill default — let the installed skill decide (recommended)', value: undefined },
      { label: 'post — keep it in the review, tagged contested', value: 'post' },
      { label: 'drop — omit it from the review', value: 'drop' },
    ],
    initialIndex: prevProfile.contested === 'post' ? 1 : prevProfile.contested === 'drop' ? 2 : 0,
  });

  const minConfidenceInput = await promptInput(
    'Minimum finding confidence to keep (0–1, blank = skill default)',
    prevProfile.minConfidence !== undefined ? String(prevProfile.minConfidence) : '',
    (v) => {
      if (v.trim() === '') return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= 1 ? null : 'must be a number between 0 and 1';
    }
  );
  const minConfidence = minConfidenceInput.trim() === '' ? undefined : Number(minConfidenceInput);

  if (await promptYesNo('Run `review-pr.mjs --check` right now to test both lanes?', true)) {
    const reviewScript = resolveReviewScript(configuredReviewScript);
    if (reviewScript) {
      const checkRes = runLaneCheck({
        script: reviewScript,
        mainLane: mainSel.laneName,
        debateLane: debateSel.laneName,
      });
      if (checkRes.status !== 0) {
        const cont = await promptYesNo('Lane check failed above. Keep this profile anyway?', false);
        if (!cont) throw new Error('Setup aborted because lane check failed.');
      }
    }
  }

  return {
    lanes,
    profileName,
    profile: {
      mainLane: mainSel.laneName,
      debateLane: debateSel.laneName,
      env: {},
      onFindings,
      onTooLarge,
      commentOnTooLarge,
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(contested !== undefined ? { contested } : {}),
    },
  };
}

async function promptManualRepos(existingSet) {
  const added = [];
  while (true) {
    const manual = await promptInput(
      'Repository (OWNER/REPO, or blank to stop)',
      '',
      (v) => {
        if (!v) return null;
        if (!isValidRepoName(v)) return 'must be OWNER/REPO without dot segments';
        return null;
      }
    );
    if (!manual) break;
    if (!existingSet.has(manual)) {
      added.push(manual);
      existingSet.add(manual);
    }
    if (!(await promptYesNo('Add another repository manually?', false))) break;
  }
  return added;
}

async function configureRepos(config, defaultAuthor) {
  const ghRepos = await listGhRepos();
  const profileNames = Object.keys(config.profiles);
  const selectedRepos = [];
  const seen = new Set();

  if (ghRepos.length > 0) {
    const picked = await selectMany({
      title: 'Check repositories to configure',
      options: [
        ...ghRepos.map((r) => ({ label: r, value: r })),
        { label: '(enter additional OWNER/REPO manually)', value: '__manual__' },
        { label: '(skip / keep existing repositories unchanged)', value: '__skip__' },
      ],
      initialSelected: Object.keys(config.repos).filter((r) => ghRepos.includes(r)),
      minSelected: Object.keys(config.repos).length === 0 ? 1 : 0,
      searchable: true,
    });
    const skipRepos = picked.length === 1 && picked[0] === '__skip__';
    if (!skipRepos) {
      for (const r of picked) {
        if (r !== '__manual__' && r !== '__skip__' && !seen.has(r)) {
          selectedRepos.push(r);
          seen.add(r);
        }
      }
      if (picked.includes('__manual__')) {
        selectedRepos.push(...(await promptManualRepos(seen)));
      }

      const uncheckedExisting = Object.keys(config.repos).filter(
        (r) => ghRepos.includes(r) && !seen.has(r)
      );
      if (uncheckedExisting.length > 0) {
        if (await promptYesNo(`Remove unchecked repo(s) from config (${uncheckedExisting.join(', ')})?`, true)) {
          for (const r of uncheckedExisting) delete config.repos[r];
        }
      }
    }
  } else {
    console.log('\nNo repositories returned by `gh repo list` (if using `gh`, check `gh auth status`).');
    if (await promptYesNo('Enter repositories manually now?', Object.keys(config.repos).length === 0)) {
      selectedRepos.push(...(await promptManualRepos(seen)));
    }
  }

  for (const repoName of selectedRepos) {
    console.log('');
    printInfo(`Configuring ${repoName}`);
    const existingRepo = config.repos[repoName] || {};

    const profile = profileNames.length === 1
      ? profileNames[0]
      : await selectOne({
        title: `Profile for ${repoName}`,
        options: profileNames.map((p) => ({ label: p, value: p })),
        initialIndex: Math.max(0, profileNames.indexOf(existingRepo.profile)),
      });

    const trigger = await selectOne({
      title: `Trigger mode for ${repoName}`,
      options: [
        { label: 'poll — systemd timer checks on a schedule (default 3m, no workflow file needed)', value: 'poll' },
        { label: 'ci — GitHub Actions self-hosted runner triggers immediately', value: 'ci' },
        { label: 'both — instant CI + poller safety net with atomic dedupe', value: 'both' },
      ],
      initialIndex: Math.max(0, ['poll', 'ci', 'both'].indexOf(existingRepo.trigger)),
    });

    const authorsRaw = await promptInput(
      'Allowed PR author logins (comma-separated)',
      existingRepo.authors?.join(',') || defaultAuthor,
      (v) => {
        const list = v.split(',').map((s) => s.trim()).filter(Boolean);
        return list.length > 0 ? null : 'at least one GitHub username is required';
      }
    );
    const authors = authorsRaw.split(',').map((s) => s.trim()).filter(Boolean);

    const maxDefault = existingRepo.maxChangedFiles ?? config.defaults?.maxChangedFiles ?? 150;
    const maxChangedFiles = Number(await promptInput(
      'maxChangedFiles for this repo',
      String(maxDefault),
      (v) => {
        const n = Number(v);
        return Number.isInteger(n) && n >= 1 && n <= 5000 ? null : 'must be an integer between 1 and 5000';
      }
    ));

    config.repos[repoName] = {
      ...existingRepo,
      profile,
      trigger,
      authors,
      maxChangedFiles,
    };
  }
}

function writeGeneratedDeploymentFiles(
  config,
  configPath,
  { runnerLabel = 'self-hosted', pollIntervalMin = 3, pollDeploy = 'systemd' } = {}
) {
  const factoryDir = process.cwd();
  const generatedDir = path.join(factoryDir, 'generated');
  const triggers = Object.values(config.repos).map((r) => r.trigger);
  const needsPoll = triggers.some((t) => t === 'poll' || t === 'both');
  const needsCi = triggers.some((t) => t === 'ci' || t === 'both');

  if ((needsPoll && pollDeploy === 'systemd') || needsCi) {
    fs.mkdirSync(generatedDir, { recursive: true });
  }

  if (needsPoll && pollDeploy === 'systemd') {
    try {
      const user = resolveSetupUser();
      const units = buildSystemdUnits({ user, factoryDir, configPath, pollIntervalMin });
      const systemdOut = path.join(generatedDir, 'systemd');
      fs.mkdirSync(systemdOut, { recursive: true });
      const serviceFile = path.join(systemdOut, 'debate-review-poller.service');
      const timerFile = path.join(systemdOut, 'debate-review-poller.timer');
      fs.writeFileSync(serviceFile, units.service);
      fs.writeFileSync(timerFile, units.timer);

      console.log('');
      printBox({
        title: `Next Steps · Polling (every ${pollIntervalMin}m, user "${user}")`,
        rows: [
          `sudo cp "${formatDisplayPath(serviceFile)}" /etc/systemd/system/`,
          `sudo cp "${formatDisplayPath(timerFile)}" /etc/systemd/system/`,
          'sudo systemctl daemon-reload',
          'sudo systemctl enable --now debate-review-poller.timer',
        ],
      });
    } catch (err) {
      printWarn(`Could not generate systemd unit files (${err.message}); config is already saved.`);
      printInfo(`You can run polling directly via: npm run poll:watch:bg -- --interval ${pollIntervalMin * 60}`);
    }
  } else if (needsPoll && pollDeploy === 'background') {
    const intervalSec = pollIntervalMin * 60;
    console.log('');
    printBox({
      title: `Next Steps · Background Watcher (every ${pollIntervalMin}m / ${intervalSec}s)`,
      rows: [
        `npm run poll:watch:bg -- --interval ${intervalSec}   # start detached watcher (logs to poller.log)`,
        'npm run poll:watch:status                            # check if watcher is running',
        'npm run poll:watch:stop                              # stop watcher cleanly',
      ],
    });
  }

  if (needsCi) {
    const workflowPath = path.join(generatedDir, 'debate-review.yml');
    fs.writeFileSync(workflowPath, buildWorkflowYaml({ factoryDir, configPath, runnerLabel }));

    console.log('');
    printBox({
      title: 'Next Steps · CI (self-hosted runner)',
      rows: [
        `1. Copy ${formatDisplayPath(workflowPath)} to .github/workflows/debate-review.yml in each CI repo.`,
        `2. Register a self-hosted runner on this host with label "${runnerLabel}" as the same OS user.`,
      ],
    });
  }
}

function printConfigSummaryCard(
  config,
  configPath,
  { runnerLabel = 'self-hosted', pollIntervalMin = 3, pollDeploy = 'systemd' } = {}
) {
  const idStr = config.identity?.mode === 'github-app'
    ? `github-app (appId=${config.identity.appId}, install=${config.identity.installationId})`
    : 'gh CLI account';
  const triggers = Object.values(config.repos).map((r) => r.trigger);
  const needsPoll = triggers.some((t) => t === 'poll' || t === 'both');
  const needsCi = triggers.some((t) => t === 'ci' || t === 'both');
  const pollModeLabel = pollDeploy === 'systemd'
    ? 'systemd timer'
    : pollDeploy === 'background'
      ? 'background watcher (poll:watch:bg)'
      : 'manual';
  const rows = [
    `Config   : ${formatDisplayPath(configPath)}`,
    `Identity : ${idStr}`,
    `Defaults : dailyLimit=${config.defaults?.dailyLimit ?? 10}, debounce=${config.defaults?.debounceSec ?? 120}s, maxFiles=${config.defaults?.maxChangedFiles ?? 150}`,
    ...(needsPoll ? [`Poll     : every ${pollIntervalMin} minute${pollIntervalMin === 1 ? '' : 's'} (${pollModeLabel})`] : []),
    ...(needsCi ? [`CI       : runner label "${runnerLabel}"`] : []),
    'Profiles :',
  ];
  for (const [name, p] of Object.entries(config.profiles)) {
    rows.push(`  • ${name}: ${p.mainLane} vs ${p.debateLane} | findings=${p.onFindings} | too-large=${p.onTooLarge || 'warn'} | contested=${p.contested ?? config.defaults.contested ?? 'skill default'} | minConfidence=${p.minConfidence ?? config.defaults.minConfidence ?? 'skill default'}`);
  }
  const repoEntries = Object.entries(config.repos);
  rows.push(`Repos (${repoEntries.length}) :`);
  if (repoEntries.length === 0) {
    rows.push('  (none configured)');
  } else {
    for (const [repo, r] of repoEntries) {
      rows.push(`  • ${repo}: ${r.trigger} | profile=${r.profile} | authors=${r.authors.join(',')}`);
    }
  }
  printBox({ title: 'Configuration Summary', rows });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  printHeader(
    'debate-review-factory · Setup Wizard',
    'Two-model PR review service · lanes, profiles, repos & deployment files'
  );
  runBootstrapIfNeeded(opts.skipBootstrap, opts.configPath);

  const clis = await discoverReviewCapableClis();
  if (clis.length === 0) {
    throw new Error('No read-only-capable reviewer CLIs discovered (install e.g. opencode, claude, agy, or codex).');
  }

  let { configScript, lanes } = await loadGlobalLanes();
  const shortCfgPath = formatDisplayPath(opts.configPath);

  let config = createStarterConfig();
  if (fs.existsSync(opts.configPath)) {
    const keep = await promptYesNo(`Found existing config at ${shortCfgPath}. Edit/add to it?`, true);
    if (keep) {
      let existingRaw;
      try {
        existingRaw = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
        validateConfig(existingRaw, opts.configPath);
      } catch (err) {
        throw new Error(`Existing config at ${shortCfgPath} is invalid: ${err.message}`);
      }
      config = existingRaw;
    } else {
      printWarn(`Starting fresh configuration (will overwrite ${shortCfgPath} only if you confirm at the end).`);
    }
  }

  printBanner(1, 4, 'GitHub Authentication');
  config.identity = await configureIdentity(config.identity);

  printBanner(2, 4, 'Reviewer Lanes & Profile');
  do {
    const profRes = await configureProfile(config.profiles, {
      clis,
      configScript,
      initialLanes: lanes,
      reviewScript: config.defaults?.reviewScript ?? null,
    });
    lanes = profRes.lanes;
    config.profiles[profRes.profileName] = profRes.profile;
  } while (await promptYesNo('Add or edit another profile?', false));

  printBanner(3, 4, 'Repositories & Triggers (poll / ci / both)');
  const defaultAuthor = await getGhLogin();
  await configureRepos(config, defaultAuthor);

  const needsPoll = Object.values(config.repos).some((r) => r.trigger === 'poll' || r.trigger === 'both');
  let pollIntervalMin = 3;
  let pollDeploy = opts.skipSystemd ? 'background' : 'systemd';
  if (needsPoll) {
    if (!opts.skipSystemd) {
      const hasSystemd = fs.existsSync('/run/systemd/system');
      pollDeploy = await selectOne({
        title: 'How do you want to run polling?',
        options: [
          { label: 'systemd — generate systemd service & timer units (Linux hosts)', value: 'systemd' },
          { label: 'background — detached watcher via `npm run poll:watch:bg` (containers / no systemd)', value: 'background' },
          { label: 'none — skip scheduler setup (run `npm run poll` or `poll:watch` manually)', value: 'none' },
        ],
        initialIndex: hasSystemd ? 0 : 1,
      });
    }
    if (pollDeploy !== 'none') {
      pollIntervalMin = Number(await promptInput(
        'Polling interval in minutes',
        '3',
        (v) => {
          const n = Number(v);
          return Number.isInteger(n) && n >= 1 && n <= 1440 ? null : 'must be an integer between 1 and 1440';
        }
      ));
    }
  }

  const needsCi = Object.values(config.repos).some((r) => r.trigger === 'ci' || r.trigger === 'both');
  let runnerLabel = 'self-hosted';
  if (needsCi) {
    runnerLabel = await promptInput(
      'GitHub Actions runner label (use a dedicated label if the repo/org has multiple runners)',
      'self-hosted'
    );
  }

  printBanner(4, 4, 'Review & Save');
  const validated = validateConfig(config, opts.configPath);
  printConfigSummaryCard(config, opts.configPath, { runnerLabel, pollIntervalMin, pollDeploy });

  if (await promptYesNo('View raw JSON before saving?', false)) {
    console.log(JSON.stringify(config, null, 2));
  }

  if (!(await promptYesNo(`Write configuration to ${shortCfgPath}?`, true))) {
    printWarn('Aborted without writing.');
    return;
  }

  fs.mkdirSync(path.dirname(opts.configPath), { recursive: true });
  fs.writeFileSync(opts.configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  const repoCount = Object.keys(validated.repos).length;
  printSuccess(`Saved ${shortCfgPath} (${repoCount} repo(s) configured)`);

  writeGeneratedDeploymentFiles(validated, opts.configPath, { runnerLabel, pollIntervalMin, pollDeploy });
  if (repoCount === 0) {
    console.log('');
    printWarn('No repositories configured yet — re-run `npm run setup` and press Space to check at least one repo.');
  } else {
    console.log('');
    printBox({
      title: 'Quick Test Commands',
      rows: [
        'npm run poll -- --dry-run   # preview reviews in terminal (posts nothing)',
        'npm run poll                # post reviews & statuses on GitHub',
      ],
    });
  }
}

main().catch((err) => {
  printError(`setup failed: ${err.message}`);
  process.exit(1);
});
