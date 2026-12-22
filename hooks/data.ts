// Everything the pane computes without the engine: options, the scripts the
// hub runs, parsing what they print, estimates, and the views drawn from them.

import type { Digest, Gpu, HostState, Plan, Run, RunStatus, Snapshot, Stage, StageStatus, Transfer } from '../types'
import { clusterScript, gpuList, parseSlurm } from './slurm'

export type Options = {
  hub: string
  workers: string[]
  clusters: string[]
  statusDir: string
  intervalSec: number
  staleMin: number
  lostHours: number
  autoInit: boolean
  digests: boolean
  projectRoots: string[]
  /** The script on the hub that names the rented machines running now; '' for none. */
  rentals: string
}

const SAFE_HOST = /^[\w.@-]+$/
const SAFE_PATH = /^[~\w./*@+-]+$/

export function readOptions(raw: Record<string, unknown>): Options {
  const dir = String(raw.statusDir ?? '~/.exp_status').trim()
  const list = (v: unknown, fallback: string) =>
    (Array.isArray(v) ? v.map(String) : String(v ?? fallback).split(','))
      .map(one => one.trim())
      .filter(Boolean)
  return {
    hub: SAFE_HOST.test(String(raw.hub ?? '').trim()) ? String(raw.hub).trim() : '',
    workers: list(raw.workers, 'local').filter(host => SAFE_HOST.test(host)),
    clusters: list(raw.clusters, '').filter(host => SAFE_HOST.test(host)),
    statusDir: SAFE_PATH.test(dir) ? dir.replace(/\/+$/, '') : '~/.exp_status',
    intervalSec: Math.max(10, Number(raw.intervalSec) || 1800),
    staleMin: Math.max(1, Number(raw.staleMin) || 60),
    lostHours: Math.max(1, Number(raw.lostHours) || 6),
    autoInit: raw.autoInit !== false,
    digests: raw.digests !== false,
    projectRoots: list(raw.projectRoots, '~/research/*,~/*').filter(path => SAFE_PATH.test(path)),
    rentals: (() => {
      const path = String(raw.rentals ?? '~/.exp_status/rentals.sh').trim()
      return path !== 'off' && SAFE_PATH.test(path) ? path : ''
    })(),
  }
}

// Seconds the CPU, network and transfer readings are measured over.
const SAMPLE_SEC = 3

// Interfaces that carry no traffic of their own: loopback, containers, bridges, tunnels.
const VIRTUAL = 'lo|docker*|veth*|br-*|virbr*|cni*|flannel*|cali*|kube*|tun*|tap*|tailscale*|wg*|zt*'
// The person's downloads and copies, by the program's name or the call that fetches.
const TRANSFER =
  '(^|[ /])(wget|curl|aria2c|axel|gdown|rclone|huggingface-cli|hf|modelscope|ossutil|ossutil64|lftp|rsync|scp)( |$)|snapshot_download|hf_hub_download|git(-lfs| lfs| clone)'

// What each worker prints: every status file headed by its path (a rented
// machine's under /output too, the folder that outlives a restart), then the
// machine (name, cores, load, memory in MiB), the account it is reached as,
// CPU, network and the person's downloads over one second, and each GPU with
// its processes.
function workerScript(dir: string) {
  const dirs = dir === '/output/.exp_status' ? dir : `${dir} /output/.exp_status`
  return [
    `for d in ${dirs}; do for f in "$d"/*.json; do [ -f "$f" ] && { echo "@@FILE $f"; cat "$f"; echo; }; done; done`,
    // A registered download: its folder's size now, and whether its process lives.
    `for d in ${dirs}; do for f in "$d"/*.json; do grep -q '"kind": *"download"' "$f" 2>/dev/null && grep -q '"status": *"running"' "$f" || continue; p=$(sed -n 's/.*"path": *"\\([^"]*\\)".*/\\1/p' "$f"); k=$(sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$f"); a=-; [ -n "$k" ] && { kill -0 "$k" 2>/dev/null && a=1 || a=0; }; [ -n "$p" ] && echo "@@SIZE $(date +%s) $a $f $(timeout 20 du -sb "$p" 2>/dev/null | cut -f1)"; done; done`,
    // Every running run that names its process: whether that process lives, and
    // when it started, so a pid a later process took over is not taken for it.
    `for d in ${dirs}; do for f in "$d"/*.json; do grep -q '"status": *"running"' "$f" 2>/dev/null || continue; k=$(sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$f"); [ -n "$k" ] || continue; if [ -d "/proc/$k" ]; then e=$(ps -o etimes= -p "$k" 2>/dev/null | tr -d ' '); echo "@@ALIVE $f 1 $(( $(date +%s) - \${e:-0} ))"; else echo "@@ALIVE $f 0 -"; fi; done; done`,
    `echo "@@SYS $(hostname) $(nproc) $(cut -d' ' -f1 /proc/loadavg) $(free -m | awk '/^Mem:/{print $2, $7}')"`,
    'echo "@@ME $(id -un)"',
    // Busy and idle jiffies, bytes in and out, and each transfer's bytes read and
    // written (its child processes' too: git clone fetches in a child), over a
    // few seconds. Printed as integers: awk's %.6g would round them away.
    `c() { awk '/^cpu /{printf "%.0f %.0f", $2+$3+$4+$7+$8+$9, $5+$6}' /proc/stat; }`,
    `n() { awk 'NR>2 {sub(/^ +/, ""); split($0, a, /[: ]+/); if (a[1] !~ /^(${VIRTUAL.replace(/\*/g, '')})/) {r+=a[2]; t+=a[10]}} END {printf "%.0f %.0f", r, t}' /proc/net/dev 2>/dev/null; }`,
    `x=$(ps -u "$(id -u)" -o pid=,etimes=,args= 2>/dev/null | awk '$2>=10' | grep -E '${TRANSFER}' | grep -v -e grep -e '@@' | awk '{print $1}' | head -n 20)`,
    `pp=$(ps -u "$(id -u)" -o pid=,ppid= 2>/dev/null)`,
    // One transfer is one tree: a copy whose parent is a copy too (rsync's
    // receiver, git's fetch helper) is counted under its parent.
    `x=$(for p in $x; do d=$(echo "$pp" | awk -v p="$p" '$1==p{print $2}'); case " $(echo $x) " in (*" $d "*) ;; (*) echo "$p";; esac; done)`,
    `kids() { echo "$pp" | awk -v r="$1" '{p[$1]=$2} END {s[r]=1; do {c=0; for (k in p) if (!(k in s) && (p[k] in s)) {s[k]=1; c=1}} while (c); for (k in s) print k}'; }`,
    // The busiest process of the tree, not their sum: the same bytes pass
    // through each (read from the socket, written down a pipe, written to disk).
    `io() { for p in $x; do r=0; w=0; for k in $(kids "$p"); do set -- $(awk '/^rchar/{r=$2} /^wchar/{w=$2} END{printf "%.0f %.0f", r, w}' /proc/$k/io 2>/dev/null); [ "\${1:-0}" -gt "$r" ] && r=$1; [ "\${2:-0}" -gt "$w" ] && w=$2; done; echo "$p $r $w"; done; }`,
    `W=${SAMPLE_SEC}`,
    'c1=$(c); n1=$(n); i1=$(io); sleep $W; c2=$(c); n2=$(n); i2=$(io)',
    'echo "@@CPU $c1 $c2"',
    // The link's speed: the one the default route leaves by, else the fastest.
    `v=$(ip route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i+1); exit}}'); s=$(cat "/sys/class/net/$v/speed" 2>/dev/null); [ "\${s:-0}" -gt 0 ] 2>/dev/null || s=$(for i in /sys/class/net/*; do case \${i##*/} in (${VIRTUAL}) ;; (*) cat "$i/speed" 2>/dev/null;; esac; done | sort -n | tail -n 1)`,
    'echo "@@NET $n1 $n2 ${s:-0} $W"',
    `for p in $x; do echo "@@DL $p $(ps -o etimes= -p "$p" 2>/dev/null | tr -d ' ') $(echo "$i1" | awk -v p="$p" '$1==p{print $2, $3}') $(echo "$i2" | awk -v p="$p" '$1==p{print $2, $3}') $W $(tr '\\0\\n' '  ' < /proc/$p/cmdline 2>/dev/null | cut -c1-300)"; done`,
    'if command -v nvidia-smi >/dev/null 2>&1; then',
    '  echo @@GPU; nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits',
    // Each process: its GPU, memory, user (in full: ps cuts long names), pid and command line (last: it may hold commas).
    `  echo @@APPS; nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits | while IFS=", " read u p m; do [ "$p" -gt 0 ] 2>/dev/null || continue; echo "$u,$m,$(stat -c %U /proc/$p 2>/dev/null || ps -o user= -p "$p" 2>/dev/null),$p,$(tr '\\0\\n' '  ' < /proc/$p/cmdline 2>/dev/null | cut -c1-300)"; done`,
    'fi',
    'true',
  ].join('\n')
}

