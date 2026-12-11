"""Concurrent resource-aware DAG executor."""
from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor, Future
from dataclasses import dataclass
import threading
from .graph import TaskGraph


@dataclass
class RunResult:
    succeeded: dict[str, object]
    failed: dict[str, Exception]
    skipped: set[str]
    order: list[str]


def execute(
    graph: TaskGraph,
    resources: dict[str, int] | None = None,
    max_workers: int = 4,
    continue_on_error: bool = True,
) -> RunResult:
    graph.validate()
    cap = dict(resources or {})
    in_use: dict[str, int] = {k: 0 for k in cap}

    dependents: dict[str, list[str]] = {n: [] for n in graph.nodes}
    remaining_deps: dict[str, set[str]] = {n: set(node.deps) for n, node in graph.nodes.items()}
    for node in graph.nodes.values():
        for d in node.deps:
            dependents[d].append(node.name)

    succeeded: dict[str, object] = {}
    failed: dict[str, Exception] = {}
    skipped: set[str] = set()
    order: list[str] = []
    running: dict[Future, str] = {}
    pending = set(graph.nodes.keys())

    lock = threading.Lock()
    done_event = threading.Event()

    def can_acquire(res: str | None) -> bool:
        if res is None:
            return True
        if res not in cap:
            raise KeyError(f"Unknown resource pool: {res}")
        return in_use[res] < cap[res]

    def run_one(name: str):
        node = graph.nodes[name]
        val = node.fn()
        if node.resource is not None:
            with lock:
                in_use[node.resource] -= 1
        return val

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        while pending or running:
            # Launch all ready tasks whose resource pool has capacity, ordered by (priority, name)
            with lock:
                ready = sorted(
                    [n for n in pending if not remaining_deps[n]],
                    key=lambda n: (graph.nodes[n].priority, n),
                )
                for n in ready:
                    res = graph.nodes[n].resource
                    if len(running) >= max_workers:
                        break
                    if not can_acquire(res):
                        continue
                    if res is not None:
                        in_use[res] += 1
                    pending.remove(n)
                    order.append(n)
                    fut = pool.submit(run_one, n)
                    fut.add_done_callback(lambda _f: done_event.set())
                    running[fut] = n

            if not running:
                # Nothing running and nothing launchable (e.g. leaked resource or blocked)
                break

            done_event.wait(timeout=0.05)
            done_event.clear()

            finished = [f for f in list(running) if f.done()]
            for fut in finished:
                name = running.pop(fut)
                exc = fut.exception()
                if exc is None:
                    succeeded[name] = fut.result()
                    for dep_child in dependents[name]:
                        remaining_deps[dep_child].discard(name)
                else:
                    failed[name] = exc
                    if continue_on_error:
                        skipped.update(pending)
                        pending.clear()
                    else:
                        skipped.update(pending)
                        pending.clear()

    return RunResult(succeeded=succeeded, failed=failed, skipped=skipped, order=order)
