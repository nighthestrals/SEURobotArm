// Offline tests, no bus or hardware dependencies.
#include "motion.h"
#include "joint_encoder.h"
#include <Eigen/Geometry>
#include <algorithm>
#include <cmath>
#include <iostream>
#include <limits>
#include <stdexcept>

namespace {
constexpr double pi = 3.14159265358979323846, rad = pi/180;
using Vec = Eigen::Vector3d;
using Frames = std::vector<Frame>;
using Eigen::AngleAxisd;

void check(bool ok, const char* message)
{
    if (!ok) throw std::runtime_error(message);
}

Vec xyz(const Pose& p) {return Vec(p[0],p[1],p[2]);}

Eigen::Quaterniond rotation(const Pose& p)
{
    return AngleAxisd(p[5]*rad,Vec::UnitZ()) * AngleAxisd(p[4]*rad,Vec::UnitY()) *
           AngleAxisd(p[3]*rad,Vec::UnitX());
}

Pose shifted(Pose p, double dx, double dy, double dz)
{
    p[0] += dx; p[1] += dy; p[2] += dz;
    return p;
}

// Independent matrix product using the unexpanded modified DH table in
// lab 2 general_6s.cpp. Check both the CPOS convention and the calibration.
void check_feedback(const Frame& counts)
{
    const double alpha[] = {0,-90,0,0,90,-90}, a[] = {0,0,425,330,0,0};
    const double d[] = {0,0,0,191,164,166.5}, offset[] = {0,-90,0,90,0,0};
    Eigen::Isometry3d M = Eigen::Isometry3d::Identity();
    for (int i = 0; i < 6; ++i) {
        const double q = (i==2 ? -1 : 1)*joint_encoder::degrees(i,counts[i])+offset[i];
        M.translate(a[i]*Vec::UnitX()).rotate(AngleAxisd(alpha[i]*rad,Vec::UnitX()))
         .translate(d[i]*Vec::UnitZ()).rotate(AngleAxisd(q*rad,Vec::UnitZ()));
    }
    const Pose p = feedback_pose(counts);
    check((xyz(p)-M.translation()).norm() < 1e-8, "DH position mismatch");
    check((rotation(p).toRotationMatrix()-M.rotation()).norm() < 1e-10, "DH ABC mismatch");
}

bool near(const Pose& a, const Pose& b)
{
    return (xyz(a)-xyz(b)).norm() < 0.02 &&
           rotation(a).angularDistance(rotation(b)) < 0.00005;
}

Frames run(const Frame& start, const std::string& kind, double speed, const std::vector<Pose>& pts)
{
    Frames frames = plan_motion(start,kind,speed,pts,{});
    check(!frames.empty(), "missing output");
    Frame last = start;
    for (const Frame& f : frames) {
        for (int j = 0; j < 6; ++j)
            check(std::abs(double(f[j])-last[j]) <= 73, "excessive encoder step");
        last = f;
    }
    check_feedback(last);
    return frames;
}

void expect_error(const Frame& start, const std::string& kind, double speed,
                  const std::vector<Pose>& pts)
{
    try { plan_motion(start,kind,speed,pts,{}); }
    catch (const std::exception&) {return;}
    throw std::runtime_error("invalid command accepted");
}

// A fixed encoder reading catches paired sign errors that encode/decode
// round trips from simulation_start() cannot detect.
void j3_direction_test()
{
    const Frame raw{{103446,-33025,-100000,115031,10123,-166192}};
    check(std::abs(joint_encoder::degrees(2,raw[2]) + 12.44956921875) < 1e-8,
          "J3 feedback sign or zero");
    for (int sign : {-1,1}) {
        Pose delta{};
        delta[2] = sign;
        Frame expected = raw;
        expected[2] -= sign * 1456; // 1 degree at 19 bits, rounded
        for (const char* kind : {"JOINT","MOVEJREL"})
            check(run(raw,kind,10,{delta}).back() == expected,"J3 relative command");
        Pose goal{};
        for (int j = 0; j < 6; ++j) goal[j] = joint_encoder::degrees(j,raw[j]) + delta[j];
        for (const char* kind : {"MOVEJ","PTP"})
            check(run(raw,kind,10,{goal}).back() == expected,"J3 absolute command");
        Frame last = raw;
        int ticks = 0;
        stream_hold(raw,true,2,sign,10,[&](const Frame& next) {
            last = next;
            return ++ticks < 250;
        });
        check(sign * (last[2]-raw[2]) < 0,"J3 hold direction");
        for (int j = 0; j < 6; ++j)
            if (j != 2) check(last[j] == raw[j],"J3 hold changed another joint");
    }
}

void joint_test(const Frame& start)
{
    const Pose initial{{-20,5,-85,5,-90,0}}, goal{{-25,6,-82,5,-80,4}};
    for (int i = 0; i < 6; ++i)
        check(std::abs(joint_encoder::degrees(i,start[i])-initial[i]) < 0.00035, "simulation start");
    const Frames j = run(start,"MOVEJ",20,{goal});
    check(j == run(start,"PTP",20,{goal}), "PTP mismatch");
    check(std::abs(double(j.size())-937.5) <= 1, "joint duration");
    for (std::size_t k = 1; k <= j.size(); ++k) {
        const double t = double(k)/j.size(), u = 10*std::pow(t,3)-15*std::pow(t,4)+6*std::pow(t,5);
        for (int i = 0; i < 6; ++i) {
            const double origin = joint_encoder::degrees(i,start[i]);
            const double expected = origin + u*(goal[i]-origin);
            check(std::abs(joint_encoder::degrees(i,j[k-1][i])-expected) < 0.00035, "joint quintic");
        }
    }
    const Pose delta{{-4,2,0,-3,1,15}};
    const Frames rel = run(start,"MOVEJREL",200,{delta});
    check(rel == run(start,"JOINT",200,{delta}), "relative joint trajectory");
    const Frame end = rel.back();
    for (int i = 0; i < 6; ++i)
        check(end[i] == joint_encoder::relative_target(i,start[i],delta[i]), "joint increment");
}

void line_test(const Frame& start, const Pose& p)
{
    Pose end = shifted(p,12,-5,8);
    end[4] += 2; end[5] -= 1;
    const Frames line = run(start,"MOVEL",40,{end});
    check(line == run(start,"MOVELREL",40,{Pose{{12,-5,8,0,2,-1}}}), "relative line trajectory");
    double last = 0;
    const Vec direction = xyz(end)-xyz(p);
    for (const Frame& f : line) {
        const Pose v = feedback_pose(f);
        const double u = (xyz(v)-xyz(p)).dot(direction)/direction.squaredNorm();
        check(u >= last-0.001 && u <= 1.001, "line progress");
        check((xyz(v)-xyz(p)-u*direction).norm() < 0.02, "line shape");
        check(rotation(v).angularDistance(rotation(p).slerp(u,rotation(end))) < 0.00007, "line SLERP");
        last = u;
    }
    check(near(feedback_pose(line.back()),end), "line endpoint");
    for (int axis = 0; axis < 6; ++axis) {
        Pose delta{}, target = p;
        delta[axis] = axis%2 ? -3 : 3;
        target[axis] += delta[axis];
        const Frames jog = run(start,"JOG",25,{delta});
        check(near(feedback_pose(jog.back()),target), "JOG component");
        if (axis >= 3)
            for (const Frame& f : jog)
                check((xyz(feedback_pose(f))-xyz(p)).norm() < 0.02, "rotation center");
    }
    Pose spin = p;
    spin[3] += 15;
    const Frames fast = run(start,"MOVEL",1000,{spin});
    check(fast.size() > 20 && near(feedback_pose(fast.back()),spin), "rotation retiming");
    const Frames turn = run(start,"JOG",1e9,{Pose{{0,0,0,0,0,360}}});
    check(near(feedback_pose(turn.back()),p) &&
          std::abs(turn.back()[5]-start[5]) > 500000, "full turn or angle unwrapping");
}

void precision_test(const Frame& start, const Pose& p)
{
    for (int axis=0; axis<6; ++axis) for (int sign : {-1,1}) {
        Pose delta{};
        delta[axis] = sign*0.1;
        for (bool joint : {false,true}) {
            if (!joint && axis >= 3) continue;
            JogReference ref;
            Frame f = start;
            for (int k=1; k<=100; ++k) {
                f = ref.plan(f,joint ? "JOINT" : "JOG",20,{delta},{}).back();
                if (joint) {
                    check(f[axis] == joint_encoder::relative_target(axis,start[axis],k*delta[axis]),
                          "accumulated joint rounding");
                } else {
                    Vec goal = xyz(p);
                    goal[axis] += k*delta[axis];
                    check((xyz(feedback_pose(f))-goal).norm()<0.01,"accumulated XYZ rounding");
                }
            }
            ref.plan(f,"MOVEJREL",20,{Pose{}},{});
            check(ref.axis == -1,"unrelated move retained jog reference");
        }
    }
    for (std::string kind : {"JOINT","JOG","MOVEL","MOVELREL"}) {
        const double dx = kind.find("MOVEL")==0 ? 12 : 0.1;
        const Pose goal = kind=="MOVEL" ? shifted(p,dx,0,0) : Pose{{dx,0,0,0,0,0}};
        for (double speed : {20.,200.,1000.}) {
            auto frames = run(start,kind,speed,{goal});
            frames.push_back(frames.back()); // include return to zero velocity
            Frame last=start, velocity{};
            for (const Frame& f : frames) {
                for (int j=0; j<6; ++j) {
                    const int v = f[j]-last[j];
                    // 1.093 counts/tick² plus at most two counts of rounding.
                    check(std::abs(v-velocity[j])<=3,"abrupt velocity change");
                    velocity[j]=v;
                }
                if (kind!="JOINT") {
                    const Pose q = feedback_pose(f);
                    check(std::hypot(q[1]-p[1],q[2]-p[2])<0.01,"high speed line deviation");
                }
                last=f;
            }
        }
    }
}

void hold_test(const Frame& start, const Pose& p)
{
    for (bool joint : {false,true}) for (int axis = 0; axis < 6; ++axis) for (int sign : {-1,1}) {
        Frame last = start;
        int tick = 0;
        const double speed = joint ? 200 : 8;
        double displacement = 0;
        stream_hold(start,joint,axis,sign,speed,[&](const Frame& f) {
            const double t = std::min(1.0,++tick/100.0);
            displacement += sign*std::min(speed,50.0)/1000*t*t*(3-2*t);
            for (int j = 0; j < 6; ++j) {
                check(std::abs(double(f[j])-last[j]) <= 73,"hold encoder step");
                if (joint) {
                    const double delta = joint_encoder::degrees(j,f[j])-joint_encoder::degrees(j,start[j]);
                    check(std::abs(delta-(axis == j ? displacement : 0)) < 0.00035,"joint hold feed");
                }
            }
            if (!joint) {
                Pose expected = p;
                expected[axis] += displacement;
                check(near(feedback_pose(f),expected),"Cartesian hold drift or unexpected slowdown");
            }
            last = f;
            return tick < 650;
        });
        check(tick == 650,"hold cancellation");
    }
    Frame last = start;
    int tick = 0;
    stream_hold(start,false,5,1,1e6,[&](const Frame& f) {
        for (int j = 0; j < 6; ++j)
            check(std::abs(double(f[j])-last[j]) <= 73,"overspeed hold encoder step");
        last = f;
        return ++tick < 500;
    });
    check(rotation(p).angularDistance(rotation(feedback_pose(last))) > 10*rad,"hold speed retiming");
}

void diagnostic_test(const Frame& start, const Pose& p)
{
    Pose bad = p;
    bad[0] = 5000;
    const Pose valid = shifted(p,5,0,0);
    for (const char* kind : {"MOVEPATH","MOVES"}) {
        try {
            plan_motion(start,kind,50,{p,valid,valid,bad},{});
            throw std::logic_error("unreachable waypoint accepted");
        } catch (const std::runtime_error& e) {
            const std::string msg(e.what());
            check(msg.find("路点 4") != std::string::npos && msg.find("X=5000") != std::string::npos &&
                  msg.find("C=") != std::string::npos, "missing original waypoint number or pose");
        }
    }
    try {
        plan_motion(start,"MOVEJREL",20,{Pose{{0,0,0,0,0,1e9}}},{});
        throw std::logic_error("joint overflow accepted");
    } catch (const std::runtime_error& e) {
        const std::string msg(e.what());
        check(msg.find("路点 1") != std::string::npos && msg.find("J6=") != std::string::npos,
              "joint error missing axis");
    }
}

void arc_test(const Frame& start, const Pose& p)
{
    Pose via = shifted(p,-20,0,0), end = shifted(p,-10,-10,0);
    via[3] += 90; // Deliberately ignored for MOVEC.
    end[5] += 6;
    const Frames arc = run(start,"MOVEC",45,{via,end});
    const Vec center = xyz(p)-10*Vec::UnitX();
    double previous = 0, nearest = 1e9;
    for (const Frame& f : arc) {
        const Pose current = feedback_pose(f);
        const Vec r = xyz(current)-center;
        check(std::abs(r.norm()-10) < 0.02 && std::abs(r.z()) < 0.02, "arc radius or plane");
        nearest = std::min(nearest,(xyz(current)-xyz(via)).norm());
        double theta = std::atan2(r.y(),r.x());
        if (theta < -0.01) theta += 2*pi;
        check(theta >= previous-0.003, "arc direction");
        const auto q = rotation(p).slerp(theta/(1.5*pi),rotation(end));
        check(q.angularDistance(rotation(current)) < 0.00007, "arc SLERP");
        previous = theta;
    }
    check(nearest < 0.02 && near(feedback_pose(arc.back()),end), "major arc via or end");
}

void adaptive_test(const Frame& start, const Pose& p)
{
    // Measure speed over a spatial window to suppress individual encoder ticks.
    std::vector<Pose> points;
    for (int k=1; k<=40; ++k) points.push_back(shifted(p,k*.5,0,0));
    points.push_back(shifted(p,20,10,0));
    const Frames path = run(start,"MOVEPATH",40,points);
    int cruise=0, brake=0, recover=0;
    for (const Frame& frame : path) {
        const Vec d = xyz(feedback_pose(frame))-xyz(p);
        if (d.x()>=9 && d.x()<10) ++cruise;
        if (d.x()>=19 && d.y()<0.01) ++brake;
        if (d.y()>0.01 && d.y()<1) ++recover;
    }
    check(cruise>=24 && cruise<=28,"straight feed not maintained");
    check(brake>cruise*1.5 && recover>cruise*1.5,"missing corner lookahead");
    check(near(feedback_pose(path.back()),points.back()),"adaptive endpoint");
    check(run(start,"MOVEPATH",20,points).size()>path.size(),"path override");
    const Pose mid=shifted(p,5,0,0);
    const Frames reversal=run(start,"MOVEPATH",80,{mid,mid,p});
    check(near(feedback_pose(reversal.back()),p),"reversal endpoint");
    check(std::any_of(reversal.begin(),reversal.end(),[&](const Frame& f){
        return near(feedback_pose(f),mid);
    }),"missed reversal");
}

void multipoint_test(const Frame& start, const Pose& p)
{
    std::vector<Pose> knots{shifted(p,8,6,0),shifted(p,16,0,0),shifted(p,24,6,0)};
    knots[0][5] += 2; knots[1][5] -= 2;
    const Frames smooth = run(start,"MOVES",40,knots);
    std::size_t next = 0;
    bool curved = false;
    for (const Frame& f : smooth) {
        const Pose q = feedback_pose(f);
        if (next < knots.size() && near(q,knots[next])) ++next;
        if (std::abs(q[0]-p[0]-4) < 0.05 && q[1]-p[1] > 3.3) curved = true;
    }
    check(curved && next == knots.size(), "spline shape or knots");

    std::vector<Pose> drawing{shifted(p,0,0,-3)};
    for (int i = 0; i <= 20; ++i) drawing.push_back(shifted(p,i,0,-3));
    drawing.push_back(shifted(p,20,5,-3));
    drawing.push_back(shifted(p,20,5,0));
    const Frames path = run(start,"MOVEPATH",40,drawing);
    check(path.size() < 1350, "excessive dwell on drawing");
    std::size_t i = 0;
    Vec last = xyz(p);
    for (const Frame& f : path) {
        const Vec q = xyz(feedback_pose(f));
        while (i < drawing.size() && (q-xyz(drawing[i])).norm() < 0.02) {
            last = xyz(drawing[i]);
            ++i;
        }
        if (i < drawing.size()) {
            const Vec direction = (xyz(drawing[i])-last).normalized();
            check((q-last).cross(direction).norm() < 0.02, "drawing segment");
        }
    }
    check(i == drawing.size(), "missed pen corner or lift");
}
} // namespace