// Every script goes to `sh -s` on standard input, never through a login
// shell's own parsing (zsh stops a whole line at a glob that matches nothing).
const heredoc = (tag: string, body: string) => `<<'${tag}'\n${body}\n${tag}`

/**
 * The machines a refresh reads: the plugin's own and every project's, the
 * same in every session. A login node listed as a cluster is read as one
 * and not again as a plain worker.
 */
export function withFleet(opts: Options, fleet: Fleet): Options {
  const clusters = [...new Set([...opts.clusters, ...fleet.clusters])]
  const workers = [...new Set([...opts.workers, ...fleet.workers])].filter(host => !clusters.includes(host))
  return { ...opts, workers, clusters }
}

// A rented machine's address and host key change with each start: its key is
// not pinned, and a proxy it names carries the connection.
const RENTED_SSH =
  'ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR'
// A line naming one: `<alias> <user@host> <port> [proxy=<host:port>] [provider=… since=<epoch> gpu=…]`.
const RENTAL_LINE = '^[A-Za-z0-9._-]+ [A-Za-z0-9._@-]+ [0-9]+( |$)'

/** The one script a refresh runs on the hub. */
export function hubScript(opts: Options): string {
  const hosts = opts.workers.join(' ')
  const clusters = opts.clusters.join(' ')
  const configs = opts.projectRoots.map(root => `${root}/.claude/exp-monitor.json`).join(' ')
  const ssh = 'ssh -o BatchMode=yes -o ConnectTimeout=6'
  // The rented machines running now, from the person's script and from lines
  // they wrote by hand under <statusDir>/rentals/, read alongside the rest.
  const discover = opts.rentals
    ? `{ [ -x ${opts.rentals} ] && timeout 40 ${opts.rentals} 2>"$t/rent.err"; cat ${opts.statusDir}/rentals/*.txt 2>/dev/null; } | grep -E '${RENTAL_LINE}' | awk '!seen[$1]++' | head -n 20 > "$t/rent.lst"`
    : `cat ${opts.statusDir}/rentals/*.txt 2>/dev/null | grep -E '${RENTAL_LINE}' | awk '!seen[$1]++' | head -n 20 > "$t/rent.lst"`
  return [
    't=$(mktemp -d)',
    `cat > "$t/w.sh" ${heredoc('EXP_WORKER', workerScript(opts.statusDir))}`,
    `cat > "$t/c.sh" ${heredoc('EXP_CLUSTER', clusterScript(opts.statusDir))}`,
    // Workers and clusters are read at once; a slow or dead one holds up only itself.
    `for h in ${hosts}; do (if [ "$h" = local ]; then sh "$t/w.sh"; else ${ssh} "$h" sh -s < "$t/w.sh"; fi) > "$t/w_$h.out" 2>&1 || echo "@@ERR" >> "$t/w_$h.out" & done`,
    `for h in ${clusters}; do (if [ "$h" = local ]; then sh "$t/c.sh"; else ${ssh} "$h" sh -s < "$t/c.sh"; fi) > "$t/c_$h.out" 2>&1 || echo "@@ERR" >> "$t/c_$h.out" & done`,
    discover,
    `while read a u p rest; do px=$(echo "$rest" | tr ' ' '\\n' | sed -n 's/^proxy=\\([A-Za-z0-9.:-]*\\)$/\\1/p'); (if [ -n "$px" ]; then ${RENTED_SSH} -p "$p" -o "ProxyCommand=nc -X connect -x $px %h %p" "$u" sh -s < "$t/w.sh"; else ${RENTED_SSH} -p "$p" "$u" sh -s < "$t/w.sh"; fi) > "$t/r_$a.out" 2>&1 || echo "@@ERR" >> "$t/r_$a.out" & done < "$t/rent.lst"`,
    'wait',
    `for h in ${hosts}; do echo "@@HOST $h"; cat "$t/w_$h.out"; done`,
    `for h in ${clusters}; do echo "@@CLUSTER $h"; cat "$t/c_$h.out"; done`,
    'while read a u p rest; do echo "@@HOST $a"; echo "@@RENT $u $p $rest"; cat "$t/r_$a.out"; done < "$t/rent.lst"',
    `[ -s "$t/rent.err" ] && echo "@@RENTNOTE $(head -c 300 "$t/rent.err" | tr '\\n' ' ')"`,
    'rm -rf "$t"',
    // Each initialized project on the hub: its config and its latest records,
    // the git log where it is a repository, else the tail of its newest notes.
    'echo "@@HUB"',
    `for f in ${configs}; do [ -f "$f" ] || continue; r=\${f%/.claude/exp-monitor.json}; echo "@@ROOT $r"; cat "$f"; echo`,
    '  if git -C "$r" rev-parse -q --verify HEAD >/dev/null 2>&1; then echo "@@SIG $(git -C "$r" rev-parse --short HEAD)"; git -C "$r" log -n 20 --date=format:%m-%d --format="%ad %s" | cut -c1-220',
    '  else n=$(ls -t "$r"/research/*.md "$r"/*.md 2>/dev/null | head -n 1); if [ -n "$n" ]; then echo "@@SIG $(stat -c %Y "$n" 2>/dev/null)"; echo "# $(basename "$n")"; tail -n 40 "$n" | cut -c1-220; fi; fi',
    '  echo "@@END"; done; true',
  ].join('\n')
}

