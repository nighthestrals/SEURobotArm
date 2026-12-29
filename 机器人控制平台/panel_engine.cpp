#include "panel_bus.h"
#include "motion.h"
#include "joint_encoder.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <csignal>
#include <cstdio>
#include <iostream>
#include <iomanip>
#include <locale>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <conio.h>
#include <io.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#endif

namespace {
using Clock = std::chrono::steady_clock;
using Milliseconds = std::chrono::milliseconds;
// Command and sample validity only. A late snapshot is not a bus shutdown request.
constexpr auto sample_max_age = Milliseconds(200);
constexpr auto changeover_time = Milliseconds(50);
constexpr auto hold_timeout = Milliseconds(450);

volatile std::sig_atomic_t interrupted = 0;
void on_signal(int signal) { interrupted = signal; }

void install_signals()
{
    const int signals[] = {SIGINT, SIGTERM
#ifndef _WIN32
                           , SIGHUP, SIGQUIT, SIGTSTP, SIGPIPE
#endif
    };
    for (int signal : signals) {
        if (std::signal(signal, on_signal) == SIG_ERR)
            throw std::runtime_error("无法安装退出信号处理器。");
    }
}

std::string json_string(const std::string& text)
{
    std::string result = "\"";
    const char hex[] = "0123456789abcdef";
    for (unsigned char byte : text) {
        if (byte == '"' || byte == '\\') {
            result += '\\';
            result += static_cast<char>(byte);
        } else if (byte < 32) {
            result += "\\u00";
            result += hex[byte >> 4];
            result += hex[byte & 15];
        } else {
            result += static_cast<char>(byte);
        }
    }
    return result + '"';
}

class Protocol {
public:
    Protocol()
    {
        // The reused IK routines log to std::cout. Reserve the original stdout
        // for the JSON stream and send native diagnostics to stderr.
#ifdef _WIN32
        fd_ = _dup(_fileno(stdout));
        if (fd_ < 0 || _dup2(_fileno(stderr), _fileno(stdout)) < 0)
            throw std::runtime_error("无法打开操作台输出流。");
        const HANDLE pipe = reinterpret_cast<HANDLE>(_get_osfhandle(fd_));
        DWORD mode = PIPE_NOWAIT;
        if (GetFileType(pipe) == FILE_TYPE_PIPE) SetNamedPipeHandleState(pipe, &mode, nullptr, nullptr);
#else
        fd_ = dup(STDOUT_FILENO);
        if (fd_ < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
            throw std::runtime_error("无法打开操作台输出流。");
        const int flags = fcntl(fd_, F_GETFL);
        if (flags < 0 || fcntl(fd_, F_SETFL, flags | O_NONBLOCK) < 0)
            throw std::runtime_error("无法设置操作台输出流。");
#endif
    }

    ~Protocol()
    {
#ifdef _WIN32
        _close(fd_);
#else
        close(fd_);
#endif
    }

    void send(const std::string& json) const
    {
        const std::string line = json + '\n';
#ifdef _WIN32
        const auto written = _write(fd_, line.data(), static_cast<unsigned>(line.size()));
#else
        const auto written = write(fd_, line.data(), line.size());
#endif
        if (written < 0 || static_cast<std::size_t>(written) != line.size())
            throw std::runtime_error("操作台输出连接中断或来不及读取。");
    }

    void event(bool error, const std::string& message) const
    {
        send(std::string("{\"type\":\"event\",\"level\":\"") + (error ? "error" : "info")
             + "\",\"text\":" + json_string(message) + '}');
    }

    void acknowledge(std::uint64_t id, const std::string& error = {}) const
    {
        if (id == 0) return;
        send("{\"type\":\"ack\",\"id\":" + std::to_string(id)
             + ",\"ok\":" + (error.empty() ? "true" : "false")
             + ",\"message\":" + json_string(error) + '}');
    }

private:
    int fd_ = -1;
};

// 0 means no bytes are available, -1 means the command connection closed.
int read_input(char* bytes, unsigned capacity, int timeout_ms)
{
#ifdef _WIN32
    const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (input == INVALID_HANDLE_VALUE || input == nullptr) return -1;
    if (GetFileType(input) == FILE_TYPE_PIPE) {
        DWORD available = 0;
        if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) {
            if (GetLastError() == ERROR_BROKEN_PIPE) return -1;
            throw std::runtime_error("无法读取操作台命令管道。");
        }
        if (!available) {
            std::this_thread::sleep_for(Milliseconds(timeout_ms));
            return 0;
        }
        capacity = std::min(capacity, static_cast<unsigned>(available));
    } else if (GetFileType(input) == FILE_TYPE_CHAR) {
        if (!_kbhit()) {
            std::this_thread::sleep_for(Milliseconds(timeout_ms));
            return 0;
        }
        const int key = _getch();
        if (key == 26) return -1;
        if (key == 0 || key == 224) {
            (void)_getch();
            return 0;
        }
        bytes[0] = static_cast<char>(key == '\r' ? '\n' : key);
        return 1;
    }
    DWORD count = 0;
    if (!ReadFile(input, bytes, capacity, &count, nullptr)) {
        if (GetLastError() == ERROR_BROKEN_PIPE) return -1;
        throw std::runtime_error("无法读取操作台命令。");
    }
#else
    pollfd input{STDIN_FILENO, POLLIN, 0};
    const int ready = poll(&input, 1, timeout_ms);
    if (!ready || (ready < 0 && errno == EINTR)) return 0;
    if (ready < 0 || (input.revents & (POLLERR | POLLNVAL)))
        throw std::runtime_error("无法读取操作台命令管道。");
    if (input.revents & POLLHUP) return -1;
    const auto count = read(STDIN_FILENO, bytes, capacity);
    if (count < 0 && (errno == EINTR || errno == EAGAIN)) return 0;
    if (count < 0) throw std::runtime_error("无法读取操作台命令。");
#endif
    return count ? static_cast<int>(count) : -1;
}

enum class CommandKind { empty, invalid, enable, confirm_enable, keep_enable, stage, move, hold, keep, output, clear, stop, quit };
struct Command {
    CommandKind kind = CommandKind::empty;
    std::uint64_t id = 0, hold_id = 0;
    int index = 0, value = 0;
    double speed = 0;
    std::string motion;
    std::vector<Pose> points;
};

// Bounded chunks keep the control channel responsive during a long path upload.
// No chunk can trigger motion. Only the final count-checked "move" starts a plan.
Command parse(const std::string& line)
{
    std::istringstream in(line);
    in.imbue(std::locale::classic());
    std::string verb, extra;
    Command c;
    if (!(in >> verb)) return c;
    c.kind = CommandKind::invalid;
    if (verb == "quit" && !(in >> extra)) { c.kind = CommandKind::quit; return c; }
    if (verb != "cmd" || !(in >> c.id >> verb) || !c.id) return c;
    if (verb == "stage" && (in >> c.index >> c.value) && c.index >= 0
            && c.value > 0 && c.value <= 16) {
        c.points.resize(c.value);
        for (auto& point : c.points)
            for (double& x : point) if (!(in >> x) || !std::isfinite(x)) return c;
        c.kind = CommandKind::stage;
    } else if (verb == "move" && (in >> c.motion >> c.speed >> c.value)
               && std::isfinite(c.speed) && c.speed > 0 && c.value > 0) {
        c.kind = CommandKind::move;
    } else if (verb == "hold" && (in >> c.motion >> c.index >> c.value >> c.speed)
               && (c.motion == "JOG" || c.motion == "JOINT") && c.index >= 0 && c.index < 6
               && (c.value == 1 || c.value == -1) && std::isfinite(c.speed) && c.speed > 0) {
        c.kind = CommandKind::hold;
    } else if (verb == "keep" && (in >> c.hold_id) && c.hold_id && c.hold_id != c.id) {
        c.kind = CommandKind::keep;
    } else if (verb == "confirm_enable" && (in >> c.hold_id) && c.hold_id) {
        c.kind = CommandKind::confirm_enable;
    } else if (verb == "keep_enable" && (in >> c.hold_id) && c.hold_id) {
        c.kind = CommandKind::keep_enable;
    } else if (verb == "enable" && (in >> c.value) && (c.value == 0 || c.value == 1)) {
        c.kind = CommandKind::enable;
    } else if (verb == "out" && (in >> c.index >> c.value) && c.index >= 0 && c.index < 16
               && (c.value == 0 || c.value == 1)) {
        c.kind = CommandKind::output;
    } else if (verb == "stop") c.kind = CommandKind::stop;
    else if (verb == "clear") c.kind = CommandKind::clear;
    if (in >> extra) c.kind = CommandKind::invalid;
    return c;
}

class Input {
public:
    bool receive(std::vector<Command>& batch)
    {
        char bytes[512];
        for (int read = 0; read < 8; ++read) {
            const int count = read_input(bytes, sizeof(bytes), read ? 0 : 5);
            if (count < 0) return false;
            if (!count) break;
            for (int i = 0; i < count; ++i) {
                const char byte = bytes[i];
                if (byte == '\n') {
                    Command command;
                    if (invalid_) command.kind = CommandKind::invalid;
                    else command = parse(line_);
                    batch.push_back(command);
                    line_.clear();
                    invalid_ = false;
                } else if (!byte || line_.size() >= 4096) {
                    invalid_ = true;
                } else if (!invalid_) {
                    line_ += byte;
                }
            }
        }
        return true;
    }

private:
    std::string line_;
    bool invalid_ = false;
};

enum class Phase { disabled, enabling, idle, planning, moving, fault };
struct Snapshot {
    PanelSample sample{};
    Frame target{};
    JogReference jog{};
    Clock::time_point received{};
    Phase phase = Phase::disabled;
    std::uint16_t sent_outputs = 0;
    std::uint64_t ticket = 0, completed = 0, step = 0, duration = 0;
    std::uint64_t interrupted_motion = 0;
    const char* error = nullptr;
};

bool fresh(const Snapshot& snapshot, Clock::time_point now)
{
    return snapshot.received != Clock::time_point{} && now - snapshot.received < sample_max_age;
}

const char* sdo_state(SdoState state)
{
    static const char* names[] = {"pending","ok","timeout","error","unavailable","stale"};
    return names[int(state)];
}

void write_sdo(std::ostream& out, const SdoValue& v)
{
    out << "{\"state\":\"" << sdo_state(v.state) << "\",\"value\":";
    if (v.state == SdoState::ok)
        out << v.value << ",\"age_ms\":" << v.age_ms;
    else
        out << "null,\"age_ms\":null";
    out << "}";
}

void write_readback(std::ostream& out, const DriveFeedback& d)
{
    out << ",\"pdo\":" << d.pdo << ",\"mode_cmd\":[";
    for (int i=0; i<6; ++i) out << (i ? "," : "") << int(d.mode_cmd[i]);
    out << "],\"sdo\":[";
    for (int i=0; i<6; ++i) {
        const auto& axis = d.sdo[i];
        out << (i ? "," : "") << "{\"control\":";
        write_sdo(out,axis.control);
        out << ",\"mode\":";
        write_sdo(out,axis.mode);
        out << ",\"error\":";
        write_sdo(out,axis.error);
        out << "}";
    }
    out << "]";
}

void log_sdo(std::ostream& out, const SdoValue& v, bool mode = false)
{
    static const char* names[] = {"待回","有效","超时","失败","不可用","过期"};
    if (v.state != SdoState::ok) out << names[int(v.state)];
    else if (mode) out << v.value;
    else out << "0x" << std::hex << std::uppercase << std::setfill('0')
             << std::setw(4) << v.value << std::dec;
}

// Formatting and pipe writes must never run on the 1 kHz bus thread.
void drain_drive_trace(DriveTrace& trace, const Protocol& protocol)
{
    DriveRecord item;
    while (trace.pop(item)) {
        static const char* names[] = {"模拟", "未使能", "故障复位", "等待就绪", "六轴就绪",
                                      "请求上电", "请求使能", "使能已确认", "退使能"};
        const auto& d = item.feedback;
        std::ostringstream out;
        out << "八站 OP · +" << item.elapsed_ms << "ms · " << names[int(d.stage)];
        if (item.failed) out << "中止";
        out << " · PDO 0x6040=0x" << std::hex << std::uppercase << std::setfill('0')
            << std::setw(4) << item.control << " · 0x6041";
        for (std::size_t i = 0; i < d.status.size(); ++i)
            out << " J" << i + 1 << "=0x" << std::setw(4) << d.status[i];
        out << std::dec << " · 0x6061";
        for (const auto mode : d.modes) out << ' ' << int(mode);
        out << " · SDO 0x6040";
        int matched = 0, compared = 0;
        for (int i = 0; i < 6; ++i) {
            const auto& v = d.sdo[i].control;
            out << " J" << i + 1 << ":";
            log_sdo(out,v);
            if (v.state == SdoState::ok) {
                ++compared;
                if (v.value == item.control) ++matched;
                else out << "≠";
            }
        }
        out << " · 有效" << compared << "/6 一致" << matched << "/6 · 0x6060(PDO/SDO)";
        for (int i = 0; i < 6; ++i) {
            out << ' ' << int(d.mode_cmd[i]) << '/';
            log_sdo(out,d.sdo[i].mode,true);
        }
        out << " · SDO 0x603F";
        for (const auto& axis : d.sdo) {
            out << ' ';
            log_sdo(out,axis.error);
        }
        protocol.send(std::string("{\"type\":\"servo\",\"level\":\"") +
                      (item.failed ? "error" : "info") + "\",\"text\":" + json_string(out.str()) + "}");
    }
}

void publish(const Protocol& protocol, const Snapshot& s)
{
    static const char* phases[] = {"disabled","enabling","idle","planning","moving","fault"};
    const auto& sample = s.sample;
    const Pose pose = feedback_pose(sample.actual);
    std::ostringstream json;
    json.imbue(std::locale::classic());
    json << std::boolalpha << std::fixed << std::setprecision(7)
         << "{\"type\":\"state\",\"enabled\":" << sample.enabled
         << ",\"io_ready\":" << sample.io_ready << ",\"phase\":\"" << phases[int(s.phase)]
         << "\",\"ticket\":" << s.ticket << ",\"completed\":" << s.completed
         << ",\"step\":" << s.step << ",\"duration\":" << s.duration << ",\"q\":[";
    for (int i=0;i<6;++i) json << (i ? "," : "") << joint_encoder::degrees(i,sample.actual[i]);
    // Publish the sampled input and the corresponding planner target together.
    // These are snapshots at the panel rate, not a 1 kHz drive trace.
    json << "],\"actual_counts\":[";
    for (int i=0;i<6;++i) json << (i ? "," : "") << sample.actual[i];
    json << "],\"target_counts\":[";
    for (int i=0;i<6;++i) json << (i ? "," : "") << s.target[i];
    json << "],\"pose\":[";
    for (int i=0;i<6;++i) json << (i ? "," : "") << pose[i];
    json << "],\"xyz\":[" << pose[0] << ',' << pose[1] << ',' << pose[2]
         << "],\"outputs\":" << unsigned(sample.outputs) << ",\"inputs\":";
    if (sample.io_ready) json << unsigned(sample.inputs);
    else json << "null";
    if (s.jog.axis >= 0 && s.target == s.jog.endpoint) {
        json << ",\"jog_reference\":{\"axis\":" << s.jog.axis << ",\"joint\":" << s.jog.joint
             << ",\"travel\":" << std::defaultfloat << std::setprecision(17) << s.jog.travel
             << std::fixed << std::setprecision(7) << ",\"origin\":[";
        for (int j=0; j<6; ++j) json << (j ? "," : "") << s.jog.origin[j];
        json << "]}";
    }
    const auto& drive = sample.drive;
    if (drive.stage != DriveStage::simulated) {
        static const char* stages[] = {"simulated","off","resetting","preparing","ready","switching",
                                       "enabling","enabled","disabling"};
        json << ",\"drive\":{\"stage\":\"" << stages[int(drive.stage)]
             << "\",\"ready_id\":" << drive.ready_id << ",\"status\":[";
        for (int i=0; i<6; ++i) json << (i ? "," : "") << drive.status[i];
        json << "],\"modes\":[";
        for (int i=0; i<6; ++i) json << (i ? "," : "") << int(drive.modes[i]);
        json << "]";
        write_readback(json,drive);
        json << "}";
    }
    json << '}';
    protocol.send(json.str());
}

// One producer (planner), one consumer (bus tick). The producer waits for
// space, never the consumer. A new press gets its own queue and deadline.
struct Hold {
    Hold(int axis, int sign) : axis(axis), sign(sign) {}
    const int axis, sign;
    Clock::time_point deadline{}; // guarded by the controller mutex
    std::atomic<bool> closed{false};
    std::array<Frame,128> frames;
    std::atomic<unsigned> read{0}, written{0};

