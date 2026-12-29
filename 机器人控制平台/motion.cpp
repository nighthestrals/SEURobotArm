#include "motion.h"
#include "joint_encoder.h"
#include <Eigen/Geometry>
#include <algorithm>
#include <cmath>
#include <limits>
#include <sstream>
#include <stdexcept>
#include <utility>

// The lab-2 model is calibrated to raw counts. A manual + button can be
// reversed independently without changing the physical meaning of a frame.
Pose panel_to_dh_signs()
{
    constexpr int counts_to_dh[] = {-1,-1,1,-1,-1,-1};
    Pose signs;
    for (int j=0; j<6; ++j) signs[j] = counts_to_dh[j]*joint_encoder::direction[j];
    return signs;
}

namespace {
Pose switch_joint_basis(Pose q)
{
    const auto signs = panel_to_dh_signs();
    for (int i=0; i<6; ++i) q[i] *= signs[i];
    return q;
}

using Vec = Eigen::Vector3d;
using Quat = Eigen::Quaternion<double, Eigen::DontAlign>;
using Cancel = std::function<bool()>;
constexpr double pi = 3.14159265358979323846;
constexpr double rad = pi / 180.0;
constexpr double a2 = 425, a3 = 330, d4 = 191, d5 = 164, d6 = 166.5;
constexpr std::size_t max_frames = 2000000, max_points = 100000;
constexpr int max_increment = 73; // panel_bus.cpp, counts per 1 ms cycle
constexpr double joint_speed = 50.0; // deg/s, below 73 counts/ms after rounding
// Peak slope of stream_hold's 100 ms smoothstep, in degrees/tick².
constexpr double joint_accel = 1.5 * joint_speed / (1000 * 100);
constexpr double max_linear_speed = 6*joint_speed*rad*(a2+a3+d4+d5+d6);

std::string waypoint(std::size_t index, const Pose& point, bool joint)
{
    std::ostringstream s;
    s.precision(10);
    s << "路点 " << index+1 << "（";
    for (int i = 0; i < 6; ++i) {
        if (i) s << ", ";
        if (joint) s << 'J' << i+1;
        else s << "XYZABC"[i];
        s << '=' << point[i];
    }
    return s.str() + "）";
}

struct Target {
    Vec p;
    Quat q;
};

void check_cancel(const Cancel& cancelled)
{
    if (cancelled && cancelled()) throw std::runtime_error("运动规划已取消。");
}

Pose degrees(const Frame& counts)
{
    Pose result;
    for (int i = 0; i < 6; ++i) result[i] = joint_encoder::degrees(i, counts[i]);
    return result;
}

Frame encode(const Pose& joints)
{
    Frame result;
    for (int i = 0; i < 6; ++i) {
        const double c = std::round((joints[i] * joint_encoder::direction[i] +
                                     joint_encoder::zero_deg()[i]) * joint_encoder::counts_per_degree);
        if (!std::isfinite(c) || c < std::numeric_limits<int>::min() ||
            c > std::numeric_limits<int>::max())
            throw std::out_of_range("目标超出编码器计数范围。");
        result[i] = static_cast<int>(c);
    }
    return result;
}

// Expanded modified DH from the lab 2 General_6S model. In the vertical
// shoulder plane, the q2 and q4 offsets (-90, +90) cancel in q234.
Target forward(const Pose& panel)
{
    const Pose q = switch_joint_basis(panel);
    const double q1 = q[0]*rad, q2 = q[1]*rad - pi/2, q23 = q2 + q[2]*rad;
    const double phi = q23 + q[3]*rad + pi/2, q5 = q[4]*rad, q6 = q[5]*rad;
    const Vec r(std::cos(q1), std::sin(q1), 0), t(-r.y(), r.x(), 0), z = Vec::UnitZ();
    const Vec x4 = std::cos(phi)*r - std::sin(phi)*z;
    const Vec y4 = -std::sin(phi)*r - std::cos(phi)*z;
    const Vec x5 = std::cos(q5)*x4 + std::sin(q5)*t;
    Eigen::Matrix3d R;
    R.col(0) = std::cos(q6)*x5 + std::sin(q6)*y4;
    R.col(1) = -std::sin(q6)*x5 + std::cos(q6)*y4;
    R.col(2) = -std::sin(q5)*x4 + std::cos(q5)*t;
    const Vec p = (a2*std::cos(q2) + a3*std::cos(q23))*r
                - (a2*std::sin(q2) + a3*std::sin(q23))*z + d4*t - d5*y4 + d6*R.col(2);
    return {p, Quat(R).normalized()};
}

// A translation is in base coordinates, with the original flange rotation.
// Never extract Euler angles to reconstruct a fixed orientation at B = +/-90.
Target translate_base(const Target& start, const Pose& delta)
{
    return {start.p + Vec(delta[0],delta[1],delta[2]), start.q};
}

Target from_pose(const Pose& p)
{
    using Eigen::AngleAxisd;
    return {Vec(p[0],p[1],p[2]),
            AngleAxisd(p[5]*rad, Vec::UnitZ()) * AngleAxisd(p[4]*rad, Vec::UnitY()) *
            AngleAxisd(p[3]*rad, Vec::UnitX())};
}

// Enumerate shoulder, wrist and elbow branches. Unwrap every angle around
// the previous solution, including when a joint passes through +/-180 degrees.
Pose inverse(const Target& goal, const Pose& panel_seed)
{
    const Pose seed = switch_joint_basis(panel_seed);
    const Eigen::Matrix3d R = goal.q.toRotationMatrix();
    const Vec w = goal.p - d6*R.col(2);
    const double rho2 = w.x()*w.x() + w.y()*w.y() - d4*d4;
    if (!std::isfinite(rho2) || rho2 < -1e-7) throw std::runtime_error("轨迹进入肩部不可达区域。");
    double best = std::numeric_limits<double>::infinity();
    Pose result{};
    for (int shoulder : {1, -1}) {
        const double q1 = std::atan2(w.y(), w.x()) -
                          std::atan2(d4, shoulder * std::sqrt(std::max(0.0, rho2)));
        const Vec r(std::cos(q1), std::sin(q1), 0), t(-r.y(), r.x(), 0);
        const double nx = t.dot(R.col(0)), ox = t.dot(R.col(1));
        for (int wrist : {1, -1}) {
            const double s5 = wrist * std::hypot(nx, ox);
            const double q5 = std::atan2(s5, t.dot(R.col(2)));
            // At sin(q5)=0 the wrist is redundant. Keep q6 continuous.
            const double q6 = std::abs(s5) < 1e-10 ? seed[5]*rad :
                              std::atan2(-wrist*ox, wrist*nx);
            const Vec y4 = std::sin(q6)*R.col(0) + std::cos(q6)*R.col(1);
            const double phi = std::atan2(-r.dot(y4), -y4.z());
            const double x = r.dot(w) - d5*std::sin(phi), y = d5*std::cos(phi) - w.z();
            const double c3 = (x*x + y*y - a2*a2 - a3*a3) / (2*a2*a3);
            if (std::abs(c3) > 1 + 1e-12) continue;
            for (int elbow : {1, -1}) {
                const double q3 = elbow * std::acos(std::max(-1.0, std::min(1.0, c3)));
                const double q2 = std::atan2(y, x) - std::atan2(a3*std::sin(q3), a2+a3*std::cos(q3));
                Pose candidate{{q1, q2+pi/2, q3, phi-q2-q3-pi/2, q5, q6}};
                double cost = 0;
                for (int j = 0; j < 6; ++j) {
                    const double delta = std::remainder(candidate[j]/rad - seed[j], 360.0);
                    cost += delta*delta;
                    candidate[j] = seed[j] + delta;
                }
                if (cost < best) {
                    best = cost;
                    result = candidate;
                }
            }
        }
    }
    if (!std::isfinite(best)) throw std::runtime_error("轨迹存在不可达点，无法完成逆解。");
    result = switch_joint_basis(result);
    const Target check = forward(result);
    if ((check.p-goal.p).norm() > 1e-5 || check.q.angularDistance(goal.q) > 1e-7)
        throw std::runtime_error("逆解未通过正运动学复核。");
    return result;
}

std::size_t cycles(double ms, std::size_t used = 0)
{
    if (!std::isfinite(ms) || ms > max_frames-used || used >= max_frames)
        throw std::length_error("轨迹过长，请分段规划或调整速度。");
    return static_cast<std::size_t>(std::max(1.0, std::ceil(ms)));
}

double quintic(double t)
{
    return t*t*t*(10 + t*(-15 + 6*t));
}

std::vector<Frame> joint_plan(const Frame& start, Pose end, bool relative,
                              double speed, const Cancel& cancelled)
{
    const Pose origin = degrees(start);
    double length = 0;
    for (int i = 0; i < 6; ++i) {
        if (relative) end[i] += origin[i];
        length = std::max(length, std::abs(end[i]-origin[i]));
    }
    if (encode(end) == start) return {start};
    // Peak derivative of the unit quintic is 15/8. At 50 deg/s even the
    // rounded encoder commands differ by at most 73 counts per tick.
    // Peak absolute second derivative of the quintic is 10/sqrt(3).
    const double by_speed = 1875*length/std::min(speed,joint_speed);
    const double by_accel = std::sqrt((10/std::sqrt(3.0))*length/joint_accel);
    const std::size_t n = cycles(std::max(by_speed,by_accel));
    std::vector<Frame> frames;
    frames.reserve(n);
    for (std::size_t k = 1; k <= n; ++k) {
        if (k%64 == 0) check_cancel(cancelled);
        const double u = quintic(double(k)/n);
        Pose q;
        for (int i = 0; i < 6; ++i) q[i] = origin[i] + (end[i]-origin[i])*u;
        frames.push_back(encode(k == n ? end : q));
    }
    return frames;
}

double distance(const Target& a, const Target& b)
{
    return std::max((b.p-a.p).norm(), a.q.angularDistance(b.q)/rad);
}

Target interpolate(const Target& a, const Target& b, double t)
{
    return {a.p + t*(b.p-a.p), a.q.slerp(t,b.q)};
}

// Integrate two cubic velocity ramps joined by a cruise. Adjacent straight
// drawing segments share their feed rate. A right angle or reversal stops
// exactly at the programmed corner, without inserting dwell frames.
struct Feed {
    double enter, leave, ramp, area;
    Feed(double length, double speed, double v0, double v1)
        : enter(v0), leave(v1), ramp(std::min(0.5, 0.1*speed/length)),
          area(1 - 0.5*ramp*(2-enter-leave)) {}