/** Moves status files into `<dir>/archive/<date>/` on their hosts: nothing is deleted. */
export function archiveScript(opts: Options, files: { where: string; file: string }[], rented: Set<string> = new Set()): string | undefined {
  const byHost = new Map<string, string[]>()
  for (const { where, file } of files) {
    if (rented.has(where) || !SAFE_HOST.test(where) || !/^\/[\w./@+-]+\.json$/.test(file) || file.includes('/archive/')) continue
    byHost.set(where, [...(byHost.get(where) ?? []), file])
  }
  if (byHost.size === 0) return undefined
  return [...byHost]
    .map(([where, paths]) => {
      const move = heredoc('EXP_MOVE', `d=${opts.statusDir}/archive/$(date +%Y%m%d); mkdir -p "$d" && mv -f -- ${paths.join(' ')} "$d"/`)
      return where === 'local' ? `sh -s ${move}` : `ssh -o BatchMode=yes -o ConnectTimeout=6 ${where} sh -s ${move}`
    })
    .join('\n')
}

/** How a script reaches the hub: there through ssh, or here when this is it; the script on stdin. */
export const onHub = (opts: Options) =>
  opts.hub ? ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', opts.hub, 'sh', '-s'] : ['sh', '-s']

const RUN_STATUSES: RunStatus[] = ['queued', 'running', 'done', 'failed', 'killed']
const STAGE_STATUSES: StageStatus[] = ['todo', 'active', 'done', 'failed', 'skipped']
const num = (raw: Record<string, unknown>, key: string) =>
  typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : undefined

function toRun(raw: Record<string, unknown>, where: string, file?: string): Run | undefined {
  const id = String(raw.id ?? raw.name ?? '')
  if (!id) return undefined
  return {
    id,
    project: String(raw.project ?? 'default'),
    stage: String(raw.stage ?? 'other'),
    name: String(raw.name ?? id),
    host: String(raw.host ?? where),
    status: RUN_STATUSES.includes(raw.status as RunStatus) ? (raw.status as RunStatus) : 'queued',
    step: num(raw, 'step'),
    rate: num(raw, 'rate'),
    spark: Array.isArray(raw.spark) ? (raw.spark as unknown[]).filter((v): v is number => typeof v === 'number').slice(-40) : undefined,
    sparkName: raw.sparkName === undefined ? undefined : String(raw.sparkName),
    total: num(raw, 'total'),
    started: num(raw, 'started'),
    updated: num(raw, 'updated'),
    finished: num(raw, 'finished'),
    metrics: typeof raw.metrics === 'object' && raw.metrics !== null ? (raw.metrics as Record<string, number | string>) : undefined,
    note: raw.note === undefined || raw.note === null ? undefined : String(raw.note),
    where,
    file,
    pid: num(raw, 'pid'),
    gpu: raw.gpu === undefined || raw.gpu === null ? undefined : String(raw.gpu),
    kind: raw.kind === 'download' ? 'download' : undefined,
    path: typeof raw.path === 'string' ? raw.path : undefined,
    base: num(raw, 'base'),
    slurm: raw.slurmJob ? { id: String(raw.slurmJob), name: String(raw.name ?? id), state: '', elapsed: 0, gpus: 0 } : undefined,
  }
}

function toPlan(raw: Record<string, unknown>, where: string, file?: string): Plan | undefined {
  if (!raw.project || !Array.isArray(raw.stages)) return undefined
  const stages: Stage[] = []
  for (const one of raw.stages as unknown[]) {
    if (typeof one === 'string') stages.push({ id: one, title: one })
    else if (typeof one === 'object' && one !== null) {
      const s = one as Record<string, unknown>
      if (!s.id) continue
      stages.push({
        id: String(s.id),
        title: String(s.title ?? s.id),
        goal: s.goal === undefined ? undefined : String(s.goal),
        status: STAGE_STATUSES.includes(s.status as StageStatus) ? (s.status as StageStatus) : undefined,
      })
    }
  }
  const status = ['active', 'done', 'failed', 'paused'].includes(raw.status as string) ? (raw.status as Plan['status']) : undefined
  return {
    project: String(raw.project),
    title: String(raw.title ?? raw.project),
    stages,
    current: raw.current === undefined ? undefined : String(raw.current),
    status,
    updated: num(raw, 'updated') ?? 0,
    where,
    file,
  }
}

/**
 * The projects one folder holds: its `project`, then each of `projects` (ids,
 * or `{project, title}`), so one folder can carry several directions.
 */