    bool push(const Frame& frame, const std::atomic<std::uint64_t>& current, std::uint64_t ticket) {
        const unsigned w = written.load();
        while (current == ticket && !closed) {
            if (w - read.load() < frames.size()) {
                frames[w % frames.size()] = frame;
                written = w+1;
                return true;
            }
            std::this_thread::sleep_for(Milliseconds(2));
        }
        return false;
    }
    bool pop(Frame& target) {
        const unsigned r = read.load();
        if (r == written.load()) return false;
        target = frames[r % frames.size()];
        read = r+1;
        return true;
    }
};

struct Plan {
    JogReference jog;
    Frame start{};
    std::uint64_t ticket = 0;
    std::string kind, error;
    double speed = 0;
    std::vector<Pose> points;
    std::vector<Frame> path;
    std::shared_ptr<Hold> hold;
};

class Planner {
public:
    Planner() : thread_([this]{ run(); }) {}
    ~Planner() {
        {
            std::lock_guard<std::mutex> guard(mutex_);
            stopping_ = true;
            current_ = 0;
        }
        ready_.notify_one();
        thread_.join();
    }
    void schedule(std::unique_ptr<Plan> plan) {
        {
            std::lock_guard<std::mutex> guard(mutex_);
            current_ = plan->ticket;
            pending_ = std::move(plan);
        }
        ready_.notify_one();
    }
    void cancel() {
        std::lock_guard<std::mutex> guard(mutex_);
        current_ = 0;
        pending_.reset();
        result_.reset();
    }
    std::unique_ptr<Plan> result() {
        std::lock_guard<std::mutex> guard(mutex_);
        return std::move(result_);
    }
private:
    void run() {
        for (;;) {
            std::unique_ptr<Plan> p;
            {
                std::unique_lock<std::mutex> lock(mutex_);
                ready_.wait(lock,[&]{return stopping_ || pending_;});
                if (stopping_) return;
                p = std::move(pending_);
            }
            try {
                if (p->hold) {
                    stream_hold(p->start,p->kind == "JOINT",p->hold->axis,p->hold->sign,p->speed,
                                [&](const Frame& f){ return p->hold->push(f,current_,p->ticket); });
                } else {
                    p->path = p->jog.plan(p->start,p->kind,p->speed,p->points,
                                          [&]{ return current_ != p->ticket; });
                    if (p->path.empty()) throw std::runtime_error("未生成运动轨迹。");
                }
            } catch (const std::exception& e) {
                if (p->hold) p->hold->closed = true;
                p->error = e.what();
            }
            std::lock_guard<std::mutex> guard(mutex_);
            if (current_ == p->ticket) result_ = std::move(p);
        }
    }
    std::mutex mutex_;
    std::condition_variable ready_;
    std::atomic<std::uint64_t> current_{0};
    bool stopping_ = false;
    std::unique_ptr<Plan> pending_, result_;
    std::thread thread_;
};

class Controller {
public:
    // The 1 ms thread only copies frames. It never allocates, computes IK or waits for HTTP.
    void tick(const PanelSample& sample, PanelCommand& command) {
        std::unique_lock<std::mutex> lock(mutex_,std::try_to_lock);
        command.repeat = !lock.owns_lock();
        if (command.repeat) return;
        const bool was_enabled = state_.sample.enabled;
        const auto received = Clock::now();
        // A real gap between samples must not restart a buffered motion on recovery.
        // Keep the last target. The protocol thread reports the interrupted ticket.
        const bool interrupted = !fresh(state_, received);
        if (interrupted) {
            state_.jog = {};
            pending_jog_ = {};
        }
        if (interrupted && (state_.phase == Phase::moving || state_.phase == Phase::planning)) {
            state_.interrupted_motion = state_.ticket;
            if (hold_) hold_->closed = true;
            state_.phase = Phase::idle;
            state_.ticket = state_.step = state_.duration = 0;
        }
        state_.sample = sample;
        state_.received = received;
        // A waiting preparation never grants power. A separate live press
        // must match this exact, uninterrupted ready period.
        if (power_ticket_) {
            if (state_.received >= power_deadline_ ||
                    (!sample.enabled && sample.drive.ready_id != power_ready_id_)) {
                cancel_power();
            } else if (sample.enabled) {
                power_ticket_ = power_ready_id_ = 0;
            }
        }
        if (enable_ && was_enabled && !sample.enabled) {
            state_.error = "伺服意外退出使能。";
            state_.phase = Phase::fault;
        }
        if (!state_.error) {
            if (!enable_ || !sample.enabled || !was_enabled) {
                state_.target = sample.actual;
                state_.phase = !enable_ ? Phase::disabled : (sample.enabled ? Phase::idle : Phase::enabling);
            } else if (hold_ && (state_.phase == Phase::planning || state_.phase == Phase::moving)) {
                if (!hold_->closed && state_.received >= hold_->deadline) {
                    hold_->closed = true;
                    state_.completed = state_.ticket;
                    state_.phase = Phase::idle;
                } else if (!hold_->closed) {
                    if (state_.phase == Phase::planning && hold_->written >= 32)
                        state_.phase = Phase::moving;
                    if (state_.phase == Phase::moving) {
                        if (hold_->pop(state_.target)) ++state_.step;
                        else hold_->closed = true; // freeze until the planner reports failure
                    }
                }
            } else if (state_.phase == Phase::moving) {
                if (state_.step < path_.size()) {
                    state_.target = path_[state_.step++];
                } else {
                    // Commit fractional travel only after a full cycle at the endpoint.
                    state_.jog = pending_jog_;
                    pending_jog_ = {};
                    state_.completed = state_.ticket;
                    state_.phase = Phase::idle;
                }
            }
        }
        command.target = state_.target;
        command.enable = enable_ && !state_.error;
        command.confirm_id = command.enable ? power_ready_id_ : 0;
        command.outputs = sample.io_ready && !state_.error ? outputs_ : 0;
        state_.sent_outputs = command.outputs;
    }
    Snapshot snapshot() {
        std::lock_guard<std::mutex> lock(mutex_);
        return state_;
    }
    void enable(bool value) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (state_.error || enable_ == value) return;
        if (value && (state_.sample.enabled ||
                (state_.sample.drive.stage != DriveStage::simulated &&
                 (state_.sample.drive.stage != DriveStage::off || !fresh(state_, Clock::now())))))
            throw std::runtime_error("请等待退使能完成和最新反馈。");
        if (!value) cancel_power();
        enable_ = value;
        state_.phase = value ? Phase::enabling : Phase::disabled;
        reset_progress();
    }
    void confirm_enable(std::uint64_t ticket, std::uint64_t ready_id) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto now = Clock::now();
        const auto& drive = state_.sample.drive;
        if (!enable_ || state_.error || !fresh(state_,now) || power_ticket_ ||
                drive.stage != DriveStage::ready || !ready_id || drive.ready_id != ready_id)
            throw std::runtime_error("就绪状态已改变，请重新确认。");
        power_ticket_ = ticket;
        power_ready_id_ = ready_id;
        power_deadline_ = now + hold_timeout;
    }
    void keep_enable(std::uint64_t ticket) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto now = Clock::now();
        if (enable_ && !state_.error && ticket && ticket == power_ticket_ &&
                fresh(state_,now) && now < power_deadline_) {
            power_deadline_ = now + hold_timeout;
        }
    }
    void stop_motion() {
        std::lock_guard<std::mutex> lock(mutex_);
        if (state_.phase == Phase::enabling) cancel_power();
        if (state_.phase == Phase::moving || state_.phase == Phase::planning)
            state_.phase = Phase::idle;
        reset_progress();
    }
    void outputs(std::uint16_t value) {
        std::lock_guard<std::mutex> lock(mutex_);
        outputs_ = value;
    }
    void reserve(Plan& plan) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!fresh(state_,Clock::now()) || !state_.sample.enabled || !enable_ || state_.phase != Phase::idle)
            throw std::runtime_error("请等待使能完成和运动空闲。");
        plan.start = state_.target;
        if (!plan.hold) plan.jog = state_.jog;
        state_.jog = {};
        hold_ = plan.hold;
        if (hold_) hold_->deadline = Clock::now()+hold_timeout;
        state_.ticket = plan.ticket;
        state_.step = state_.duration = 0;
        state_.phase = Phase::planning;
    }
    void keep(std::uint64_t ticket) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto now = Clock::now();
        if (!hold_ || hold_->closed || state_.ticket != ticket || now >= hold_->deadline ||
            !fresh(state_,now) || (state_.phase != Phase::planning && state_.phase != Phase::moving))
            throw std::runtime_error("点动已停止、超时或编号不匹配。");
        hold_->deadline = now+hold_timeout;
    }
    bool start(Plan& p) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (p.hold) {
            if (hold_ != p.hold || (state_.phase != Phase::moving && state_.phase != Phase::planning))
                p.error.clear();
            else {
                // Normal cancellation and expiry have already left this phase.
                if (p.error.empty()) p.error = "点动轨迹缓冲耗尽，已停止。";
                state_.phase = Phase::idle;
            }
            return false;
        }
        if (state_.phase != Phase::planning || state_.ticket != p.ticket) return false;
        if (!fresh(state_,Clock::now())) p.error = "规划结束时总线反馈已中断。";
        if (!p.error.empty()) { state_.phase = Phase::idle; return false; }
        path_.swap(p.path);
        pending_jog_ = p.jog;
        state_.duration = path_.size();
        state_.phase = Phase::moving;
        return true;
    }
