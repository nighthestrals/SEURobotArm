#ifndef LAB3_JOINT_ENCODER_H
#define LAB3_JOINT_ENCODER_H

#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>

namespace joint_encoder {

// The six axes on this lab arm use 19-bit encoders and a unit reduction ratio.
constexpr int resolution_bits = 19;
constexpr double counts_per_degree = (1 << resolution_bits) / 360.0;
// One set per process, selected before creating any worker threads. The
// function-local static of this external inline function is shared across TUs.
using Zeros = std::array<double, 6>;
inline Zeros& zero_deg()
{
    static Zeros offsets{{71.030731, -22.974472, -81.114120,
                          80.088272, 8.069458, -114.270859}};
    return offsets;
}
constexpr int direction[] = {-1, -1, -1, -1, -1, -1};

inline void check_axis(int axis)
{
    if (axis < 0 || axis >= 6) throw std::out_of_range("Expected axis J1 to J6.");
}

inline double degrees(int axis, int counts)
{
    check_axis(axis);
    return (counts / counts_per_degree - zero_deg()[axis]) * direction[axis];
}

inline int relative_target(int axis, int origin_counts, double relative_degrees)
{
    check_axis(axis);
    if (!std::isfinite(relative_degrees)) throw std::invalid_argument("Expected a finite angle.");
    const double delta = std::round(relative_degrees * direction[axis] * counts_per_degree);
    const double target = origin_counts + delta;
    if (!std::isfinite(target) || target < std::numeric_limits<std::int32_t>::min() ||
        target > std::numeric_limits<std::int32_t>::max())
        throw std::out_of_range("Target exceeds the signed 32-bit encoder representation.");
    return static_cast<int>(target);
}

} // namespace joint_encoder

#endif