export function projectIds(config: { project?: unknown; projects?: unknown }): string[] {
  const ids: string[] = []
  if (typeof config.project === 'string' && config.project) ids.push(config.project)
  if (Array.isArray(config.projects)) {
    for (const one of config.projects) {
      const id = typeof one === 'string' ? one : typeof one === 'object' && one !== null ? (one as { project?: unknown }).project : undefined
      if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

/** A project's latest records as the hub printed them. */
export type Notes = { project: string; root: string; sig: string; text: string }

/** The machines one initialized project names in its `.claude/exp-monitor.json`. */
export type Fleet = { workers: string[]; clusters: string[] }

export type Parsed = { runs: Run[]; plans: Plan[]; hosts: HostState[]; notes: Notes[]; fleet: Fleet; rentalNote?: string }

export function parse(stdout: string): Parsed {
  const runs: Run[] = []
  const plans = new Map<string, Plan>()
  const hosts: HostState[] = []
  const notes: Notes[] = []
  const fleet: Fleet = { workers: [], clusters: [] }
  let host: HostState | undefined
  let chunk: { file?: string; lines: string[] } | undefined
  let section: 'files' | 'gpu' | 'apps' | 'hub' | 'slurm' = 'files'
  let slurm: string[] = []
  let noise: string[] = []
  const uuids = new Map<string, Gpu>()
  // A registered download's size, applied once its host's files are all read.
  let sizes: { at: number; alive: string; file: string; bytes: number }[] = []
  // Whether each running run's process lives, applied once its host is read whole.
  let alive: Alive[] = []
  let rentalNote: string | undefined
  let root: { path: string; config: string[]; sig: string; text: string[]; inConfig: boolean } | undefined

  const closeFile = () => {
    if (!chunk || !host) return (chunk = undefined)
    try {
      const raw = JSON.parse(chunk.lines.join('\n')) as Record<string, unknown>
      if (raw.kind === 'plan') {
        const plan = toPlan(raw, host.host, chunk.file)
        const had = plan && plans.get(plan.project)
        if (plan && (!had || plan.updated >= had.updated)) plans.set(plan.project, plan)
      } else {
        const run = toRun(raw, host.host, chunk.file)
        if (run) {
          runs.push(run)
          host.count += 1
        }
      }
    } catch {
      // A file mid-write or not ours: skipped until the next refresh.
    }
    chunk = undefined
  }
  const closeHost = () => {
    closeFile()
    if (host) applySizes(runs, host.host, sizes)
    if (host) applyAlive(runs, host, alive)
    sizes = []
    alive = []
    if (host && slurm.length) host.cluster = parseSlurm(slurm)
    if (host && !host.isOk) host.error = noise.join(' ').slice(0, 160) || 'ssh 失败'
    host = undefined
    slurm = []
    noise = []
    uuids.clear()
  }
  const closeRoot = () => {
    if (!root) return
    try {
      const config = JSON.parse(root.config.join('\n')) as { project?: unknown; projects?: unknown; skip?: unknown; workers?: unknown; clusters?: unknown }
      if (!config.skip && root.sig) {
        for (const project of projectIds(config)) notes.push({ project, root: root.path, sig: root.sig, text: root.text.join('\n').slice(-4000) })
      }
      if (!config.skip) {
        for (const key of ['workers', 'clusters'] as const) {
          const list = config[key]
          if (Array.isArray(list)) fleet[key].push(...list.map(String).filter(host => SAFE_HOST.test(host)))
        }
      }
    } catch {
      // An unreadable config names no project.
    }
    root = undefined
  }

  for (const line of stdout.split('\n')) {
    const text = line.trim()
    if (section === 'hub') {
      if (text.startsWith('@@ROOT ')) {
        closeRoot()
        root = { path: text.slice(7), config: [], sig: '', text: [], inConfig: true }
      } else if (!root) continue
      else if (text.startsWith('@@SIG ')) {
        root.inConfig = false
        root.sig = text.slice(6)
      } else if (text === '@@END') closeRoot()
      else if (root.inConfig) root.config.push(line)
      else root.text.push(line)
      continue
    }
    // A cluster's scheduler lines run from its name to the next host.
    const isBoundary = text.startsWith('@@HOST ') || text.startsWith('@@CLUSTER ') || text === '@@HUB' || text === '@@ERR'
    if (section === 'slurm' && !isBoundary) {
      slurm.push(line)
      continue
    }
    if (text.startsWith('@@HOST ') || text.startsWith('@@CLUSTER ')) {
      closeHost()
      const isCluster = text.startsWith('@@CLUSTER ')
      host = { host: text.slice(isCluster ? 10 : 7), isOk: true, count: 0 }
      hosts.push(host)
      section = 'files'
    } else if (text.startsWith('@@CNAME') && host) {
      closeFile()
      section = 'slurm'
      slurm.push(line)
    } else if (text === '@@HUB') {
      closeHost()
      section = 'hub'
    } else if (text === '@@FILE' || text.startsWith('@@FILE ')) {
      closeFile()
      chunk = { file: text.slice(7) || undefined, lines: [] }
    } else if (text === '@@ERR') {
      closeFile()
      if (host) host.isOk = false
    } else if (text.startsWith('@@SYS ') && host) {
      closeFile()
      const [name, cpus, load, memTotal, memAvail] = text.slice(6).split(/\s+/)
      host.hostname = name
      host.cpus = Number(cpus) || undefined
      host.load = Number(load)
      host.memTotal = Number(memTotal) || undefined
      host.memAvail = Number(memAvail) || undefined
    } else if (text.startsWith('@@ME ') && host) {
      host.me = text.slice(5).trim() || undefined
    } else if (text.startsWith('@@NET ') && host) {
      const [r1, t1, r2, t2, speed, secs] = text.slice(6).trim().split(/\s+/).map(Number)
      const over = secs && secs > 0 ? secs : 1
      if ([r1, t1, r2, t2].every(n => Number.isFinite(n))) {
        host.net = {
          rx: Math.round(Math.max(0, r2! - r1!) / over),
          tx: Math.round(Math.max(0, t2! - t1!) / over),
          speed: speed && speed > 0 ? speed : undefined,
        }
      }
    } else if (text.startsWith('@@DL ') && host) {
      // `pid elapsed r1 w1 r2 w2 secs cmd…`; an older worker printed `pid elapsed r1 r2 cmd…`.
      const parts = text.slice(5).trim().split(/\s+/)
      const isWide = parts.length >= 7 && parts.slice(2, 7).every(one => /^\d+$/.test(one))
      const one = isWide
        ? transferOf(Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[4]), parts.slice(7).join(' '), {
            w1: Number(parts[3]),
            w2: Number(parts[5]),
            secs: Number(parts[6]),
          })
        : transferOf(Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3]), parts.slice(4).join(' '))
      if (one) host.transfers = [...(host.transfers ?? []), one]
    } else if (text.startsWith('@@ALIVE ') && host) {
      const [file, flag, start] = text.slice(8).trim().split(/\s+/)
      if (file) alive.push({ file, isAlive: flag === '1', start: Number(start) || undefined })
    } else if (text.startsWith('@@SIZE ') && host) {
      const [at, alive, file, bytes] = text.slice(7).trim().split(/\s+/)
      if (file) sizes.push({ at: Number(at), alive: alive ?? '-', file, bytes: Number(bytes) })
    } else if (text.startsWith('@@RENT ') && host) {
      const [target, port, ...rest] = text.slice(7).trim().split(/\s+/)
      const tags = Object.fromEntries(rest.map(one => one.split('=')).filter(pair => pair.length === 2))
      host.rental = {
        provider: tags.provider || 'rented',
        label: tags.gpu?.replace(/_/g, ' '),
        since: Number(tags.since) || undefined,
        seen: 0,
        target,
        port: Number(port) || undefined,
      }
    } else if (text.startsWith('@@RENTNOTE ')) {
      rentalNote = text.slice(11).trim().slice(0, 200) || undefined
    } else if (text.startsWith('@@CPU ') && host) {
      const [b1, i1, b2, i2] = text.slice(6).trim().split(/\s+/).map(Number)
      const busy = (b2 ?? 0) - (b1 ?? 0)
      const all = busy + ((i2 ?? 0) - (i1 ?? 0))
      if (all > 0) host.cpuPct = Math.round((busy / all) * 100)
    } else if (text === '@@GPU' && host) {
      section = 'gpu'
      host.gpus = []
    } else if (text === '@@APPS') {
      section = 'apps'
    } else if (section === 'gpu' && host?.gpus && text) {
      const [index, uuid, name, util, used, total] = text.split(/,\s*/)
      const gpu: Gpu = {
        index: Number(index),
        uuid: uuid || undefined,
        pids: [],
        name: (name ?? '').replace(/^NVIDIA\s+/, ''),
        util: Number(util) || 0,
        memUsed: Number(used) || 0,
        memTotal: Number(total) || 0,
        users: [],
      }
      if (Number.isFinite(gpu.index)) {
        host.gpus.push(gpu)
        if (uuid) uuids.set(uuid, gpu)
      }
    } else if (section === 'apps' && text) {
      const [uuid, mem, user, pid, ...cmd] = text.split(',')
      const gpu = uuid ? uuids.get(uuid) : undefined
      const who = (user ?? '').trim()
      if (gpu && who && !gpu.users.includes(who)) gpu.users.push(who)
      if (gpu && Number(pid) > 0) {
        gpu.pids = [...(gpu.pids ?? []), Number(pid)]
        gpu.cmds = [...(gpu.cmds ?? []), cmd.join(',').trim()]
        gpu.mems = [...(gpu.mems ?? []), Number(mem) || 0]
        gpu.owners = [...(gpu.owners ?? []), who]
      }
    } else if (chunk) {
      chunk.lines.push(line)
    } else if (text && section === 'files') {
      noise.push(text)
    }
  }
  closeHost()
  closeRoot()
  return { runs, plans: [...plans.values()], hosts, notes, fleet, rentalNote }
}

