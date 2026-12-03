#!/bin/sh
# Mac side of the Aadi deploy (docs/DEPLOY.md). Replaces the old rsync deploy.
#   npm run deploy -- <sha> [--retry]   deploy one exact commit that is on origin/main
#   npm run deploy -- --status          the phone's deploy state
#   npm run deploy -- --resume          release the phone supervisor's hold
#   npm run deploy -- --rollback [--yes] owner-authorized rollback to the previous release
#   npm run deploy -- --push-only <sha> push the commit only (first-time migration)
#
# It pushes git objects only (the commit, over the existing SSH config; no GitHub
# credentials reach the phone) and never sends a file outside git. The phone deploy
# runs detached, so a dropped SSH session does not stop it: run this again and it
# reports the phone's deploy-state.json first, then follows the deploy if it is running.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
. "$ROOT/scripts/phone-host.sh"
cd "$ROOT"

# Expanded by the phone's shell where it appears unquoted in a remote command. A path
# that must name one file across several commands (the deploy log) is built from the
# absolute home instead (resolve_remote_home), so quoting can never change it.
REMOTE_HOME='$HOME/aadi'
CURRENT_DEPLOY="$REMOTE_HOME/current/scripts/phone/deploy.sh"

phone() {
  ssh -p "$PHONE_PORT" "$PHONE" "$@"
}

# One argument for the phone's shell, taken literally.
quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Absolute, and only characters no shell treats specially.
plain_path() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *[!A-Za-z0-9._/-]*) return 1 ;;
  esac
  return 0
}

# Sets ABS_HOME to the phone's ~/aadi as an absolute path, or refuses.
resolve_remote_home() {
  if ! home="$(phone 'printf "%s\n" "$HOME"')" || [ -z "$home" ]; then
    echo "Refused: could not read the phone's home directory. Nothing was pushed or started."
    exit 1
  fi
  if ! plain_path "$home"; then
    echo "Refused: the phone's home directory ($home) is not a plain absolute path. Nothing was pushed or started."
    exit 1
  fi
  ABS_HOME="$home/aadi"
}

usage() {
  sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
  exit 64
}

phone_status() {
  phone "if [ -f $CURRENT_DEPLOY ]; then sh $CURRENT_DEPLOY --status; else echo 'The phone is not on the release layout yet (no ~/aadi/current). See docs/DEPLOY.md, Migration.'; fi"
}

deploy_running() {
  phone "[ -f $REMOTE_HOME/deploy.lock ] && ! ( exec 7>>$REMOTE_HOME/deploy.lock; flock -n 7 )" 2>/dev/null
}

follow_running() {
  set -- $(phone "node -e 'try{const s=require(process.argv[1]);process.stdout.write((s.log||\"-\")+\" \"+(s.sha||\"\"))}catch{}' $REMOTE_HOME/deploy-state.json" 2>/dev/null || true)
  log="${1:-}"
  sha="${2:-}"
  case "$sha" in
    *[!0-9a-f]*) sha="" ;;
  esac
  if [ -n "$log" ] && [ "$log" != "-" ]; then
    # The phone recorded the absolute path its deploy writes to; pass it unchanged.
    if ! plain_path "$log"; then
      echo "A deploy is running on the phone, but its recorded log ($log) is not a plain absolute path. Check: npm run deploy -- --status"
      exit 1
    fi
    echo "A deploy is running on the phone; following $log"
    phone "sh $CURRENT_DEPLOY --follow $(quote "$log") $sha"
  else
    echo "A deploy is running on the phone (no log recorded). Check again with: npm run deploy -- --status"
    exit 1
  fi
}

ensure_on_main() {
  input="$1"
  case "$input" in
    *[!0-9a-fA-F]*|"")
      echo "Refused: give a commit sha (hex), not a branch or tag: '$input'."
      exit 64
      ;;
  esac
  git fetch --quiet origin main
  if ! SHA="$(git rev-parse --verify --quiet "$input^{commit}")"; then
    echo "Refused: $input is not a commit in this repository (after git fetch origin main)."
    exit 64
  fi
  if ! git merge-base --is-ancestor "$SHA" origin/main; then
    echo "Refused: $SHA is not on origin/main. Only merged commits on origin/main are deployed."
    exit 65
  fi
}

push_commit() {
  # Create the bare repository on first use, then push exactly this commit.
  phone "[ -d $REMOTE_HOME/repo.git ] || git init --quiet --bare $REMOTE_HOME/repo.git"
  echo "Pushing $SHA to the phone's repo.git (git objects only)"
  git push --quiet "ssh://$PHONE:$PHONE_PORT/~/aadi/repo.git" "$SHA:refs/deploys/$SHA"
}

MODE="${1:-}"
case "$MODE" in
  ""|-h|--help)
    usage
    ;;
  --status)
    phone_status
    exit 0
    ;;
  --resume)
    phone "sh $CURRENT_DEPLOY --resume"
    exit $?
    ;;
  --rollback)
    shift
    phone "sh $CURRENT_DEPLOY --rollback $*"
    exit $?
    ;;
  --push-only)
    ensure_on_main "${2:-}"
    push_commit
    echo "Pushed $SHA. Nothing was deployed."
    exit 0
    ;;
  -*)
    usage
    ;;
esac

# Always say where the phone stands first (a rerun after a dropped session lands here).
echo "Phone deploy state before anything else:"
phone_status | sed 's/^/  /'
if deploy_running; then
  follow_running
  exit $?
fi

ensure_on_main "$MODE"
RETRY=""
for arg in "$@"; do
  [ "$arg" = "--retry" ] && RETRY="--retry"
done
resolve_remote_home
push_commit

# Run the target commit's own deploy script, extracted from repo.git (git content only),
# detached from this SSH session, with its log in the data folder. Every path is the
# phone's absolute path, quoted, so the launch, the recorded log (DEPLOY_LOG) and the
# follow below all name the same file.
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TOOLS="$ABS_HOME/deploy-tools/$SHA"
LOG="$ABS_HOME/shared/logs/deploy-$(printf '%s' "$SHA" | cut -c1-7)-$STAMP.log"
PHONE_DEPLOY="$TOOLS/scripts/phone/deploy.sh"
phone "set -e; rm -rf $(quote "$ABS_HOME/deploy-tools"); mkdir -p $(quote "$TOOLS") $(quote "$ABS_HOME/shared/logs"); git --git-dir=$(quote "$ABS_HOME/repo.git") archive $SHA scripts/phone | tar -x -C $(quote "$TOOLS"); DEPLOY_LOG=$(quote "$LOG") nohup sh $(quote "$PHONE_DEPLOY") $SHA $RETRY > $(quote "$LOG") 2>&1 < /dev/null & echo started"
echo "Deploy log on the phone: $LOG"
sleep 2
set +e
phone "sh $(quote "$PHONE_DEPLOY") --follow $(quote "$LOG") $SHA"
result=$?
set -e
echo
echo "Phone deploy state now:"
phone_status | sed 's/^/  /'
exit "$result"