private:
    void cancel_power() {
        power_ticket_ = power_ready_id_ = 0;
        enable_ = false;
        state_.phase = Phase::disabled;
    }
    void reset_progress() {
        state_.jog = {};
        pending_jog_ = {};
        if (hold_) hold_->closed = true;
        hold_.reset();
        state_.ticket = state_.step = state_.duration = 0;
    }
    std::mutex mutex_;
    Snapshot state_;
    JogReference pending_jog_;
    bool enable_ = false;
    std::uint64_t power_ticket_ = 0, power_ready_id_ = 0;
    Clock::time_point power_deadline_{};
    std::uint16_t outputs_ = 0;
    std::vector<Frame> path_;
    std::shared_ptr<Hold> hold_;
};

constexpr std::uint16_t tool_pair = (1u << 8) | (1u << 9);
constexpr std::uint16_t vacuum_pair = (1u << 4) | (1u << 5);

class Outputs {
public:
    void set(int port, bool on)
    {
        const auto bit = static_cast<std::uint16_t>(1u << port);
        if (!on) {
            desired_ &= ~bit;
        } else {
            if (bit & tool_pair) desired_ &= ~tool_pair;
            if (bit & vacuum_pair) desired_ &= ~vacuum_pair;
            desired_ |= bit;
        }
    }

