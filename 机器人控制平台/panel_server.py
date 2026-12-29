"""Loopback web interface for the lab arm. Uses only the Python standard library."""
import argparse
from collections import deque
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import threading
import time
import webbrowser

import calibration
from ethercat_link import prepare_link
from program import Program, MOTIONS, WORKPIECE_PORTS, compile_program, check_io, point_text, number, needs_servo, preview_rows

ROOT = Path(__file__).resolve().parent
LEASE_SECONDS = 4.0
STALE_SECONDS = 1.0
ACK_SECONDS = 1.0


BINARY = ROOT / ("panel_sim.exe" if os.name == "nt" else "panel_engine")
PREVIEW_SLOT = threading.BoundedSemaphore(1)


def check_tool_mask():
    # Offline query only. An older engine still interlocks DO0/DO1.
    try:
        result = subprocess.run([str(BINARY), "--tool-mask"], capture_output=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise SystemExit(f"无法检查 {BINARY.name}，请使用完整安装包或重新编译。{exc}") from exc
    expected = sum(1 << port for port in WORKPIECE_PORTS)
    if result.returncode or result.stdout.strip() != str(expected).encode():
        raise SystemExit(f"{BINARY.name} 与 DO8/DO9 工件互锁不匹配，请使用同版内核或重新编译。")


SMART_ASSETS = {
    "/smart.css": ("smart.css", "text/css"),
    **{"/" + name: (name, "text/javascript") for name in
       ("smart.js", "smart_worker.js", "smart_trace.js", "smart_path.js")},
}


def model_signs():
    # Never combine a newly installed UI with a pre-fix motion binary.
    try:
        result = subprocess.run([str(BINARY), "--kinematics"], capture_output=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise SystemExit(f"无法读取 {BINARY.name} 运动学版本。{exc}") from exc
    fields = result.stdout.split()
    if (result.returncode or len(fields) != 7 or fields[0] != b"lab2-flange-v5"
            or any(s not in (b"-1", b"1") for s in fields[1:])):
        raise SystemExit(f"{BINARY.name} 未匹配新版笛卡尔运动学。请解压完整安装包或重新编译内核。")
    required = ["artwork.js", "svgpath.js", "hanzi.json", "ARPHICPL.TXT"]
    required.extend(name for name, _ in SMART_ASSETS.values())
    missing = [name for name in required if not (ROOT / name).is_file()]
    if missing:
        raise SystemExit("缺少绘画资源，请完整解压安装包。" + ", ".join(missing))
    return b",".join(fields[1:])


def preview(data, sample, profile=None):
    """Predict the active branch at the sampled DI. Never talks to the live child."""
    if not sample:
        raise ValueError("预览需要读取当前关节角。")
    motions, trace = [], []
    wait_ms = 0.0
    input_waits = unbounded = 0
    total = 0
    for r, label in preview_rows(compile_program(data), sample):
        if r["type"] == "WAIT":
            wait_ms += r["ms"]
            if not math.isfinite(wait_ms):
                raise ValueError("累计等待时长过大，请检查等待指令。")
        elif r["type"] == "WAITDI":
            input_waits += 1
            if not r["timeout"]:
                unbounded += 1
        trace.append(label)
        if r["type"] in MOTIONS:
            total += len(r["values"])
            if total > 100000 or len(motions) >= 2000:
                raise ValueError("单次预览最多 10 万路点或 2000 段运动，请分段预览。")
            motions.append((r["line"], r))
    result = {"paths": [], "trace": trace, "waitMs": wait_ms,
              "inputWaits": input_waits, "unboundedWaits": unbounded}
    if not motions:
        return result
    # Controller.reserve starts at the last emitted target, whereas the
    # displayed pose and calibration samples always use measured feedback.
    raw = sample.get("target_counts")
    lines = (["# " + " ".join(map(str, calibration.vector(raw, "target_counts", True)))]
             if raw is not None else [point_text([sample["q"]])])
    reference = sample.get("jog_reference")
    if reference and motions[0][1]["type"] in ("JOG", "JOINT"):
        origin = " ".join(str(n) for n in reference["origin"])
        lines.append(f'@ {reference["axis"]} {int(reference["joint"])} {reference["travel"]:.17g} {origin}')
    for _, r in motions:
        values = r["values"]
        lines.append(f"{r['type']} {r['speed']:.17g} {len(values)} " + point_text(values))
    if not PREVIEW_SLOT.acquire(blocking=False):
        raise ValueError("另一条路线正在预览，请稍候。")
    try:
        proc = subprocess.run([str(BINARY), "--preview"] + (profile.args() if profile else []), cwd=ROOT, input="\n".join(lines)+"\n",
                              capture_output=True, encoding="utf-8", timeout=30)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("预览耗时超过 30 秒，请分段预览。") from exc
    finally:
        PREVIEW_SLOT.release()
    paths = [json.loads(line) for line in proc.stdout.splitlines()]
    if proc.returncode or len(paths) != len(motions):
        index, r = motions[min(len(paths), len(motions)-1)]
        raise ValueError(f"第 {index} 行 {r['type']} · " + (proc.stderr.strip() or "预览失败。"))
    for path, (index, row) in zip(paths, motions):
        path.update(index=index, id=row["id"], type=row["type"])
    result["paths"] = paths
    return result


class Panel:
    def __init__(self, hardware, profile=None, replay=None):
        if hardware and (not profile or not profile.hardware or not profile.zeros
                         or profile.samples or replay is not None):
            raise ValueError("实机仅使用本机零点表和实时编码器反馈。")
        if replay is not None and profile is None:
            raise ValueError("回放需要静止样本。")
        self.hardware = hardware
        self.profile = profile
        self.initial_counts = profile.frame(replay) if replay is not None else None
        self.calibration = ({"station": profile.station, "source": profile.source,
                             "zero_deg": profile.zeros, "replay": replay}
                            if profile else None)
        self.lock = threading.RLock()
        self.process = None
        self.linking = self.link_worker = None
        self.owner = None
        self.closing = False
        self.active_time = self.sample_time = 0.0
        self.connected_at = 0.0
        self.command_epoch = 0
        self.command_id = 0
        self.pending = {}
        self.program = None
        self.stopping = self.hold = self.power = None
        self.preparing = None
        self.outcome = {"active": False, "result": "idle"}
        self.sim_inputs = 0
        self.sample = None
        self.events = deque(maxlen=40)
        self.event_id = 0
        self.finished = threading.Event()
        self.watchdog = threading.Thread(target=self.watch, daemon=True)
        self.watchdog.start()

    def note(self, message, level="info"):
        self.event_id += 1
        self.events.append({"id": self.event_id, "time": datetime.now().strftime("%H:%M:%S"),
                            "text": str(message)[:500], "level": level})

    def connect(self, client):
        if self.owner is not None:
            if self.owner == client and not self.closing:
                return
            raise ValueError("控制器正在使用或正在断开。")
        if not BINARY.is_file():
            raise ValueError("缺少控制程序，请先运行对应平台的构建脚本。")
        self.owner = client
        self.stopping = self.hold = self.power = None
        self.preparing = None
        self.outcome = {"active": False, "result": "idle"}
        self.sim_inputs = 0
        self.sample = None
        self.sample_time = 0.0
        self.pending.clear()
        self.active_time = time.monotonic()
        self.command_epoch += 1
        self.closing = False
        try:
            if self.hardware:
                self.note("正在检查 EtherCAT 主站和机器人专用网口。")
                self.linking = threading.Event()
                self.link_worker = threading.Thread(target=self.prepare_hardware,
                                                    args=(self.linking,), daemon=True)
                self.link_worker.start()
            else:
                self.start_engine()
        except (OSError, RuntimeError):
            self.linking = self.link_worker = self.owner = None
            raise

    def prepare_hardware(self, cancel):
        def notify(text):
            with self.lock:
                self.expire_owner(time.monotonic())
                if self.linking is cancel and not cancel.is_set():
                    self.note(text)

        # Keep the HTTP thread and the owner watchdog responsive during a cold boot.
        try:
            prepare_link(notify, cancel)
            with self.lock:
                self.expire_owner(time.monotonic())
                if self.linking is cancel and not cancel.is_set() and not self.finished.is_set():
                    self.start_engine()
                    self.linking = self.link_worker = None
        except (OSError, RuntimeError, ValueError) as exc:
            with self.lock:
                if not cancel.is_set():
                    self.note(f"实机连接未启动。{exc}", "error")
        finally:
            with self.lock:
                if self.linking is cancel:
                    self.linking = self.link_worker = None
                    if not self.process:
                        self.owner = None
                        self.closing = False
                        if cancel.is_set():
                            self.note("通信检查已取消，未启动控制内核。")

    def start_engine(self):
        command = [str(BINARY), "--hardware" if self.hardware else "--simulate"]
        if self.profile:
            command.extend(self.profile.args())
        if self.initial_counts is not None:
            command.extend(["--start-counts", *map(str, self.initial_counts)])
        if self.hardware and os.geteuid() != 0:
            command = ["sudo", "-n", "--"] + command
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, encoding="utf-8", errors="replace",
                                   bufsize=1, cwd=ROOT)
        self.process = process
        self.connected_at = time.monotonic()
        self.note(("连接实机控制器 · " + self.profile.station) if self.hardware else "连接本地模拟器")
        threading.Thread(target=self.read_stream, args=(process, False), daemon=True).start()
        threading.Thread(target=self.read_stream, args=(process, True), daemon=True).start()

    def read_stream(self, proc, error):
        stream = proc.stderr if error else proc.stdout
        try:
            for line in stream:
                line = line.strip()
                if not line:
                    continue
                with self.lock:
                    if proc is not self.process:
                        break
                    if error:
                        self.note(line, "warning")
                        continue
                    try:
                        record = json.loads(line)
                        self.native_message(record)
                    except (ValueError, KeyError, TypeError):
                        self.note("控制程序状态消息无效。", "error")
                        self.disconnect("状态通信异常")
        finally:
            stream.close()
            if not error:
                with self.lock:
                    if self.process is proc and not self.closing:
                        self.disconnect("控制程序已结束")
                code = proc.wait()
                with self.lock:
                    if self.process is proc:
                        self.process = self.owner = self.sample = None
                        self.sample_time = 0.0
                        self.pending.clear()
                        self.closing = False
                        self.note("控制器已断开" if not code else f"控制程序退出，返回码 {code}。请检查上一条诊断。", "error" if code else "info")

    def disconnect(self, reason):
        if self.owner is None or self.closing:
            return
        self.finish("stopped")
        self.stopping = self.hold = self.power = None
        self.preparing = None
        self.closing = True
        self.note(reason)
        if self.linking is not None and not self.process:
            self.linking.set()
            return
        try:
            self.process.stdin.write("quit\n")
            self.process.stdin.flush()
        except (BrokenPipeError, OSError, ValueError):
            pass
        try:
            self.process.stdin.close()
        except OSError:
            pass

    def expire_owner(self, now):
        if self.owner is not None and now - self.active_time >= LEASE_SECONDS:
            self.disconnect("操作页面失联，取消通信检查。" if self.linking is not None
                            else "操作页面失联，控制器正在退出并清零输出。")

    def watch(self):
        while not self.finished.wait(.25):
            with self.lock:
                now = time.monotonic()
                self.expire_owner(now)
                if self.process and self.sample_time and now - self.sample_time > 2.0:
                    self.disconnect("反馈中断，正在关闭控制器。")
                elif self.process and not self.sample_time and now - self.connected_at > 40:
                    self.disconnect("控制器在 40 秒内未返回首帧。")
                elif self.pending and now - next(iter(self.pending.values())) >= ACK_SECONDS:
                    self.disconnect("控制器未确认命令，正在关闭控制器。")

    def snapshot(self, client):
        with self.lock:
            now = time.monotonic()
            self.expire_owner(now)
            if self.owner is not None and client == self.owner and not self.closing:
                self.active_time = now
            age = now - self.sample_time if self.sample_time else None
            return {"mode": "hardware" if self.hardware else "simulate",
                    "calibration": self.calibration,
                    "connected": self.owner is not None, "closing": self.closing,
                    "linking": self.linking is not None,
                    "owner": self.owner == client, "fresh": age is not None and age < STALE_SECONDS,
                    "age_ms": round(age * 1000) if age is not None else None,
                    "program": self.program_status(), "stopping": bool(self.stopping),
                    "command_epoch": self.command_epoch, "sample": self.sample, "events": list(self.events)}

    def program_status(self):
        if self.stopping:
            return {"active": True, "type": "STOP", "reason": "正在停止", "paused": False}
        if self.hold:
            return {"active": True, "type": "HOLD", "token": self.hold["token"],
                    "reason": "连续点动", "paused": False}
        return self.program.status() if self.program else self.outcome

    def finish(self, result, error=None):
        if self.program:
            row = self.program.row or {}
            self.outcome = {"active": False, "result": result, "id": row.get("id"),
                            "count": self.program.count, "type": row.get("type"), "line": row.get("line")}
            self.program = None
            if error:
                self.note(f"第 {row.get('line')} 行 {row.get('type','')} · {error}", "error")
            elif result == "done":
                self.note("执行完成")
            else:
                self.note("已取消后续指令")

    def advance(self):
        if self.program and not self.closing:
            try:
                if not self.program.advance(self.sample, time.monotonic(), self.send, self.note):
                    self.finish("done")
            except (ValueError, OSError) as exc:
                self.finish("error", str(exc))

    def stop(self, op):
        # Reject older HTTP requests even if a release arrived before its hold.
        # The final ACK fences all preceding commands on this ordered stream.
        self.command_epoch += 1
        waiting = (self.preparing is not None or self.power is not None
                   or (self.sample or {}).get("phase") == "enabling"
                   or (self.stopping or {}).get("power_off", False))
        self.power = self.preparing = None
        running = bool(self.program or self.hold or self.stopping)
        self.finish("stopped")
        self.hold = None
        if op == "clear" and running:
            self.send("stop")
        # Stop cancels pending power, but an ordinary motion stop keeps holding torque.
        if waiting and op != "enable":
            self.send("enable 0")
        ticket = self.send("enable 0" if op == "enable" else op)
        self.stopping = {"ticket": ticket, "confirmed": False, "op": op,
                         "power_off": waiting or op == "enable"}

    def handle_feedback(self, record):
        if self.stopping:
            op = self.stopping["op"]
            if (self.stopping["confirmed"] and record["phase"] not in ("moving", "planning", "enabling")
                    and (not self.stopping["power_off"] or (not record["enabled"]
                         and record.get("drive", {}).get("stage", "off") == "off"))
                    and (op != "clear" or not record["outputs"])):
                self.stopping = None
                self.outcome = {"active": False, "result": "stopped"}
                self.note({"enable": "已退使能", "clear": "输出已清零", "stop": "停止已确认"}[op])
            return
        if self.hardware:
            drive = record.get("drive", {})
            stage = drive.get("stage")
            if stage == "enabled" and self.power:
                self.power = self.preparing = None
                self.note("六轴已确认使能")
            elif self.power and (stage in ("off", "disabling", "preparing")
                                 or drive.get("ready_id") != self.power["ready_id"]):
                self.note("使能确认通信中断或就绪状态改变，已取消使能。", "warning")
                self.stop("enable")
                return
        if self.hold and record["completed"] == self.hold["ticket"]:
            self.hold = None
            self.note("连续点动已结束，按住信号已中断。", "warning")
            self.outcome = {"active": False, "result": "stopped"}
        self.advance()

    def native_message(self, record):
        self.expire_owner(time.monotonic())
        kind = record["type"]
        if kind in ("event", "servo"):
            self.note(record["text"], record.get("level", "info"))
            if kind == "servo":
                try:
                    print(self.events[-1]["time"], record["text"], flush=True)
                except (OSError, ValueError):
                    pass  # The browser log remains available if the terminal closed.
        elif kind == "ack":
            ticket = record["id"]
            if ticket not in self.pending:
                raise ValueError("无法匹配命令确认。")
            del self.pending[ticket]
            if self.stopping and self.stopping["ticket"] == ticket:
                if record["ok"]:
                    self.stopping["confirmed"] = True
                else:
                    self.disconnect("停止指令未被接受，正在关闭控制器。")
                return
            if not record["ok"]:
                if ticket == self.preparing or (self.power and ticket == self.power["ticket"]):
                    self.note(record["message"], "error")
                    self.stop("enable")
                elif self.hold and self.hold["ticket"] == ticket:
                    self.hold = None
                    self.note(record["message"], "error")
                elif self.program and self.program.ack == ticket:
                    self.finish("error", record["message"])
                else:
                    self.note(record["message"], "error")
            elif self.program and not self.closing:
                self.program.acknowledge(ticket, self.send)
        elif kind == "failed":
            if self.hold and self.hold["ticket"] == record["id"]:
                self.hold = None
                self.outcome = {"active": False, "result": "error"}
                self.note("连续点动 · " + record["message"], "error")
            elif self.program and self.program.motion == record["id"]:
                self.finish("error", record["message"])
        elif kind == "state":
            if not self.hardware:
                record["inputs"] = self.sim_inputs
            self.sample = record
            self.sample_time = time.monotonic()
            self.handle_feedback(record)

    def send(self, command):
        self.command_id += 1
        self.pending[self.command_id] = time.monotonic()
        try:
            self.process.stdin.write(f"cmd {self.command_id} {command}\n")
            self.process.stdin.flush()
        except (OSError, ValueError) as exc:
            self.disconnect("控制通道已关闭")
            raise ValueError("控制通道已关闭。") from exc
        return self.command_id

    def action(self, client, data):
        op = data.get("op")
        steps = compile_program(data) if op == "run" else None
        with self.lock:
            now = time.monotonic()
            self.expire_owner(now)
            if op == "connect":
                self.connect(client)
                return
            if self.owner is None or self.owner != client:
                raise ValueError("此页面尚未取得控制权。")
            if op == "disconnect":
                self.disconnect("操作员断开连接")
                return
            if self.closing:
                raise ValueError("控制器正在断开。")
            self.active_time = now
            if op in ("stop", "clear") or (op == "enable" and data.get("on") is False):
                if self.linking is not None:
                    self.disconnect("操作员已取消本次连接。")
                else:
                    self.stop(op)
                return
            if self.linking is not None:
                raise ValueError("正在准备通信，请等待首帧反馈。")
            if self.stopping:
                raise ValueError("正在等待停止确认。")
            if data.get("command_epoch") != self.command_epoch:
                raise ValueError("控制状态已改变，请按当前页面重新操作。")
            if not self.sample_time or now - self.sample_time >= STALE_SECONDS:
                raise ValueError("等待有效的控制器反馈。")
            if op == "keep_enable":
                if self.power and data.get("token") == self.power["token"]:
                    self.send(f"keep_enable {self.power['ticket']}")
                return
            if op == "keep":
                if self.hold and data.get("token") == self.hold["token"]:
                    self.send(f"keep {self.hold['ticket']}")
                return
            if self.hold:
                raise ValueError("请先结束连续点动。")
            if op == "sim_di" and not self.hardware:
                check_io(data)
                mask = 1 << data["port"]
                self.sim_inputs = self.sim_inputs | mask if data["on"] else self.sim_inputs & ~mask
                self.sample = dict(self.sample, inputs=self.sim_inputs)
                return
            if op == "pause" and self.program:
                self.program.pause_requested = True
                return
            if op in ("resume", "step") and self.program and self.program.paused:
                self.program.resume(op == "step")
                self.advance()
                return
            if self.program:
                raise ValueError("已有指令在执行，请等待完成或停止。")
            drive = self.sample.get("drive", {})
            if op == "enable" and data.get("on") is True:
                if self.hardware:
                    if data.get("reset") is not True:
                        raise ValueError("请刷新实机页面并明确确认复位和准备。")
                    if drive.get("stage") != "off" or self.preparing or self.sample["enabled"]:
                        raise ValueError("请等驱动退使能完成，或检查实机内核版本。")
                    self.preparing = self.send("enable 1")
                    self.note("已请求六轴复位并准备，等待反馈。就绪后单击「确认使能」。")
                else:
                    self.send("enable 1")
            elif op == "confirm_enable":
                key, token = data.get("ready_id"), data.get("token")
                if (not self.hardware or not self.preparing or self.power
                        or drive.get("stage") != "ready" or type(key) is not int or key <= 0
                        or drive.get("ready_id") != key or not isinstance(token, str) or not 0 < len(token) <= 80):
                    raise ValueError("就绪状态已改变，请重新确认。")
                ticket = self.send(f"confirm_enable {key}")
                self.power = {"ticket": ticket, "ready_id": key, "token": token}
                self.note("已收到使能确认，等待六轴上电反馈。再次点击可取消。")
            elif op == "out":
                check_io(data)
                if not self.sample["io_ready"]:
                    raise ValueError("数字 I/O 尚未就绪。")
                self.send(f"out {data['port']} {int(data['on'])}")
            elif op == "hold":
                kind, axis, sign = data.get("kind"), data.get("axis"), data.get("sign")
                speed, token = data.get("speed"), data.get("token")
                if (kind not in ("JOG", "JOINT") or type(axis) is not int or not 0 <= axis < 6
                        or type(sign) is not int or sign not in (-1, 1) or not number(speed)
                        or speed <= 0 or not isinstance(token, str) or not 0 < len(token) <= 80):
                    raise ValueError("连续点动的轴、方向、速度或会话无效。")
                if self.sample["phase"] != "idle" or not self.sample["enabled"]:
                    raise ValueError("请等待使能完成和运动空闲。")
                ticket = self.send(f"hold {kind} {axis} {sign} {speed:.17g}")
                self.hold = {"ticket": ticket, "token": token}
                self.note("连续点动 " + (f"J{axis+1}" if kind == "JOINT" else "XYZABC"[axis])
                          + (" +" if sign > 0 else " −"))
            elif op == "run":
                if (self.preparing or self.power or self.sample["phase"] not in ("idle", "disabled")
                        or drive.get("stage") == "disabling"):
                    raise ValueError("请等待控制器空闲。")
                if needs_servo(steps) and not self.sample["enabled"]:
                    raise ValueError("含运动的程序需要先使能伺服。")
                self.program = Program(steps, data.get("single") is True)
                self.advance()
            else:
                raise ValueError("操作无效或当前状态不支持此操作。")

    def close(self):
        with self.lock:
            self.finished.set()
            self.disconnect("服务关闭")
            proc, worker = self.process, self.link_worker
        if worker:
            worker.join(timeout=5)
        if proc:
            proc.wait()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def respond(self, status, body, mime="application/json; charset=utf-8"):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (OSError, ConnectionError):
            pass

    def allowed(self):
        port = self.server.server_port
        host = self.headers.get("Host", "")
        return host in (f"127.0.0.1:{port}", f"localhost:{port}") and self.headers.get("Origin", "http://"+host) == "http://"+host

    def client(self):
        client = self.headers.get("X-Panel-Client", "")
        if self.allowed() and re.fullmatch(r"[a-zA-Z0-9-]{16,64}",client) and secrets.compare_digest(self.headers.get("X-Panel-Key",""),self.server.key):
            return client
        self.respond(403, {"error":"无效的操作页面。请从本机地址重新打开。"})
        return None

    def render_index(self, data):
        data = data.replace(b"__PANEL_KEY__", self.server.key.encode())
        return data.replace(b"<html ", b'<html data-dh-signs="' + self.server.dh_signs + b'" ', 1)

    def do_GET(self):
        if not self.allowed():
            return self.respond(403, {"error":"仅允许本机访问。"})
        if self.path == "/favicon.ico":
            return self.respond(204, b"", "image/x-icon")
        if self.path == "/api/state":
            client = self.client()
            if client:
                self.respond(200, self.server.panel.snapshot(client))
            return
        assets = {**SMART_ASSETS, "/": ("index.html", "text/html"), "/panel.css": ("panel.css", "text/css"),
                  "/panel.js": ("panel.js", "text/javascript"),
                  "/robot_view.js": ("robot_view.js", "text/javascript"),
                  "/drawing.css": ("drawing.css", "text/css"),
                  "/artwork.js": ("artwork.js", "text/javascript"),
                  "/svgpath.js": ("svgpath.js", "text/javascript"),
                  "/hanzi.json": ("hanzi.json", "application/json"),
                  "/ARPHICPL.TXT": ("ARPHICPL.TXT", "text/plain"),
                  "/drawing.js": ("drawing.js", "text/javascript"),
                  "/editor.css": ("editor.css", "text/css"),
                  "/projects.js": ("projects.js", "text/javascript"),
                  "/manual.js": ("manual.js", "text/javascript"),
                  "/calibration.css": ("calibration.css", "text/css"),
                  "/calibration.js": ("calibration.js", "text/javascript"),
                  "/editor.js": ("editor.js", "text/javascript"),
                  "/dh-reference.jpg": ("dh-reference.jpg", "image/jpeg")}
        if self.path not in assets:
            return self.respond(404, {})
        name,mime = assets[self.path]
        content = (ROOT/name).read_bytes()
        if self.path == "/":
            content = self.render_index(content)
        self.respond(200, content, mime+"; charset=utf-8" if mime.startswith("text/") else mime)

    def do_POST(self):
        if self.path not in ("/api/action", "/api/preview", "/api/check", "/api/calibration"):
            return self.respond(404,{})
        client = self.client()
        if not client:
            return
        try:
            n = int(self.headers.get("Content-Length","0"))
            if not 0 < n <= 12 * 1024 * 1024 or self.headers.get_content_type() != "application/json":
                raise ValueError("请求格式无效。")
            data = json.loads(self.rfile.read(n))
            if not isinstance(data,dict):
                raise ValueError("无效命令。")
            if self.path == "/api/calibration":
                if self.server.panel.hardware:
                    raise ValueError("请在本地模拟器中使用离线标定。")
                profile = calibration.parse_profile(data)
                if len(profile.samples) != 1:
                    raise ValueError("网页一次核对一组静止样本。")
                if not PREVIEW_SLOT.acquire(blocking=False):
                    raise ValueError("离线计算繁忙，请稍后重试。")
                try:
                    return self.respond(200, calibration.analyze_sample(profile, 1))
                except subprocess.TimeoutExpired as exc:
                    raise ValueError("离线计算超时。") from exc
                finally:
                    PREVIEW_SLOT.release()
            if self.path == "/api/check":
                compile_program(data)
            elif self.path == "/api/preview":
                state = self.server.panel.snapshot(client)
                if not state["fresh"] or state["closing"]:
                    raise ValueError("请先连接控制器以读取起点。")
                return self.respond(200, preview(data, state["sample"], self.server.panel.profile))
            else:
                self.server.panel.action(client,data)
        except (ValueError, TypeError, OSError, OverflowError, RecursionError) as exc:
            return self.respond(400,{"error":str(exc)})
        self.respond(200,{"ok":True})


def main():
    parser=argparse.ArgumentParser(description="六轴机器人操作台")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--hardware", action="store_true", help="使用 Linux EtherCAT 总线和本机零点表")
    mode.add_argument("--check-station", action="store_true", help="离线核对实机零点，不打开总线")
    parser.add_argument("--port",type=int,default=8770)
    parser.add_argument("--open",action="store_true",help="启动默认浏览器")
    parser.add_argument("--calibration", type=Path, help="模拟器离线标定 JSON")
    parser.add_argument("--replay", type=int, help="从标定文件的第 N 组原始计数启动模拟器")
    args=parser.parse_args()
    station = args.hardware or args.check_station
    if station and (args.calibration or args.replay is not None):
        parser.error("实机配置不接受离线标定文件或回放帧。")
    if args.replay is not None and not args.calibration:
        parser.error("--replay 需要配合 --calibration 标定文件。")
    try:
        if station:
            profile = calibration.read_hardware_profile(ROOT / "hardware.local.json")
        else:
            profile = calibration.read_profile(args.calibration) if args.calibration else None
        if args.replay is not None:
            profile.frame(args.replay)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    if profile and not station:
        print(f"离线标定 · {profile.station} · {profile.source}", flush=True)
    if args.hardware and sys.platform != "linux":
        parser.error("实机模式须在 Linux 工控机运行。")
    if not 0 < args.port <= 65535:
        parser.error("端口范围为 1 至 65535。")
    check_tool_mask()
    signs = model_signs()
    if station:
        # Validate the installed binary against the same immutable profile
        # that will be handed to the controller and all preview processes.
        try:
            raw = [round(z / calibration.DEG) for z in profile.zeros]
            loaded, _ = calibration.probe(raw, profile.zeros)
        except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
            parser.error(f"离线核对实机零点失败。{exc}")
        if tuple(loaded["zero_deg"]) != profile.zeros:
            parser.error("内核读取的六轴零点与实机配置不一致。")
        print(f"实机工位 · {profile.station} · J1 至 J6 零点（°）", *profile.zeros, flush=True)
        if args.check_station:
            print("实机配置已通过离线核对。未连接 EtherCAT，未验证机械零位。")
            return
    try:
        server=ThreadingHTTPServer(("127.0.0.1",args.port),Handler)
    except OSError as exc:
        parser.exit(1,f"操作台端口不可用：{exc}\n")
    server.dh_signs = signs
    server.key=secrets.token_urlsafe(32)
    server.panel=Panel(args.hardware, profile, args.replay)
    url=f"http://127.0.0.1:{server.server_port}/"
    print(("实机" if args.hardware else "本地模拟") + "操作台  " + url,flush=True)
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        server.panel.close()


if __name__ == "__main__":
    main()