    double start_area(double t, double speed) const
    {
        const double u = t/ramp;
        return speed*t + (1-speed)*ramp*u*u*u*(1-0.5*u);
    }

    double fraction(double t) const
    {
        if (t < ramp) return start_area(t, enter)/area;
        if (t > 1-ramp) return 1 - start_area(1-t, leave)/area;
        return (t - 0.5*ramp*(1-enter))/area;
    }
};

// When J4 and J6 align, a nearest-branch solution can still spin the
// wrist while the flange hardly translates. Test the local response, not
// J5 alone: e.g. Z travel may be perfectly well conditioned at the same pose.
void check_translation(const Pose& last, const Pose& next, double mm)
{
    constexpr double count_arc = d6*rad/joint_encoder::counts_per_degree;
    const double wrist = std::abs(next[5]-last[5]);
    // More than a full cycle of J6 travel per encoder-count arc at the flange.
    // Ignore roundoff at the tiny first/last samples of the velocity ramp.
    if (wrist > 1e-7 && wrist*count_arc > mm*joint_speed/1000 &&
        std::min(std::abs(std::sin(last[4]*rad)),std::abs(std::sin(next[4]*rad))) < 0.01)
        throw std::runtime_error("腕部接近奇异位形，沿此方向平移会使 J6 大幅转动。请调整起始姿态再点动。");
}

// MovePath uses a continuous scalar speed at each knot. A cubic smoothstep
// from u to v needs 1.5*|v-u|/a seconds, travelling .75*|v²-u²|/a.
// Plan in mm (or equivalent degrees) and seconds, then sample at 1 kHz.
struct PathFeed {
    double length, start, end, peak, rise, fall, duration;

