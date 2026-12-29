"""Offline dual-model regression. These fixtures are synthetic, with known encoder zeros."""
import json
import math
import tempfile
from pathlib import Path
import unittest

import calibration as c
from panel_server import Panel, preview


class CalibrationTests(unittest.TestCase):
    def setUp(self):
        self.profile = c.read_profile(Path(__file__).with_name("calibration.example.json"))

    def test_identification_and_holdout(self):
        # Only the first pair is used for fitting. The others are held out.
        truth = (-10.25,22.5,-80.75,110.,32.5,89.)
        for got, want in zip(self.profile.zeros, truth):
            self.assertAlmostEqual(got, want, delta=c.DEG/2)
        for raw, expected in self.profile.samples[1:]:
            self.assertLess(max(map(abs, c.discrepancy(raw, self.profile.zeros, expected))), c.DEG)
        raw, expected = self.profile.samples[1]
        wrong = list(expected)
        wrong[2] *= -1
        self.assertGreater(abs(c.discrepancy(raw, self.profile.zeros, wrong)[2]), 90)

    def test_xyz_endpoints_under_known_plant(self):
        # Use the independently specified offsets, not the fitted offsets, for the plant.
        truth = [-10.25,22.5,-80.75,110.,32.5,89.]
        for raw, _ in self.profile.samples:
            start, rotation = c.reference(c.apos_from_counts(raw, truth))
            info, directions = c.probe(raw, self.profile.zeros, True)
            self.assertLess(math.dist(start, info["pose"][:3]), 0.02)
            self.assertEqual(len(directions), 6)
            for axis, sign, end in directions:
                self.assertIsInstance(end, list)
                final, axes = c.reference(c.apos_from_counts(end, truth))
                goal = [v+(sign if axis==i else 0) for i,v in enumerate(start)]
                self.assertLess(math.dist(final,goal), 0.02)
                for a,b in zip(axes,rotation):
                    self.assertLess(math.dist(a,b), math.radians(0.002))
        row = c.analyze_sample(self.profile, 2)
        self.assertLess(row["legacy"][0][0], -8)
        self.assertGreater(row["current"][0][0], 0.99)
        self.assertAlmostEqual(row["flange_z"][2], -1., delta=1e-7)

    def test_conventions_and_turns(self):
        raw = [-524289, 11, -4, 55, 2, 8192]
        def fit(**angles):
            return c.parse_profile(dict(station="A", samples=[dict(actual_counts=raw, **angles)]))
        profile = fit(dh_deg=[370,20,30,40,50,60])
        self.assertEqual(profile.zeros, fit(apos_deg=[370,20,30,-40,-50,60]).zeros)
        self.assertEqual(profile.zeros[0], raw[0]*c.DEG+370)
        sample, _ = c.probe(raw, profile.zeros)
        for a,b in zip(sample["q"],[370,20,-30,40,50,60]):
            self.assertAlmostEqual(a,b,places=8)
        explicit = c.parse_profile(dict(station="A",zero_deg=list(profile.zeros)))
        self.assertEqual(profile.args(),explicit.args())
        self.assertEqual(fit().args(), [])
        self.assertNotIn("legacy", c.analyze_sample(fit(),1))

    def test_hardware_requires_explicit_offsets_and_excludes_replay(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "hardware.local.json"
            with self.assertRaises(ValueError):
                c.read_hardware_profile(path)
            base = dict(mode="hardware", station="fixture", zero_deg=list(self.profile.zeros))
            for data in (dict(base, samples=[]), dict(base, mode="simulate"),
                         dict(base, zero_deg=[0]*5), dict(base, zero_deg=[None]*6),
                         dict(station="foo",samples=[dict(actual_counts=[0]*6,dh_deg=[0]*6)])):
                path.write_text(json.dumps(data), encoding="utf-8")
                with self.assertRaises(ValueError):
                    c.read_hardware_profile(path)
            path.write_text(json.dumps(base),encoding="utf-8")
            hw = c.read_hardware_profile(path)
            self.assertEqual(hw.zeros, self.profile.zeros)
            self.assertTrue(hw.hardware)
            self.assertEqual(hw.samples, ())
            with self.assertRaises(ValueError):
                c.read_profile(path)
        for p, i in ((None, None), (self.profile, None), (hw, 1)):
            with self.assertRaises(ValueError):
                Panel(True, p, i)

    def test_preview_begins_at_last_command_not_lagging_feedback(self):
        raw = list(self.profile.frame(2))
        measured = [v+100 for v in raw]
        info, _ = c.probe(measured, self.profile.zeros)
        sample = dict(q=info["q"], actual_counts=measured, target_counts=raw)
        command = dict(steps=[dict(id="x", type="JOG", speed=20, delta=[1,0,0,0,0,0])])
        xyz = preview(command, sample, self.profile)["paths"][0]["xyz"]
        start = c.reference(c.apos_from_counts(raw, self.profile.zeros))[0]
        self.assertGreater(math.dist(info["pose"][:3], start), 0.1)
        self.assertLess(math.dist(start,xyz[0]), 1e-5)
        self.assertLess(math.dist([start[0]+1,*start[1:]],xyz[-1]), 0.02)
        self.assertEqual(sample["actual_counts"], measured)

    def test_no_live_replay_or_malformed_measurements(self):
        with self.assertRaises(ValueError):
            Panel(True, self.profile, 1)
        for i in (0,-1,4):
            with self.assertRaises(ValueError):
                self.profile.frame(i)
        zeros = [0]*6
        for row in ({"actual_counts": [0]*5}, {"actual_counts": [2**31]*6},
                    {"actual_counts": [True]*6}, {"actual_counts": [0.25]*6},
                    {"actual_counts": zeros, "q": zeros},
                    {"actual_counts": zeros, "apos_deg": zeros, "dh_deg": zeros},
                    {"actual_counts": zeros, "apos_deg": [math.nan]*6}):
            with self.assertRaises(ValueError):
                c.parse_profile(dict(station="A",samples=[row]))
        with self.assertRaises(ValueError):
            c.parse_profile(dict(station="A",zero_deg=[math.inf]*6))

    def test_singularity_does_not_hide_reachable_directions(self):
        row = {"actual_counts":[132573,-40741,5659,109355,11753,-166419]}
        result = c.analyze_sample(c.parse_profile(dict(station="synthetic", samples=[row])),1)
        self.assertEqual(len(result["pose"]),6)
        self.assertIn("J6", result["current"][2])
        self.assertAlmostEqual(result["current"][4][2],1.,delta=0.02)
        self.assertAlmostEqual(result["current"][5][2],-1.,delta=0.02)


if __name__ == "__main__":
    unittest.main()
