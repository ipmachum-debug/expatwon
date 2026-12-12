/**
 * Regression tests for scheduled publishing, run against throwaway fixtures in
 * a temp directory — never against src/content/posts.
 *
 *   npm run test:publish
 *
 * Covers what went wrong or could go wrong when GitHub delivers the morning
 * crons hours late: a late-evening run, a run that crosses midnight KST, a run
 * before 07:00, repeated runs on one day, a stale checkout racing a newer main,
 * and future posts staying unpublished throughout.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const WINDOW = join(ROOT, 'scripts/publish-window.sh');
const PUBLISH = join(ROOT, 'scripts/publish-due-drafts.mjs');
const PUSH = join(ROOT, 'scripts/publish-commit-push.sh');
const TMP = mkdtempSync(join(tmpdir(), 'publish-test-'));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let failures = 0;
let passes = 0;
const check = (name, ok, detail = '') => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${ok || !detail ? '' : `\n       ${detail}`}`);
};

/** Epoch seconds for a Korean wall-clock time. */
const kst = (s) => String(Date.parse(`${s}+09:00`) / 1000);

const post = (date, { draft = true, slot } = {}) =>
  ['---', `title: 'Fixture ${date}'`, `publishDate: ${date}`, draft ? 'draft: true' : null,
    slot ? `slot: ${slot}` : null, '---', '', 'Body.', ''].filter((l) => l !== null).join('\n');

function fixture(name, posts) {
  const dir = join(TMP, name);
  mkdirSync(join(dir, 'src/content/posts'), { recursive: true });
  for (const [file, body] of Object.entries(posts)) writeFileSync(join(dir, 'src/content/posts', file), body);
  return dir;
}
const snapshot = (dir) =>
  Object.fromEntries(readdirSync(join(dir, 'src/content/posts')).sort()
    .map((f) => [f, readFileSync(join(dir, 'src/content/posts', f), 'utf8')]));
const isDraft = (dir, file) => /^draft:\s*true\s*$/m.test(readFileSync(join(dir, 'src/content/posts', file), 'utf8'));

function window(env, cwd) {
  const summary = join(TMP, `summary-${Math.random().toString(36).slice(2)}`);
  writeFileSync(summary, '');
  const r = spawnSync('bash', [WINDOW], {
    cwd, encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: summary, SCHEDULE: '', MANUAL_SLOT: '', ...env },
  });
  const outputs = Object.fromEntries(r.stdout.split('\n').filter((l) => /^(slot|today)=/.test(l)).map((l) => l.split('=')));
  return { ...outputs, code: r.status, log: r.stdout + r.stderr, summary: readFileSync(summary, 'utf8') };
}
function publish(cwd, today, slot = 'am') {
  const out = execFileSync('node', [PUBLISH, `--slot=${slot}`, `--today=${today}`], { cwd, encoding: 'utf8' });
  return Number(out.match(/::count::(\d+)/)[1]);
}

// --------------------------------------------------------------- the window
console.log('window and dates');
{
  const dir = fixture('day', {
    'already-live.md': post('2026-12-10', { draft: false }),
    'overdue.md': post('2026-12-11'),
    'today-am.md': post('2026-12-12', { slot: 'am' }),
    'today-pm.md': post('2026-12-12', { slot: 'pm' }),
    'tomorrow.md': post('2026-12-13'),
    'later.md': post('2026-12-20'),
  });
  const live = readFileSync(join(dir, 'src/content/posts/already-live.md'), 'utf8');

  // 1. A 07:07 cron delivered at 21:30 — over fourteen hours late.
  const w = window({ SCHEDULE: '7 22 * * *', NOW: kst('2026-12-12T21:30:00') }, dir);
  check('late evening run (21:30 KST) serves the am slot', w.slot === 'am' && w.today === '2026-12-12', w.log);
  const n = publish(dir, w.today, w.slot);
  check('late evening run releases the overdue and today\'s posts', n === 2 && !isDraft(dir, 'overdue.md') && !isDraft(dir, 'today-am.md'));
  check('late evening run leaves tomorrow and later as drafts', isDraft(dir, 'tomorrow.md') && isDraft(dir, 'later.md'));
  check('am run leaves today\'s pm post for its own slot', isDraft(dir, 'today-pm.md'));
  check('an already-published post is not touched', readFileSync(join(dir, 'src/content/posts/already-live.md'), 'utf8') === live);

  // 2. The same day, again — a retry or a second delayed cron.
  const before = JSON.stringify(snapshot(dir));
  const again = publish(dir, w.today, w.slot);
  check('repeat run on the same day publishes nothing', again === 0);
  check('repeat run changes no file', JSON.stringify(snapshot(dir)) === before);

  // 3. Passes the check at 23:59:59; the publish step runs after midnight.
  const edge = window({ SCHEDULE: '17 1 * * *', NOW: kst('2026-12-12T23:59:59') }, dir);
  check('23:59:59 KST is still inside the window', edge.slot === 'am' && edge.today === '2026-12-12', edge.log);
  publish(dir, edge.today, edge.slot);
  check('the date read at 23:59:59 keeps tomorrow\'s post a draft after midnight', isDraft(dir, 'tomorrow.md'));

  // 4. Yesterday's cron delivered at 00:25 KST.
  const after = JSON.stringify(snapshot(dir));
  const late = window({ SCHEDULE: '17 1 * * *', NOW: kst('2026-12-13T00:25:00') }, dir);
  check('00:25 KST run is refused', late.slot === '' && late.today === '2026-12-13', late.log);
  check('a refused run changes no file', JSON.stringify(snapshot(dir)) === after);
  check('a refused run does not release tomorrow\'s post at 00:25', isDraft(dir, 'tomorrow.md'));
  check('a refused run with an overdue draft says so in the summary',
    /1 overdue draft\(s\) NOT published/.test(late.summary) && /today-pm\.md/.test(late.summary), late.summary);
  check('the refusal is flagged as a warning in the log', /::warning::1 overdue draft/.test(late.log));

  // 5. The next in-window run catches up.
  const next = window({ SCHEDULE: '41 22 * * *', NOW: kst('2026-12-13T07:41:00') }, dir);
  const caught = publish(dir, next.today, next.slot);
  check('next day 07:41 run releases yesterday\'s straggler and today\'s post',
    caught === 2 && !isDraft(dir, 'today-pm.md') && !isDraft(dir, 'tomorrow.md'));
  check('next day run still leaves the later post a draft', isDraft(dir, 'later.md'));
}