    void clear() { desired_ = 0; }
    void cancel_pending(std::uint16_t sent) { desired_ &= sent; }

    std::uint16_t service(const Snapshot& state, Clock::time_point now)
    {
        if (!state.sample.io_ready) clear();
        else if (!fresh(state, now)) {
            // Keep only outputs already sent and observed. OFF and clear still apply,
            // but a pending changeover must not energize on an old sample.
            cancel_pending(state.sample.outputs & state.sent_outputs);
            return desired_;
        }
        std::uint16_t combined = desired_ & ~(tool_pair | vacuum_pair);
        combined |= tool_.service(tool_pair, desired_, state, now);
        combined |= vacuum_.service(vacuum_pair, desired_, state, now);
        return combined;
    }

private:
    class Pair {
    public:
        std::uint16_t service(std::uint16_t mask, std::uint16_t desired,
                              const Snapshot& state, Clock::time_point now)
        {
            const std::uint16_t selected = desired & mask;
            if (output_ && selected != output_) {
                output_ = 0;
                zero_requested_ = now;
                zero_confirmed_ = Clock::time_point{};
                return 0;
            }
            if (!output_ && last_on_ && zero_confirmed_ == Clock::time_point{}
                && state.received > zero_requested_ && state.sample.io_ready
                && !(mask & (state.sample.outputs | state.sent_outputs))) {
                zero_confirmed_ = now;
            }
            if (selected && (selected == last_on_ || !last_on_ ||
                (zero_confirmed_ != Clock::time_point{} && now - zero_confirmed_ >= changeover_time))) {
                output_ = last_on_ = selected;
            }
            return output_;
        }

