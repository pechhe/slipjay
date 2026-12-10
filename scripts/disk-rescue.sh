#!/bin/sh
# Free space before a service starts, without needing anything that needs disk to run: plain POSIX
# shell, no SlipJay, Node or jj. A systemd unit runs it as `ExecStartPre=-` (the `-` means a failure
# never blocks the start), and an operator can run it by hand.
#
#   - at or above SLIPJAY_RESCUE_SHED_PERCENT (default 88): delete the regenerable paths;
#   - at or above SLIPJAY_RESCUE_CRITICAL_PERCENT (default 96): also delete the ballast file, the
#     reserve `slipjay disk` keeps for exactly this moment.
#
# Usage is read from the filesystem holding the home these paths live in (SLIPJAY_RESCUE_ROOT, written by
# `slipjay disk`), never from `/`: on macOS that is the sealed system volume, which holds only the OS and
# reads far emptier than the Data volume holding everything SlipJay manages.
#
# Settings come from ~/.slipjay/disk-rescue.env (shell variable assignments, which every `slipjay disk` pass
# rewrites from the machine config's `disk` key, so this script and the policy never disagree) or from the environment.
# SLIPJAY_RESCUE_USAGE_PERCENT overrides the measured usage, for tests. Always exits 0.
#
# Run evidence (SLIPJAY_RESCUE_RUN_ROOT, default ~/runs) is never removed here: a path that really is the run root,
# in it or around it, whatever name or link reaches it, is left alone and said so. So is one that really is the
# home directory, or a directory holding it, or SlipJay's own directory (~/.slipjay: its archives, state and
# workspaces), where only the ballast under its own name is this script's. What is deleted is the place a path was found to lead to, never the
# name again: a link on the way can be pointed somewhere else in between.
home="${HOME:-/root}"
[ -f "$home/.slipjay/disk-rescue.env" ] && . "$home/.slipjay/disk-rescue.env"
shed="${SLIPJAY_RESCUE_SHED_PERCENT:-88}"
critical="${SLIPJAY_RESCUE_CRITICAL_PERCENT:-96}"
ballast="${SLIPJAY_RESCUE_BALLAST:-$home/.slipjay/disk-ballast}"
# `-` not `:-`: a configured empty list means "remove nothing", not "use the default".
regenerable="${SLIPJAY_RESCUE_REGENERABLE-/tmp/node-compile-cache}"
root="${SLIPJAY_RESCUE_ROOT:-$home}"
runroot="${SLIPJAY_RESCUE_RUN_ROOT:-$home/runs}"

# Where a path really is, links on the way to it followed. Fails when that cannot be told.
real() {
  if [ -d "$1" ]; then (cd "$1" 2>/dev/null && pwd -P)
  else parent=$(cd "$(dirname "$1")" 2>/dev/null && pwd -P) && echo "${parent%/}/$(basename "$1")"; fi
}
runroot_real=$(real "$runroot") || runroot_real="$runroot"
home_real=$(real "$home") || home_real="$home"
# SlipJay's own places, one to a line, each where it really is: its directories, and wherever a link in its
# directory or in its state leads (a store kept on another volume is such a link).
slipjay_real=$(real "$home/.slipjay") || slipjay_real="$home/.slipjay"
own_places=$(for own in "$home/.slipjay" "$home/.slipway" "$home/.pi/workspaces" "$home/.slipjay"/* "$home/.slipjay/state"/*; do
  case "$own" in "$home/.slipjay"/*) [ -L "$own" ] || continue ;; esac
  real "$own" || echo "$own"
done)
# True, with the reason in $why, when a path is the run root, in it or around it, is the home directory or holds
# it, is in SlipJay's own directory, or cannot be resolved: each keeps it.
kept() {
  why="it cannot be resolved"
  at=$(real "$1") || return 0
  why="it leads to run evidence under $runroot_real"
  case "$at/" in "$runroot_real"/*) return 0 ;; esac
  case "$runroot_real/" in "${at%/}"/*) return 0 ;; esac
  why="it leads to the home directory $home_real, or a directory holding it"
  case "$home_real/" in "${at%/}"/*) return 0 ;; esac
  # SlipJay's own directories hold its archives, its state and every workspace; the ballast is the one thing of
  # this script's in them, under its own name.
  [ "${2:-}" = ballast ] && [ "$at" = "$slipjay_real/disk-ballast" ] && return 1
  while IFS= read -r own_real; do
    why="it leads to SlipJay's own directory $own_real"
    case "$at/" in "$own_real"/*) return 0 ;; esac
    case "$own_real/" in "${at%/}"/*) return 0 ;; esac
  done <<EOF
$own_places
EOF
  return 1
}

usage="${SLIPJAY_RESCUE_USAGE_PERCENT:-}"
[ -n "$usage" ] || usage=$(df -P "$root" 2>/dev/null | awk 'NR==2 { gsub("%", "", $5); print $5 }')
case "$usage" in ''|*[!0-9]*) echo "disk-rescue: cannot read usage of $root" >&2; exit 0 ;; esac

say() { echo "disk-rescue: ${usage}% $*"; logger -t slipjay-disk-rescue "${usage}% $*" 2>/dev/null; }

if [ "$usage" -ge "$shed" ]; then
  # One path per whitespace-separated word; paths with spaces are not supported here, by design.
  set -f # a glob character in a configured path is a name, not a pattern
  for path in $regenerable; do
    [ -e "$path" ] || continue
    if kept "$path"; then say "kept $path: $why"; continue; fi
    # What goes is the place that was just judged, not the name: a link on the way can be pointed elsewhere since.
    rm -rf "$at" && say "removed $path"
  done
fi
if [ "$usage" -ge "$critical" ] && [ -f "$ballast" ]; then
  if kept "$ballast" ballast; then say "kept $ballast: $why"
  else rm -f "$at" && say "released ballast $ballast"; fi
fi
exit 0
