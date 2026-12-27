// Offline regression. Do not include joint_encoder.h or use the planner's
// feedback to decide where a commanded raw frame would put the flange.
#include "motion.h"
#include <Eigen/Geometry>
#include <algorithm>
#include <cmath>
#include <iostream>
#include <stdexcept>

namespace {
using Vec = Eigen::Vector3d;
using Transform = Eigen::Isometry3d;
using Eigen::AngleAxisd;
constexpr double deg = 3.14159265358979323846 / 180;

// S5-90-ECO Craig table with the S5-90 drawing's flange length (166.5,
// not the 180.5 endpoint in the YAML). Origin here is the mounting surface.
Transform reference(const Pose& apos)
{
    const double a[] = {0,0,425,330,0,0}, alpha[] = {0,-90,0,180,90,90};
    const double d[] = {180,182,-155,-164,-164,166.5}, off[] = {0,-90,0,-90,0,0};
    Transform m = Transform::Identity();
    for (int j=0; j<6; ++j)
        m.translate(a[j]*Vec::UnitX()).rotate(AngleAxisd(deg*alpha[j],Vec::UnitX()))
         .translate(d[j]*Vec::UnitZ()).rotate(AngleAxisd(deg*(apos[j]+off[j]),Vec::UnitZ()));
    return m;
}

Eigen::Matrix3d rotation(const Pose& p)
{
    return (AngleAxisd(deg*p[5],Vec::UnitZ()) * AngleAxisd(deg*p[4],Vec::UnitY())
          * AngleAxisd(deg*p[3],Vec::UnitX())).toRotationMatrix();
}

// Inferred from the successful lab-2 raw -> DH convention and the wrist
// transformation DH -> APOS. No simultaneous raw/APOS measurement exists.
constexpr double zero[] = {71.030731,-22.974472,-81.114120,80.088272,8.069458,-114.270859};
constexpr int raw_to_apos[] = {-1,-1,1,1,1,-1};

Transform plant(const Frame& f)
{
    Pose apos{};
    for (int j=0; j<6; ++j) apos[j] = raw_to_apos[j]*(f[j]*360.0/524288-zero[j]);
    return reference(apos);
}

Frame raw(const Pose& apos)
{
    Frame f{};
    for (int j=0; j<6; ++j) f[j] = int(std::lround((zero[j]+raw_to_apos[j]*apos[j])*524288/360));
    return f;
}

void require(bool ok, const char* message)
{
    if (!ok) throw std::runtime_error(message);
}

void pendant(const Pose& apos, const Pose& cpos)
{
    const auto t = reference(apos);
    const double mm = (t.translation()-Vec(cpos[0],cpos[1],cpos[2])).norm();
    const double angle = AngleAxisd(t.linear().transpose()*rotation(cpos)).angle()/deg;
    std::cout << "APOS/CPOS reference: " << mm << " mm, " << angle << " deg\n";
    require(mm<1.3 && angle<0.001,"historical APOS/CPOS mismatch");
}

void turnaround(const Frame& start)
{
    for (double distance : {0.1,1.0,20.0}) {
        Frame current=start;
        JogReference ref;
        for (int sign : {1,-1}) for (int j=0;j<3;++j) {
            Pose delta{};
            delta[j]=sign*distance;
            const auto path=ref.plan(current,"JOG",35,{delta},{});
            const Vec travel=plant(path.back()).translation()-plant(current).translation();
            require((travel-delta[j]*Vec::Unit(j)).norm()<0.02,"mixed-axis incremental travel");
            current=path.back();
        }
        require((plant(current).translation()-plant(start).translation()).norm()<0.04,"XYZ closure");
    }
}

void repeated_steps(const Frame& start)
{
    const auto t0=plant(start);
    for (int axis=0;axis<3;++axis) for (int sign : {-1,1}) {
        JogReference ref;
        Frame current=start;
        for (int k=1;k<=200;++k) {
            Pose d{};
            d[axis]=(k<=100?sign:-sign)*0.1;
            current=ref.plan(current,"JOG",20,{d},{}).back();
            const auto actual=plant(current);
            const Vec expected=t0.translation()+Vec::Unit(axis)*(sign*0.1*std::min(k,200-k));
            require((actual.translation()-expected).norm()<0.02,"repeated step drift");
            require(AngleAxisd(t0.linear().transpose()*actual.linear()).angle()/deg<0.002,
                    "repeated step orientation drift");
        }
        require(current==start,"direction reversal lost the original encoder frame");
    }
}

void wrist_test()
{
    // J5 is one raw count away from zero. Only a tangential move forces
    // a large wrist swing. At this pose vertical travel must still work.
    const Frame start=raw({{-20,5,85,-5,0.001,0}});
    JogReference ref;
    for (bool held : {false,true}) {
        int emitted=0;
        bool diagnosed=false;
        try {
            if (held) stream_hold(start,false,1,1,20,[&](const Frame&){return ++emitted<100;});
            else ref.plan(start,"JOG",20,{{{0,1,0,0,0,0}}},{});
        } catch (const std::runtime_error& e) {
            diagnosed=std::string(e.what()).find("J6")!=std::string::npos;
        }
        require(diagnosed && emitted==0,"near-singular wrist turned for tiny Y jog");
    }
    const auto path=ref.plan(start,"JOG",20,{{{0,0,1,0,0,0}}},{});
    const Vec delta=plant(path.back()).translation()-plant(start).translation();
    require((delta-Vec::UnitZ()).norm()<0.02,"well-conditioned wrist Z move");
    Frame last=start;
    int n=0;
    stream_hold(start,false,2,1,10,[&](const Frame& f){last=f;return ++n<150;});
    const Vec held=plant(last).translation()-plant(start).translation();
    require((held-1.005*Vec::UnitZ()).norm()<0.02,"well-conditioned wrist Z hold");
}

struct Stats {
    int paths=0, frames=0, increment=0;
    double cross=0, error=0, angle=0, reverse=0, feedback=0, attitude=0;

