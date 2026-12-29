"""Offline static encoder calibration and XYZ replay. Never opens a hardware session."""
import argparse
import json
import math
import os
from pathlib import Path
import subprocess
from dataclasses import dataclass

BINARY = Path(__file__).resolve().with_name("panel_sim.exe" if os.name == "nt" else "panel_engine")
DEG = 360.0 / 524288
# S5-90 APOS convention of the independent Craig table in test_cartesian.cpp.
RAW_TO_APOS = (-1, -1, 1, 1, 1, -1)
DH_TO_APOS = (1, 1, 1, -1, -1, 1)


def vector(values, name, counts=False):
    if not isinstance(values, list) or len(values) != 6:
        raise ValueError(f"{name} 必须按 J1 至 J6 填写六个数。")
    for v in values:
        if counts:
            if type(v) is not int or not -(2**31) <= v < 2**31:
                raise ValueError(f"{name} 需要有符号 32 位整数计数。")
        elif type(v) not in (float, int) or not -2147483647*DEG <= v <= 2147483647*DEG:
            raise ValueError(f"{name} 需要编码器可表示的有限角度值，单位为度。")
    return tuple(values)


@dataclass(frozen=True)
class Profile:
    station: str
    zeros: tuple
    samples: tuple
    source: str
    hardware: bool = False

    def args(self):
        return ["--zero-deg", *map(str, self.zeros)] if self.zeros else []

    def frame(self, index):
        if index < 1 or index > len(self.samples):
            raise ValueError("回放编号应为 samples 中的序号，从 1 开始。")
        return self.samples[index-1][0]


def read_profile(path):
    return parse_profile(json.loads(Path(path).read_text(encoding="utf-8-sig")))


def read_hardware_profile(path):
    """A dedicated file with explicit offsets. Never fit a pose on live startup."""
    path = Path(path)
    if not path.is_file():
        raise ValueError(f"未找到实机工位配置 {path}。请使用本机的六轴零点表。")
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if (not isinstance(data, dict) or set(data) != {"mode", "station", "zero_deg"}
            or data["mode"] != "hardware"):
        raise ValueError("实机配置仅接受 mode=hardware、station 和六轴 zero_deg，不能使用回放文件。")
    profile = parse_profile({"station": data["station"], "zero_deg": data["zero_deg"]})
    return Profile(profile.station, profile.zeros, (), "本机零点表", hardware=True)


def parse_profile(data):
    if not isinstance(data, dict) or set(data) - {"station", "zero_deg", "samples"}:
        raise ValueError("标定文件仅支持 station、zero_deg、samples。")
    station = data.get("station")
    if not isinstance(station, str) or not station.strip() or not station.isprintable():
        raise ValueError("请填写工位名 station。")
    samples = []
    rows = data.get("samples", [])
    if not isinstance(rows, list):
        raise ValueError("samples 应为数组。")
    for i, row in enumerate(rows, 1):
        if (not isinstance(row, dict) or set(row) - {"actual_counts", "apos_deg", "dh_deg"}
                or ("apos_deg" in row and "dh_deg" in row)):
            raise ValueError(f"第 {i} 组需填 actual_counts，可配一组 apos_deg 或 dh_deg，不能用面板 q。")
        counts = vector(row.get("actual_counts"), f"第 {i} 组 actual_counts", True)
        apos = None
        if "apos_deg" in row:
            apos = vector(row["apos_deg"], f"第 {i} 组 apos_deg")
        elif "dh_deg" in row:
            dh = vector(row["dh_deg"], f"第 {i} 组 dh_deg")
            apos = tuple(v*s for v, s in zip(dh, DH_TO_APOS))
        samples.append((counts, apos))
    if "zero_deg" in data:
        zeros = vector(data["zero_deg"], "zero_deg")
        source = "输入零点表"
    elif not samples:
        raise ValueError("缺少 zero_deg 或静止样本 samples。")
    else:
        zeros, source = (), "缺少独立角度，沿用实验二旧表，仅复现旧结果"
        for i, (counts, apos) in enumerate(samples, 1):
            if apos is not None:
                # Fit one pose only. Additional pairs remain independent checks.
                # Keep the same multi-turn branch as the supplied reference.
                zeros = vector([c*DEG - s*a for c, s, a in zip(counts, RAW_TO_APOS, apos)], "反算零点")
                source = f"第 {i} 组反算候选值"
                break
    return Profile(station.strip(), zeros, tuple(samples), source)


def apos_from_counts(counts, zeros):
    return tuple(s*(c*DEG-z) for c, s, z in zip(counts, RAW_TO_APOS, zeros))


