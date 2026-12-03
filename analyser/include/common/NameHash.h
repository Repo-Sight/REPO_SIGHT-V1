#pragma once

#include <cstdint>
#include <string>

namespace cma {

// 64-bit FNV-1a of an identifier. The C# front end keeps hashes of the type names a file mentions
// instead of the names, so a 25k-file scan does not hold millions of strings. Collisions between
// two real type names are astronomically unlikely, and the only effect would be one extra edge.
inline std::uint64_t hashName(const std::string& s) noexcept {
    std::uint64_t h = 1469598103934665603ULL;
    for (unsigned char c : s) {
        h ^= c;
        h *= 1099511628211ULL;
    }
    return h;
}

} // namespace cma