/**
 * A registered download takes its folder's size as its step, measured now. Its
 * process gone, it is over: done when the bytes are all there (or no total was
 * given), failed when they are not.
 */
function applySizes(runs: Run[], where: string, sizes: { at: number; alive: string; file: string; bytes: number }[]) {
  for (const size of sizes) {
    const i = runs.findIndex(run => run.where === where && run.file === size.file && run.kind === 'download')
    const run = runs[i]
    if (!run) continue
    // What the folder held before the download began is not the download's.
    const step = Number.isFinite(size.bytes) ? Math.max(0, size.bytes - (run.base ?? 0)) : run.step
    const isOver = size.alive === '0' && run.status === 'running'
    const isAll = !run.total || (step ?? 0) >= run.total * 0.98
    runs[i] = {
      ...run,
      step,
      updated: Number.isFinite(size.at) ? size.at : run.updated,
      ...(isOver
        ? { status: isAll ? 'done' : 'failed', finished: size.at, note: isAll ? run.note : '下载进程已退出，未下完' }
        : {}),
    }
  }
}

type Alive = { file: string; isAlive: boolean; start?: number }

/**
 * A running run whose process the machine shows is alive. One whose process is
 * gone ended without saying so (killed, out of memory, a crash, or a script
 * that never reported its end): done when it had reached its total, else
 * ended. A process younger than the run is another that took over the pid.
 * Only a process on the machine its file is on is checked.
 */
function applyAlive(runs: Run[], host: HostState, alive: Alive[]) {
  for (const one of alive) {
    const i = runs.findIndex(run => run.where === host.host && run.file === one.file)
    const run = runs[i]
    if (!run || run.status !== 'running' || run.slurm || run.kind === 'download') continue
    if (run.host !== run.where && run.host !== host.hostname) continue
    const isOurs = one.isAlive && (one.start === undefined || run.started === undefined || one.start <= run.started + 300)
    if (isOurs) {
      runs[i] = { ...run, alive: true }
      continue
    }
    const isAll = Boolean(run.total) && (run.step ?? 0) >= run.total! * 0.999
    runs[i] = {
      ...run,
      alive: false,
      status: isAll ? 'done' : 'killed',
      finished: run.updated ?? run.started,
      note: isAll ? run.note : '进程已结束，未上报结果',
    }
  }
}

const TOOLS = /^(wget|curl|aria2c|axel|gdown|rclone|huggingface-cli|hf|modelscope|ossutil|ossutil64|lftp|rsync|scp|git|git-lfs)$/
const base = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? path

/** Where a copy goes: up when its last argument is another machine or a bucket, else down. */
function directionOf(tool: string, rest: string[]): 'down' | 'up' {
  if (rest.some(arg => /^(-T|--upload-file)$/.test(arg))) return 'up'
  const plain = rest.filter(arg => !arg.startsWith('-'))
  const target = plain[plain.length - 1] ?? ''
  if (['rsync', 'scp'].includes(tool) && plain.length >= 2) return /^[^/\s:]+:/.test(target) && !/^[a-z]+:\/\//i.test(target) ? 'up' : 'down'
  if (tool === 'rclone' && plain.length >= 3) return /^[^/\s:]+:/.test(target) ? 'up' : 'down'
  if (/^ossutil/.test(tool) && plain.length >= 3) return /^oss:\/\//.test(target) ? 'up' : 'down'
  if (tool === 'lftp' && rest.some(arg => /\b(put|mput|mirror -R)\b/.test(arg))) return 'up'
  return 'down'
}

/**
 * A download or copy from its process line: the tool, what it fetches in a few
 * words, and which way. Given the bytes written too (`extra`), a download
 * counts what it wrote and an upload what it read, over the sampled seconds.
 */
