#!/bin/sh
# exp-monitor: the rented machines running now, for the pane to read. The pane
# runs this on the hub at each refresh; it prints one line per machine:
#   <alias> <user@host> <port> [proxy=<host:port>] provider=<name> [since=<epoch>] [gpu=<name>]
#
# This one asks OpenBayes, through the openbayes-user skill's own client and
# login; it reads no credentials itself. Settings go in rentals.env beside it:
#   HTTPS_PROXY=http://127.0.0.1:3128   a hub that reaches the internet through a proxy
#                                       (used for the API and for the ssh)
#   OPENBAYES_SKILL=/path/to/openbayes-user   when the skill is not in ~/.claude/skills
#
# Logging the hub in, once (the skill's two-step login, through the proxy):
#   sh rentals.sh login            prints the page to approve in a browser
#   sh rentals.sh login <code>     finishes with the one-time code it shows
#
# Machines rented elsewhere can be listed by hand, a line each in the same
# form, in ~/.exp_status/rentals/<name>.txt.

here=$(cd "$(dirname "$0")" && pwd)
[ -f "$here/rentals.env" ] && . "$here/rentals.env"
skill=${OPENBAYES_SKILL:-$HOME/.claude/skills/openbayes-user}
client="$skill/scripts/run_graphql.sh"
export OPENBAYES_NO_TELEMETRY=1
[ -n "$HTTPS_PROXY" ] && export HTTPS_PROXY NODE_OPTIONS="--require $here/openbayes.cjs"

if [ "$1" = login ]; then
  if [ -n "$2" ]; then exec bash "$client" --login --vendor openbayes --code "$2"; fi
  exec bash "$client" --login --vendor openbayes
fi

# No skill on this machine: nothing rented to find, and nothing to report.
[ -f "$client" ] || exit 0
if [ ! -f "$HOME/.config/openbayes-skills/session.openbayes.json" ]; then
  echo "OpenBayes 未在中枢登录：sh $here/rentals.sh login" >&2
  exit 0
fi
err=$(mktemp)
bash "$client" --vendor openbayes --query 'query{ me{ jobs(status:[RUNNING], modes:[WORKSPACE]){ data{ id startedAt resource{ name verboseName } project{ name } links{ name value } } } } }' 2>"$err" |
  NODE_OPTIONS= node "$here/openbayes.cjs" || head -c 200 "$err" >&2
rm -f "$err"