    PathFeed(double l, double v0, double v1, double speed, double accel)
        : length(l), start(v0), end(v1)
    {
        peak = std::min(speed, std::sqrt((v0*v0+v1*v1)/2 + 2*accel*l/3));
        rise = 1.5*std::max(0.0,peak-start)/accel;
        fall = 1.5*std::max(0.0,peak-end)/accel;
        const double cruise = l - (start+peak)*rise/2 - (end+peak)*fall/2;
        duration = rise + fall + std::max(0.0,cruise)/peak;
    }

    double ramp(double t, double span, double low) const
    {
        const double u = t/span;
        return t*(low + (peak-low)*u*u*(1-u/2));
    }

    double fraction(double t) const
    {
        const double elapsed = t*duration;
        if (elapsed < rise) return ramp(elapsed,rise,start)/length;
        if (duration-elapsed < fall) return 1-ramp(duration-elapsed,fall,end)/length;
        return ((start+peak)*rise/2 + (elapsed-rise)*peak)/length;
    }
};

struct Path {
    const Cancel& cancelled;
    double speed;
    Pose previous;
    Frame counts;
    std::vector<Frame> frames;
    bool base_translation = false;
    double peak = 0;
    bool isolated = false;
    double stretch = 1, acceleration = 0;
    std::size_t node = 1, peak_node = 1;

