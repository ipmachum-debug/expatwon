#!/usr/bin/env bash
# Decides which slot a publish run serves, and the KST date it serves, from ONE
# reading of the clock. Called by .github/workflows/publish-scheduled.yml;
# tested by scripts/test-publish-schedule.mjs.
#
# Inputs (environment):
#   SCHEDULE     the cron expression that fired (github.event.schedule)
#   MANUAL_SLOT  the slot asked for by hand (workflow_dispatch input)
#   NOW          optional epoch seconds — tests only; the clock otherwise
#
# Writes `slot=` and `today=` to $GITHUB_OUTPUT (stdout when unset) and a line
# to $GITHUB_STEP_SUMMARY when it is set. An empty slot means "publish nothing".
#
# The slot comes from WHICH CRON FIRED, never from the wall clock. GitHub
# delivers these hours late and a clock-based rule read a delayed morning run
# landing at 14:10 KST as "it is afternoon, serve pm" and released the
# afternoon post three hours early. The cron expression is the only thing that
# still says what the run was meant to do. The clock is consulted only to
# REFUSE work that has arrived too late to belong to its slot.
set -euo pipefail

# Step outputs go to $GITHUB_OUTPUT; printed instead when run by hand or in tests.
emit() { if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; else echo "$1"; fi; }
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
now="${NOW:-$(date +%s)}"

# One reading, shared by the window check and the publish step. Reading the
# clock twice let a run pass the check at 23:59:59 and then publish against
# tomorrow's date.
read -r today hour stamp <<<"$(TZ=Asia/Seoul date -d "@$now" '+%Y-%m-%d %-H %H:%M')"

if [ -n "${MANUAL_SLOT:-}" ]; then
  # A person asking for a slot by hand has a reason. No window check.
  emit "slot=$MANUAL_SLOT"
  emit "today=$today"
  echo "Serving the $MANUAL_SLOT slot from manual dispatch, at $today $stamp KST"
  exit 0
fi
if [ -z "${SCHEDULE:-}" ]; then
  echo "::error::no slot input and no schedule — refusing to guess"
  exit 1
fi

# Second field of the cron is the UTC hour. Only the morning block is
# scheduled; anything else means the crons and this case have drifted apart,
# which is worth failing on rather than guessing.
case "$(echo "$SCHEDULE" | awk '{print $2}')" in
  20|21|22|23|0|1) slot=am; lo=7; hi=23 ;;
  *) echo "::error::unrecognised schedule '$SCHEDULE'"; exit 1 ;;
esac

# A delay of a few hours is survivable — a post going out at 20:00 instead of
# 07:00 is merely a late post. A delay that crosses midnight KST is not:
# "today" has moved on, and the run would release the new day's post in the
# small hours. So the slot has a window in Korean local time, and a run landing
# outside it publishes nothing and leaves the work to the next attempt.
#
# The upper bound was 14:00 KST until 2026-12-12, when the scheduler's delay
# grew past it. Every attempt on 12-10 arrived 17:48-00:25 KST and every one on
# 12-11 arrived 19:09-01:29 KST, so all fourteen were refused and three days of
# posts sat unpublished behind green runs. With no pm slot left there is
# nothing to protect between 14:00 and midnight; the bound that matters is
# midnight, so it sits at 23.
if [ "$hour" -lt "$lo" ] || [ "$hour" -gt "$hi" ]; then
  emit "slot="
  emit "today=$today"
  echo "::warning::$slot run from cron '$SCHEDULE' landed at $stamp KST, outside its ${lo}:00-${hi}:59 window — skipping"

  # A skip is routine before 07:00 — today's post is not due yet. What must not
  # hide behind a green run is an OVERDUE draft: a past date still unpublished
  # means every attempt that day missed. Say so in the run summary.
  overdue=$(node "$(dirname "$0")/publish-due-drafts.mjs" --dry --slot="$slot" --today="$today" \
    | grep -- '— overdue' || true)
  if [ -n "$overdue" ]; then
    n=$(printf '%s\n' "$overdue" | wc -l)
    echo "::warning::$n overdue draft(s) still unpublished — the next in-window run releases them"
    {
      echo "### ⚠️ Skipped at $today $stamp KST — $n overdue draft(s) NOT published"
      echo
      printf '%s\n' "$overdue" | sed 's/^due: /- /'
      echo
      echo "The next run landing between ${lo}:00 and ${hi}:59 KST releases them, or publish by hand."
    } >> "$summary"
  else
    echo "Skipped at $today $stamp KST, outside ${lo}:00-${hi}:59 KST. Nothing overdue." >> "$summary"
  fi
  exit 0
fi

emit "slot=$slot"
emit "today=$today"
echo "Serving the $slot slot from cron '$SCHEDULE', at $today $stamp KST"
