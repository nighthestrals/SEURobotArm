"""Integration tests for preparing the EtherCAT port from the hardware panel."""

from contextlib import ExitStack
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import panel_server


class HardwareLinkTest(unittest.TestCase):
    owner = "operator-page"
    other = "another-page"

    def setUp(self):
        self.entered = threading.Event()
        self.release = threading.Event()
        self.worker = None
        self.cancel = None
        self.error = None
        self.now = 100.0

        patches = ExitStack()
        self.addCleanup(patches.close)
        self.prepare = patches.enter_context(patch.object(
            panel_server, "prepare_link", side_effect=self.prepare_link, create=True,
        ))
        self.popen = patches.enter_context(patch.object(
            panel_server.subprocess, "Popen", side_effect=OSError("mock launch attempt"),
        ))
        binary = patches.enter_context(patch.object(panel_server, "BINARY"))
        binary.is_file.return_value = True
        patches.enter_context(patch.object(panel_server.os, "geteuid", return_value=0, create=True))
        patches.enter_context(patch.object(
            panel_server, "time", SimpleNamespace(monotonic=lambda: self.now),
        ))

        self.profile = panel_server.calibration.Profile(
            "测试工位", (-10.25,22.5,-80.75,110.,32.5,89.), (), "测试表", hardware=True)
        self.panel = panel_server.Panel(True, self.profile)
        self.addCleanup(self.close_panel)

    def close_panel(self):
        self.release.set()
        self.panel.close()
        if self.worker is not None and self.worker is not threading.current_thread():
            self.worker.join(timeout=3)
        self.panel.watchdog.join(timeout=3)

    def prepare_link(self, notify, cancel):
        self.worker = threading.current_thread()
        self.cancel = cancel
        notify("mock EtherCAT progress")
        self.entered.set()
        if not self.release.wait(timeout=3):
            raise RuntimeError("test did not release port preparation")
        if self.error is not None:
            raise self.error

    def action(self, op, client=None):
        self.panel.action(self.owner if client is None else client, {"op": op})

    def begin_preparation(self):
        self.action("connect")
        self.assertTrue(self.entered.wait(timeout=3), "port preparation did not start")
        self.assertIsNot(self.worker, threading.current_thread())
        self.assertIsInstance(self.cancel, threading.Event)
        self.popen.assert_not_called()

    def finish_preparation(self):
        self.release.set()
        self.worker.join(timeout=3)
        self.assertFalse(self.worker.is_alive(), "port preparation worker did not finish")

    def assert_cancelled(self):
        self.assertTrue(self.cancel.is_set())
        # Even a late successful return from the helper must not start hardware.
        self.finish_preparation()
        self.popen.assert_not_called()
        state = self.panel.snapshot(self.owner)
        self.assertFalse(state["connected"])
        self.assertFalse(state["linking"])

    def test_waits_for_preparation_before_launching_once(self):
        self.begin_preparation()
        state = self.panel.snapshot(self.owner)
        self.assertTrue(state["owner"])
        self.assertTrue(state["connected"])
        self.assertTrue(state["linking"])
        self.assertFalse(state["fresh"])
        self.assertIn("mock EtherCAT progress", [event["text"] for event in state["events"]])

        self.assertFalse(self.panel.snapshot(self.other)["owner"])
        with self.assertRaises(ValueError):
            self.action("connect", self.other)
        with self.assertRaises(ValueError):
            self.action("stop", self.other)
        self.action("connect")
        self.prepare.assert_called_once()
        self.popen.assert_not_called()

        self.finish_preparation()
        self.prepare.assert_called_once()
        self.popen.assert_called_once()
        self.assertEqual(self.popen.call_args.args[0][1:], ["--hardware", *self.profile.args()])

    def test_disconnect_cancels_port_preparation(self):
        self.begin_preparation()
        self.action("disconnect")
        self.assert_cancelled()

    def test_stop_cancels_port_preparation(self):
        self.begin_preparation()
        self.action("stop")
        self.assert_cancelled()

    def test_owner_lease_expiry_cancels_port_preparation(self):
        self.begin_preparation()
        self.now += panel_server.LEASE_SECONDS + 1
        self.panel.snapshot(self.other)
        self.assert_cancelled()

    def test_preparation_failure_reports_error_without_launching(self):
        self.error = RuntimeError("mock EtherCAT preparation failure")
        self.begin_preparation()
        self.finish_preparation()
        self.popen.assert_not_called()
        state = self.panel.snapshot(self.owner)
        self.assertFalse(state["connected"])
        self.assertFalse(state["linking"])
        errors = [event["text"] for event in state["events"] if event["level"] == "error"]
        self.assertTrue(any(str(self.error) in error for error in errors), state["events"])


if __name__ == "__main__":
    unittest.main()