    Path(const Frame& start, double rate, const Cancel& cancel)
        : cancelled(cancel), speed(rate), previous(degrees(start)), counts(start) {}

    template<class Curve>
    void segment(double length, double enter, double leave, const Curve& curve)
    {
        check_cancel(cancelled);
        const Feed feed(length,speed,enter,leave);
        sample(1000*length/(speed*feed.area), feed, curve, length);
    }

    template<class Profile, class Curve>
    void sample(double ms, const Profile& feed, const Curve& curve, double length=0)
    {
        check_cancel(cancelled);
        const auto nominal = cycles(ms, frames.size());
        const auto n = cycles(stretch*nominal, frames.size());
        Pose velocity{};
        double last_u = 0;
        for (std::size_t k = 1; k <= n; ++k) {
            if (k%64 == 0) check_cancel(cancelled);
            const double u = k == n ? 1.0 : feed.fraction(double(k)/n);
            const Pose current = inverse(curve(u), previous);
            if (base_translation) check_translation(previous,current,(u-last_u)*length);
            last_u = u;
            const Frame next = encode(current);
            for (int j = 0; j < 6; ++j) {
                if (isolated) {
                    const double v = current[j]-previous[j];
                    acceleration = std::max(acceleration,std::abs(v-velocity[j]));
                    if (k == n) acceleration = std::max(acceleration,std::abs(v));
                    velocity[j] = v;
                }
                const double step = std::abs(double(next[j])-counts[j]);
                if (step > peak) {
                    peak = step;
                    peak_node = node;
                }
            }
            frames.push_back(next);
            previous = current;
            counts = next;
        }
    }
};

void circle(Path& path, const Target& start, const Target& via, const Target& end)
{
    const Vec u = via.p-start.p, v = end.p-start.p, normal = u.cross(v);
    const double nn = normal.squaredNorm();
    if (!std::isfinite(nn) || nn <= 1e-20*u.squaredNorm()*v.squaredNorm())
        throw std::invalid_argument("圆弧起点、中间点和终点不能重合或共线。");
    const Vec offset = (u.squaredNorm()*v.cross(normal) + v.squaredNorm()*normal.cross(u))/(2*nn);
    const Vec x = -offset, y = normal.normalized().cross(x);
    const auto angle = [&](const Vec& delta) {
        const double a = std::atan2(y.dot(delta-offset), x.dot(delta-offset));
        return a > 0 ? a : a + 2*pi;
    };
    const double mid = angle(u), sweep = angle(v);
    if (!(mid < sweep)) throw std::invalid_argument("无法确定经过中间点的圆弧。");
    const double length = std::max(x.norm()*sweep, start.q.angularDistance(end.q)/rad);
    // Split at the intermediate angle so a sample lands exactly on the via
    // position. The intermediate orientation does not redefine the SLERP.
    for (int part = 0; part < 2; ++part) {
        path.node = part+1;
        const double a = part ? mid : 0, b = part ? sweep : mid;
        path.segment(length*(b-a)/sweep, part, 1-part, [&](double t) -> Target {
            const double theta = a + t*(b-a);
            Vec p = start.p + (std::cos(theta)-1)*x + std::sin(theta)*y;
            if (t == 1) p = part ? end.p : via.p;
            return {p, start.q.slerp(theta/sweep,end.q)};
        });
    }
}

double corner(const Target& a, const Target& b, const Target& c)
{
    const Vec before = b.p-a.p, after = c.p-b.p;
    if (before.norm() < 1e-9 || after.norm() < 1e-9) return 0;
    const double cosine = std::max(0.0, before.normalized().dot(after.normalized()));
    return std::min(1.0, cosine*cosine);
}

void adaptive_path(Path& path, const std::vector<Target>& nodes)
{
    const auto n = nodes.size();
    if (n < 2) return;
    // Follow the existing 100 ms nominal ramp at drawing speeds. Cap the
    // scalar acceleration at high requests; joint-step checks still apply.
    const double a = std::min(15*path.speed,1000.0);
    std::vector<double> length(n), velocity(n);
    for (std::size_t i=1; i<n; ++i) {
        if (i%64 == 0) check_cancel(path.cancelled);
        length[i] = distance(nodes[i-1],nodes[i]);
        if (i+1 == n) continue;
        const double factor = corner(nodes[i-1],nodes[i],nodes[i+1]);
        // Adjacent chords estimate local curvature. Keep the angle cap
        // as well, so lifts, right angles and reversals come to rest.
        const double chord = std::min(length[i],distance(nodes[i],nodes[i+1]));
        const double turn = std::sqrt(2*(1-std::sqrt(factor)));
        velocity[i] = path.speed*factor;
        if (turn > 1e-6)
            velocity[i] = std::min(velocity[i],std::sqrt(a*chord/turn));
    }
    // Brake before a future corner, then limit recovery from earlier ones.
    const auto reachable = [a](double v, double d) {
        return std::sqrt(v*v + (4.0/3)*a*d);
    };
    for (std::size_t i=n-1; i>0; --i)
        velocity[i-1] = std::min(velocity[i-1],reachable(velocity[i],length[i]));
    for (std::size_t i=1; i<n; ++i) {
        path.node = i;
        velocity[i] = std::min(velocity[i],reachable(velocity[i-1],length[i]));
        const PathFeed feed(length[i],velocity[i-1],velocity[i],path.speed,a);
        path.sample(1000*feed.duration,feed,[&](double t) {
            return interpolate(nodes[i-1],nodes[i],t);
        });
    }
}

// Chord-length cubic Hermite interpolation. Keep quaternion signs consistent
// and project angular tangents onto the unit sphere before normalizing.
struct Tangent {
    Vec dp;
    Eigen::Matrix<double,4,1,Eigen::DontAlign> dq;
};

Tangent tangent(const std::vector<Target>& nodes, std::size_t i)
{
    const Target& a = nodes[i ? i-1 : 0];
    const Target& b = nodes[i];
    const Target& c = nodes[std::min(i+1,nodes.size()-1)];
    const double length = distance(a,b)+distance(b,c);
    Tangent v;
    v.dp = (c.p-a.p)/length;
    v.dq = (c.q.coeffs()-a.q.coeffs())/length;
    v.dq -= b.q.coeffs().dot(v.dq)*b.q.coeffs();
    // Do not introduce an excursion on a stationary or pure rotation span.
    if (i && i+1 < nodes.size()) {
        if ((a.p-b.p).norm() < 1e-9 || (c.p-b.p).norm() < 1e-9) v.dp.setZero();
        if (a.q.angularDistance(b.q) < 1e-10 || c.q.angularDistance(b.q) < 1e-10) v.dq.setZero();
    }
    return v;
}

void spline(Path& path, const std::vector<Target>& nodes, std::size_t i)
{
    const Target& a = nodes[i-1];
    const Target& b = nodes[i];
    const double chord = distance(a,b);
    const Tangent v = tangent(nodes,i-1), w = tangent(nodes,i);
    const auto curve = [&](double t) -> Target {
        const double h = (3-2*t)*t*t, f = chord*t*(1-t)*(1-t), g = chord*t*t*(t-1);
        Quat q;
        q.coeffs() = (1-h)*a.q.coeffs()+h*b.q.coeffs()+f*v.dq+g*w.dq;
        return {(1-h)*a.p+h*b.p+f*v.dp+g*w.dp,q.normalized()};
    };
    // Local arc-length table avoids accelerating through the middle of each
    // cubic. Knot positions remain exact, irrespective of segment duration.
    constexpr int bins = 64;
    std::array<double,bins+1> arc{};
    Target prev = a;
    for (int k = 1; k <= bins; ++k) {
        const Target p = curve(double(k)/bins);
        arc[k] = arc[k-1]+distance(prev,p);
        prev = p;
    }
    const bool enter = i > 1 && (v.dp.norm() > 1e-9 || v.dq.norm() > 1e-9);
    const bool leave = i+1 < nodes.size() && (w.dp.norm() > 1e-9 || w.dq.norm() > 1e-9);
    path.segment(arc.back(),enter,leave,[&](double t) -> Target {
        if (t >= 1) return b;
        const double s = t*arc.back();
        const auto it = std::lower_bound(arc.begin()+1,arc.end(),s);
        const std::size_t k = it-arc.begin();
        return curve((k-1 + (s-arc[k-1])/(arc[k]-arc[k-1]))/bins);
    });
}

void cartesian(Path& path, const std::string& kind, const std::vector<Target>& nodes,
               const Pose& initial, const Pose& point)
{
    if (kind == "MOVEC") {
        circle(path,nodes[0],nodes[1],nodes[2]);
        return;
    }
    if (kind == "JOG") {
        for (int axis = 3; axis < 6; ++axis) {
            if (point[axis] == 0) continue;
            path.segment(std::abs(point[axis]),0,0,[&](double t) {
                Pose p = initial;
                p[axis] += t*point[axis];
                return from_pose(p);
            });
            return;
        }
    }
    if (kind == "MOVEPATH") {
        adaptive_path(path,nodes);
        return;
    }
    double enter = 0;
    for (std::size_t i = 1; i < nodes.size(); ++i) {
        path.node = i;
        if (kind == "MOVES" && nodes.size() > 2) {
            spline(path,nodes,i);
        } else {
            const Target& a = nodes[i-1];
            const Target& b = nodes[i];
            const double leave = i+1 < nodes.size() ? corner(a,b,nodes[i+1]) : 0;
            path.segment(distance(a,b),enter,leave,[&](double t) {return interpolate(a,b,t);});
            enter = leave;
        }
    }
}
} // namespace