{
  const dir = fixture('early', { 'today.md': post('2026-12-13') });
  // 6. The 05:11 cron arriving on time.
  const early = window({ SCHEDULE: '11 20 * * *', NOW: kst('2026-12-13T05:11:00') }, dir);
  check('05:11 KST run is refused before the 07:00 floor', early.slot === '');
  check('today\'s post is still a draft before 07:00', isDraft(dir, 'today.md'));
  check('an early skip with nothing overdue is reported as routine', /Nothing overdue/.test(early.summary), early.summary);

  // 7. Inputs that must not be guessed at.
  check('manual dispatch serves the asked slot', window({ MANUAL_SLOT: 'am', NOW: kst('2026-12-13T09:00:00') }, dir).slot === 'am');
  check('an unrecognised cron fails the run', window({ SCHEDULE: '0 12 * * *' }, dir).code === 1);
  check('no schedule and no manual slot fails the run', window({}, dir).code === 1);
  const bad = spawnSync('node', [PUBLISH, '--today=12/13/2026'], { cwd: dir, encoding: 'utf8' });
  check('a malformed --today is refused', bad.status === 1 && isDraft(dir, 'today.md'));
}

// ---------------------------------------------------------- racing runs
console.log('repeated and racing runs');
{
  const origin = join(TMP, 'origin.git');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const seed = fixture('seed', {
    'dec-11.md': post('2026-12-11'),
    'dec-12.md': post('2026-12-12'),
    'dec-13.md': post('2026-12-13'),
  });
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');

  const clone = (name) => {
    const dir = join(TMP, name);
    execFileSync('git', ['clone', '-q', origin, dir], { env: GIT_ENV });
    return dir;
  };
  const push = (cwd, today) =>
    spawnSync('bash', [PUSH, 'am', today], { cwd, env: GIT_ENV, encoding: 'utf8' });

  // Two runs check out the same main before either pushes.
  const a = clone('run-a');
  const b = clone('run-b');

  publish(a, '2026-12-11');
  check('first run pushes', push(a, '2026-12-11').status === 0);

  // Meanwhile the exchange-rate sync commits something unrelated.
  const sync = clone('sync');
  writeFileSync(join(sync, 'rates.json'), '{}\n');
  git(sync, 'add', 'rates.json');
  git(sync, 'commit', '-q', '-m', 'data: exchange rates');
  git(sync, 'push', '-q', 'origin', 'main');

  // The stale run flips dec-11 again plus dec-12.
  publish(b, '2026-12-12');
  const r = push(b, '2026-12-12');
  check('stale run rebases onto the newer main and pushes', r.status === 0, r.stdout + r.stderr);

  const check1 = clone('verify');
  const log = git(check1, 'log', '--format=%s');
  const publishCommits = log.split('\n').filter((s) => s.startsWith('post: publish'));
  check('exactly one publish commit per run that had new work', publishCommits.length === 2, log);
  const stat = git(check1, 'show', '--name-only', '--format=', 'HEAD');
  check('the stale run\'s commit carries only the post the first run had not released',
    stat === 'src/content/posts/dec-12.md', stat);
  check('unrelated commit on main survives', log.includes('data: exchange rates'));
  check('future post is still a draft on main', isDraft(check1, 'dec-13.md'));

  // A third run, same day, fresh checkout (what `ref: main` gives).
  const c = clone('run-c');
  const head = git(c, 'rev-parse', 'HEAD');
  check('a fresh checkout after both runs finds nothing due', publish(c, '2026-12-12') === 0);
  const rc = push(c, '2026-12-12');
  check('and makes no commit', rc.status === 0 && /nothing to commit/.test(rc.stdout) && git(c, 'rev-parse', 'HEAD') === head);

  // A stale run whose drafts were ALL released upstream already.
  const d = clone('run-d');
  git(d, 'reset', '-q', '--hard', 'HEAD~3'); // back to the seed commit
  publish(d, '2026-12-11');
  const rd = push(d, '2026-12-11');
  const after = git(clone('verify-2'), 'log', '--format=%s');
  check('a fully duplicated stale run adds no commit',
    rd.status === 0 && after.split('\n').filter((s) => s.startsWith('post: publish')).length === 2, after);
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
