import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';

// main.yml is everything a push to main starts, as one run: Checks (Expo Doctor included),
// closing the agent's issue, then the release and its OTA update. The release must wait for green
// checks.

type Job = {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  secrets?: unknown;
  concurrency?: unknown;
  outputs?: Record<string, string>;
  steps?: { id?: string; run?: string; env?: Record<string, string> }[];
};
type Workflow = { on: Record<string, unknown>; permissions?: unknown; concurrency?: unknown };

const dir = join(__dirname, '../../.github/workflows');
const read = (file: string) => parse(readFileSync(join(dir, file), 'utf8')) as Workflow;
const main = parse(readFileSync(join(dir, 'main.yml'), 'utf8')) as Workflow & {
  jobs: Record<string, Job>;
};

it('runs every push in full, and only one release at a time, never cancelled', () => {
  expect(main.on).toEqual({ push: { branches: ['main'] } });
  expect(main.permissions).toEqual({});
  // A run-wide group would drop a middle push's run, with its issue close and Expo Doctor.
  expect(main.concurrency).toBeUndefined();
  for (const [id, job] of Object.entries(main.jobs))
    if (id !== 'release') expect(job.concurrency).toBeUndefined();
  // The called Checks stage cancels older runs on PRs only.
  expect(read('ci.yml').concurrency).toEqual({
    group: "ci-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}",
    'cancel-in-progress': true,
  });
  // A cancelled release could stop an OTA in the middle.
  expect(main.jobs.release.concurrency).toEqual({ group: 'release', 'cancel-in-progress': false });
});

it('calls every stage that used to start on its own push', () => {
  expect(main.jobs.ci.uses).toBe('./.github/workflows/ci.yml');
  expect(main.jobs['close-agent-issue'].uses).toBe('./.github/workflows/agent-close-issue.yml');
  expect(main.jobs.release.uses).toBe('./.github/workflows/release.yml');
  // No other workflow starts on a push, so nothing runs outside this graph.
  const others = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== 'main.yml');
  for (const file of others) expect(Object.keys(read(file).on ?? {})).not.toContain('push');
  expect(Object.keys(read('release.yml').on)).toEqual(['workflow_call']);
});

it('releases only after green checks, and never from a cancelled run', () => {
  const release = main.jobs.release;
  // Checks succeeds only when each of its jobs, Expo Doctor included, passed or was skipped.
  expect(release.needs).toBe('ci');
  expect(release.if).toBe("!cancelled() && needs.ci.result == 'success'");
  expect(Object.keys(main.jobs).sort()).toEqual([
    'ci',
    'close-agent-issue',
    'release',
    'warm-android-cache',
    'warm-ios-cache',
  ]);
});

// PRs read main's caches; main never runs Android E2E, so it warms the APK cache for them.
it('warms the Android build cache after green checks on a push that can change the app', () => {
  const warm = main.jobs['warm-android-cache'];
  expect(warm.uses).toBe('./.github/workflows/e2e-android.yml');
  expect(warm.with).toEqual({ 'warm-cache-only': true });
  expect(warm.needs).toBe('ci');
  expect(warm.if).toBe(
    "!cancelled() && needs.ci.result == 'success' && needs.ci.outputs.app == 'true'",
  );
  expect(warm.secrets).toBeUndefined();
  expect(warm.permissions).toEqual({ contents: 'read' });
  // The output main.yml reads comes from "What changed?".
  const ci = read('ci.yml') as Workflow & {
    on: { workflow_call: { outputs: Record<string, { value: string }> } };
  };
  expect(ci.on.workflow_call.outputs.app.value).toBe('${{ jobs.changes.outputs.app }}');
});