export function transferOf(
  pid: number,
  elapsed: number,
  r1: number,
  r2: number,
  cmd: string,
  extra?: { w1: number; w2: number; secs: number },
): Transfer | undefined {
  if (!(pid > 0)) return undefined
  const args = cmd.trim().split(/\s+/).filter(Boolean)
  // The program itself must fetch: not a shell or `timeout` that runs one.
  const isHub = /snapshot_download|hf_hub_download/.test(cmd) && /^(python[\d.]*|node)$/.test(base(args[0] ?? ''))
  if (!TOOLS.test(base(args[0] ?? '')) && !isHub) return undefined
  const at = isHub ? -1 : 0
  const tool = isHub ? 'hf' : base(args[0]!)
  const rest = at >= 0 ? args.slice(at + 1) : args
  const plain = rest.filter(arg => !arg.startsWith('-'))
  const url = rest.find(arg => /^[a-z]+:\/\//i.test(arg))
  let name: string | undefined
  if (/snapshot_download|hf_hub_download/.test(cmd)) name = /(?:repo_id\s*=\s*|_download\(\s*)['"]([^'"]+)['"]/.exec(cmd)?.[1]
  else if (['hf', 'huggingface-cli', 'modelscope'].includes(tool)) name = plain[plain.indexOf('download') + 1] ?? plain[0]
  else if (tool === 'git' || tool === 'git-lfs') name = base(url ?? plain[plain.length - 1] ?? '').replace(/\.git$/, '')
  else if (url) {
    // The file it writes, when it names one; else the file the URL asks for.
    const out = rest.findIndex(arg => /^(-o|-O|--output|--output-document|--out)$/.test(arg))
    const file = out >= 0 ? rest[out + 1] : undefined
    try {
      const parsed = new URL(url)
      const asked = parsed.searchParams.get('FilePath') ?? parsed.searchParams.get('filename') ?? parsed.searchParams.get('file')
      name = (file && file !== '-' ? base(file) : '') || (asked ? base(asked) : '') || decodeURIComponent(base(parsed.pathname)) || parsed.hostname
    } catch {
      name = file ? base(file) : base(url)
    }
  } else name = base((plain[0] ?? '').replace(/^[^:]*:/, ''))
  const dir = directionOf(tool, rest)
  const ok = (n: number) => (Number.isFinite(n) ? n : 0)
  const secs = extra && extra.secs > 0 ? extra.secs : 1
  const read = { at: ok(r2), rate: Math.max(0, ok(r2) - ok(r1)) / secs }
  const wrote = extra ? { at: ok(extra.w2), rate: Math.max(0, ok(extra.w2) - ok(extra.w1)) / secs } : read
  // Down: the bytes it wrote (what it read also holds its own libraries); up: what it read.
  const own = dir === 'up' ? read : wrote
  return {
    pid,
    tool,
    name: (name || tool).slice(0, 60),
    dir,
    // Some containers' ps counts from a boot long gone: such an age is unknown.
    elapsed: Number.isFinite(elapsed) && elapsed < 1e8 ? elapsed : 0,
    bytes: own.at,
    // Bytes over the wire show on both sides of a copy: the larger is the transfer.
    rate: Math.round(Math.max(read.rate, wrote.rate)),
  }
}

/** Bytes the short way: `820K`, `12M`, `3.4G`. */
export function bytesText(n: number): string {
  if (n < 1e3) return `${Math.round(n)}B`
  if (n < 1e6) return `${Math.round(n / 1e3)}K`
  if (n < 1e9) return `${n < 1e7 ? (n / 1e6).toFixed(1) : Math.round(n / 1e6)}M`
  return `${n < 1e10 ? (n / 1e9).toFixed(1) : Math.round(n / 1e9)}G`
}

const pad = (n: number) => String(n).padStart(2, '0')
export const clock = (sec: number) => {
  const d = new Date(sec * 1000)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
// Data arrives every half hour, so a duration is told in half hours:
// `<30min`, `~1h`, `~1.5h`, ..., then half days from a day on.
export const span = (sec: number) => {
  const s = Math.max(0, sec)
  if (s < 1800) return '<30min'
  if (s < 86400 - 900) return `~${Math.max(1, Math.round(s / 1800) / 2)}h`
  return `~${Math.round(s / 43200) / 2}d`
}
export const pct = (ratio: number) => `${Math.round(ratio * 100)}%`

/**
 * A name without the notes people put in brackets: `GATE s0 (node 3, resumed)`
 * reads `GATE s0`, a title `记忆化实验（memo-v2）` reads `记忆化实验`.
 */
export function shortName(text: string): string {
  const bare = text
    .replace(/\s*[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return bare || text.trim()
}
export const clamp = (ratio: number) => Math.min(1, Math.max(0, ratio))

// A terminal draws a thin line: `━━━━━╸────`.
export const lineBar = (ratio: number, width: number): [string, string] => {
  const cells = clamp(ratio) * width
  const full = Math.floor(cells)
  const tip = full < width && cells - full >= 0.5 ? '╸' : ''
  return ['━'.repeat(full) + tip, '─'.repeat(width - full - tip.length)]
}

export const runKey = (run: Run) => `${run.where}|${run.project}|${run.id}`

// Stale and lost are judged at the fetch, not at the clock: between fetches
// nothing new can arrive, so only the jobs' own silence counts.
export const isStale = (run: Run, at: number, opts: Options) =>
  run.status === 'running' && run.updated !== undefined && at - run.updated > opts.staleMin * 60
// A queued run waits days at most; one older is a plan nobody carried out.
export const isLost = (run: Run, at: number, opts: Options) =>
  run.updated !== undefined &&
  ((run.status === 'running' && run.alive !== true && at - run.updated > opts.lostHours * 3600) ||
    (run.status === 'queued' && !run.slurm && at - run.updated > Math.max(opts.lostHours * 3600, 2 * 86400)))

export function runRatio(run: Run): number | undefined {
  if (run.status === 'done') return 1
  if (run.status === 'failed' || run.status === 'killed') return undefined
  return run.total ? Math.min(1, (run.step ?? 0) / run.total) : 0
}

/** Points a run was seen at: when its file said it was written, and its step. */
export type History = Record<string, [number, number][]>

/**
 * Adds this fetch's points and settles each running run's rate. The trend over
 * the last hours wins: it is what the run actually covered, evaluation and
 * checkpoint pauses included. Without one yet, the job's own loop rate (which
 * leaves those pauses out); then the average since a start old enough to
 * trust. A run registered mid-training has neither, and gets no estimate.
 */
export function estimate(runs: Run[], had: History, at: number): { runs: Run[]; history: History } {
  const history: History = {}
  const out = runs.map(run => {
    if (run.status !== 'running' || run.step === undefined || run.updated === undefined) return run
    const key = runKey(run)
    const points = [...(had[key] ?? [])]
    const last = points[points.length - 1]
    if (!last || run.updated > last[0]) {
      // A step that went back is a restart: the old points no longer describe it.
      if (last && run.step < last[1]) points.length = 0
      points.push([run.updated, run.step])
    }
    const recent = points.filter(([t]) => t >= at - 6 * 3600).slice(-24)
    history[key] = recent
    const first = recent[0]
    const end = recent[recent.length - 1]
    if (first && end && end[0] - first[0] >= 20 * 60 && end[1] > first[1]) {
      return { ...run, estRate: (end[1] - first[1]) / (end[0] - first[0]), estFrom: 'trend' as const }
    }
    if (run.rate && run.rate > 0) return { ...run, estRate: run.rate, estFrom: 'job' as const }
    if (run.started !== undefined && run.updated - run.started >= 1800 && run.step > 0) {
      return { ...run, estRate: run.step / (run.updated - run.started), estFrom: 'average' as const }
    }
    return run
  })
  return { runs: out, history }
}

/** Seconds left, counted down from the run's last report; undefined when there is no rate. */
export function eta(run: Run, now: number): number | undefined {
  if (run.status !== 'running' || run.step === undefined || !run.total || !run.updated || !run.estRate) return undefined
  return Math.max(0, (run.total - run.step) / run.estRate - (now - run.updated))
}

export function leftText(run: Run, now: number): string {
  const left = eta(run, now)
  if (left === undefined) return run.total && run.step !== undefined ? '估算中' : ''
  return left === 0 ? '即将完成' : `剩 ${span(left)}`
}

export type StageView = Stage & { status: StageStatus; runs: Run[]; ratio: number }
export type ProjectView = {
  project: string
  title: string
  plan?: Plan
  stages: StageView[]
  current?: StageView
  ratio: number
  runs: Run[]
  live: Run[]
  lost: Run[]
  queued: Run[]
  ended: Run[]
  lastActive: number
  isIdle: boolean
  digest?: Digest
}

function inferStage(runs: Run[]): StageStatus {
  if (runs.length === 0) return 'todo'
  if (runs.some(run => run.status === 'running' || run.status === 'queued')) return 'active'
  if (runs.every(run => run.status === 'done')) return 'done'
  if (runs.some(run => run.status === 'done')) return 'active'
  return 'failed'
}

export function projects(snap: Snapshot, opts: Options): ProjectView[] {
  const at = snap.fetchedAt || Math.floor(Date.now() / 1000)
  const names = new Set([...snap.plans.map(plan => plan.project), ...snap.runs.map(run => run.project)])
  const views: ProjectView[] = []
  for (const project of names) {
    const runs = snap.runs.filter(run => run.project === project)
    const plan = snap.plans.find(one => one.project === project)
    // Without a plan the stages are the ones the runs name, by first start.
    const declared: Stage[] = plan?.stages.length
      ? [...plan.stages]
      : [...new Set([...runs].sort((a, b) => (a.started ?? 0) - (b.started ?? 0)).map(run => run.stage))]
          .filter(Boolean)
          .map(id => ({ id, title: id }))
    // A cluster job found only through the scheduler names no stage.
    for (const run of runs) if (run.stage && !declared.some(stage => stage.id === run.stage)) declared.push({ id: run.stage, title: run.stage })
    const stages: StageView[] = declared.map(stage => {
      const mine = runs.filter(run => run.stage === stage.id && !isLost(run, at, opts))
      const status = stage.status ?? inferStage(mine)
      const ratios = mine.map(runRatio).filter((r): r is number => r !== undefined)
      const ratio = status === 'done' ? 1 : status === 'todo' || ratios.length === 0 ? 0 : ratios.reduce((a, b) => a + b, 0) / ratios.length
      return { ...stage, status, runs: mine, ratio }
    })
    const counted = stages.filter(stage => stage.status !== 'skipped')
    const lost = runs.filter(run => isLost(run, at, opts))
    const live = runs.filter(run => run.status === 'running' && !isLost(run, at, opts))
    const queued = runs.filter(run => run.status === 'queued' && !isLost(run, at, opts))
    const ended = runs.filter(run => run.status === 'done' || run.status === 'failed' || run.status === 'killed')
    // The plan's current stage, unless it is finished and a later one has
    // started: plans are written by hand and lag behind the runs.
    const named = stages.findIndex(stage => stage.id === plan?.current)
    const later = named >= 0 ? stages.slice(named + 1).find(stage => stage.status === 'active') : undefined
    const current =
      (named >= 0 && (stages[named]!.status === 'done' || stages[named]!.status === 'skipped') && later) ||
      stages[named] ||
      [...stages].reverse().find(stage => stage.runs.some(run => run.status === 'running')) ||
      stages.find(stage => stage.status !== 'done' && stage.status !== 'skipped')
    const lastActive = Math.max(0, plan?.updated ?? 0, ...runs.map(run => run.updated ?? run.started ?? 0))
    views.push({
      project,
      title: snap.digests[project]?.title ?? shortName(plan?.title ?? project),
      plan,
      stages,
      current,
      ratio: plan?.status === 'done' ? 1 : counted.length ? counted.reduce((a, s) => a + s.ratio, 0) / counted.length : 0,
      runs,
      live,
      lost,
      queued,
      ended,
      lastActive,
      // Nothing running, and either closed by cc or quiet for three days; a
      // cluster's unsorted jobs fold away as soon as none runs or waits.
      isIdle:
        live.length === 0 &&
        (plan?.status === 'done' ||
          plan?.status === 'failed' ||
          plan?.status === 'paused' ||
          at - lastActive > 3 * 86400 ||
          (project.startsWith('cluster:') && queued.length === 0)),
      digest: snap.digests[project],
    })
  }
  return views.sort((a, b) => b.live.length - a.live.length || b.lastActive - a.lastActive)
}

export type Step = { title: string; status: StageStatus; ratio: number; isCurrent: boolean; group?: number }

/**
 * At most `room` nodes: the finished stages before the current one fold into
 * one node, and the stages past what fits fold into a last one.
 */
export function windowSteps(view: ProjectView, room: number): Step[] {
  const short = view.digest?.short ?? {}
  const steps: Step[] = view.stages.map(stage => ({
    title: short[stage.id] || stage.title,
    status: stage.status,
    ratio: stage.ratio,
    isCurrent: stage.id === view.current?.id,
  }))
  if (steps.length <= room) return steps
  const at = Math.max(0, steps.findIndex(step => step.isCurrent))
  const head = steps.slice(0, at)
  const out: Step[] = []
  if (head.length > 1) {
    const ended = head.filter(step => step.status === 'done' || step.status === 'skipped').length
    out.push({ title: `已完成 ${ended}`, status: 'done', ratio: 1, isCurrent: false, group: head.length })
  } else out.push(...head)
  const left = Math.max(1, room - out.length - 1)
  const tail = steps.slice(at)
  out.push(...tail.slice(0, left))
  const rest = tail.length - left
  if (rest > 0) out.push({ title: `还有 ${rest}`, status: 'todo', ratio: 0, isCurrent: false, group: rest })
  return out
}

/** The prompt that asks the model for a project's two lines and short stage names. */
export function digestPrompt(view: ProjectView, notes: Notes): string {
  const stages = view.stages
    .map(stage => `- ${stage.id}｜${stage.title}｜${stage.status}${stage.goal ? `｜${stage.goal}` : ''}`)
    .join('\n')
  const running = view.live.map(run => `${run.name}(${run.stage})`).join('、') || '无'
  return [
    `项目：${view.title}`,
    `当前阶段：${view.current?.id ?? '未定'}`,
    `阶段（id｜标题｜状态｜目标）：\n${stages}`,
    `正在运行：${running}`,
    `最近的实验记录（新的在前或在后，按文件原样）：\n${notes.text}`,
    '',
    '为监控面板写极简状态，只输出一个 JSON 对象，不要别的文字：',
    '{"title": "项目短名，≤8 个汉字或 14 个字符", "now": "正在做什么，具体到实验或判定名，≤16 个汉字", "next": "下一步，≤16 个汉字，没有就省略", "short": {"<阶段 id>": "≤6 个汉字或 8 个字符的短名"}}',
    '用实验记录里最新的事实，不要编造；英文术语保留原样。',
  ].join('\n')
}

export function readDigest(text: string, sig: string): Digest | undefined {
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return undefined
  try {
    const raw = JSON.parse(match[0]) as Record<string, unknown>
    const short: Record<string, string> = {}
    if (typeof raw.short === 'object' && raw.short !== null) {
      for (const [id, name] of Object.entries(raw.short as Record<string, unknown>)) {
        if (typeof name === 'string' && name.trim()) short[id] = name.trim().slice(0, 12)
      }
    }
    const line = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : undefined)
    return { sig, title: line(raw.title)?.slice(0, 16), now: line(raw.now), next: line(raw.next), short }
  } catch {
    return undefined
  }
}

export function summary(snap: Snapshot, opts: Options, now: number): string {
  if (snap.fetchedAt === 0) return '还没有取到实验状态。'
  const views = projects(snap, opts)
  const live = views.reduce((n, view) => n + view.live.length, 0)
  const machine = new Map(snap.hosts.flatMap(host => [host.host, ...(host.aliases ?? [])].map(alias => [alias, host.hostname ?? host.host] as const)))
  // A machine by the name the person gave it, as the pane shows it.
  const shortest = (host: HostState) =>
    [host.host, ...(host.aliases ?? [])].find(
      name => name !== 'local' && !name.includes('@') && name.length <= 10 && !/^\d+(\.\d+){3}$/.test(name),
    ) ??
    [host.host, ...(host.aliases ?? []), host.hostname]
      .filter((name): name is string => Boolean(name) && name !== 'local')
      .map(name => name.replace(/^[^@]*@/, ''))
      .sort((a, b) => a.length - b.length)[0] ??
    host.host
  const hostOf = (run: Run) => {
    const found = run.slurm ? undefined : machineOf(run, snap.hosts)
    const place = run.slurm?.node ?? (found ? shortest(found) : run.host === run.where ? machine.get(run.where) ?? run.host : run.host)
    return place + (run.gpus?.length ? `:${gpuText(run.gpus)}` : '')
  }
  const lines = [`${clock(snap.fetchedAt)} 同步 · ${views.length} 个项目 · ${live} 个运行中`]
  for (const view of views.filter(one => !one.isIdle)) {
    const done = view.stages.filter(stage => stage.status === 'done').length
    lines.push(
      `- ${view.title}` +
        (view.stages.length ? `：${pct(view.ratio)}，阶段 ${done}/${view.stages.length}` : '') +
        (view.digest?.now ? `，正在 ${view.digest.now}` : view.current ? `，当前「${view.current.title}」` : ''),
    )
    for (const run of view.live) {
      const left = leftText(run, now)
      lines.push(
        `  - ● ${shortName(run.name)} @${hostOf(run)}` +
          (run.total && run.step !== undefined ? ` ${pct(runRatio(run) ?? 0)}` : '') +
          (left ? ` ${left}` : '') +
          (isStale(run, snap.fetchedAt, opts) ? '（停滞）' : ''),
      )
    }
    for (const run of view.ended.filter(one => one.status === 'failed')) lines.push(`  - ✖ ${shortName(run.name)}${run.note ? `：${shortName(run.note)}` : ''}`)
    if (view.lost.length) lines.push(`  - 失联 ${view.lost.length} 个（超过 ${opts.lostHours} 小时没有更新）`)
  }
  const downloads = snap.hosts.flatMap(host => (host.transfers ?? []).map(one => `  - ↓ ${one.name} @${shortest(host)} ${bytesText(one.rate)}/s`))
  if (downloads.length) lines.push('- 下载', ...downloads)
  const idle = views.filter(one => one.isIdle).length
  if (idle) lines.push(`- 另有 ${idle} 个闲置项目`)
  for (const host of snap.hosts.filter(one => !one.isOk && !one.rental?.isGone)) lines.push(`- 无法连接 ${host.host}：${host.error}`)
  return lines.join('\n')
}

/** The counts across all projects, for the strip on top of the task tab. */
export type Totals = { running: number; queued: number; doneToday: number; failed: number; lost: number }

export function totals(views: ProjectView[], at: number): Totals {
  const midnight = (() => {
    const d = new Date(at * 1000)
    d.setHours(0, 0, 0, 0)
    return Math.floor(d.getTime() / 1000)
  })()
  const out: Totals = { running: 0, queued: 0, doneToday: 0, failed: 0, lost: 0 }
  for (const view of views) {
    out.running += view.live.length
    out.queued += view.queued.length
    out.lost += view.lost.length
    for (const run of view.ended) {
      if (run.status === 'done' && (run.finished ?? run.updated ?? 0) >= midnight) out.doneToday += 1
      if (run.status === 'failed') out.failed += 1
    }
  }
  return out
}

/** The machine a run is on: the one it names (`--host`), else the one its file was read on. */
export function machineOf(run: Run, hosts: HostState[]): HostState | undefined {
  const names = (host: HostState) => [host.host, host.hostname, ...(host.aliases ?? [])]
  return hosts.find(host => names(host).includes(run.host)) ?? hosts.find(host => names(host).includes(run.where))
}

/**
 * The GPUs each running run is on, numbered as on its machine: the ones its
 * file names (numbers, or UUIDs matched against the machine's), else the ones
 * whose processes include its pid. A cluster job's come from Slurm already.
 */
export function placeGpus(runs: Run[], hosts: HostState[]): Run[] {
  const placed = runs.map(run => {
    if (run.gpus?.length || run.status !== 'running') return run
    const machine = machineOf(run, hosts)
    const gpus = machine?.gpus ?? []
    const found: number[] = []
    for (const part of (run.gpu ?? '').split(',').map(one => one.trim()).filter(Boolean)) {
      if (part.startsWith('GPU-')) {
        const gpu = gpus.find(one => one.uuid === part)
        if (gpu) found.push(gpu.index)
      } else found.push(...gpuList(part))
    }
    if (found.length === 0 && run.pid) found.push(...gpus.filter(gpu => gpu.pids?.includes(run.pid!)).map(gpu => gpu.index))
    return found.length ? { ...run, gpus: [...new Set(found)].sort((a, b) => a - b) } : run
  })
  return byCommand(placed, hosts)
}

/** The words of a run's id a command line should hold: the ones with digits, or all when too few. */
export function runWords(run: Run): string[] {
  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(word => word.length >= 2)
  const ofId = words(run.id).filter(word => word !== run.project.toLowerCase())
  const pick = (list: string[]) => {
    const numbered = list.filter(word => /\d/.test(word))
    return numbered.length >= 2 ? numbered : list.length >= 2 ? list : []
  }
  return pick(ofId).length ? pick(ofId) : pick(words(shortName(run.name)))
}

/** A command line's words, with each `--key value` also joined up: `lr3`, `seed1`, `s1`. */
export function commandWords(cmd: string): Set<string> {
  const out = new Set<string>()
  const args = cmd.toLowerCase().split(/\s+/).filter(Boolean)
  args.forEach((arg, i) => {
    for (const word of arg.split(/[^a-z0-9]+/)) if (word) out.add(word)
    const next = args[i + 1]
    if (/^--?[a-z]/.test(arg) && next && !next.startsWith('-')) {
      const key = arg.replace(/^-+/, '').replace(/[^a-z0-9]/g, '')
      const value = next.replace(/[^a-z0-9]/g, '')
      if (key && value) {
        out.add(key + value)
        out.add(key[0] + value)
      }
    }
  })
  return out
}

/**
 * A running run that says nothing of its GPUs, found by its id in the command
 * lines of the GPU processes: every telling word of the id must be there, a
 * process goes to the run that names it most closely, and a run whose
 * processes are on more than one machine stays unplaced. A match also says
 * which machine the run is on.
 */
function byCommand(runs: Run[], hosts: HostState[]): Run[] {
  const procs = hosts.flatMap(host =>
    (host.gpus ?? []).flatMap(gpu =>
      (gpu.cmds ?? []).map((cmd, i) => ({ host, gpu: gpu.index, pid: gpu.pids?.[i], words: commandWords(cmd) })),
    ),
  )
  const want = runs.map(run => (run.status === 'running' && !run.gpus?.length && !run.slurm ? runWords(run) : []))
  // Each process to the runs whose every word it holds, then to the closest of them.
  const owner = procs.map(proc => {
    const fits = want.map((words, i) => (words.length && words.every(word => proc.words.has(word)) ? i : -1)).filter(i => i >= 0)
    const most = Math.max(0, ...fits.map(i => want[i]!.length))
    const best = fits.filter(i => want[i]!.length === most)
    return best.length === 1 ? best[0]! : -1
  })
  return runs.map((run, i) => {
    const mine = procs.filter((_, p) => owner[p] === i)
    const machines = new Set(mine.map(proc => proc.host.host))
    if (mine.length === 0 || machines.size !== 1) return run
    const host = mine[0]!.host
    return { ...run, host: host.host, gpus: [...new Set(mine.map(proc => proc.gpu))].sort((a, b) => a - b) }
  })
}

/** GPU numbers the short way: `2`, `0,3`, `0-3`. */
export function gpuText(gpus: number[]): string {
  const out: string[] = []
  for (let i = 0; i < gpus.length; i++) {
    let j = i
    while (j + 1 < gpus.length && gpus[j + 1] === gpus[j]! + 1) j++
    out.push(j > i + 1 ? `${gpus[i]}-${gpus[j]}` : j === i + 1 ? `${gpus[i]},${gpus[j]}` : `${gpus[i]}`)
    i = j
  }
  return out.join(',')
}
