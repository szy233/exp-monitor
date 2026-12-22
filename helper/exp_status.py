"""Report an experiment run's progress for the exp-monitor pane.

Each run writes one JSON line to ~/.exp_status/<id>.json (atomically), which
the pane reads over ssh. Python standard library only.

    from exp_status import ExpStatus

    with ExpStatus("gate-lr3e-4", project="tta", stage="gate", name="lr=3e-4 seed0", total=5000) as st:
        for step in range(5000):
            loss = train_step()
            st.update(step + 1, loss=loss)        # throttled, cheap to call every step
    # leaving the block marks the run done, or failed on an exception

A project's stages (written once, by cc, from the project's storyline):

    set_plan("tta", title="TTA 崩塌机理", current="gate", stages=[
        {"id": "probe", "title": "入口探针", "goal": "确认现象在 2 个模型上存在"},
        {"id": "gate", "title": "Gate", "goal": "单数据集验证主结论"},
    ])

Shell / CLI (e.g. for non-Python jobs). Best, wrap the command: the run is
registered with the command's pid, kept fresh while it runs, and marked done or
failed by its exit code, so the pane never shows a dead job as running:

    python exp_status.py --project tta --id smoke-1 --stage smoke -- bash run.sh --seed 1

Or by hand (give --pid when the job runs in the background, so the pane can
tell when it is gone):

    python exp_status.py --project tta --id smoke-1 --stage smoke --status running --step 10 --total 100 --pid $!
    python exp_status.py --id smoke-1 --status done
    python exp_status.py --clear smoke-1
    python exp_status.py --project tta --plan plan.json     # or --current gate to move on

A download, registered once: the pane measures the folder at each refresh and
ends it when the process is gone (done if all the bytes arrived, else failed):

    wget -c -P /data/imagenet https://host/imagenet.tar & \
      python exp_status.py --project tta --id dl-imagenet --download /data/imagenet --total 147e9 --pid $!

A rented machine whose ssh changes with each start, named by hand on the hub
(machines a rentals.sh script finds need no line; `--ssh none` removes one):

    python exp_status.py --rental ob-train --ssh "ssh root@ssh.openbayes.com -p40022" [--proxy 127.0.0.1:3128]

Every run carries `project` (default: $EXP_PROJECT, else "default") and `stage`,
which should be one of that project's plan stage ids.
"""

import argparse
import json
import os
import sys
import tempfile
import time

# A rented container (OpenBayes and the like) loses ~ at each restart but keeps
# /output: once /output/.exp_status exists, runs there report into it.
DEFAULT_DIR = os.environ.get("EXP_STATUS_DIR") or (
    "/output/.exp_status" if os.path.isdir("/output/.exp_status") else "~/.exp_status")
DEFAULT_PROJECT = os.environ.get("EXP_PROJECT", "default")