    private:
        std::uint16_t output_ = 0, last_on_ = 0;
        Clock::time_point zero_requested_{}, zero_confirmed_{};
    };

    std::uint16_t desired_ = 0;
    Pair tool_, vacuum_;
};

#ifdef _WIN32
class SimulationTimer {
public:
    SimulationTimer()
    {
        // This flag was added after earlier MinGW SDKs shipped their headers.
        constexpr DWORD high_resolution = 0x00000002;
        timer_ = CreateWaitableTimerExW(nullptr, nullptr, high_resolution, TIMER_MODIFY_STATE | SYNCHRONIZE);
        if (!timer_) timer_ = CreateWaitableTimerW(nullptr, FALSE, nullptr);
        if (!timer_) throw std::runtime_error("无法创建模拟周期计时器。");
    }

    ~SimulationTimer() { CloseHandle(timer_); }

    void wait_until(Clock::time_point next)
    {
        using TimerTicks = std::chrono::duration<std::int64_t, std::ratio<1, 10000000>>;
        const auto ticks = std::chrono::duration_cast<TimerTicks>(next - Clock::now()).count();
        if (ticks <= 0) return;
        LARGE_INTEGER remaining;
        remaining.QuadPart = -ticks;
        if (!SetWaitableTimer(timer_, &remaining, 0, nullptr, nullptr, FALSE)
            || WaitForSingleObject(timer_, INFINITE) != WAIT_OBJECT_0)
            throw std::runtime_error("模拟周期计时器失效。");
    }

private:
    HANDLE timer_ = nullptr;
};
#endif

