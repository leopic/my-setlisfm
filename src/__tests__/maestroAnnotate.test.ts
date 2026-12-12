import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

// .maestro/scripts/annotate-failures.sh turns Maestro's output into one annotation per failed
// flow, so a red E2E run names the flow and the reason, not a bare "exit code 1".

const script = join(__dirname, '../../.maestro/scripts/annotate-failures.sh');

function annotate(output: string, artifact = 'maestro-output') {
  const dir = mkdtempSync(join(tmpdir(), 'maestro-annotate-'));
  writeFileSync(join(dir, 'out.txt'), output);
  const result = spawnSync('bash', [script, join(dir, 'out.txt'), artifact], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  expect(result.status).toBe(0);
  return result.stdout.trim().split('\n');
}

it('names each failed flow and its reason', () => {
  // Lines as Maestro printed them on CI (run 48967431283), with the log timestamp.
  const lines = annotate(
    [
      '2026-12-12T11:36:49Z [Failed] Venues → Countries → country detail → back (2m 1s) (Unable to launch app com.leopicado.chronicles)',
      '[Passed] Dashboard loads with seeded data (2s)',
      '[Failed] Stats (5s)',
      '1/6 Flow Failed',
    ].join('\n'),
    'maestro-output-android',
  );
  expect(lines).toEqual([
    '::error title=Maestro flow failed::Venues → Countries → country detail → back: Unable to launch app com.leopicado.chronicles (screens in the maestro-output-android artifact)',
    '::error title=Maestro flow failed::Stats (screens in the maestro-output-android artifact)',
  ]);
});

// The iOS driver logs its own "[Failed]" status checks while it starts; they aren't flows.
it('skips the driver status checks', () => {
  expect(
    annotate(
      '20:20:10.925 [ INFO] xcuitest.installer.LocalXCTestInstaller.xcTestDriverStatusCheck: [Failed] Perform XCUITest driver status check on X, exception: boom\n[Failed] Stats (5s)',
    ),
  ).toEqual(['::error title=Maestro flow failed::Stats (screens in the maestro-output artifact)']);
});

// Read from the end: a name may hold " (", and a CRLF or colored log must still match.
it('keeps a name with parentheses, and reads CRLF and colored output', () => {
  expect(
    annotate('[Failed] Flow (map) (2m 1s) (boom)\r\n\u001b[31m[Failed]\u001b[0m Stats (5s)\n'),
  ).toEqual([
    '::error title=Maestro flow failed::Flow (map): boom (screens in the maestro-output artifact)',
    '::error title=Maestro flow failed::Stats (screens in the maestro-output artifact)',
  ]);
});

it('still says what failed when no flow ran', () => {
  expect(annotate('iOS driver not ready in time')).toEqual([
    "::error title=Maestro run failed::No flow result in the output; see this step's log and the maestro-output artifact.",
  ]);
});

// "%" starts an escape in workflow commands; a flow name with one must come out as written.
it('escapes a percent sign', () => {
  expect(annotate('[Failed] 100% sync (1s) (50% done)')).toEqual([
    '::error title=Maestro flow failed::100%25 sync: 50%25 done (screens in the maestro-output artifact)',
  ]);
});

// The step must fail with Maestro, not with tee, and annotate before it does.
it.each([
  ['e2e.yml', 'maestro', 'maestro-output'],
  ['e2e-android.yml', 'maestro', 'maestro-output-android'],
])('%s annotates a failed run and still fails', (file, job, artifact) => {
  const workflow = parse(readFileSync(join(__dirname, '../../.github/workflows', file), 'utf8'));
  const step = workflow.jobs[job].steps.find(
    (s: { name?: string }) => s.name === 'Run the Maestro flows on seeded data',
  );
  expect(step.run).toContain('set -o pipefail');
  expect(step.run).toMatch(
    new RegExp(
      `if ! \\.maestro/scripts/run-seeded\\.sh 2>&1 \\| tee "\\$RUNNER_TEMP/maestro\\.txt"; then\\s*\\.maestro/scripts/annotate-failures\\.sh "\\$RUNNER_TEMP/maestro\\.txt" ${artifact}\\s*exit 1`,
    ),
  );
  const upload = workflow.jobs[job].steps.find((s: { uses?: string }) =>
    s.uses?.startsWith('actions/upload-artifact@'),
  );
  expect(upload.with.name).toBe(artifact);
});