// A lookup on iOS needs a macOS runner: main warms it only after an iOS native change.
it('warms the iOS build cache after green checks on an iOS native change', () => {
  const warm = main.jobs['warm-ios-cache'];
  expect(warm.uses).toBe('./.github/workflows/e2e.yml');
  expect(warm.with).toEqual({ 'warm-cache-only': true });
  expect(warm.needs).toBe('ci');
  expect(warm.if).toBe(
    "!cancelled() && needs.ci.result == 'success' && needs.ci.outputs.ios-native == 'true'",
  );
  expect(warm.secrets).toBeUndefined();
  expect(warm.permissions).toEqual({ contents: 'read' });
  const ci = read('ci.yml') as Workflow & {
    on: { workflow_call: { outputs: Record<string, { value: string }> } };
  };
  expect(ci.on.workflow_call.outputs['ios-native'].value).toBe('${{ jobs.native.outputs.ios }}');
});

// Caches nobody used for 7 days are deleted, and a new Xcode changes the iOS key: a schedule
// refills both, building only what is missing.
it('warms both E2E caches on a schedule and by hand', () => {
  const warm = read('warm-caches.yml') as Workflow & { jobs: Record<string, Job> };
  expect(Object.keys(warm.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  expect(warm.permissions).toEqual({});
  expect(warm.jobs.android).toMatchObject({
    uses: './.github/workflows/e2e-android.yml',
    with: { 'warm-cache-only': true },
    permissions: { contents: 'read' },
  });
  expect(warm.jobs.ios).toMatchObject({
    uses: './.github/workflows/e2e.yml',
    with: { 'warm-cache-only': true },
    permissions: { contents: 'read' },
  });
  // Under 7 days between runs, even across a month's end (*/5 restarts on the 1st, so the
  // longest gap is 26th → 1st of a 30-day month: 5 days).
  const cron = (warm.on.schedule as { cron: string }[])[0].cron.split(' ');
  expect(cron[2]).toBe('*/5');
});

// Without `inherit` a called job sees none of its environment's secrets (#268). Only the stages
// that use one get them; Checks runs the PR's code and must get none.
it('grants each stage only what it had, and secrets only where an environment needs them', () => {
  expect(main.jobs.release.secrets).toBe('inherit');
  expect(main.jobs['close-agent-issue'].secrets).toBe('inherit');
  expect(main.jobs.ci.secrets).toBeUndefined();
  expect(main.jobs.ci.permissions).toEqual({ contents: 'read' });
  expect(main.jobs.release.permissions).toEqual({ contents: 'read' });
  expect(main.jobs['close-agent-issue'].permissions).toEqual({
    contents: 'read',
    'pull-requests': 'read',
  });
});

it('only main.yml calls the release and the close-issue workflow', () => {
  const callers = (target: string) =>
    readdirSync(dir).filter((f) =>
      readFileSync(join(dir, f), 'utf8').includes(`uses: ./.github/workflows/${target}`),
    );
  expect(callers('release.yml')).toEqual(['main.yml']);
  expect(callers('agent-close-issue.yml')).toEqual(['main.yml']);
});

// ci.yml's "What changed?" job: Expo Doctor's files, and Android E2E's own setup.
describe('what changed', () => {
  const ci = read('ci.yml') as Workflow & { jobs: Record<string, Job> };
  const step = ci.jobs.changes.steps?.find((s) => s.id === 'diff');

  it('compares a PR with its merge base and a push with the commit before it', () => {
    expect(step?.env?.EVENT).toBe('${{ github.event_name }}');
    expect(step?.env?.BEFORE).toBe('${{ github.event.before }}');
    expect(step?.run).toContain('DEPS="package.json yarn.lock app.config.js"');
    expect(step?.run).toContain(
      'E2E_ANDROID=".github/workflows/e2e-android.yml .github/scripts/swap-android-bundle.sh .maestro"',
    );
    expect(step?.run).toContain('E2E_IOS=".github/workflows/e2e.yml .maestro"');
  });

  // Inside a hook GIT_DIR points at this repo; spawnSync would pass `undefined` as text.
  const cleanEnv = () => {
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_INDEX_FILE;
    return env;
  };

  // The base the last deps() run handed on: 'first', or '' when it had none to use.
  let lastBefore = '';
  // Runs the step in a temp repo with two commits; returns what it wrote.
  function deps(changed: string, before: (first: string) => string, event = 'push') {
    const repo = mkdtempSync(join(tmpdir(), 'main-deps-'));
    const git = (...args: string[]) =>
      spawnSync(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
        {
          cwd: repo,
          encoding: 'utf8',
          env: cleanEnv(),
        },
      ).stdout.trim();
    git('init', '-q');
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(repo, 'README.md'), 'a');
    git('add', '.');
    git('commit', '-qm', 'one');
    const first = git('rev-parse', 'HEAD');
    mkdirSync(dirname(join(repo, changed)), { recursive: true });
    writeFileSync(join(repo, changed), 'changed');
    git('add', '.');
    git('commit', '-qm', 'two');
    const output = join(repo, 'output');
    writeFileSync(output, '');
    spawnSync('bash', ['-c', step?.run ?? ''], {
      cwd: repo,
      env: {
        ...cleanEnv(),
        EVENT: event,
        BEFORE: before(first),
        GITHUB_OUTPUT: output,
      },
    });
    const written = readFileSync(output, 'utf8').trim().split('\n');
    rmSync(repo, { recursive: true, force: true });
    // The base it compared against, as the first commit's name, apart from the yes/no lines.
    const base = written.find((line) => line.startsWith('before='))?.slice('before='.length);
    lastBefore = base === first ? 'first' : (base ?? '');
    return written.filter((line) => !line.startsWith('before='));
  }

  it('says true only for the kind of file that changed', () => {
    expect(deps('package.json', (first) => first)).toEqual([
      'app=true',
      'deps=true',
      'e2e-android=false',
      'e2e-ios=false',
    ]);
    expect(lastBefore).toBe('first');
    expect(deps('README.md', (first) => first)).toEqual([
      'app=false',
      'deps=false',
      'e2e-android=false',
      'e2e-ios=false',
    ]);
    // The flows are both platforms' E2E setup.
    expect(deps('.maestro', (first) => first)).toEqual([
      'app=true',
      'deps=false',
      'e2e-android=true',
      'e2e-ios=true',
    ]);
    // CI config can't change native code; it can change one platform's E2E setup.
    expect(deps('.github/workflows/e2e-android.yml', (first) => first)).toEqual([
      'app=false',
      'deps=false',
      'e2e-android=true',
      'e2e-ios=false',
    ]);
    expect(deps('.github/workflows/e2e.yml', (first) => first)).toEqual([
      'app=false',
      'deps=false',
      'e2e-android=false',
      'e2e-ios=true',
    ]);
  });

  // A PR's checkout is its merge commit: its first parent is main as of the last sync.
  it('compares a PR with its merge commit first parent, not the event', () => {
    expect(deps('package.json', () => 'stale', 'pull_request')).toEqual([
      'app=true',
      'deps=true',
      'e2e-android=false',
      'e2e-ios=false',
    ]);
    // The fingerprint job compares against the same commit.
    expect(lastBefore).toBe('first');
    expect(deps('README.md', () => 'stale', 'pull_request')).toEqual([
      'app=false',
      'deps=false',
      'e2e-android=false',
      'e2e-ios=false',
    ]);
  });

  it('says true when there is no usable commit before the push', () => {
    const all = ['app=true', 'deps=true', 'e2e-android=true', 'e2e-ios=true'];
    expect(deps('README.md', () => '0000000000000000000000000000000000000000')).toEqual(all);
    // No base handed on: the fingerprint job then counts both platforms as changed.
    expect(lastBefore).toBe('');
    expect(deps('README.md', () => '')).toEqual(all);
    expect(lastBefore).toBe('');
  });
});
