#ifndef LAB_MOTION_H
#define LAB_MOTION_H

#include "jog.h"
#include <string>

// Cartesian poses are flange XYZ in mm and fixed-axis ABC in degrees.
// For MOVEJ, PTP and JOINT the six entries are joint angles in degrees.
using Pose = std::array<double, 6>;

// Component signs between user joint angles and the geometric DH axes.
// The mapping is its own inverse. The viewer uses the same coefficients.
Pose panel_to_dh_signs();
Pose feedback_pose(const Frame& counts);
Frame simulation_start();

// One absolute target per 1 ms cycle. The start is implicit, the end included.
// Throws on cancellation or planning failure, without returning a partial path.
std::vector<Frame> plan_motion(const Frame& start, const std::string& kind,
                               double speed, const std::vector<Pose>& points,
                               const std::function<bool()>& cancelled);

// Carry only the ideal endpoint of successive single-axis steps. The
// controller discards this state on interruption or any other motion.
struct JogReference {
    int axis = -1;
    bool joint = false;
    Frame origin{}, endpoint{};
    double travel = 0;  // unrounded total from origin, in mm or degrees

    std::vector<Frame> plan(const Frame& start, const std::string& kind,
                            double speed, const std::vector<Pose>& points,
                            const std::function<bool()>& cancelled);
};

// Generate continuous jog frames off the bus thread until cancelled by the consumer.
void stream_hold(const Frame& start, bool joint, int axis, int sign, double speed,
                 const std::function<bool(const Frame&)>& emit);
#endif
