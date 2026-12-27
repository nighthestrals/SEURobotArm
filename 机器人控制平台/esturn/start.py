"""Optional ESTURN front end for SEURobotArm v1.0. No independent controller."""
import hashlib
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/citrus.svg": ("citrus.svg", "image/svg+xml"),
    "/gyh.png": ("gyh.png", "image/png"),
}
for suffix, names, kind in [
    ("js", "panel projects editor manual drawing robot_view points preview studio gyh-lines gyh workspace", "javascript"),
    ("css", "studio gyh workspace drive", "css"),
]:
    for stem in names.split():
        name = stem + "." + suffix
        ASSETS["/" + name] = (name, "text/" + kind + "; charset=utf-8")


def match_version(manifest, actual):
    # The preview API and its clients must come from one complete revision.
    for name, changes in manifest["versions"].items():
        if actual == {**manifest["common"], **changes}:
            return name
    return None


def check():
    if sys.version_info < (3, 8):
        raise SystemExit("需要 Python 3.8 或更新版本。")
    manifest = json.loads((HERE / "upstream.json").read_text(encoding="utf-8"))
    required = set(manifest["common"])
    for changes in manifest["versions"].values():
        required.update(changes)
    missing, actual = [], {}
    for name in sorted(required):
        path = ROOT / name
        if not path.is_file():
            missing.append(name)
        else:
            actual[name] = hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
    version = match_version(manifest, actual)
    # Older supported releases predate the offline drawing assets.
    for name, expected in manifest.get("assets", {}).get(version, {}).items():
        path = ROOT / name
        if not path.is_file():
            missing.append(name)
        elif hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest() != expected:
            raise SystemExit("手绘资源版本不匹配，请使用完整的同版安装包。" + name)
    for name, _ in ASSETS.values():
        if not (HERE / name).is_file():
            missing.append("esturn/" + name)
    if not (ROOT / "dh-reference.jpg").is_file():
        missing.append("dh-reference.jpg")
    if missing:
        raise SystemExit("未找到文件 " + ", ".join(missing))
    if not version:
        for label, changes in manifest["versions"].items():
            expected = {**manifest["common"], **changes}
            different = sorted(k for k, digest in actual.items() if expected.get(k) != digest)
            print("与", label, "不同的文件", ", ".join(different), file=sys.stderr)
        raise SystemExit("未启动。请使用完整的同版平台，避免混用不同版本的文件。")
    print(f"ESTURN UI · 已匹配 SEURobotArm {version} 接口与源文件。未检查总线或硬件。")
    binary = ROOT / ("panel_sim.exe" if os.name == "nt" else "panel_engine")
    if not binary.is_file() or not os.access(binary, os.X_OK):
        raise SystemExit("未找到可执行的原版内核 " + binary.name + "。请使用完整安装包或按上游说明编译。")
    return version in manifest["legacy_tool_versions"]


def handler(base, legacy_tool=False):
    class EsturnHandler(base):
        def do_GET(self):
            if self.path not in ASSETS:
                return super().do_GET()
            if not self.allowed():
                return self.respond(403, {"error": "仅允许本机访问。"})
            name, mime = ASSETS[self.path]
            data = (HERE / name).read_bytes()
            if self.path == "/":
                if hasattr(self, "render_index"):
                    data = self.render_index(data)
                else:
                    data = data.replace(b"__PANEL_KEY__", self.server.key.encode())
                if legacy_tool:
                    # Older controllers interlock DO0/DO1. Keep their buttons on that pair.
                    data = data.replace(b"<html ", b"<html data-legacy-tool ", 1)
            self.respond(200, data, mime)
    return EsturnHandler


def main():
    legacy_tool = check()
    sys.path.insert(0, str(ROOT))
    import panel_server
    if sys.argv[1:] == ["--check"]:
        if hasattr(panel_server, "model_signs"):
            print("面板角到实验二 DH 角的方向系数", panel_server.model_signs().decode("ascii"))
        return
    # Keep the original argument checks, bind address, POST methods and teardown.
    panel_server.Handler = handler(panel_server.Handler, legacy_tool)
    panel_server.main()


if __name__ == "__main__":
    main()
