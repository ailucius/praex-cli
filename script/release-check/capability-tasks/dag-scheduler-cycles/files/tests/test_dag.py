import unittest
from dag.graph import CycleError, TaskGraph
from dag.executor import execute


class TestDagScheduler(unittest.TestCase):
    def test_diamond_dag_is_valid_and_runs_once_each(self):
        g = TaskGraph()
        calls = []
        g.add("a", lambda: calls.append("a") or 1)
        g.add("b", lambda: calls.append("b") or 2, deps=["a"])
        g.add("c", lambda: calls.append("c") or 3, deps=["a"])
        g.add("d", lambda: calls.append("d") or 4, deps=["b", "c"])
        res = execute(g, max_workers=2)
        self.assertEqual(set(res.succeeded), {"a", "b", "c", "d"})
        self.assertEqual(res.failed, {})
        self.assertEqual(res.skipped, set())
        self.assertEqual(len(calls), 4)

    def test_cycle_reports_exact_cycle_path(self):
        g = TaskGraph()
        g.add("a", lambda: 1, deps=["c"])
        g.add("b", lambda: 2, deps=["a"])
        g.add("c", lambda: 3, deps=["b"])
        with self.assertRaises(CycleError) as ctx:
            g.validate()
        cyc = ctx.exception.cycle
        self.assertEqual(cyc[0], cyc[-1])
        self.assertEqual(set(cyc[:-1]), {"a", "b", "c"})

    def test_continue_on_error_only_skips_transitive_dependents(self):
        g = TaskGraph()
        def boom():
            raise RuntimeError("broken")
        g.add("bad_root", boom)
        g.add("bad_child", lambda: 1, deps=["bad_root"])
        g.add("bad_grandchild", lambda: 2, deps=["bad_child"])
        g.add("good_root", lambda: 10)
        g.add("good_child", lambda: 20, deps=["good_root"])

        res = execute(g, max_workers=1, continue_on_error=True)
        self.assertIn("bad_root", res.failed)
        self.assertEqual(res.skipped, {"bad_child", "bad_grandchild"})
        self.assertEqual(res.succeeded, {"good_root": 10, "good_child": 20})

    def test_resource_slot_released_on_exception(self):
        g = TaskGraph()
        def fail_gpu():
            raise ValueError("oom")
        g.add("gpu1", fail_gpu, priority=1, resource="gpu")
        g.add("gpu2", lambda: "ok", priority=2, resource="gpu")
        res = execute(g, resources={"gpu": 1}, max_workers=2, continue_on_error=True)
        self.assertIn("gpu1", res.failed)
        self.assertEqual(res.succeeded, {"gpu2": "ok"})

    def test_priority_tie_breaking_single_worker(self):
        g = TaskGraph()
        g.add("t_low", lambda: 1, priority=20)
        g.add("t_b", lambda: 2, priority=5)
        g.add("t_a", lambda: 3, priority=5)
        res = execute(g, max_workers=1)
        self.assertEqual(res.order, ["t_a", "t_b", "t_low"])