    void run(const Frame& start, int axis, int sign, bool held, bool report)
    {
        const auto origin = plant(start);
        const auto p = feedback_pose(start);
        feedback = std::max(feedback,(origin.translation()-Vec(p[0],p[1],p[2]+180)).norm());
        attitude = std::max(attitude,AngleAxisd(origin.linear().transpose()*rotation(p)).angle()/deg);
        Frame last=start;
        Vec delta = Vec::Zero();
        double high=0, travel=0;
        int k=0;
        auto observe = [&](const Frame& f) {
            ++frames;
            ++k;
            for (int j=0; j<6; ++j) increment=std::max(increment,std::abs(f[j]-last[j]));
            last=f;
            const auto t = plant(f);
            delta = t.translation()-origin.translation();
            cross=std::max(cross,delta.cross(Vec::Unit(axis)).norm());
            angle=std::max(angle,AngleAxisd(origin.linear().transpose()*t.linear()).angle()/deg);
            const double progress=sign*delta[axis];
            high=std::max(high,progress);
            reverse=std::max(reverse,high-progress);
            return k<1050;
        };
        if (held) {
            stream_hold(start,false,axis,sign,10,observe);
            require(k==1050,"hold cancelled early");
            // First 100 ticks use a symmetric smoothstep, summed area 50.5 ticks.
            travel=10*(1050-49.5)/1000;
        } else {
            Pose jog{};
            travel=10;
            jog[axis]=travel*sign;
            JogReference ref;
            const auto path=ref.plan(start,"JOG",20,{jog},{});
            for (const Frame& f:path) observe(f);
            require(!path.empty(),"empty jog");
            require(path==plan_motion(start,"MOVELREL",20,{jog},{}),"relative path mismatch");
        }
        error=std::max(error,(delta-sign*travel*Vec::Unit(axis)).norm());
        if (report) std::cout << (sign>0?"+":"-") << "XYZ"[axis] << " -> " << delta.transpose() << " mm\n";
        ++paths;
    }

    void check() const
    {
        std::cout << paths << " paths, " << frames << " frames, max cross " << cross
                  << " mm, endpoint " << error << " mm, attitude drift " << angle
                  << " deg, backtrack " << reverse << " mm, step " << increment
                  << " counts, feedback " << feedback << " mm / " << attitude << " deg\n";
        require(cross<0.02 && error<0.02 && reverse<0.02,"Cartesian direction or length");
        require(angle<0.002 && increment<=73,"rotation drift or joint discontinuity");
        require(feedback<1e-8 && attitude<1e-8,"reported pose disagrees with raw frame");
    }
};
}

int main()
{
    try {
        // Two recorded pairs in HISTORICAL_EXAMPLE.md and interactive_20261013_102317048 #2.
        const Pose a{{50.339,-25.189,97.971,-19.963,89.791,-55.603}};
        const Pose b{{97.500,13.317,89.313,10.907,87.845,-8.482}};
        const Pose c{{17.027,-5.021,70.644,-24.853,90.737,-56.301}};
        pendant(a,{{37.057,344.681,488.412,178.621,2.382,15.908}});
        pendant(b,{{-270.874,547.279,350.752,178.612,2.385,15.921}});
        pendant(c,{{351.695,304.392,572.006,179.122,-0.013,-16.669}});
        // First two frames reconstructed from the 2026-12-10 pre-change joint records.
        const Frame work{{42672,-17658,23509,112331,136355,-109522}};
        const Frame cup{{-37520,-55644,27189,158907,139881,-189783}};
        Stats stats;
        for (const Frame& start : {work,cup,raw(a),raw(b),raw(c),
                raw({{-20,5,85,-5,90,0}}),raw({{-65,25,-81,34,-50,195}}),
                raw({{179.8,11,66,45,45,-359}}),
                raw({{33,12,60,72,60,90}}),raw({{33,12,60,72,60,-90}})})
            for (bool held : {false,true}) for (int axis=0;axis<3;++axis) for (int sign : {1,-1})
                stats.run(start,axis,sign,held,!held && start==work);
        stats.check();
        wrist_test();
        turnaround(work);
        turnaround(cup);
        repeated_steps(work);
        repeated_steps(cup);
        repeated_steps(raw({{33,12,60,72,60,90}}));
        return 0;
    } catch (const std::exception& ex) {
        std::cerr << ex.what() << '\n';
        return 1;
    }
}
