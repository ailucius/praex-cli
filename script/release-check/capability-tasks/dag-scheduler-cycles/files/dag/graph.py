"""Task DAG representation and cycle validation."""
from __future__ import annotations
from dataclasses import dataclass, field
from typing import Callable


class CycleError(ValueError):
    def __init__(self, cycle: list[str]):
        self.cycle = cycle
        super().__init__("Cycle detected: " + " -> ".join(cycle))


@dataclass
class TaskNode:
    name: str
    fn: Callable[[], object]
    deps: tuple[str, ...] = ()
    priority: int = 10  # lower = runs earlier when ready
    resource: str | None = None


class TaskGraph:
    def __init__(self):
        self.nodes: dict[str, TaskNode] = {}

    def add(
        self,
        name: str,
        fn: Callable[[], object],
        deps: list[str] | tuple[str, ...] = (),
        priority: int = 10,
        resource: str | None = None,
    ) -> None:
        if name in self.nodes:
            raise ValueError(f"Duplicate task: {name}")
        self.nodes[name] = TaskNode(name=name, fn=fn, deps=tuple(deps), priority=priority, resource=resource)

    def validate(self) -> None:
        for node in self.nodes.values():
            for d in node.deps:
                if d not in self.nodes:
                    raise KeyError(f"Task {node.name!r} depends on unknown task {d!r}")

        # Build forward edges: dep -> dependents
        adj: dict[str, list[str]] = {n: [] for n in self.nodes}
        for node in self.nodes.values():
            for d in node.deps:
                adj[d].append(node.name)

        visited: set[str] = set()

        def dfs(u: str, path: list[str]) -> None:
            visited.add(u)
            for v in sorted(adj[u]):
                if v in visited:
                    raise CycleError(path + [v])
                dfs(v, path + [v])

        for name in sorted(self.nodes):
            if name not in visited:
                dfs(name, [name])
