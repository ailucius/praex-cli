import threading
import time
import unittest
from dag.graph import CycleError, TaskGraph
from dag.executor import execute


class TestHiddenDag(unittest.TestCase):
    def test_cycle_with_prefix_node_returns_only_cycle(self):
        # lead -> x -> y -> x: cycle must start and end at x, not include lead
        g = TaskGraph()
        g.add("lead", lambda: 0)
        g.add("x", lambda: 1, deps=["lead", "y"])
        g.add("y", lambda: 2, deps=["x"])
        with self.assertRaises(CycleError) as ctx:
            g.validate()
        cyc = ctx.exception.cycle
        self.assertEqual(cyc[0], cyc[-1])
        self.assertEqual(set(cyc[:-1]), {"x", "y"})
        self.assertNotIn("lead", cyc)

    def test_resource_pool_concurrency_never_exceeds_cap(self):
        g = TaskGraph()
        active = 0
        peak = 0
        mu = threading.Lock()

        def work():
            nonlocal active, peak
            with mu:
                active += 1
                peak = max(peak, active)
            time.sleep(0.03)
            with mu:
                active -= 1
            return True

        for i in range(6):
            g.add(f"g{i}", work, resource="gpu")
        res = execute(g, resources={"gpu": 2}, max_workers=6)
        self.assertEqual(len(res.succeeded), 6)
        self.assertLessEqual(peak, 2)

    def test_fail_fast_stops_scheduling_unrelated_pending_nodes(self):
        g = TaskGraph()
        def boom():
            raise RuntimeError("stop")
        g.add("first", boom, priority=1)
        g.add("second", lambda: "never", priority=2)
        res = execute(g, max_workers=1, continue_on_error=False)
        self.assertIn("first", res.failed)
        self.assertIn("second", res.skipped)
        self.assertEqual(res.succeeded, {})

    def test_diamond_with_one_failing_branch_skips_join_but_runs_sibling(self):
        g = TaskGraph()
        g.add("root", lambda: 1)
        g.add("left_fail", lambda: (_ for _ in ()).throw(RuntimeError("x")), deps=["root"], priority=1)
        g.add("right_ok", lambda: 2, deps=["root"], priority=2)
        g.add("join", lambda: 3, deps=["left_fail", "right_ok"])
        res = execute(g, max_workers=1, continue_on_error=True)
        self.assertEqual(res.succeeded, {"root": 1, "right_ok": 2})
        self.assertIn("left_fail", res.failed)
        self.assertEqual(res.skipped, {"join"})
