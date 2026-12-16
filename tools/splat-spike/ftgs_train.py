"""User intent: run `ftgs train` for the splat-4d job so that a checkpoint save that fails for a moment no longer ends a
multi-hour training. j718 died at step 15000 on "[Errno 22] Invalid argument" while the runner had ~300 MB of RAM free.

    python ftgs_train.py <ftgs train arguments...>     (run with the ftgs venv's python)

Two changes to openftgs's save path, nothing else:
- the checkpoint's file hashes are read in 16 MB chunks, not one read of each 150-300 MB file (on Windows a huge single
  ReadFile under memory pressure fails with an OS error the C runtime reports as EINVAL);
- a save that raises OSError or MemoryError is retried with backoff; if every try fails, a periodic save is skipped
  (the previous checkpoint stays, training goes on), while the end-of-run save (final, signal, log failure) fails loudly.
Only for openftgs 0.1.0 (pinned in runner-tools.json); another version trains unpatched, with a warning.
"""
from __future__ import annotations

import gc
import hashlib
import json
import os
import shutil
import sys
import time
from pathlib import Path

RETRY_DELAYS_S = (2.0, 5.0, 15.0, 30.0)
CHUNK = 16 << 20


def chunked_sha256(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


PATCHED_VERSION = "0.1.0"   # the patch binds to openftgs internals (io._sha256, io.save_run_checkpoint, Trainer.train)


def resilient(save, skippable, delays=RETRY_DELAYS_S, sleep=time.sleep, log=None):
    """Wrap openftgs.io.save_run_checkpoint. A failed save_run_checkpoint leaves the previous checkpoint in place (it is
    replaced only by the last rename, and put back if that fails), so a skipped save loses only the steps since it.
    skippable(state): only a periodic save inside the training loop may be skipped; the end-of-run save (final, after a
    signal, after a train_log failure) fails loudly once the retries are spent."""
    log = log or (lambda msg: print(msg, file=sys.stderr, flush=True))

    def wrapped(state, run_dir, *args, **kwargs):
        error = None
        for attempt, delay in enumerate((0.0, *delays), start=1):
            if attempt > 1:
                # openftgs makes .checkpoint.tmp-<pid> with mkdir (no exist_ok); one left behind would fail every retry
                shutil.rmtree(Path(run_dir) / f".checkpoint.tmp-{os.getpid()}", ignore_errors=True)
                gc.collect()
                sleep(delay)
            try:
                return save(state, run_dir, *args, **kwargs)
            except (OSError, MemoryError) as exc:
                error = exc
                log(f"warning: checkpoint save at iteration {state.iteration} failed (try {attempt} of {len(delays) + 1}): "
                    f"{type(exc).__name__}: {exc}")
        if skippable(state):
            log(f"warning: skipped the checkpoint at iteration {state.iteration}; training goes on from memory and the "
                "previous checkpoint stays on disk")
            return Path(run_dir) / "checkpoint"
        raise error

    return wrapped


def final_iteration(argv: list[str]) -> int | None:
    """optim.iterations from the --config file; None when it can't be read (then no save is ever skipped)."""
    if "--config" not in argv:
        return None
    try:
        cfg = json.loads(Path(argv[argv.index("--config") + 1]).read_text(encoding="utf-8"))
        it = cfg["optim"]["iterations"]
        return int(it) if isinstance(it, int) and not isinstance(it, bool) else None
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        return None


class TrainingLoop:
    """Whether Trainer.train is running: ftgs train's periodic saves happen inside it (its iteration callback); the
    final, signal and train_log-failure saves come after it returns."""

    def __init__(self):
        self.running = False

    def wrap(self, train):
        def wrapped(trainer, *args, **kwargs):
            self.running = True
            try:
                return train(trainer, *args, **kwargs)
            finally:
                self.running = False
        return wrapped


def periodic_only(loop: TrainingLoop, final: int | None):
    return lambda state: loop.running and final is not None and state.iteration < final


def main(argv: list[str]) -> int:
    import importlib.metadata
    import openftgs.cli as cli

    version = importlib.metadata.version("openftgs")
    if version != PATCHED_VERSION:
        print(f"warning: openftgs {version} is not {PATCHED_VERSION}; training without the checkpoint retry patch",
              file=sys.stderr, flush=True)
        return cli.main(["train", *argv])
    import openftgs.io as fio
    import openftgs.train as ftrain

    loop = TrainingLoop()
    ftrain.Trainer.train = loop.wrap(ftrain.Trainer.train)
    fio._sha256 = chunked_sha256
    fio.save_run_checkpoint = resilient(fio.save_run_checkpoint, periodic_only(loop, final_iteration(argv)))   # imported per call
    return cli.main(["train", *argv])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