void simulate(const PanelTick& tick, const std::atomic<bool>& stop, const Frame* replay)
{
    PanelSample sample{};
    sample.actual = replay ? *replay : simulation_start();
    sample.io_ready = true;
    PanelCommand command{};
    command.target = sample.actual;
#ifdef _WIN32
    SimulationTimer timer;
#endif
    auto next = Clock::now();
    while (!stop.load()) {
        tick(sample, command);
        sample.enabled = command.enable;
        if (sample.enabled) sample.actual = command.target;
        sample.outputs = command.outputs;
        next += Milliseconds(1);
        const auto now = Clock::now();
        if (next <= now) next = now + Milliseconds(1);
#ifdef _WIN32
        timer.wait_until(next);
#else
        std::this_thread::sleep_until(next);
#endif
    }
}

bool process(const std::vector<Command>& commands, Controller& controller, Planner& planner,
             Outputs& outputs, std::vector<Pose>& buffer, const Protocol& protocol)
{
    bool stop = false, disable = false, clear = false;
    for (const auto& c : commands) {
        if (c.kind == CommandKind::quit) return false;
        stop |= c.kind == CommandKind::stop;
        clear |= c.kind == CommandKind::clear;
        disable |= c.kind == CommandKind::enable && !c.value;
    }
    if (stop || disable) {
        planner.cancel();
        controller.stop_motion();
        outputs.cancel_pending(controller.snapshot().sample.outputs);
        buffer.clear();
    }
    if (disable) controller.enable(false);
    if (clear) {
        if (controller.snapshot().phase == Phase::enabling) controller.stop_motion();
        outputs.clear();
    }
    for (const auto& c : commands) {
        try {
            switch (c.kind) {
            case CommandKind::empty: case CommandKind::stop: case CommandKind::clear:
            case CommandKind::quit: break;
            case CommandKind::invalid: throw std::runtime_error("命令格式无效。");
            case CommandKind::enable:
                if (c.value && !disable && !stop && !clear) controller.enable(true);
                break;
            case CommandKind::confirm_enable:
                if (!disable && !stop && !clear) controller.confirm_enable(c.id,c.hold_id);
                break;
            case CommandKind::keep_enable:
                if (!disable && !stop && !clear) controller.keep_enable(c.hold_id);
                break;
            case CommandKind::stage:
                if (disable || stop) throw std::runtime_error("轨迹已取消。");
                if (!c.index) buffer.clear();
                if (buffer.size() != std::size_t(c.index) || buffer.size()+c.points.size() > 20000)
                    throw std::runtime_error("轨迹分段顺序或长度错误。");
                buffer.insert(buffer.end(),c.points.begin(),c.points.end());
                break;
            case CommandKind::keep:
                controller.keep(c.hold_id);
                break;
            case CommandKind::hold:
            case CommandKind::move: {
                if (disable || stop || (c.kind == CommandKind::move && buffer.size() != std::size_t(c.value)))
                    throw std::runtime_error("轨迹不完整或已取消。");
                std::unique_ptr<Plan> plan(new Plan);
                plan->ticket = c.id;
                plan->kind = c.motion;
                plan->speed = c.speed;
                if (c.kind == CommandKind::hold)
                    plan->hold = std::make_shared<Hold>(c.index,c.value);
                else plan->points.swap(buffer);
                controller.reserve(*plan);
                planner.schedule(std::move(plan));
                break;
            }
            case CommandKind::output: {
                const auto s = controller.snapshot();
                if (c.value && (disable || stop || clear || !fresh(s,Clock::now()) ||
                                !s.sample.io_ready || s.error))
                    throw std::runtime_error("输出取消或模块未就绪。");
                outputs.set(c.index,c.value != 0);
                break;
            }
            }
            protocol.acknowledge(c.id);
        } catch (const std::exception& e) { protocol.acknowledge(c.id,e.what()); }
    }
    return true;
}

