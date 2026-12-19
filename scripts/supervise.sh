#!/bin/bash
# Keep the same run root on restart, including a command-line override.
set -u
shopt -s nullglob
node_bin=
for candidate in "${HOME:-/nonexistent}"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do
    [[ -x "$candidate" ]] || continue
    candidate=$(/usr/bin/realpath -- "$candidate") || continue
    [[ "$candidate" != /mnt/c/* ]] || continue
    if "$candidate" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=18?0:2)' </dev/null; then
        node_bin=$candidate
    fi
done
if [[ -z "$node_bin" ]]; then
    /usr/bin/printf '%s\n' 'supervise.sh: no Linux Node.js >=22.18 found' >&2
    exit 2
fi
root=$(cd -- "${BASH_SOURCE[0]%/*}/.." && pwd -P) || exit 2
cli="$root/dist/cli.js"
[[ -f "$cli" ]] || { /usr/bin/printf '%s\n' 'supervise.sh: build nightshift first' >&2; exit 2; }
linux_path="${node_bin%/*}"
IFS=: read -r -a entries <<<"${PATH:-}"
for entry in "${entries[@]}"; do
    [[ "$entry" = /* && "$entry" != /mnt/c && "$entry" != /mnt/c/* ]] || continue
    entry=$(/usr/bin/realpath -- "$entry") || continue
    [[ "$entry" != /mnt/c && "$entry" != /mnt/c/* ]] || continue
    linux_path+=":$entry"
done
export PATH="$linux_path:/usr/local/bin:/usr/bin:/bin"
resume_args=(--restart-source supervise.sh)
args=("$@")
for ((i=0; i<${#args[@]}; i++)); do
    case "${args[i]}" in
        --config|--runs-root)
            if ((i+1<${#args[@]})); then resume_args+=("${args[i]}" "${args[i+1]}"); fi ;;
    esac
done
waits=(5 10 20 40 60)
restarts=()
# Without job control Bash starts asynchronous commands with SIGINT ignored.
set -m
code=0
stops=0
pid=
last_pid=
stop() {
    local target=$pid
    # A trap can run just after the fork, before the assignment of $!.
    if [[ -z "$target" && "${!:-}" != "$last_pid" ]]; then target=$!; fi
    [[ -n "$target" ]] || exit "$code"
    ((stops+=1))
    kill -s "$1" "$target" 2>/dev/null || :
}
trap 'stop TERM' TERM
trap 'stop INT' INT
wait_for_pid() {
    local before status
    result=127
    while :; do
        before=$stops
        wait -f "$pid"
        status=$?
        # A trapped signal can interrupt wait even though the process is
        # still running (or has just exited). Reap it for its actual status.
        if ((status != 127 || result == 127)); then result=$status; fi
        ((before != stops)) || break
    done
    if [[ "$1" == child ]]; then code=$result; fi
    last_pid=$pid
    pid=
}
launch() {
    ((stops == 0)) || exit "$code"
    "$node_bin" "$cli" "$@" </dev/null &
    pid=$!
    wait_for_pid child
}
launch run "$@"
while ((stops == 0 && code != 0 && code != 2)); do
    recent=()
    for stamp in "${restarts[@]}"; do
        if ((SECONDS-stamp<600)); then recent+=("$stamp"); fi
    done
    restarts=("${recent[@]}")
    count=${#restarts[@]}
    ((count<5)) || exit "$code"
    /usr/bin/sleep "${waits[count]}" &
    pid=$!
    wait_for_pid backoff
    ((stops == 0)) || break
    restarts+=("$SECONDS")
    launch resume "${resume_args[@]}"
done
exit "$code"
