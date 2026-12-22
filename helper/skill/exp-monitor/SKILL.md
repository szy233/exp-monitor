---
name: exp-monitor
description: Design a research project's experiment stages from its storyline and report run progress so the exp-monitor pane can show it. Use when starting or re-planning a project ("设计实验阶段", "规划阶段", "更新阶段"), when dispatching experiments to remote servers, when a stage finishes and the project moves on, or when asked why the progress pane shows nothing.
---

# exp-monitor: stages and progress for the monitor pane

A pane on the person's client reads `~/.exp_status/*.json` on every server over ssh every
minute. Two kinds of files live there, written atomically by `~/.exp_status/exp_status.py`
(copy it to each server if it is missing; standard library only):

- `<project>.plan.json`: the project's stages, written by you. One per project, on the hub.
- `<project>--<run>.json`: one run's progress, written by the job itself while it trains.

## 0. Initializing a project (the pane asks for it the first time it opens there)

A message headed `[exp-monitor 初始化]` comes from the pane: run steps 1–2 below for the
project, check the servers it uses, and finish by writing `<project root>/.claude/exp-monitor.json`:

```json
{"project": "tta", "title": "TTA 崩塌机理", "workers": ["local", "gpu-a", "me@gpu-b"]}
```

`project` is the id every plan and run uses; `workers` are ssh aliases as seen from the hub
(`local` is the hub itself), only ones that answer `ssh -o BatchMode=yes <host> true`. For each
worker report in one table: reachable, python3, `~/.exp_status/exp_status.py` present (copy it
from the hub's `~/.exp_status/` when missing), and `nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader`.
The pane reloads the file by itself; `/exp-init` asks for initialization again. A folder that is
no experiment project gets `{"skip": true}`, which hides the pane's band there.

**Several directions in one folder.** When the person opens a new direction in a folder that
already has a project (a second line of work in the same repository), do not replace `project`:
add the new id to `projects`, give it its own plan (step 1, `--project <new id>`) and report its
runs under that id. The pane leads with every project the folder lists and opens the one with
work running; the band speaks for that one and counts the others.

```json
{"project": "drift", "title": "漂移模型", "projects": [{"project": "drift-guide", "title": "引导"}], "workers": ["local"]}
```

## 1. Design the stages (once per project, and again when the plan changes)

Read the project before writing anything: its README / CLAUDE.md, the storyline or paper
outline, the prereg or plan notes, the experiment configs and scripts already there. Then cut
the work into **4–7 stages in the order they will run**, each one a decision point the
storyline depends on, not a generic phase name. Good stages name what they establish:

| id | title | goal |
| --- | --- | --- |
| `probe` | 入口探针 | 现象在 2 个模型、1 个数据集上可复现 |
| `gate` | Gate 验证 | 主结论在 CIFAR-10-C 上成立，效应 > 2σ |
| `full` | 全量实验 | 5 数据集 × 3 seeds 主表 |
| `ablate` | 消融 | 去掉每个组件的贡献 |
| `analysis` | 机理分析 | 支撑 §5 的可视化与统计 |

`id` is short ASCII (runs refer to it); `title` is what the pane shows; `goal` is one line the
pane shows under the current stage. Write it:

```bash
cat > /tmp/plan.json <<'EOF'
{"title": "TTA 崩塌机理", "current": "probe",
 "stages": [{"id": "probe", "title": "入口探针", "goal": "..."}, {"id": "gate", "title": "Gate 验证", "goal": "..."}]}
EOF
python3 ~/.exp_status/exp_status.py --project tta --plan /tmp/plan.json
```

Tell the person the stages in one short table and ask before overwriting a plan they already
have. When a stage is finished or abandoned, move on with
`python3 ~/.exp_status/exp_status.py --project tta --current gate`; a stage may also carry
`"status": "done" | "skipped"` in the plan to override what the runs imply.

## 2. Report every run you dispatch

Every job you start on any server must report, with the project and one of the plan's stage ids:

- **Python training script** (preferred): wrap the loop.

  ```python
  import sys, os; sys.path.insert(0, os.path.expanduser("~/.exp_status"))
  from exp_status import ExpStatus
  with ExpStatus("gate-lr3e-4-s0", project="tta", stage="gate", name="lr3e-4 s0", total=num_steps) as st:
      for step in ...:
          st.update(step + 1, loss=loss, acc=acc)   # throttled, safe every step
  ```

  Leaving the block marks it done; an exception marks it failed with the error.
- **Anything else**: wrap the command. The run is registered with the command's own pid, kept
  fresh while it runs, and ends done or failed by its exit code (killed on a signal):

  ```bash
  nohup python3 ~/.exp_status/exp_status.py --project tta --id eval-c10 --stage gate --total 1 -- bash eval.sh --seed 0 > eval.log 2>&1 &
  ```

  The command may still report its step with `--id eval-c10 --step N`; the wrapper keeps it.
  Registering by hand (`--status running`) is only for a job you cannot wrap: then give its
  `--pid` (`$!` after starting it in the background). A running run without a pid can never be
  told apart from a dead one, and the pane can only call it lost hours later.

The pane shows which GPUs a run is on (`gpu-b:2`). Inside the training process `ExpStatus`
records its pid and `CUDA_VISIBLE_DEVICES` by itself. When you register a run from outside it
(a sidecar, a launch script, the command line), say where it runs: `--host <alias as the hub
reaches it>` when that is not the machine you run the command on, and `--gpu <ids>` with the
numbers `nvidia-smi` gives the GPUs on that machine (`--gpu 2`, `--gpu 0,1`):

```bash
python3 ~/.exp_status/exp_status.py --project tta --id lr3-s1 --stage gate --status running --total 300000 --step 120000 --host gpu-b --gpu 2
```

Use a distinct `--id` per run (stage, config, seed). Queued jobs may be reported up front with
`--status queued`; one still queued two days later counts as lost, so start it or `--clear` it.
The pane checks the pid of every running run on its machine at each refresh: a run whose process
is gone without reporting its end shows as ended (中止, "进程已结束，未上报结果"), or done if it
had reached its total. Do not delete status files of finished runs; `--clear <id>` removes one the
person asks to drop.

A job registered after it started (a sidecar, a run picked up mid-training) has no true start:
report `step` and `updated` every time you look and the pane estimates the time left from how far
the step moved between its half-hourly reads. Report `step`/`total` in the job's own units only
when a step count exists; a batch of N jobs reports `total: N` and `step` as how many finished.

## 3. Closing a project, and what the pane says it is doing

- When a project is finished, failed or paused, close it:
  `python3 ~/.exp_status/exp_status.py --project tta --project-status done` (or `failed`, `paused`;
  `active` reopens it; the rest of the plan is kept). The pane folds it under its idle group. The person archives it
  from the pane's 管理 menu, which moves its files to `~/.exp_status/archive/<date>/`; restore one
  by moving it back.
- The pane's "正在 / 下一步" lines and the short stage names are written by a model from the
  project's latest git commits (or, outside git, the tail of its newest `research/*.md` / `*.md`
  note such as LEDGER.md). Commit messages and ledger entries that name the experiment and its
  verdict (`GATE-1: receipt; P1 met on 3 seeds`, `rule on FULL-1 (pass)`) are what make those lines right.