int main()
{
    try {
        const Frame start = simulation_start();
        const Pose p = feedback_pose(start);
        check_feedback(start);
        check_feedback({{0,0,0,0,0,0}});
        check_feedback({{100456,-20112,342777,-85550,120555,552122}});
        j3_direction_test();
        joint_test(start);
        line_test(start,p);
        precision_test(start,p);
        hold_test(start,p);
        diagnostic_test(start,p);
        arc_test(start,p);
        adaptive_test(start,p);
        multipoint_test(start,p);
        check(run(start,"MOVEL",30,{p}) == Frames{start}, "same pose");
        check(run(start,"JOINT",30,{Pose{}}) == Frames{start}, "same joints");
        expect_error(start,"MOVEL",50,{shifted(p,4000,0,0)});
        expect_error(start,"MOVEC",50,{shifted(p,2,0,0),shifted(p,4,0,0)});
        expect_error(start,"MOVEC",50,{p,p});
        expect_error(start,"MOVES",50,{});
        expect_error(start,"MOVEJREL",50,{p,p});
        expect_error(start,"MOVELREL",50,{p,p});
        expect_error(start,"JOG",50,{Pose{{1,1,0,0,0,0}}});
        expect_error(start,"MOVEL",0,{p});
        expect_error(start,"MOVEL",1e-20,{shifted(p,1,0,0)});
        expect_error(start,"PTP",40,{Pose{{1e100,0,0,0,0,0}}});
        expect_error(start,"MOVEL",40,{shifted(p,NAN,0,0)});
        int polls = 0;
        bool stopped = false;
        try { plan_motion(start,"MOVEL",1,{shifted(p,15,0,0)},[&] {return ++polls >= 6;}); }
        catch (const std::runtime_error&) {stopped = true;}
        check(stopped && polls == 6, "cancellation");
        std::cout << "PASS: DH, relative moves, all hold axes, geometry, speed, continuity, diagnostics, cancellation\n";
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
