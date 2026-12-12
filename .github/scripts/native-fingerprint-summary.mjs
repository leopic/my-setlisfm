// Turns two @expo/fingerprint results (PR base and head) for one platform into the part of the
// "Native changes" job summary that says E2E runs on the PR and why, or one line saying that
// platform's native fingerprint is unchanged.
//
// The files come from a job that ran the PR's code, so they are untrusted: only a hex hash,
// a known op and a name with no backtick or line break get into the summary.
//
// Usage: node native-fingerprint-summary.mjs <ios|android> <base.json> <head.json> <diff.json>
import { readFileSync } from 'node:fs';
import process from 'node:process';

const [platform, baseFile, headFile, diffFile] = process.argv.slice(2);
const PLATFORMS = { ios: 'iOS', android: 'Android' };
const base = JSON.parse(readFileSync(baseFile, 'utf8'));
const head = JSON.parse(readFileSync(headFile, 'utf8'));
const diff = JSON.parse(readFileSync(diffFile, 'utf8'));

const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value);
if (!(platform in PLATFORMS) || !isHash(base.hash) || !isHash(head.hash) || !Array.isArray(diff)) {
  process.stderr.write('The fingerprint files are not in the expected shape.\n');
  process.exit(1);
}
const OPS = ['added', 'removed', 'changed'];
const safeName = (value) =>
  typeof value === 'string' && value.length <= 200 && !/[`\p{Cc}]/u.test(value) ? value : 'unknown';

if (base.hash === head.hash) {
  process.stdout.write(`- ${PLATFORMS[platform]} native fingerprint unchanged.\n\n`);
  process.exit(0);
}

// An SDK bump can touch hundreds of sources; keep the summary readable and
// well under GitHub's size limit.
const MAX_LISTED = 50;

const changes = diff.map((entry) => {
  // 'changed' carries before/after sources; 'added' and 'removed' carry one.
  const source =
    entry.addedSource ?? entry.removedSource ?? entry.afterSource ?? entry.beforeSource;
  const name = safeName(source?.filePath ?? source?.id ?? source?.type);
  const op = OPS.includes(entry?.op) ? entry.op : 'changed';
  return `- ${op}: \`${name}\``;
});
const listed = changes.slice(0, MAX_LISTED);

if (changes.length > MAX_LISTED) listed.push(`- …and ${changes.length - MAX_LISTED} more`);

const name = PLATFORMS[platform];
process.stdout.write(`### ${name} native fingerprint changed

This PR changes the ${name} native fingerprint (\`${base.hash.slice(0, 7)}\` → \`${head.hash.slice(0, 7)}\`), which the headless tests can't see. Per CLAUDE.md, Maestro must pass before merging: the **E2E ${name}** check runs it on this PR. Locally: \`yarn test:e2e\`.

<details><summary>Changed native sources (${changes.length})</summary>

${listed.join('\n')}

</details>

`);