int run(bool hardware, const Protocol& protocol, const Frame* replay)
{
    Controller controller;
    Planner planner;
    Outputs outputs;
    Input input;
    std::vector<Pose> buffer;
    std::atomic<bool> stop{false}, ended{false};
    DriveTrace trace;
    std::exception_ptr bus_error;
    std::thread bus([&] {
        try {
            const PanelTick tick = [&](const PanelSample& sample, PanelCommand& command) {
                controller.tick(sample, command);
            };
#ifndef PANEL_SIM_ONLY
            if (hardware) run_panel_bus(tick, stop, trace);
            else simulate(tick, stop, replay);
#else
            (void)hardware;
            simulate(tick, stop, replay);
#endif
        } catch (...) { bus_error = std::current_exception(); }
        ended.store(true);
    });

    std::exception_ptr protocol_error;
    try {
        Clock::time_point last_published{}, next_report{};
        std::uint64_t reported_interruption = 0;
        std::vector<Command> commands;
        while (!interrupted && !ended.load()) {
            drain_drive_trace(trace, protocol);
            commands.clear();
            if (!input.receive(commands) || interrupted || ended.load()
                || !process(commands, controller, planner, outputs, buffer, protocol)) break;
            const Snapshot state = controller.snapshot();
            const auto now = Clock::now();
            if (state.error) {
                if (fresh(state, now)) publish(protocol, state);
                throw std::runtime_error(state.error);
            }
            if (state.interrupted_motion != reported_interruption) {
                reported_interruption = state.interrupted_motion;
                if (!state.ticket) planner.cancel();
                protocol.send("{\"type\":\"failed\",\"id\":" + std::to_string(reported_interruption)
                              + ",\"message\":\"运动中反馈中断，本次运动已取消，请核对位置后重新操作。\"}");
            }

            controller.outputs(outputs.service(state, now));
            if (auto plan = planner.result()) {
                if (controller.start(*plan)) {
                    protocol.event(false, plan->kind + " · " + std::to_string(plan->points.size())
                        + " 点 · " + std::to_string(controller.snapshot().duration) + " ms");
                } else if (!plan->error.empty()) {
                    protocol.send("{\"type\":\"failed\",\"id\":" + std::to_string(plan->ticket)
                                  + ",\"message\":" + json_string(plan->error) + "}");
                }
            }
            if (now >= next_report && fresh(state, now) && state.received != last_published) {
                publish(protocol, state);
                last_published = state.received;
                next_report = now + Milliseconds(40);
            }
        }
    } catch (...) { protocol_error = std::current_exception(); }

    stop.store(true); // run_panel_bus always sends zero and disables during cleanup.
    bus.join();
    if (!protocol_error) drain_drive_trace(trace, protocol);
    if (bus_error) std::rethrow_exception(bus_error);
    if (protocol_error) std::rethrow_exception(protocol_error);
    return interrupted ? 128 + interrupted : 0;
}
// Offline only. The preview entry point never opens an EtherCAT master.
// Each line represents one complete instruction and starts at the previous endpoint.
int preview() {
    Frame start{};
    // Use the same raw target as Controller::reserve. Older clients supply
    // six panel angles and have no encoder snapshot.
    if ((std::cin >> std::ws).peek() == '#') {
        std::cin.get();
        for (int& value : start)
            if (!(std::cin >> value)) throw std::runtime_error("预览起始计数不完整。");
    } else {
        for (int j=0; j<6; ++j) {
            double q;
            if (!(std::cin >> q)) throw std::runtime_error("缺少预览起始角。");
            start[j] = joint_encoder::relative_target(j,0,q-joint_encoder::degrees(j,0));
        }
    }
    JogReference jog;
    // Optional completed reference from this panel's own feedback, never
    // from a saved project. Legacy six-angle preview requests start fresh.
    if ((std::cin >> std::ws).peek() == '@') {
        std::cin.get();
        if (!(std::cin >> jog.axis >> jog.joint >> jog.travel) ||
            jog.axis < 0 || jog.axis >= (jog.joint ? 6 : 3) || !std::isfinite(jog.travel))
            throw std::runtime_error("预览点动参考无效。");
        for (auto& count : jog.origin)
            if (!(std::cin >> count)) throw std::runtime_error("预览点动参考不完整。");
        jog.endpoint = start;
    }
    std::cout << std::setprecision(10);
    std::string kind;
    double speed;
    int n;
    while (std::cin >> kind >> speed >> n) {
        if (n < 1 || n > 20000) throw std::runtime_error("预览点列长度无效。");
        std::vector<Pose> points(n);
        for (auto& point : points)
            for (double& v : point) if (!(std::cin >> v)) throw std::runtime_error("预览点不完整。");
        auto path = jog.plan(start,kind,speed,points,[] { return false; });
        if (path.empty()) throw std::runtime_error("预览规划为空。");
        std::cout << "{\"ms\":" << path.size() << ",\"xyz\":[";
        const auto emit = [](const Frame& frame) {
            auto p = feedback_pose(frame);
            std::cout << "[" << p[0] << "," << p[1] << "," << p[2] << "]";
        };
        emit(start);
        const auto stride = (path.size()+255)/256;
        for (std::size_t i=stride; i<path.size(); i+=stride) {
            std::cout << ',';
            emit(path[i-1]);
        }
        std::cout << ',';
        emit(path.back());
        std::cout << "]}" << std::endl;
        start = path.back();
    }
    return 0;
}

