// SilicTS N1 explicit-width reference. Project license not selected.
// Compile as C++20 with -O2 -fwrapv -ffp-contract=off. See numeric.md.
#include <cstdint>
#include <cstdio>
#include <utility>

#ifdef ESP_PLATFORM
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#else
#include <chrono>
#endif

namespace {
using i32 = std::int32_t;
using u32 = std::uint32_t;
using i64 = std::int64_t;
using u8 = std::uint8_t;
using f32 = float;
static_assert(sizeof(f32) == 4);

constexpr i32 count = 4096;
u8 bytes[1024];

double lcg(i32 seed, i32 n) {
	u32 x = u32(seed);
	for (i32 i = 0; i < n; ++i) x = x * 1664525u + 1013904223u;
	return x;
}

double mix(i32 seed, i32 n) {
	i32 x = seed;
	for (i32 i = 0; i < n; ++i) {
		x += i;
		x ^= x >> 7;
		x -= 0x13579b;
	}
	return x;
}

double divide(i32 seed, i32 n) {
	i32 total = 0;
	for (i32 i = 0; i < n; ++i) {
		const i32 divisor = (i + seed) & 31;
		if (divisor != 0) total += (i - 90000) / divisor;
	}
	return total;
}

double delta(i32 seed, i32 n) {
	constexpr i64 origin = 9007199254740992LL;
	i64 previous = origin + seed;
	i64 total = 0;
	for (i32 i = 1; i <= n; ++i) {
		const i64 now = origin + i64(i) * 1001 + ((i * seed) & 31);
		total += (now - previous) ^ 3;
		previous = now;
	}
	return double(total);
}

double axpy(i32 seed, i32 n) {
	constexpr f32 a = 0.375f;
	f32 x = f32(seed);
	f32 y = 0;
	for (i32 i = 0; i < n; ++i) {
		y = a * x + y;
		x += 0.03125f;
	}
	return y;
}

double constants(i32 seed, i32 n) {
	f32 x = f32(seed);
	f32 total = 0;
	for (i32 i = 0; i < n; ++i) {
		total += x * 0.1f + 0.5f;
		x += 0.125f;
	}
	return total;
}

double compare(i32 seed, i32 n) {
	i32 a = seed * 1664525;
	u32 b = u32(seed) * 2654435769u;
	i32 hits = 0;
	for (i32 i = 0; i < n; ++i) {
		a = i32(u32(a) + 1103515245u);
		b += 2654435769u;
		if (std::cmp_less(a, b)) ++hits;
	}
	return hits;
}

double narrow(i32 seed, i32 n) {
	u8 x = u8(seed);
	for (i32 i = 0; i < n; ++i) {
		x = u8(x + 13);
		x ^= x >> 3;
	}
	return x;
}

double proven(i32 seed, i32 n) {
	i32 total = 0;
	for (i32 i = 0; i < n; ++i) {
		const i32 x = seed + (i & 127);
		total += u8(x & 255);
	}
	return total;
}

double checked(i32 seed, i32 n) {
	i32 total = 0;
	for (i32 i = 0; i < n; ++i) {
		const i32 x = seed + (i & 127);
		total += u8(x);
	}
	return total;
}

double exact_int(i32 seed, i32 n) {
	f32 x = f32(seed);
	i32 total = 0;
	for (i32 i = 0; i < n; ++i) {
		total += i32(x);
		x += 1.0f;
	}
	return total;
}

double coord(i32 seed, i32 n) {
	f32 total = 0;
	for (i32 i = 0; i < n; ++i) total += f32(seed + i) - 12.5f;
	return total;
}

double buffer_sum(i32, i32 n) {
	u32 total = 0;
	for (i32 i = 0; i < n; ++i) total += bytes[i];
	return total;
}

i64 micros() {
#ifdef ESP_PLATFORM
	return esp_timer_get_time();
#else
	using namespace std::chrono;
	return duration_cast<microseconds>(steady_clock::now().time_since_epoch()).count();
#endif
}

using Work = double (*)(i32, i32);

void pass(int round, const char* suffix, i32 seed) {
	const auto run = [=](const char* name, Work work, i32 n = count) {
		// Keep the timed call opaque to the optimizer. No volatile accesses
		// inside the numeric loops. The checksum is printed after timing.
		Work volatile selected = work;
		const i64 start = micros();
		const double result = selected(seed, n);
		const i64 elapsed = micros() - start;
		std::printf("BENCH %d %s%s %.9f\n", round, name, suffix, double(elapsed) / n);
		std::printf("CHECK %d %s%s %.17g\n", round, name, suffix, result);
	};
	run("num-u32-lcg", lcg);
	run("num-i32-mix", mix);
	run("num-i32-div", divide);
	run("num-i64-delta", delta);
	run("num-f32-axpy", axpy);
	run("num-f32-const", constants);
	run("num-cmp-mixed", compare);
	run("num-narrow-u8", narrow);
	run("num-cast-proven", proven);
	run("num-cast-checked", checked);
	run("num-f32-to-int-exact", exact_int);
	run("num-f32-coord", coord);
	for (i32 i = 0; i < i32(sizeof(bytes)); ++i) bytes[i] = u8(i * 13 + seed);
	bytes[0] = 0;
	run("num-buffer-sum", buffer_sum, i32(sizeof(bytes)));
}
} // namespace

#ifdef ESP_PLATFORM
extern "C" void app_main() {
#else
int main() {
#endif
	for (int round = 1; round <= 27; ++round) {
		pass(round, "", 37);
		pass(round, "-vary", (round * 37 + 17) & 127);
#ifdef ESP_PLATFORM
		if (round != 27) vTaskDelay(pdMS_TO_TICKS(1000));
#endif
	}
}