def reference(apos):
    """Independent S5-90 Craig chain in mm, then shift origin to course base."""
    p = [0., 0., -180.]
    x, y, z = [1., 0., 0.], [0., 1., 0.], [0., 0., 1.]
    def rotate(u, v, angle):
        c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
        return ([c*a+s*b for a, b in zip(u, v)], [c*b-s*a for a, b in zip(u, v)])
    for a, alpha, d, shift, q in zip((0,0,425,330,0,0), (0,-90,0,180,90,90),
                                      (180,182,-155,-164,-164,166.5), (0,-90,0,-90,0,0), apos):
        y, z = rotate(y, z, alpha)
        p = [p[i]+a*x[i]+d*z[i] for i in range(3)]
        x, y = rotate(x, y, q+shift)
    return p, (x, y, z)


def probe(raw, zeros=(), jog=False):
    """Run only the offline binary entry point. Each test starts at the same raw frame."""
    steps = [(j, n) for j in range(3) for n in (1, -1)] if jog else []
    lines = [" ".join(map(str, raw))] + [f"{j} {n}" for j, n in steps]
    args = [str(BINARY), "--probe"]
    if zeros:
        args += ["--zero-deg", *map(str, zeros)]
    result = subprocess.run(args, input="\n".join(lines)+"\n", capture_output=True,
                            encoding="utf-8", timeout=15)
    if result.returncode:
        raise ValueError(result.stderr.strip() or "离线计算失败，请检查内核版本和姿态可达性。")
    out = result.stdout.splitlines()
    if len(out) != len(steps)+1:
        raise ValueError("离线计算响应不完整。")
    sample = json.loads(out[0])
    return sample, [(j, n, json.loads(line)) for (j, n), line in zip(steps, out[1:])]


def discrepancy(counts, zeros, expected):
    return [math.remainder(a-b, 360.) for a, b in zip(apos_from_counts(counts, zeros), expected)]


def numbers(items):
    return "  ".join(f"{x: .6f}" for x in items)


def analyze_sample(profile, index, jog=True):
    """Compare two planners against one fixed hypothetical plant, never the live controller."""
    raw = profile.frame(index)
    sample, current = probe(raw, profile.zeros, jog)
    zeros = sample["zero_deg"]
    apos = apos_from_counts(raw, zeros)
    p, axes = reference(apos)
    result = dict(sample, source=profile.source, xyz=p, flange_z=axes[2],
                  dh_deg=[a*s for a,s in zip(apos, DH_TO_APOS)])
    if not jog:
        return result

    def displacements(paths):
        measured = []
        for _, _, end in paths:
            if isinstance(end, str):
                measured.append(end)
            else:
                q, _ = reference(apos_from_counts(end, zeros))
                measured.append([b-a for a,b in zip(p,q)])
        return measured

    result["current"] = displacements(current)
    if profile.zeros:
        _, legacy = probe(raw, (), True)
        result["legacy"] = displacements(legacy)
    return result


def report(profile, jog):
    print(f"{profile.station} · {profile.source} · 仅离线")
    if profile.zeros:
        print("zero_deg =", json.dumps(profile.zeros))
    print("只用同一台机械臂、相同静止姿态的独立读数。单组反算不能验证方向或实际精度。")
    for i, (raw, expected) in enumerate(profile.samples, 1):
        info = analyze_sample(profile, i, jog)
        zeros, p = info["zero_deg"], info["xyz"]
        print(f"\n样本 {i} · raw", *raw)
        print("面板角 °       ", numbers(info["q"]))
        print("课程 DH 角 °   ", numbers(info["dh_deg"]))
        print("法兰 XYZ mm    ", numbers(p), "  法兰 +Z 单位向量", numbers(info["flange_z"]))
        print("独立正解差 mm  ", f"{math.dist(p,info['pose'][:3]):.9f}")
        if expected is not None:
            print("APOS 残差 °    ", numbers(discrepancy(raw, zeros, expected)), "（逐轴取最近整圈）")
        def describe(d):
            return "无法规划 · "+d if isinstance(d, str) else numbers(d)
        for k, delta in enumerate(info.get("current", [])):
            name = ("+X", "-X", "+Y", "-Y", "+Z", "-Z")[k]
            legacy = "  旧表指令 "+describe(info["legacy"][k]) if "legacy" in info else ""
            print(f"{name} 1 mm 模型位移", describe(delta), legacy)
    if jog and not profile.samples:
        raise ValueError("六向测试至少需要一组 actual_counts。")
    if jog:
        print("以上只检验给定零点下的模型轨迹。模型相符不能证明零点与现场机械臂相符。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="离线反算六轴零点，按原始计数回放法兰位姿。")
    parser.add_argument("file", type=Path, help="标定 JSON 文件")
    parser.add_argument("--jog", action="store_true", help="从每组原始计数分别模拟 XYZ 正负 1 mm")
    args = parser.parse_args()
    try:
        report(read_profile(args.file), args.jog)
    except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
        parser.error(str(exc))
