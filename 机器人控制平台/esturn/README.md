# ESTURN Studio · v1.0 控制平台接入说明

兼容 [SEURobotArm v1.0](https://github.com/nighthestrals/SEURobotArm/commit/92f3808a24d2aaf8806eeaceba79faef04f7f4f9) 和 [合入等待时间预览的版本](https://github.com/nighthestrals/SEURobotArm/commit/c59636c552181563ef758a7df5b98c6fb9dc68fa)。这里的 2.0 指界面版本。控制服务、总线、运动内核和工程格式都沿用上游 v1.0。已做离线测试，实机联调待现场完成。

当前主分支和配套安装包使用 **DO8 吸工件、DO9 放工件**。旧版平台配用本界面时仍按旧内核使用 DO0、DO1。快捷按钮和数字 I/O 页会显示实际编号。切换接线请更新整个平台，并核对旧工程中的 DO 指令和 IF 判断，详见[使用说明](../使用说明.md)。

本次 XYZ 微步、汉字、SVG 和 MovePath 调速整合版需要 `lab2-flange-v5` 内核。请完整解压新版 Windows 或 Linux 包，单独复制 ESTURN 目录不会更新旧运动内核与字库。新内核启动时向三维模型提供角度转换系数，模拟起点 J3 约 −85°。旧工程不会自动换算。坐标约定、回放结果和适用范围见[平台说明](../使用说明.md)。

## 智能绘画

标准布局在左侧选择「智能绘画」，全景布局在上方选择「绘画」。点击「试用 SEU 示例」或选择图片，查看移动路径，再点「预检并生成运动程序」。预检通过后会新建独立工程，保留原程序，不会自动执行。两套面板共用平台根目录下的 `smart.js`、`smart.css`、`smart_worker.js`、`smart_trace.js` 和 `smart_path.js`。仅复制界面到老平台不会带入图片提线功能。详见[智能绘画使用说明](../使用说明.md#智能绘画--图片转-movepath)。

## 完整版和旧版界面扩展

新版直接从解压的 `robot_studio` 目录启动。根目录应包含 `artwork.js`、`svgpath.js`、`hanzi.json` 与 `ARPHICPL.TXT`。如仅为已支持的旧平台替换界面，可按下述方式复制扩展目录，功能取决于对应平台版本。

找到**原版能正常运行**的安装目录。完整解压补丁，把整个 `esturn` 文件夹放到 `panel_server.py` 旁。不要把文件夹里的 JS 散拷到外面。已有同名目录就先保留备份，避免两版混用。先从原界面导出当前工程 JSON，按原流程退出并关闭旧服务。

```text
robot_studio/                 或仓库里的 机器人控制平台/
├── panel_server.py           原版
├── panel_engine              Linux 原版，Windows 对应 panel_sim.exe
├── index.html                原界面
├── …                         保留其他原文件
└── esturn/                   唯一新增目录
    ├── start.py
    ├── start_linux.sh
    ├── start_windows.cmd
    └── …
```

这是单独的界面扩展，依赖原包。Python 3.8+，无需 pip 或 npm。推荐近期 Chrome 或 Edge。使用 DO8、DO9 时请从[主分支目录](https://github.com/nighthestrals/SEURobotArm/tree/main/机器人控制平台)下载对应系统的压缩包并完整解压，包内已含本界面。使用仓库源码的 Linux 环境请先按原说明准备可执行内核。

## 先离线验证

从包含 `panel_server.py` 的目录执行。Windows 双击 `esturn/start_windows.cmd`，或用 `python -B -X utf8 esturn/start.py --open`。Linux 用下面两行，第一行离线检查文件和新版运动学接口，第二行启动模拟。

```bash
python3 -B -X utf8 esturn/start.py --check
bash esturn/start_linux.sh
```

浏览器访问 [本机控制台](http://127.0.0.1:8770/)，核对顶栏显示「本地模拟」。导入本目录的「模拟示例-圆弧回程.json」，切到全景，点「生成轨迹」。在默认模拟起点、100% 倍率下应看到 3 段，约 3.92 秒。可在标准与全景之间切换，检查点位与预览。此处是规划时长，非墙钟耗时。示例仅用于模拟。更多操作见[快捷键表](快捷键.md)。

轨迹回放条显示运动时间。合入 #1 的版本在预览详情中列出固定等待、合计用时和 WaitDI 超时设置。原版 v1.0 只提供运动时间。两种版本均可在「停止」按钮获得焦点时用空格停止。

要复测键盘行为，在已安装 Node.js、Playwright 和 Chrome 的开发环境中，从平台目录运行 `node --test esturn/test_workspace.js`。测试拦截浏览器请求并模拟反馈，不连接实机。

## 工控机接入与回退

实机模式从平台根目录的 `hardware.local.json` 读取六轴零点，首次安装须准备本机配置。先运行 `bash esturn/start_linux.sh --check-station` 离线核对。文件格式与模拟回放的区别见[平台说明](../使用说明.md)。

- 上游实机流程、现场许可和操作要求均按原包的《使用说明.md》执行。此扩展未做实体机械臂验收。先由原操作员核对版本与现场状态。不要同时启动两套实机服务。
- 对已按原流程配置好的 Linux 工控机，只把原启动命令里的 `bash start_linux.sh` 改为 `bash esturn/start_linux.sh`。原有的 `--hardware`、`--port`、SSH 转发及权限设置保持不变。原来的通信预检仍使用原脚本。默认不带 `--hardware` 时只启动模拟。打开网页不会自动连接或使能实机。
- 实机模式保留连接确认、八站检查与取消、复位准备、确认使能、六轴状态字、PDO / SDO 对照、只读限制和停止。状态字旁的 M 表示实际模式。切换布局会关闭键盘点动，连续点动或等待使能确认期间禁止切换。核心错误与操作提示仍在原位置，助手仅补充说明。界面停止不等同于实体急停，轨迹预览不检查现场障碍物。
- **退回原界面**时先按原流程安全结束操作，退出服务，再运行原来的 `bash start_linux.sh` 或 `启动模拟.cmd`。无需恢复任何源文件。同一浏览器、地址、端口、控制模式、工位和零点沿用原工程存储，换环境靠导出和导入迁移。实机、模拟的存储相互独立。

## 遇到不匹配

启动器按 `upstream.json` 对照关键源码和前端文件，忽略 CRLF 与 LF 的差别。公共文件和某一个版本的全部差异文件必须同时匹配。混用不同版本的文件时会列出差异并退出。整合版还校验手绘资源与运动内核接口。离线检查不能证明二进制的来源、总线状态或定位精度。若列出差异，保留实验室当前工作的目录，在同版平台的独立副本中试跑，核实现场改动后再移植。若提示端口占用，先确认原服务已退出。不要禁用检查或用旧模拟器覆盖现场内核。

## 接口边界

`start.py` 对上游页面处理类扩展 GET 静态资源白名单，其余 GET 及全部 POST 沿用原服务，保留本机绑定、来源校验、会话密钥和控制权仲裁。真实设备的连接、使能和点动仍经过上游服务。两套界面共用 `panel_server.py`、运动内核和 `ethercat_link.py`，无需另启后端。