class ExpStatus:
    def __init__(self, id, stage="other", name=None, total=None, project=DEFAULT_PROJECT,
                 dir=DEFAULT_DIR, every=10.0, note=None, spark=None, slurm_job=None, gpu=None,
                 download=None):
        self.dir = os.path.expanduser(dir)
        os.makedirs(self.dir, exist_ok=True)
        self.path = os.path.join(self.dir, f"{_safe(project)}--{_safe(id)}.json")
        self.every = every
        self._last = 0.0
        self._mark = None  # (time, step) of the last rate sample
        self._spark = spark  # the metric whose recent values the pane draws
        old = _load(self.path)
        now = time.time()
        self.data = {
            "id": id,
            "project": project,
            "stage": stage,
            "name": name or id,
            "status": "running",
            "started": old.get("started", int(now)) if old.get("status") == "running" else int(now),
            "updated": int(now),
            "total": total,
            "step": 0,
            "metrics": {},
            "note": note,
            **_slurm(slurm_job),
            **_where(gpu, own=True),
            # A download: total in bytes, the pane measures the folder itself.
            **({"kind": "download", "path": os.path.abspath(os.path.expanduser(download)),
                "base": old.get("base", _size(download)) if old.get("status") == "running" else _size(download)}
               if download else {}),
        }
        self._write()

    def update(self, step=None, note=None, force=False, **metrics):
        if step is not None:
            self.data["step"] = step
        if note is not None:
            self.data["note"] = note
        if metrics:
            self.data["metrics"].update({k: _num(v) for k, v in metrics.items()})
        if force or time.time() - self._last >= self.every:
            self._sample()
            self._write()

    # Steps per second over the last minute or so, smoothed, so the pane's ETA
    # leaves out warm-up and data loading and follows the current speed.
    def _sample(self):
        now, step = time.time(), self.data.get("step") or 0
        if self._mark is None:
            self._mark = (now, step)
            return
        t0, s0 = self._mark
        if now - t0 < 60:
            return
        self._sample_metric()
        if step <= s0:
            return
        rate = (step - s0) / (now - t0)
        old = self.data.get("rate")
        self.data["rate"] = round(rate if old is None else 0.3 * rate + 0.7 * old, 6)
        self._mark = (now, step)

    def _sample_metric(self):
        metrics = self.data.get("metrics") or {}
        name = self._spark or next((k for k, v in metrics.items() if isinstance(v, float)), None)
        if name is None or not isinstance(metrics.get(name), float):
            return
        self._spark = name
        self.data["sparkName"] = name
        self.data["spark"] = (self.data.get("spark") or [])[-39:] + [round(metrics[name], 6)]

    def done(self, note=None, **metrics):
        self._finish("done", note, metrics)

    def fail(self, note=None, **metrics):
        self._finish("failed", note, metrics)

    def _finish(self, status, note, metrics):
        self.data["status"] = status
        self.data["finished"] = int(time.time())
        if status == "done" and self.data.get("total"):
            self.data["step"] = self.data["total"]
        self.update(note=note, force=True, **metrics)

    def __enter__(self):
        return self

    def __exit__(self, kind, value, _tb):
        if self.data["status"] == "running":
            if kind is None:
                self.done()
            elif issubclass(kind, KeyboardInterrupt):
                self._finish("killed", "interrupted", {})
            else:
                self.fail(note=f"{kind.__name__}: {value}"[:200])
        return False

    def _write(self):
        self.data["updated"] = int(time.time())
        self._last = time.time()
        _dump(self.path, {k: v for k, v in self.data.items() if v is not None})


def set_plan(project, stages=None, title=None, current=None, dir=DEFAULT_DIR, status=None):
    """Write a project's stage plan: stages are ids or {id, title, goal, status}.

    What is not given keeps its old value. `status` closes or reopens the whole
    project: "done", "failed", "paused", or "active".
    """
    root = os.path.expanduser(dir)
    os.makedirs(root, exist_ok=True)
    path = os.path.join(root, f"{_safe(project)}.plan.json")
    plan = _load(path)
    plan.update({"kind": "plan", "project": project})
    plan["title"] = title or plan.get("title") or project
    plan["stages"] = stages if stages is not None else plan.get("stages", [])
    if current is not None:
        plan["current"] = current
    if status is not None:
        plan["status"] = status
    plan["updated"] = int(time.time())
    _dump(path, {k: v for k, v in plan.items() if v is not None})


def _dump(path, data):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        f.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    os.replace(tmp, path)


def _slurm(job=None):
    """A Slurm job's id (given, or this process's own) and node, so the pane joins this file to the job.

    Pass the id when reporting a job from outside it, as a sidecar or a check
    from the login node does: the pane then shows the job once, not twice.
    """
    job = job or os.environ.get("SLURM_JOB_ID")
    if not job:
        return {}
    node = os.environ.get("SLURMD_NODENAME")
    return {"slurmJob": job, **({"host": node} if node else {})}


