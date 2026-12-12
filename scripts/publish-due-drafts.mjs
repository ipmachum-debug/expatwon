/**
 * Publishes any scheduled draft whose publishDate has arrived.
 *
 * A staged post carries `draft: true` and a future `publishDate`. Astro excludes
 * drafts from the build and the sitemap, so a staged file can sit in main
 * harmlessly. This script removes the `draft: true` line once the day arrives,
 * in Asia/Seoul — the timezone the publishing schedule is actually kept in.
 *
 * It only ever deletes that one line. Everything editorial — reverse internal
 * links from related guides, the content-plan marker — stays a human step.
 *
 * At two posts a day the pillar goes out in the morning and the supporting
 * piece in the afternoon, so a date alone no longer identifies a post: both
 * carry the same publishDate. `slot: pm` in the frontmatter moves a post to
 * the afternoon run; anything without a slot is treated as morning, which
 * keeps every post written before this existed working unchanged.
 *
 * A run only publishes its own slot. A pm post is never released by the
 * morning run even when its date has passed — otherwise the pair lands
 * together and the split is pointless. Past-dated stragglers are the one
 * exception: a pm post whose date is already behind us is overdue rather than
 * scheduled, so the next run of either slot releases it.
 *
 * Run by .github/workflows/publish-scheduled.yml; safe to run by hand:
 *   node scripts/publish-due-drafts.mjs                # morning slot
 *   node scripts/publish-due-drafts.mjs --slot=pm      # afternoon slot
 *   node scripts/publish-due-drafts.mjs --dry          # report only
 *   node scripts/publish-due-drafts.mjs --today=2026-12-12
 *
 * `--today` is how the workflow hands over the KST date it read at the same
 * instant as its time-window check. Reading the clock again here would let a
 * run that passed the check at 23:59:59 compute tomorrow's date a second later
 * and release tomorrow's post just after midnight.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const POSTS = 'src/content/posts';
const dry = process.argv.includes('--dry');

const slotArg = process.argv.find((a) => a.startsWith('--slot='))?.split('=')[1] ?? 'am';
if (!['am', 'pm'].includes(slotArg)) {
  console.error(`unknown slot "${slotArg}" — expected am or pm`);
  process.exit(1);
}

/** Today in Asia/Seoul as YYYY-MM-DD, so a date string compares lexically. */
const todayArg = process.argv.find((a) => a.startsWith('--today='))?.split('=')[1];
if (todayArg !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(todayArg)) {
  console.error(`bad --today "${todayArg}" — expected YYYY-MM-DD`);
  process.exit(1);
}
const today =
  todayArg ??
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

const published = [];

for (const name of readdirSync(POSTS).filter((f) => f.endsWith('.md'))) {
  const path = join(POSTS, name);
  const source = readFileSync(path, 'utf8');
  const end = source.indexOf('\n---', 4);
  if (!source.startsWith('---') || end === -1) continue;

  const frontmatter = source.slice(0, end);
  if (!/^draft:\s*true\s*$/m.test(frontmatter)) continue;

  const date = frontmatter.match(/^publishDate:\s*(\d{4}-\d{2}-\d{2})/m)?.[1];
  if (!date) {
    console.warn(`skip ${name}: draft with no parseable publishDate`);
    continue;
  }
  if (date > today) continue;

  const slot = frontmatter.match(/^slot:\s*(am|pm)\s*$/m)?.[1] ?? 'am';
  // Today's posts wait for their own run; anything already overdue does not.
  if (slot !== slotArg && date === today) continue;

  published.push({ name, date, slot });
  if (!dry) {
    writeFileSync(path, source.replace(/^draft:\s*true\s*\n/m, ''), 'utf8');
  }
}

if (published.length === 0) {
  console.log(`nothing due for the ${slotArg} slot (${today} KST)`);
} else {
  for (const { name, date, slot } of published) {
    const late = date < today ? ' — overdue' : '';
    console.log(`${dry ? 'due' : 'published'}: ${name} (${date} ${slot}${late})`);
  }
}

// The workflow reads this to decide whether to commit.
console.log(`::count::${published.length}`);
