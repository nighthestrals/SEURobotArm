"""Controller integration tests against the native local simulator.

Build the platform's controller first, then run:
    python3 -B -m unittest -v test_controller
"""

import time
import unittest

from panel_server import Panel, model_signs, preview


def row(id_, kind, **fields):
    return {"id": id_, "type": kind, **fields}


def set_output(id_, port):
    return row(id_, "DO", port=port, on=True)


def outputs(state):
    return state["sample"]["outputs"]


class ControllerTest(unittest.TestCase):
    client = "sim-integration"

    def setUp(self):
        self.panel = Panel(False)
        self.addCleanup(self.panel.close)
        self.action("connect")
        connected = self.wait_for("first simulator feedback", lambda state: state["fresh"])
        self.assertEqual(connected["mode"], "simulate")

    def state(self):
        return self.panel.snapshot(self.client)

    def action(self, op, **fields):
        self.panel.action(self.client, {
            "op": op,
            "command_epoch": self.state()["command_epoch"],
            **fields,
        })

    def wait_for(self, detail, predicate):
        deadline = time.monotonic() + 6
        state = self.state()
        while not predicate(state):
            if time.monotonic() >= deadline:
                self.fail(f"Timed out waiting for {detail}: {state}")
            time.sleep(0.01)
            state = self.state()
        return state

    def result(self, expected):
        state = self.wait_for(
            f"program result {expected}",
            lambda state: state["program"].get("result") in {"done", "error", "stopped"},
        )
        self.assertEqual(state["program"]["result"], expected, state["events"])
        return state

    def paused_at(self, id_):
        return self.wait_for(
            f"pause after {id_}",
            lambda state: state["program"].get("paused") and state["program"]["id"] == id_,
        )

    def enable(self):
        self.action("enable", on=True)
        return self.wait_for(
            "enabled idle servo",
            lambda state: state["sample"]["enabled"] and state["sample"]["phase"] == "idle",
        )["sample"]

    def test_jog_preview_and_native_encoder_feedback(self):
        self.assertEqual(model_signs(), b"1,1,-1,1,1,1")
        sample = self.enable()
        self.assertAlmostEqual(sample["q"][2], -85, delta=0.00035)
        for axis in range(3):
            for sign in (1, -1):
                delta = [0]*6
                delta[axis] = sign*3
                data = {"steps": [row("jog", "JOG", speed=25, delta=delta)]}
                predicted, = preview(data, sample)["paths"]
                self.action("run", **data)
                end = self.result("done")["sample"]
                self.assertEqual(len(end["actual_counts"]), 6)
                self.assertEqual(end["actual_counts"], end["target_counts"])
                self.assertNotEqual(end["actual_counts"], sample["actual_counts"])
                for i in range(3):
                    self.assertAlmostEqual(predicted["xyz"][0][i], sample["pose"][i], delta=1e-5)
                    self.assertAlmostEqual(predicted["xyz"][-1][i], end["pose"][i], delta=1e-5)
                    self.assertAlmostEqual(end["pose"][i]-sample["pose"][i], delta[i], delta=0.02)
                sample = end

    def test_movement_completes_before_output(self):
        goal = self.enable()["q"][:]
        goal[0] += 6
        self.action("run", steps=[
            row("move", "MOVEJ", speed=20, target="target"),
            set_output("output", 6),
        ], points=[{"id": "target", "q": goal}])

        moving = self.wait_for("joint movement", lambda state: state["sample"]["phase"] == "moving")
        self.assertEqual(outputs(moving), 0)
        finish = self.result("done")
        self.assertEqual(finish["sample"]["completed"], moving["sample"]["ticket"])
        self.assertAlmostEqual(finish["sample"]["q"][0], goal[0], delta=0.001)
        self.assertEqual(outputs(finish), 1 << 6)

    def test_nested_di_and_do_branches_use_sampled_io(self):
        self.action("sim_di", port=9, on=True)
        self.action("run", steps=[
            row("di", "IF", source="DI", port=9, on=True, then=[
                set_output("set", 6),
                row("do", "IF", source="DO", port=6, on=True, then=[
                    row("nested-di", "IF", source="DI", port=10, on=True, then=[
                        set_output("untaken-di-then", 13),
                    ], **{"else": [set_output("taken-di-else", 7)]}),
                ], **{"else": [set_output("untaken-do-else", 14)]}),
            ], **{"else": [set_output("untaken-di-else", 15)]}),
        ])

        finish = self.result("done")
        self.assertEqual(outputs(finish), (1 << 6) | (1 << 7))

    def test_workpiece_changeover_keeps_unrelated_outputs(self):
        # DO0 and DO1 are independent outputs. DO4/5 have a separate interlock.
        for port in (0, 1, 4, 8):
            self.action("out", port=port, on=True)
        unchanged = (1 << 0) | (1 << 1) | (1 << 4)
        self.wait_for("pick", lambda state: outputs(state) == unchanged | (1 << 8))
        for port in (9, 8):
            started = time.monotonic()
            self.action("out", port=port, on=True)
            target = unchanged | (1 << port)

            def changed(state):
                self.assertIn(outputs(state), (unchanged, unchanged | (1 << 8), unchanged | (1 << 9)))
                return outputs(state) == target

            self.wait_for("workpiece changeover", changed)
            self.assertGreaterEqual(time.monotonic() - started, 0.050)

        self.action("run", steps=[
            set_output("release", 9),
            row("released", "IF", source="DO", port=8, on=False, then=[set_output("vent", 5)]),
        ])
        self.assertEqual(outputs(self.result("done")), 3 | (1 << 5) | (1 << 9))

    def test_wait_delays_following_output(self):
        duration_ms = 350
        start = time.monotonic()
        self.action("run", steps=[
            row("wait", "WAIT", ms=duration_ms),
            set_output("after-wait", 6),
        ])
        waiting = self.wait_for("WAIT row", lambda state: state["program"].get("type") == "WAIT")
        self.assertEqual(outputs(waiting), 0)
        finish = self.result("done")
        self.assertGreaterEqual(time.monotonic() - start, duration_ms / 1000)
        self.assertEqual(outputs(finish), 1 << 6)

    def test_single_and_step_pause_after_one_row_then_resume(self):
        self.action("run", single=True, steps=[
            set_output("first", 6),
            set_output("second", 7),
            set_output("third", 8),
        ])
        self.assertEqual(outputs(self.paused_at("first")), 1 << 6)
        self.action("step")
        self.assertEqual(outputs(self.paused_at("second")), (1 << 6) | (1 << 7))
        self.action("resume")
        self.assertEqual(outputs(self.result("done")), (1 << 6) | (1 << 7) | (1 << 8))

    def test_pause_request_keeps_the_current_motion_and_holds_the_next_row(self):
        self.enable()
        self.action("run", steps=[
            row("joint", "JOINT", speed=8, delta=[4, 0, 0, 0, 0, 0]),
            set_output("held-output", 6),
        ])
        moving = self.wait_for("joint movement", lambda state: state["sample"]["phase"] == "moving")
        self.action("pause")
        paused = self.paused_at("joint")
        self.assertEqual(paused["sample"]["completed"], moving["sample"]["ticket"])
        self.assertEqual(outputs(paused), 0)
        self.action("resume")
        self.assertEqual(outputs(self.result("done")), 1 << 6)

    def test_stop_halts_active_movement_and_cancels_following_output(self):
        start = self.enable()["q"][0]
        self.action("run", steps=[
            row("joint", "JOINT", speed=10, delta=[15, 0, 0, 0, 0, 0]),
            set_output("cancelled-output", 6),
        ])
        self.wait_for("joint movement", lambda state: state["sample"]["phase"] == "moving")
        self.action("stop")
        self.result("stopped")
        halted = self.wait_for("native stop", lambda state: state["sample"]["phase"] == "idle")
        self.assertLess(halted["sample"]["q"][0], start + 14)
        self.assertTrue(halted["sample"]["enabled"])

        # A later command must work without reviving the cancelled output.
        self.action("out", port=8, on=True)
        after = self.wait_for("later output", lambda state: outputs(state) & (1 << 8))
        self.assertEqual(outputs(after), 1 << 8)
        self.assertEqual(after["sample"]["q"], halted["sample"]["q"])
        self.assertEqual(after["program"]["result"], "stopped")

    def test_native_planning_failure_blocks_the_following_output(self):
        start = self.enable()
        unreachable = start["pose"][:]
        unreachable[0] += 5000
        self.action("run", steps=[
            row("unreachable", "MOVEL", speed=100, target="far"),
            set_output("blocked-output", 6),
        ], points=[{"id": "far", "pose": unreachable}])

        failed = self.result("error")
        self.assertEqual(failed["program"]["id"], "unreachable")
        self.assertTrue(any(event["level"] == "error" for event in failed["events"]))
        self.assertEqual(outputs(failed), 0)
        self.assertEqual(failed["sample"]["q"], start["q"])

    def test_long_route_is_staged_and_reaches_its_last_waypoint(self):
        start = self.enable()["pose"]
        # Seventy points cross four full 16-point uploads and a final short part.
        path = [[start[0] + i * 0.2, *start[1:]] for i in range(1, 71)]
        self.action("run", steps=[
            row("path", "MOVEPATH", route="long", speed=40),
            set_output("path-done", 6),
        ], routes=[{"id": "long", "poses": path}])

        finish = self.result("done")
        self.assertAlmostEqual(finish["sample"]["pose"][0], path[-1][0], delta=0.02)
        self.assertEqual(outputs(finish), 1 << 6)

    def test_preview_uses_predicted_branch_without_sending_live_commands(self):
        start = self.enable()
        live_command = self.panel.command_id
        goal = start["q"][:]
        goal[0] += 6
        prediction = preview({
            "steps": [
                set_output("virtual-output", 6),
                row("virtual-if", "IF", source="DO", port=6, on=True, then=[
                    row("virtual-motion", "MOVEJ", speed=20, target="target"),
                ]),
            ],
            "points": [{"id": "target", "q": goal}],
        }, start)
        self.assertEqual(prediction["trace"], ["DO", "IF → THEN", "MOVEJ"])
        path, = prediction["paths"]
        self.assertEqual(path["id"], "virtual-motion")
        self.assertGreater(path["ms"], 0)
        self.assertNotEqual(path["xyz"][0], path["xyz"][-1])
        after = self.state()
        self.assertEqual(self.panel.command_id, live_command)
        self.assertEqual(outputs(after), 0)
        for key in ("q", "pose", "completed"):
            self.assertEqual(after["sample"][key], start[key])
        self.assertEqual(after["program"]["result"], "idle")


if __name__ == "__main__":
    unittest.main()