Pose feedback_pose(const Frame& counts)
{
    const Target pose = forward(degrees(counts));
    const Eigen::Matrix3d R = pose.q.toRotationMatrix();
    const double cb = std::hypot(R(0,0),R(1,0));
    // At gimbal lock choose A=0 and incorporate the remaining rotation in C.
    const double a = cb < 1e-12 ? 0 : std::atan2(R(2,1),R(2,2));
    const double b = std::atan2(-R(2,0),cb);
    const double c = cb < 1e-12 ? std::atan2(-R(0,1),R(1,1)) : std::atan2(R(1,0),R(0,0));
    return {{pose.p.x(),pose.p.y(),pose.p.z(),a/rad,b/rad,c/rad}};
}

Frame simulation_start()
{
    return encode(switch_joint_basis({{-20,5,85,5,-90,0}}));
}

// A repeated translation keeps the first raw pose as its unrounded reference.
// Interpolation and IK always start from the last emitted encoder frame.
static std::vector<Frame> plan_from(const Frame& start, const std::string& kind,
                                    double speed, const std::vector<Pose>& points,
                                    const Cancel& cancelled, const Frame& origin)
{
    check_cancel(cancelled);
    if (!std::isfinite(speed) || speed <= 0) throw std::invalid_argument("速度必须是有限正数。");
    const bool joint = kind == "JOINT" || kind == "MOVEJREL" || kind == "MOVEJ" || kind == "PTP";
    const bool multi = kind == "MOVEPATH" || kind == "MOVES";
    if (!joint && !multi && kind != "JOG" && kind != "MOVEL" && kind != "MOVELREL" && kind != "MOVEC")
        throw std::invalid_argument("未知运动类型。");
    if (points.size() > max_points) throw std::length_error("轨迹点过多，请分段规划。");
    if (points.empty() || (!multi && points.size() != (kind == "MOVEC" ? 2u : 1u)))
        throw std::invalid_argument("运动指令的目标点数量不正确。");
    for (std::size_t i = 0; i < points.size(); ++i) {
        if (i%64 == 0) check_cancel(cancelled);
        for (double x : points[i])
            if (!std::isfinite(x))
                throw std::invalid_argument(waypoint(i,points[i],joint)+"目标必须为有限数值。");
    }
    if (joint) {
        try {
            return joint_plan(start,points.front(),kind == "JOINT" || kind == "MOVEJREL",speed,cancelled);
        } catch (const std::exception& e) {
            throw std::runtime_error(waypoint(0,points.front(),true)+e.what());
        }
    }
    const bool relative = kind == "JOG" || kind == "MOVELREL";
    const bool translation = relative && points[0][3]==0 && points[0][4]==0 && points[0][5]==0;
    const Pose initial = relative && !translation ? feedback_pose(start) : Pose{};
    std::vector<Target> nodes{forward(degrees(start))};
    // Retain the original row numbers when coincident knots are removed.
    std::vector<std::size_t> source{0};
    nodes.reserve(points.size()+1);
    source.reserve(points.size()+1);
    for (std::size_t i = 0; i < points.size(); ++i) {
        if (i%64 == 0) check_cancel(cancelled);
        Pose p = points[i];
        if (kind == "JOG" && std::count(p.begin(),p.end(),0.0) < 5)
            throw std::invalid_argument(waypoint(i,p,false)+"笛卡尔点动一次只能选择一个分量。");
        if (relative && !translation)
            for (int j = 0; j < 6; ++j) p[j] += initial[j];
        Target goal = translation ? translate_base(origin==start ? nodes.front() : forward(degrees(origin)),p)
                                  : from_pose(p);
        if (goal.q.dot(nodes.back().q) < 0) goal.q.coeffs() *= -1;
        const double length = distance(nodes.back(),goal);
        if (!std::isfinite(length))
            throw std::invalid_argument(waypoint(i,points[i],false)+"目标坐标超出数值范围。");
        if (kind == "MOVEC" || length > 1e-9) {
            nodes.push_back(goal);
            source.push_back(i);
        }
    }

    // A loose kinematic upper bound keeps even an extreme speed request
    // from sampling a complete revolution as a single unchanged target.
    // Each axis contributes at most its angular speed times the arm length.
    speed = std::min(speed, max_linear_speed);
    if (kind == "JOG" && (points[0][3] || points[0][4] || points[0][5]))
        speed = std::min(speed, 6*joint_speed);
    // Each retry regenerates the same geometric path with more time. Never
    // truncate travel or return a prefix when an IK branch is discontinuous.
    // Shared-speed knots on compound paths cannot be retimed independently.
    const bool isolated = kind == "MOVEL" || kind == "MOVELREL" || kind == "JOG";
    double stretch = 1;
    for (int attempt = 0; ; ++attempt) {
        Path path(start,speed,cancelled);
        path.base_translation = translation;
        path.isolated = isolated;
        path.stretch = stretch;
        try {
            cartesian(path,kind,nodes,initial,points.front());
        } catch (const std::exception& e) {
            const auto i = nodes.size() == 1 ? 0 : source[path.node];
            throw std::runtime_error(waypoint(i,points[i],false)+e.what());
        }
        if (path.frames.empty()) return {start};
        if (path.peak <= max_increment && path.acceleration <= joint_accel)
            return std::move(path.frames);
        if (attempt == 4) {
            const auto i = nodes.size() == 1 ? 0 : source[path.peak_node];
            throw std::runtime_error(waypoint(i,points[i],false)+
                                     "轨迹无法满足相邻周期的关节连续性，请调整路径或起始姿态。");
        }
        if (isolated) {
            // Keep the feed shape. Velocity scales as 1/T and acceleration
            // as 1/T². Regenerate and check every sample again.
            stretch *= std::max(path.peak/(max_increment-2),
                                1.05*std::sqrt(path.acceleration/joint_accel));
        } else {
            speed *= (max_increment-2)/path.peak;
        }
    }
}