## 4. Jobs on a Slurm cluster

A cluster's login node listed in the pane's `clusters` option is read through the scheduler:
`squeue`/`sacct` for the person's jobs, `sinfo` for nodes and GPUs. Every job shows up even
without reporting: placed in the project whose name (or folder name) appears in the job's
working directory, measured by elapsed time against its time limit. To give it real progress
and a time-left estimate, make the job report as in section 2, with the reporter copied to
`~/.exp_status/` in the cluster's home (shared by all its nodes):

```bash
#!/bin/bash
#SBATCH -J gate-s0 -p <partition> --gres=gpu:1 -t 2-00:00:00
cd ~/research/<project>          # submit from the project folder so the pane can place it
python3 train.py                 # with ExpStatus(...) inside: it records $SLURM_JOB_ID itself
```

Submit from inside the project's folder (or name jobs after its id) so the pane can tell which
project a job belongs to; jobs it cannot place are grouped as the cluster's 未归类作业.

A job you cannot change (already running, or a script that does not report) can still show
progress: report it from outside, from the hub or a sidecar, with its Slurm id so the pane
shows it once and not as two runs, and refresh the step every time you look at its log:

```bash
R="python3 ~/.exp_status/exp_status.py --project tta --id gate-s0 --slurm-job 123456"
$R --stage step --status running --total 50000 --step 36000   # then again with the new step each check
```

A run registered without a step shows 进度未上报 in the pane and gets no time-left estimate. A
batch of N items reports `--total N` and `--step` as how many are finished, updated as they
finish.

## 5. Downloads

The pane lists the person's downloads and copies on every machine on its own (wget, curl,
aria2c, `hf download`, `snapshot_download`, modelscope, git clone, rsync, scp), with their
speed. To give one a progress bar and a time left, register it once with its total size in
bytes; the pane measures the target folder at each refresh and ends the run when the process
is gone (done if the bytes all arrived, failed if not):

```bash
hf download Qwen/Qwen2.5-7B --local-dir /data/qwen7b > /tmp/dl.log 2>&1 &
python3 ~/.exp_status/exp_status.py --project <id> --id dl-qwen7b --name "Qwen2.5-7B 权重" \
  --download /data/qwen7b --total 15.2e9 --pid $!
```

Work the total out before you start: for a Hugging Face repo, the sum of
`HfApi().model_info(repo, files_metadata=True).siblings[*].size`; for a URL, its
Content-Length. In Python, `ExpStatus(id, project=..., total=bytes, download=path)` around the
download does the same.

## 6. Rented machines (OpenBayes and the like)

A rented container's ssh port, and sometimes its GPUs, change at every start, so it is not a
worker in the project file. The hub runs `~/.exp_status/rentals.sh` at each refresh, which
names the machines running now; the pane reads each like a worker, under its alias (`ob-train`
for the OpenBayes workspace `train`), keeps it a day after it stops, and ends its running runs
then ("容器已停止").

- On a rented machine, status files go under the folder that survives a restart: copy
  `exp_status.py` to `/output/.exp_status/` and run it from there; once that folder exists the
  reporter writes into it by itself (no `EXP_STATUS_DIR` needed), and the pane reads it there.
- OpenBayes needs, once: the openbayes-user skill on the hub, the hub logged in
  (`sh ~/.exp_status/rentals.sh login`, then `... login <code>` with the code the approval page
  shows: the person approves it, never you), and the hub's public key added in OpenBayes's SSH
  settings (it then works in every workspace). A hub that reaches the internet through a proxy
  names it in `~/.exp_status/rentals.env` as `HTTPS_PROXY=http://host:port`.
- A machine rented anywhere else: name it by hand on the hub after each start, and again when
  its address changes:
  `python3 ~/.exp_status/exp_status.py --rental vast1 --ssh "ssh root@1.2.3.4 -p 40022"`
  (`--ssh none` when it is gone).