def _where(gpu=None, host=None, own=False):
    """Which GPUs a run is on, so the pane can say `gpu7:2`.

    From inside the training process (`own`): its pid, which the pane finds
    in nvidia-smi, and CUDA_VISIBLE_DEVICES when it names GPUs. From outside
    (a sidecar, the command line): the `gpu` and `host` given. In a Slurm job
    the visible indices are the job's own, not the node's: the pane asks Slurm.
    """
    out = {}
    if own:
        out["pid"] = os.getpid()
        visible = os.environ.get("CUDA_VISIBLE_DEVICES", "")
        if gpu is None and visible and not os.environ.get("SLURM_JOB_ID"):
            gpu = visible
    if gpu is not None and str(gpu).strip():
        out["gpu"] = str(gpu).strip()
    if host:
        out["host"] = host
    return out


def _rental(root, alias, ssh, proxy, p):
    """One line in <dir>/rentals/<alias>.txt, the form a rentals.sh script prints."""
    import re
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,24}", alias):
        p.error("--rental: letters, digits, . _ - only")
    path = os.path.join(root, "rentals", f"{alias}.txt")
    if ssh is None:
        p.error("--rental needs --ssh")
    if ssh.strip() == "none":
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        return
    found = re.search(r"([\w.-]+@[\w.-]+)\s+-p\s*(\d+)", ssh) or re.search(r"ssh://([\w.-]+@[\w.-]+):(\d+)", ssh)
    if not found:
        p.error('--ssh: expected "ssh user@host -p PORT"')
    if proxy and not re.fullmatch(r"[A-Za-z0-9.-]+:\d+", proxy):
        p.error("--proxy: HOST:PORT")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    parts = [alias, found.group(1), found.group(2), f"proxy={proxy}" if proxy else "", "provider=rented", f"since={int(time.time())}"]
    with open(path, "w") as f:
        f.write(" ".join(x for x in parts if x) + "\n")


def _size(path):
    """Bytes under a folder now: what was there before a download is not the download's."""
    root = os.path.abspath(os.path.expanduser(path))
    if os.path.isfile(root):
        return os.path.getsize(root)
    total = 0
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            try:
                total += os.lstat(os.path.join(dirpath, name)).st_size
            except OSError:
                pass
    return total


def _wrap(path, data, cmd, beat=60.0):
    """Run `cmd` as the run: its pid recorded, a heartbeat while it runs, its exit code its end."""
    import signal
    import subprocess
    try:
        child = subprocess.Popen(cmd)
    except OSError as e:
        data.update({"status": "failed", "note": f"无法启动：{e}"[:200], "finished": int(time.time()),
                     "updated": int(time.time())})
        _dump(path, data)
        return 127
    now = int(time.time())
    data.update({"status": "running", "pid": child.pid, "started": now, "updated": now})
    data.pop("finished", None)
    _dump(path, data)
    stop = {"sig": None}

    def forward(sig, _frame):
        stop["sig"] = sig
        child.send_signal(sig)

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, forward)
    while True:
        try:
            code = child.wait(timeout=beat)
            break
        except subprocess.TimeoutExpired:
            # The job may update its own step through the CLI: keep what it wrote.
            latest = _load(path) or data
            latest["updated"] = int(time.time())
            _dump(path, latest)
    end = _load(path) or data
    end["finished"] = end["updated"] = int(time.time())
    if stop["sig"] is not None:
        end.update({"status": "killed", "note": f"signal {stop['sig']}"})
    elif code == 0:
        end["status"] = "done"
        if end.get("total"):
            end["step"] = end["total"]
    else:
        end.update({"status": "failed", "note": end.get("note") if end.get("status") == "failed" else f"exit {code}"})
    _dump(path, end)
    return code


def _safe(id):
    return "".join(c if c.isalnum() or c in "-_." else "_" for c in str(id))


def _num(v):
    try:
        return float(v.item() if hasattr(v, "item") else v)
    except (TypeError, ValueError):
        return str(v)