template<class T>
void read_vector(T& result, int& next, int argc, char** argv)
{
    for (auto& v : result) {
        if (next >= argc) throw std::invalid_argument("需要六轴参数。");
        std::istringstream field(argv[next++]);
        if (!(field >> v) || !field.eof()) throw std::invalid_argument("六轴参数格式错误。");
    }
}

template<class T>
void print_vector(const T& values)
{
    std::cout << '[';
    for (std::size_t j=0; j<values.size(); ++j) std::cout << (j ? "," : "") << values[j];
    std::cout << ']';
}

// Every direction starts at the same raw frame. Report a local IK
// failure independently, so it cannot mask other reachable directions.
int probe()
{
    Frame start{};
    for (int& v : start)
        if (!(std::cin >> v)) throw std::invalid_argument("需要六轴原始计数。");
    Pose q{};
    for (int j=0; j<6; ++j) q[j] = joint_encoder::degrees(j,start[j]);
    std::cout << std::setprecision(17) << "{\"zero_deg\":";
    print_vector(joint_encoder::zero_deg());
    std::cout << ",\"q\":";
    print_vector(q);
    std::cout << ",\"pose\":";
    print_vector(feedback_pose(start));
    std::cout << "}\n";
    int axis;
    while (std::cin >> axis) {
        Pose delta{};
        if (axis<0 || axis>2 || !(std::cin >> delta[axis]) || !std::isfinite(delta[axis]))
            throw std::invalid_argument("离线点动参数错误。");
        try {
            const auto path = plan_motion(start, "JOG", 20, {delta}, {});
            if (path.empty()) throw std::runtime_error("离线点动没有生成轨迹。");
            print_vector(path.back());
        } catch (const std::runtime_error& error) {
            std::cout << json_string(error.what());
        }
        std::cout << '\n';
    }
    if (!std::cin.eof()) throw std::invalid_argument("离线点动输入无效。");
    return 0;
}
} // namespace

int main(int argc, char** argv)
{
    try {
        if (argc == 2 && std::string(argv[1]) == "--tool-mask") {
            std::cout << tool_pair << '\n';
            return 0;
        }
        if (argc == 2 && std::string(argv[1]) == "--kinematics") {
            std::cout << "lab2-flange-v5";
            for (double sign : panel_to_dh_signs()) std::cout << ' ' << int(sign);
            std::cout << '\n';
            return 0;
        }
        // Freeze calibration before starting any worker or opening the bus.
        // Only the simulator accepts a fabricated initial encoder frame.
        const std::string mode = argc > 1 ? argv[1] : "";
        const bool hardware = mode == "--hardware";
        Frame start{};
        const Frame* replay = nullptr;
        if (hardware || mode == "--simulate" || mode == "--preview" || mode == "--probe") {
            int next = 2;
            if (next < argc && std::string(argv[next]) == "--zero-deg") {
                ++next;
                joint_encoder::Zeros zeros{};
                read_vector(zeros, next, argc, argv);
                for (double z : zeros)
                    if (!std::isfinite(z) || std::abs(z * joint_encoder::counts_per_degree) > INT32_MAX)
                        throw std::invalid_argument("编码器零点超出计数表示范围。");
                joint_encoder::zero_deg() = zeros;
            } else if (hardware) {
                throw std::invalid_argument("实机必须由控制台传入本机六轴零点。");
            }
            if (mode == "--simulate" && next < argc && std::string(argv[next]) == "--start-counts") {
                ++next;
                read_vector(start, next, argc, argv);
                replay = &start;
            }
            if (next != argc) throw std::invalid_argument("内核启动参数不完整或多余。");
            if (mode == "--preview") return preview();
            if (mode == "--probe") return probe();
        }
        install_signals();
        const Protocol protocol;
        try {
            if (!hardware && mode != "--simulate") {
                protocol.event(true, "用法：panel_engine --simulate | --hardware --zero-deg Z1 ... Z6");
                return 2;
            }
#ifdef PANEL_SIM_ONLY
            if (hardware) {
                protocol.event(true, "此版本仅支持模拟模式。");
                return 2;
            }
#endif
            return run(hardware, protocol, replay);
        } catch (const std::exception& error) {
            protocol.event(true, error.what());
        }
    } catch (const std::exception& error) {
        std::fprintf(stderr, "%s\n", error.what());
    }
    return 1;
}
