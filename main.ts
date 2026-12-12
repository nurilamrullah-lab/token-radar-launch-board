// Token Launch Radar — entry program (Node 22, standard library only).
//
// Reads the sealed snapshot, fits the peer model, writes the ranked board,
// the dashboard's data, and the dossier the judge reads.
//
//   node main.ts --input <snapshot.json|directory> --output <dir>
//   MAKEFUN_OUTPUT_DIR=<dir> node main.ts --input <snapshot.json>
//
// With no flags it reads /input/snapshot.json and writes /output, which is
// how the grader runs it. Every byte it writes is a pure function of the
// snapshot and this repository: no clock, no randomness, no network.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardSelfCheck, buildRadarBoard, dataScript, parseSnapDoc, BOOTSTRAP_REPS } from './lib/peer-model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const repoRoot = fileURLToPath(new URL('.', import.meta.url));

const DOSSIER_TEXT_BYTES = 65_536;
const SHOT_LIMITS = { max: 4, max_bytes: 524_288 };
const DASH_LIMITS = { max_files: 400, max_bytes: 4_194_304 };
const SHOT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** The value after `--name value` or `--name=value`, else the fallback. */
function flagValue(name: string, fallback: string): string {
  const argv = process.argv;
  const at = argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < argv.length) return argv[at + 1]!;
  const joined = argv.find((a) => a.startsWith(`--${name}=`));
  return joined === undefined ? fallback : joined.slice(name.length + 3);
}

function fail(message: string): never {
  process.stderr.write(`token-radar: ${message}\n`);
  process.exit(1);
}

const inputGiven = flagValue('input', '/input');
const snapPath = inputGiven.endsWith('.json') ? inputGiven : join(inputGiven, 'snapshot.json');
if (!existsSync(snapPath)) {
  fail(`no snapshot at ${snapPath}: pass --input <snapshot.json|directory> or mount the sealed /input`);
}
const outDir = flagValue('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const doc = parseSnapDoc(readFileSync(snapPath, 'utf8'));
const build = buildRadarBoard(doc);
const problem = boardSelfCheck(build.rows, doc);
if (problem !== null) fail(`the board fails its own check: ${problem}`);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: build.rows })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(doc, build));

/** Copy a directory's regular files one level deep, skipping dot-names. */
function mirrorDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const names: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    if (!statSync(src).isFile()) continue;
    copyFileSync(src, join(to, name));
    names.push(name);
  }
  return names;
}

mirrorDir(join(repoRoot, 'dashboard'), join(outDir, 'dashboard'));

/**
 * Fill the method paragraph's numbers in the copied index.html from the
 * fitted model, so the dossier text carries the pipeline's own computed
 * values (never hand-typed numbers that can drift). Fail if a token
 * survives unfilled.
 */
const dashIndex = join(outDir, 'dashboard', 'index.html');
let dashHtml = readFileSync(dashIndex, 'utf8');
const fill: Record<string, string> = {
  HUBER_INTERCEPT: build.fit.intercept.toFixed(3),
  HUBER_SLOPE: build.fit.slope.toFixed(3),
  OLS_INTERCEPT: build.fit.olsIntercept.toFixed(3),
  OLS_SLOPE: build.fit.olsSlope.toFixed(3),
  CV_BLEND_RMSE: build.fit.cvBlendRmseDex.toFixed(2),
  CV_BLEND_WITHIN: String(Math.round(build.fit.cvBlendWithinHalfDex * 100)),
  BOOTSTRAP_REPS: String(BOOTSTRAP_REPS),
};
for (const [key, value] of Object.entries(fill)) {
  dashHtml = dashHtml.split(`{{${key}}}`).join(value);
}
if (dashHtml.includes('{{')) fail('dashboard/index.html still holds an unfilled {{...}} token after the fit fill');
writeFileSync(dashIndex, dashHtml, 'utf8');
const shots = mirrorDir(join(repoRoot, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) {
  fail(`screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view`);
}
for (const name of shots) {
  if (!SHOT_NAME.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
}

writeFileSync(
  join(outDir, 'dossier.json'),
  buildDossier(outDir, { text_max_bytes: DOSSIER_TEXT_BYTES, screenshots: SHOT_LIMITS, dashboard: DASH_LIMITS }),
);

const top = build.rows[0]!;
process.stdout.write(
  `token-radar: ${build.protocolCount} protocols, ${build.watchlistSize} on the watchlist, ${build.rows.length} rows (${build.earlySize} early)\n` +
    `token-radar: rank 1 is ${top.slug} at $${top.implied_value_usd.toLocaleString('en-US')}\n` +
    `token-radar: wrote ${join(outDir, 'board.json')}, ${join(outDir, 'data.js')}, ${join(outDir, 'dashboard')}, ${join(outDir, 'screenshots')} (${shots.length} images) and ${join(outDir, 'dossier.json')}\n`,
);