def _load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--id")
    p.add_argument("--project", default=DEFAULT_PROJECT)
    p.add_argument("--plan", metavar="FILE", help="set the project's plan from a JSON file ({title?, current?, stages})")
    p.add_argument("--current", metavar="STAGE", help="set the project's current stage")
    p.add_argument("--project-status", choices=["active", "done", "failed", "paused"],
                   help="close or reopen the whole project")
    p.add_argument("--stage")
    p.add_argument("--name")
    p.add_argument("--status", choices=["queued", "running", "done", "failed", "killed"])
    p.add_argument("--step", type=float)
    p.add_argument("--total", type=float)
    p.add_argument("--note")
    p.add_argument("--slurm-job", metavar="ID", help="the Slurm job this run is, when reporting it from outside the job")
    p.add_argument("--gpu", metavar="IDS", help="the GPUs the run is on, as nvidia-smi numbers them: 2, or 0,1")
    p.add_argument("--host", metavar="ALIAS", help="the machine the run is on, as the hub reaches it, when it is not this one")
    p.add_argument("--download", metavar="PATH", help="a download into PATH: the pane measures its size; --total in bytes")
    p.add_argument("--pid", type=int, help="the download's process: once it is gone the download is over")
    p.add_argument("--rental", metavar="ALIAS", help="name a rented machine for the pane (on the hub), with --ssh")
    p.add_argument("--ssh", metavar="CMD", help='its ssh command as the provider shows it, "ssh root@host -p40022"; none removes it')
    p.add_argument("--proxy", metavar="HOST:PORT", help="an HTTP proxy the hub reaches it through")
    p.add_argument("--metric", action="append", default=[], help="key=value, repeatable")
    p.add_argument("--clear", metavar="ID", help="delete a run's status file")
    p.add_argument("--dir", default=DEFAULT_DIR)
    argv = sys.argv[1:]
    cmd = argv[argv.index("--") + 1:] if "--" in argv else None
    a = p.parse_args(argv[:argv.index("--")] if cmd is not None else argv)
    if cmd is not None and (not cmd or not a.id):
        p.error("wrap a command as: --id ID [--stage ...] -- CMD ARGS")
    root = os.path.expanduser(a.dir)
    if a.rental:
        _rental(root, a.rental, a.ssh, a.proxy, p)
        return
    if a.clear:
        for name in (f"{_safe(a.project)}--{_safe(a.clear)}.json", f"{_safe(a.clear)}.json"):
            try:
                os.remove(os.path.join(root, name))
            except FileNotFoundError:
                pass
        return
    if a.plan or ((a.current or a.project_status) and not a.id):
        spec = _load(a.plan) if a.plan else {}
        if a.plan and not isinstance(spec.get("stages"), list):
            p.error(f"{a.plan} has no stages list")
        set_plan(a.project, spec.get("stages"), spec.get("title"), a.current or spec.get("current"), a.dir,
                 a.project_status or spec.get("status"))
        return
    if not a.id:
        p.error("--id is required")
    os.makedirs(root, exist_ok=True)
    path = os.path.join(root, f"{_safe(a.project)}--{_safe(a.id)}.json")
    data = _load(path) or {"id": a.id, "project": a.project, "stage": "other", "name": a.id,
                           "status": "queued", "metrics": {}}
    now = int(time.time())
    if a.download:
        data.update({"kind": "download", "path": os.path.abspath(os.path.expanduser(a.download))})
        if not os.path.exists(path):
            data.update({"stage": "download", "status": "running", "base": _size(a.download)})
    if a.pid:
        data["pid"] = a.pid
    for key in ("stage", "name", "status", "note"):
        if getattr(a, key) is not None:
            data[key] = getattr(a, key)
    for key in ("step", "total"):
        if getattr(a, key) is not None:
            data[key] = getattr(a, key)
    for pair in a.metric:
        k, _, v = pair.partition("=")
        data.setdefault("metrics", {})[k] = _num(v)
    if data["status"] == "running" and "started" not in data:
        data["started"] = now
    if data["status"] in ("done", "failed", "killed"):
        data["finished"] = now
    data.update(_slurm(a.slurm_job))
    data.update(_where(a.gpu, a.host))
    data["updated"] = now
    if cmd is not None:
        sys.exit(_wrap(path, data, cmd))
    _dump(path, data)


if __name__ == "__main__":
    main()
