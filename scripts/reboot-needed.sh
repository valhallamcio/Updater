#!/bin/sh
# "This server needs its next reboot", for tools that run on the node. Writes <server dir>/.reboot-needed/<job>;
# Valhalla-Updater's skip rule (modules/skipReboots.js) then lets the next daily reboot run. A watcher that waits
# for a stop calls it once its arm checks passed. Over the panel: scripts/reboot-needed.js.
#   reboot-needed.sh <server dir> <job> "<reason>" [--keep]
#   reboot-needed.sh --clear <server dir> <job>
# The flag counts until the next boot, then it is done and nobody has to remove it. --keep (file <job>.keep) counts at
# every boot until --clear: use it for a job that can let a stop pass (GO file, a window on a later day).
set -eu
die() { echo "reboot-needed: $*" >&2; exit 2; }
CLEAR=0; [ "${1:-}" = --clear ] && { CLEAR=1; shift; }
DIR=${1:-}; JOB=${2:-}
[ -f "$DIR/server.properties" ] || die "no server dir: $DIR"
case $JOB in ''|.*|-*|*[!A-Za-z0-9._-]*) die "bad job name: $JOB" ;; esac
F=$DIR/.reboot-needed
if [ "$CLEAR" = 1 ]; then rm -f "$F/$JOB" "$F/$JOB.keep"; exit 0; fi
[ -n "${3:-}" ] || die "give the reason"
[ "${4:-}" = --keep ] && JOB=$JOB.keep
mkdir -p "$F"
printf '%s\n' "$3" | tr '\n' ' ' > "$F/$JOB"
chown -R --reference="$DIR/server.properties" "$F" 2>/dev/null || true
echo "flagged $F/$JOB"