std::vector<Frame> plan_motion(const Frame& start, const std::string& kind,
                               double speed, const std::vector<Pose>& points,
                               const Cancel& cancelled)
{
    return plan_from(start,kind,speed,points,cancelled,start);
}

std::vector<Frame> JogReference::plan(const Frame& start, const std::string& kind,
                                      double speed, const std::vector<Pose>& points,
                                      const Cancel& cancelled)
{
    const bool is_joint = kind == "JOINT";
    const int prior = axis;
    axis = -1; // Failed plans must not advance or retain the reference.
    if ((is_joint || kind == "JOG") && points.size() == 1) {
        const Pose& delta = points.front();
        if (std::count(delta.begin(),delta.end(),0.0) == 5) {
            const int i = std::find_if(delta.begin(),delta.end(),
                                       [](double v){return v != 0;}) - delta.begin();
            // Keep angular JOG's own unwrapped ABC interpolation.
            if (is_joint || i < 3) {
                const bool reuse = prior == i && joint == is_joint && start == endpoint;
                if (!reuse) origin = start;
                const double total = (reuse ? travel : 0) + delta[i];
                Pose goal = is_joint ? degrees(origin) : Pose{};
                goal[i] += total;
                // Preserve the JOG path, including its fixed quaternion and
                // wrist-translation check, even when reversing to zero travel.
                auto frames = plan_from(start,is_joint ? "MOVEJ" : "JOG",
                                        speed,{goal},cancelled,origin);
                travel = total;
                endpoint = frames.back();
                joint = is_joint;
                axis = i;
                return frames;
            }
        }
    }
    return plan_motion(start,kind,speed,points,cancelled);
}

