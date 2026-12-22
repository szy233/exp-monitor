export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'killed'

export type Run = {
  id: string
  project: string
  stage: string
  name: string
  host: string
  status: RunStatus
  step?: number
  /** Steps per second, recent, as the job reports it. */
  rate?: number
  /** Recent values of one metric, oldest first, and its name. */
  spark?: number[]
  sparkName?: string
  total?: number
  started?: number
  updated?: number
  finished?: number
  metrics?: Record<string, number | string>
  note?: string
  /** The worker alias whose status folder holds the file, and the file's path there. */
  where: string
  file?: string
  /** Steps per second the pane estimates, and from what. */
  estRate?: number
  estFrom?: 'trend' | 'job' | 'average'
  /** The Slurm job behind the run, on a cluster. */
  slurm?: SlurmJob
  /** The training process, and the GPUs as the job named them (`2`, `0,1`, or UUIDs). */
  pid?: number
  gpu?: string
  /** The GPUs the run is on, numbered as on its machine, once the pane has found them. */
  gpus?: number[]
  /** A download: its step and total are bytes, measured on the folder at `path`. */
  kind?: 'download'
  path?: string
  /** A download: bytes the folder held before it began, left out of its step. */
  base?: number
  /** Whether the run's process was found alive on its machine at the last fetch; unknown without a pid. */
  alive?: boolean
}

/** One of the person's jobs on a Slurm cluster, as squeue or sacct tells it. */
export type SlurmJob = {
  id: string
  name: string
  /** Slurm's own state: RUNNING, PENDING, COMPLETED, FAILED, TIMEOUT, ... */
  state: string
  /** Seconds run so far, and the time limit (undefined when unlimited). */
  elapsed: number
  limit?: number
  node?: string
  /** Why a pending job waits (Priority, Resources, ...). */
  reason?: string
  partition?: string
  gpus: number
  /** When it started, or for a pending job when Slurm expects it to. */
  start?: number
  end?: number
  workdir?: string
  exit?: string
  /** Each of a running job's GPUs as the job itself sees it: load in %, memory in MiB. */
  usage?: { util: number; memUsed: number; memTotal: number }[]
  /** The node's GPU numbers Slurm gave the job (`IDX:` in `scontrol show job -d`). */
  gpuIdx?: number[]
}

export type SlurmNode = {
  name: string
  partition: string
  state: string
  gpus: number
  gpusUsed: number
  cpus: number
  cpusUsed: number
  memTotal: number
  memAlloc: number
}

export type SlurmPartition = { name: string; isUp: boolean; limit?: number; allocated: number; idle: number; other: number; total: number }

export type ClusterState = {
  name?: string
  running: number
  pending: number
  fairShare?: number
  nodes: SlurmNode[]
  partitions: SlurmPartition[]
  mine: SlurmJob[]
  recent: SlurmJob[]
}

export type StageStatus = 'todo' | 'active' | 'done' | 'failed' | 'skipped'

export type Stage = { id: string; title: string; goal?: string; status?: StageStatus }

export type Plan = {
  project: string
  title: string
  stages: Stage[]
  current?: string
  /** A project's own state when cc marks it: finished, failed or paused. */
  status?: 'active' | 'done' | 'failed' | 'paused'
  updated: number
  where: string
  file?: string
}

export type Gpu = {
  index: number
  uuid?: string
  /** The processes on it, as nvidia-smi lists them: command line, memory in MiB and user of each. */
  pids?: number[]
  cmds?: string[]
  mems?: number[]
  owners?: string[]
  name: string
  util: number
  memUsed: number
  memTotal: number
  users: string[]
}

export type HostState = {
  host: string
  isOk: boolean
  count: number
  error?: string
  hostname?: string
  cpus?: number
  load?: number
  memTotal?: number
  memAvail?: number
  gpus?: Gpu[]
  /** CPU in use, %, measured over half a second. */
  cpuPct?: number
  /** Other worker aliases that reach the same machine. */
  aliases?: string[]
  /** Set for a Slurm cluster's login node: the scheduler's view instead of one machine's. */
  cluster?: ClusterState
  /** The account the hub reaches it as: its processes are the person's own. */
  me?: string
  /** Network in and out, bytes a second over a few seconds, and the link's speed in Mb/s when known. */
  net?: { rx: number; tx: number; speed?: number }
  /** The person's downloads and copies running on it. */
  transfers?: Transfer[]
  /** Set for a rented machine, whose address changes from one start to the next. */
  rental?: Rental
}

/** A download or copy found among the person's processes: wget, hf download, rsync, ... */
export type Transfer = {
  pid: number
  tool: string
  /** What it fetches, in a few words: a repository, a file name. */
  name: string
  /** Down to this machine, or up from it. */
  dir?: 'down' | 'up'
  /** Seconds it has run, bytes it has moved so far, and bytes a second just now. */
  elapsed: number
  bytes: number
  rate: number
}

/** A rented machine as the person's discovery script names it. */
export type Rental = {
  provider: string
  /** Its GPU as the provider calls it, when it says. */
  label?: string
  /** When it started, and when the pane last reached it. */
  since?: number
  seen: number
  /** How the hub reached it this time. */
  target?: string
  port?: number
  /** Not running any more: kept a day so its runs do not just vanish. */
  isGone?: boolean
}

/** What the model made of a project's recent records. */
export type Digest = {
  sig: string
  title?: string
  now?: string
  next?: string
  short?: Record<string, string>
}

export type Snapshot = {
  runs: Run[]
  plans: Plan[]
  hosts: HostState[]
  digests: Record<string, Digest>
  fetchedAt: number
  isFetching: boolean
  error?: string
  /** What the rental discovery script said went wrong, if anything. */
  rentalNote?: string
}

export type View = {
  tab: 'exp' | 'srv'
  /** The one project drawn open; '' for none, undefined for the default. */
  open?: string
  detail: string[]
  manage?: string
  confirm?: string
  more: string[]
  showIdle: boolean
}

/** `<project>/.claude/exp-monitor.json`, written by cc when it initializes the project. */
export type ProjectConfig = {
  project?: string
  /** More directions the same folder works on: ids, or ids with a title. */
  projects?: (string | { project: string; title?: string })[]
  title?: string
  hub?: string
  workers?: string[]
  clusters?: string[]
  statusDir?: string
  skip?: boolean
}

/** missing: no config yet; started: cc is initializing; ready / skipped: per the config. */
export type SetupState = 'missing' | 'started' | 'ready' | 'skipped'

export type Setup = { cwd: string; state: SetupState; config: ProjectConfig }

declare module 'claude-code' {
  interface PluginState {
    'exp-monitor': {
      snapshot: Shaped<Snapshot>
      view: Shaped<View>
      setup: Shaped<Setup>
    }
  }
}
