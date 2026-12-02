#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { isValidRepoName, validateConfig } from '../core/config.mjs';
import { findSkillFile, resolveReviewScript } from '../core/skills.mjs';
import {
  buildLaneEntry,
  buildSystemdUnits,
  buildWorkflowYaml,
  createStarterConfig,
  loadGlobalLanesDoc,
  upsertLaneViaDelegateSetup,
} from './lib.mjs';

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

const HELP = `setup — interactive setup wizard for debate-review-factory

Usage:
  node setup/wizard.mjs [--config <path>] [--skip-bootstrap] [--help]

What it does:
  1. Ensures \`debate-review\` and \`delegate-skills\` are installed (unless --skip-bootstrap)
  2. Discovers installed CLIs and lets you pick or create ANY two reviewer lanes/models
  3. Configures profiles (\`comment\`/\`block\`, \`onTooLarge\`), identity (\`gh\` or \`github-app\`), and repos (\`poll\`/\`ci\`/\`both\`)
  4. Saves config after confirmation and prints systemd / CI workflow next steps
`;

function parseArgs(argv) {
  const opts = {
    skipBootstrap: false,
    configPath: process.env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--skip-bootstrap') {
      opts.skipBootstrap = true;
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new Error('missing value for --config');
      opts.configPath = path.resolve(argv[++i]);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

async function ask(rl, promptText, defaultVal = '') {
  const suffix = defaultVal ? ` [${defaultVal}]` : '';
  const answer = (await rl.question(`${promptText}${suffix}: `)).trim();
  return answer || defaultVal;
}

async function askValidated(rl, promptText, defaultVal, validateFn) {
  while (true) {
    const value = await ask(rl, promptText, defaultVal);
    const err = validateFn(value);
    if (!err) return value;
    console.log(`Invalid input: ${err}`);
  }
}

async function askYesNo(rl, promptText, defaultYes = false) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  const answer = (await rl.question(`${promptText} [${hint}]: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

async function chooseOption(rl, title, options, defaultIndex = 0) {
  console.log(`\n${title}`);
  for (let i = 0; i < options.length; i += 1) {
    console.log(`  ${i + 1}) ${options[i].label}`);
  }
  while (true) {
    const raw = await ask(rl, 'Select number', String(defaultIndex + 1));
    const idx = Number(raw) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < options.length) {
      return options[idx].value;
    }
    console.log(`Please enter a number between 1 and ${options.length}.`);
  }
}

function runBootstrapIfNeeded(skipBootstrap) {
  if (skipBootstrap) return;
  const script = path.resolve('bootstrap', 'install.mjs');
  const res = spawnSync(process.execPath, [script], { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error('Bootstrap check failed; fix the issue above and re-run setup.');
  }
}

function discoverReviewCapableClis() {
  const discoverScript = findSkillFile('delegate-setup', path.join('scripts', 'discover.mjs'));
  if (!discoverScript) throw new Error('delegate-setup/scripts/discover.mjs not found (run `npm run bootstrap`)');
  const res = spawnSync(process.execPath, [discoverScript], { encoding: 'utf8', timeout: 60_000 });
  if (res.error) {
    throw new Error(`Failed to run discover.mjs: ${res.error.message}`);
  }
  if (res.status !== 0 || !res.stdout) {
    throw new Error(`Failed to run discover.mjs: ${res.stderr || `exit ${res.status}`}`);
  }
  const parsed = JSON.parse(res.stdout);
  return (parsed.discovered || []).filter((item) => item.supports?.includes('readOnly'));
}

function loadGlobalLanes() {
  const configScript = findSkillFile('delegate-setup', path.join('scripts', 'config.mjs'));
  if (!configScript) throw new Error('delegate-setup/scripts/config.mjs not found (run `npm run bootstrap`)');
  const doc = loadGlobalLanesDoc(configScript);
  return { configScript, lanes: doc.lanes };
}

async function pickModel(rl, cli) {
  const values = cli.models?.values || [];
  if (values.length === 0) {
    return ask(rl, `Model for ${cli.key}${cli.key === 'opencode' ? ' (provider/model, required)' : ' (optional, enter to skip)'}`);
  }

  let filter = '';
  if (values.length > 20) {
    console.log(`\n${cli.key} reported ${values.length}+ models (e.g. ${values.slice(0, 5).join(', ')}).`);
    filter = await ask(rl, 'Filter models by substring (or press Enter to type model directly)', '');
  }

  const matches = filter
    ? values.filter((m) => m.toLowerCase().includes(filter.toLowerCase())).slice(0, 20)
    : values.slice(0, 20);

  if (matches.length > 0 && (values.length <= 20 || filter)) {
    const opts = [
      ...matches.map((m) => ({ label: m, value: m })),
      { label: '(type custom model name)', value: '__custom__' },
    ];
    const picked = await chooseOption(rl, `Models for ${cli.key}`, opts, 0);
    if (picked !== '__custom__') return picked;
  }

  return ask(rl, `Enter model for ${cli.key}${cli.key === 'opencode' ? ' (provider/model)' : ''}`);
}

async function selectOrCreateLane(rl, roleLabel, { clis, configScript, lanes }) {
  const existingNames = Object.keys(lanes);
  const options = [
    ...existingNames.map((name) => {
      const l = lanes[name];
      return {
        label: `Use existing lane "${name}" (${l.implementer}${l.model ? `, ${l.model}` : ''})`,
        value: { action: 'use', name },
      };
    }),
    { label: `Create or update a lane for ${roleLabel}`, value: { action: 'create' } },
  ];

  const defaultName = roleLabel === 'main' ? 'review-main' : 'review-debate';
  const defIdx = Math.max(0, existingNames.indexOf(defaultName));
  const choice = await chooseOption(rl, `Choose ${roleLabel} lane`, options, existingNames.length ? defIdx : 0);

  if (choice.action === 'use') {
    return { laneName: choice.name, lanes };
  }

  const laneName = await askValidated(
    rl,
    'Lane name',
    defaultName,
    (v) => (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) ? null : 'must start with alphanumeric and use only A-Z, a-z, 0-9, ., _, -')
  );
  const cli = await chooseOption(
    rl,
    `Choose reviewer CLI for "${laneName}"`,
    clis.map((c) => ({
      label: `${c.key} (${c.version || 'installed'}${c.authenticated === true ? ', logged in' : ''})`,
      value: c,
    }))
  );

  let model = '';
  if (cli.supports.includes('model')) {
    while (true) {
      model = await pickModel(rl, cli);
      if (cli.key !== 'opencode' || (model.includes('/') && model.indexOf('/') > 0 && /[^/]/.test(model.slice(model.indexOf('/') + 1)))) {
        break;
      }
      console.log('OpenCode requires model in `provider/model` format (e.g. opencode/big-pickle).');
    }
  }

  let effort = '';
  let variant = '';
  if (cli.supports.includes('variant')) {
    variant = await ask(rl, 'Reasoning variant (e.g. high, medium, low; enter to skip)', '');
  } else if (cli.supports.includes('effort')) {
    effort = await ask(rl, 'Reasoning effort (e.g. high, medium, low; enter to skip)', '');
  }

  const entry = buildLaneEntry({ implementer: cli.key, model, effort, variant });
  console.log(`\nPreview lane "${laneName}": ${JSON.stringify(entry)}`);
  const ok = await askYesNo(rl, 'Write this lane to global delegate-skills config?', true);
  if (!ok) {
    throw new Error('Lane creation cancelled by user.');
  }
  const updatedLanes = upsertLaneViaDelegateSetup({ delegateConfigScript: configScript, laneName, laneEntry: entry });
  console.log(`✓ Saved lane "${laneName}"`);
  return { laneName, lanes: updatedLanes };
}

function getGhLogin() {
  const res = spawnSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8', timeout: 15_000 });
  return res.status === 0 ? res.stdout.trim() : '';
}

function listGhRepos() {
  const res = spawnSync('gh', ['repo', 'list', '--limit', '30', '--json', 'nameWithOwner'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  try {
    return JSON.parse(res.stdout).map((r) => r.nameWithOwner).filter(Boolean);
  } catch {
    return [];
  }
}

function expandHome(filePath) {
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

async function configureIdentity(rl, currentIdentity) {
  const mode = await chooseOption(
    rl,
    'GitHub authentication mode',
    [
      { label: 'gh CLI account (default — uses `gh auth login` on this VPS)', value: 'gh' },
      { label: 'GitHub App (optional — bot identity + Checks API `neutral` status)', value: 'github-app' },
    ],
    currentIdentity?.mode === 'github-app' ? 1 : 0
  );

  if (mode === 'gh') return { mode: 'gh' };

  const validatePositiveId = (v) => (/^[1-9][0-9]*$/.test(v) ? null : 'must be a positive integer ID');
  const appId = await askValidated(rl, 'GitHub App ID', currentIdentity?.appId || '', validatePositiveId);
  const installationId = await askValidated(rl, 'GitHub App Installation ID', currentIdentity?.installationId || '', validatePositiveId);

  const rawKeyPath = await askValidated(
    rl,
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

async function configureProfile(rl, existingProfiles, { clis, configScript, initialLanes }) {
  let lanes = initialLanes;
  const defaultProfileName = Object.keys(existingProfiles).length === 0 ? 'default' : '';
  const profileName = await askValidated(
    rl,
    'Profile name (lowercase letters, digits, hyphens)',
    defaultProfileName,
    (v) => (PROFILE_NAME_RE.test(v) ? null : 'must match ^[a-z0-9][a-z0-9-]{0,40}$')
  );

  const mainSel = await selectOrCreateLane(rl, 'main', { clis, configScript, lanes });
  lanes = mainSel.lanes;
  let debateSel = await selectOrCreateLane(rl, 'debate', { clis, configScript, lanes });
  lanes = debateSel.lanes;

  while (mainSel.laneName === debateSel.laneName) {
    console.log('debateLane must be different from mainLane.');
    debateSel = await selectOrCreateLane(rl, 'debate', { clis, configScript, lanes });
    lanes = debateSel.lanes;
  }

  const onFindings = await chooseOption(
    rl,
    `When P0/P1 findings exist for profile "${profileName}"`,
    [
      { label: 'comment — post review comment only (never block merge)', value: 'comment' },
      { label: 'block — post review comment + set failing GitHub status', value: 'block' },
    ],
    0
  );

  const onTooLarge = await chooseOption(
    rl,
    `When a PR exceeds maxChangedFiles for profile "${profileName}"`,
    [
      { label: 'warn — skip review, post split advice comment, set non-blocking status (success / neutral)', value: 'warn' },
      { label: 'block — skip review, post split advice comment, set failure status', value: 'block' },
    ],
    0
  );

  const commentOnTooLarge = await askYesNo(rl, 'Post a PR comment advising to split huge PRs?', true);

  if (await askYesNo(rl, 'Run `review-pr.mjs --check` right now to test both lanes?', true)) {
    const reviewScript = resolveReviewScript(null);
    if (reviewScript) {
      const checkRes = spawnSync(
        process.execPath,
        [reviewScript, '--check', '--main-lane', mainSel.laneName, '--debate-lane', debateSel.laneName],
        { stdio: 'inherit' }
      );
      if (checkRes.status !== 0) {
        const cont = await askYesNo(rl, 'Lane check failed above. Keep this profile anyway?', false);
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
    },
  };
}

async function configureRepos(rl, config, defaultAuthor) {
  const ghRepos = listGhRepos();
  const profileNames = Object.keys(config.profiles);

  while (true) {
    let repoName = '';
    if (ghRepos.length > 0) {
      repoName = await chooseOption(
        rl,
        'Pick a repository to configure',
        [
          ...ghRepos.map((r) => ({ label: r, value: r })),
          { label: '(enter OWNER/REPO manually)', value: '__manual__' },
        ]
      );
    }
    if (!repoName || repoName === '__manual__') {
      repoName = await askValidated(
        rl,
        'Repository (OWNER/REPO)',
        '',
        (v) => (isValidRepoName(v) ? null : 'must be OWNER/REPO without dot segments')
      );
    }

    const existingRepo = config.repos[repoName] || {};
    const profile = profileNames.length === 1
      ? profileNames[0]
      : await chooseOption(
        rl,
        `Profile for ${repoName}`,
        profileNames.map((p) => ({ label: p, value: p })),
        Math.max(0, profileNames.indexOf(existingRepo.profile))
      );

    const trigger = await chooseOption(
      rl,
      `Trigger mode for ${repoName}`,
      [
        { label: 'poll — systemd timer checks every 3 minutes (no workflow file needed)', value: 'poll' },
        { label: 'ci — GitHub Actions self-hosted runner triggers immediately', value: 'ci' },
        { label: 'both — instant CI + poller safety net with atomic dedupe', value: 'both' },
      ],
      Math.max(0, ['poll', 'ci', 'both'].indexOf(existingRepo.trigger))
    );

    const authorsRaw = await askValidated(
      rl,
      'Allowed PR author logins (comma-separated)',
      existingRepo.authors?.join(',') || defaultAuthor,
      (v) => {
        const list = v.split(',').map((s) => s.trim()).filter(Boolean);
        return list.length > 0 ? null : 'at least one GitHub username is required';
      }
    );
    const authors = authorsRaw.split(',').map((s) => s.trim()).filter(Boolean);

    const maxChangedFiles = Number(await askValidated(
      rl,
      'maxChangedFiles for this repo',
      String(existingRepo.maxChangedFiles ?? config.defaults.maxChangedFiles),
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

    if (!(await askYesNo(rl, 'Configure another repository?', false))) {
      break;
    }
  }
}

async function writeGeneratedDeploymentFiles(rl, config, configPath) {
  const factoryDir = process.cwd();
  const generatedDir = path.join(factoryDir, 'generated');
  const triggers = Object.values(config.repos).map((r) => r.trigger);
  const needsPoll = triggers.some((t) => t === 'poll' || t === 'both');
  const needsCi = triggers.some((t) => t === 'ci' || t === 'both');

  if (needsPoll || needsCi) {
    fs.mkdirSync(generatedDir, { recursive: true });
  }

  if (needsPoll) {
    const user = os.userInfo().username;
    const units = buildSystemdUnits({ user, factoryDir, configPath });
    const systemdOut = path.join(generatedDir, 'systemd');
    fs.mkdirSync(systemdOut, { recursive: true });
    const serviceFile = path.join(systemdOut, 'debate-review-poller.service');
    const timerFile = path.join(systemdOut, 'debate-review-poller.timer');
    fs.writeFileSync(serviceFile, units.service);
    fs.writeFileSync(timerFile, units.timer);

    console.log('\n--- Next step (Polling / systemd) ---');
    console.log(`Run these commands as a user with sudo on your VPS (configured for user "${user}"):`);
    console.log(`  sudo cp "${serviceFile}" /etc/systemd/system/`);
    console.log(`  sudo cp "${timerFile}" /etc/systemd/system/`);
    console.log('  sudo systemctl daemon-reload');
    console.log('  sudo systemctl enable --now debate-review-poller.timer');
  }

  if (needsCi) {
    const runnerLabel = await ask(
      rl,
      '\nGitHub Actions runner label (use a dedicated label if the repo/org has multiple runners)',
      'self-hosted'
    );
    const workflowPath = path.join(generatedDir, 'debate-review.yml');
    fs.writeFileSync(workflowPath, buildWorkflowYaml({ factoryDir, configPath, runnerLabel }));

    console.log('\n--- Next step (CI / self-hosted runner) ---');
    console.log(`1. Copy "${workflowPath}" into .github/workflows/debate-review.yml in each CI-enabled repo.`);
    console.log('2. Register a GitHub Actions self-hosted runner on this VPS as the same OS user so it can read skills and config.');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  runBootstrapIfNeeded(opts.skipBootstrap);

  const clis = discoverReviewCapableClis();
  if (clis.length === 0) {
    throw new Error('No read-only-capable reviewer CLIs discovered (install e.g. opencode, claude, agy, or codex).');
  }

  let { configScript, lanes } = loadGlobalLanes();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  try {
    let config = createStarterConfig();
    if (fs.existsSync(opts.configPath)) {
      const keep = await askYesNo(rl, `Found existing config at ${opts.configPath}. Edit/add to it?`, true);
      if (keep) {
        config = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
      }
    }

    config.identity = await configureIdentity(rl, config.identity);

    do {
      const profRes = await configureProfile(rl, config.profiles, { clis, configScript, initialLanes: lanes });
      lanes = profRes.lanes;
      config.profiles[profRes.profileName] = profRes.profile;
    } while (await askYesNo(rl, 'Add or edit another profile?', false));

    const defaultAuthor = getGhLogin();
    await configureRepos(rl, config, defaultAuthor);

    const validated = validateConfig(config, opts.configPath);
    console.log('\n--- Final configuration preview ---');
    console.log(JSON.stringify(config, null, 2));

    if (!(await askYesNo(rl, `\nWrite configuration to ${opts.configPath}?`, true))) {
      console.log('Aborted without writing.');
      return;
    }

    fs.mkdirSync(path.dirname(opts.configPath), { recursive: true });
    fs.writeFileSync(opts.configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    console.log(`✓ Saved ${opts.configPath} (${Object.keys(validated.repos).length} repo(s) configured)`);

    await writeGeneratedDeploymentFiles(rl, validated, opts.configPath);
    console.log('\nTest now with: npm run poll -- --dry-run');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`setup failed: ${err.message}`);
  process.exit(1);
});
