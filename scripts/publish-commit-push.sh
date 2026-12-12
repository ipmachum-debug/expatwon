#!/usr/bin/env bash
# Commits the drafts publish-due-drafts.mjs just released and pushes them to
# main. Called by .github/workflows/publish-scheduled.yml; tested by
# scripts/test-publish-schedule.mjs.
#
# Usage: scripts/publish-commit-push.sh <slot> <today>
#
# main can move between checkout and push — the exchange-rate sync commits to
# it every day, and another publish run can land first. A plain push then fails
# and turns the run red even though nothing is wrong. So a rejected push
# rebases onto the new main and tries again.
#
# Rebasing is also what keeps a repeat from duplicating anything. If another run
# already released the same drafts, both commits delete the same `draft: true`
# line, the rebase finds the change already upstream, the commit drops out as
# empty and the push has nothing to send. Anything that does conflict stops the
# run red rather than being forced through.
set -euo pipefail

slot="$1"
today="$2"
remote="${PUBLISH_REMOTE:-origin}"
branch="${PUBLISH_BRANCH:-main}"

git add src/content/posts
if git diff --cached --quiet; then
  echo "nothing to commit"
  exit 0
fi
git commit -q -m "post: publish $slot guide(s) for $today"

for attempt in 1 2 3; do
  if git push -q "$remote" "HEAD:$branch"; then
    echo "pushed on attempt $attempt"
    exit 0
  fi
  echo "push rejected (attempt $attempt) — rebasing onto the latest $branch"
  git pull -q --rebase "$remote" "$branch"
done

echo "::error::could not push after 3 attempts"
exit 1