void stream_hold(const Frame& start, bool joint, int axis, int sign, double speed,
                 const std::function<bool(const Frame&)>& emit)
{
    if (axis < 0 || axis >= 6 || (sign != 1 && sign != -1) || !std::isfinite(speed) || speed <= 0)
        throw std::invalid_argument("连续点动轴、方向或速度无效。");

    // Integrate in unquantized coordinates. Never restart the velocity ramp
    // at a buffer boundary or recompute ABC from rounded encoder samples.
    Pose seed = degrees(start);
    const bool translation = !joint && axis < 3;
    const Target base = forward(seed);
    Pose goal = joint ? seed : (translation ? Pose{} : feedback_pose(start));
    Frame previous = start;
    const double rate = std::min(speed, joint ? joint_speed :
                                  (axis < 3 ? max_linear_speed : 6*joint_speed))/1000;
    double limit = rate;
    int ramp = 0;
    for (;;) {
        if (ramp < 100) ++ramp;
        const double t = ramp/100.0;
        double step = std::min(limit, rate*t*t*(3-2*t));
        const double origin = goal[axis];
        for (int trial = 0; ; ++trial) {
            goal[axis] = origin + sign*step;
            if (trial >= 6 || goal[axis] == origin)
                throw std::runtime_error(waypoint(0,goal,joint)+"点动无法保持关节连续性。");
            Pose q;
            try {
                q = joint ? goal : inverse(translation ? translate_base(base,goal) : from_pose(goal),seed);
                if (translation) check_translation(seed,q,step);
            } catch (const std::exception& e) {
                throw std::runtime_error(waypoint(0,goal,joint)+e.what());
            }
            if (!joint) {
                // Estimate the local joint-to-Cartesian speed ratio. Slow down
                // before emitting a large step, and recover gradually.
                double peak = 0;
                for (int j = 0; j < 6; ++j)
                    peak = std::max(peak,std::abs(q[j]-seed[j]));
                if (peak > 0) {
                    limit = std::min({rate, limit*1.002, step*(0.995*joint_speed/1000)/peak});
                    if (peak > joint_speed/1000) {
                        step = limit;
                        continue;
                    }
                }
            }
            const Frame next = encode(q);
            for (int j = 0; j < 6; ++j)
                if (std::abs(double(next[j])-previous[j]) > max_increment)
                    throw std::runtime_error(waypoint(0,goal,joint)+"点动超出单周期增量限制。");
            if (!emit(next)) return;
            previous = next;
            seed = q;
            break;
        }
    }
}
