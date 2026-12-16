// SilicTS N1 numeric differential oracle. Project license not yet selected.
// Build one C++20 driver, rather than instantiating a new expression at
// every value pair. All operands arrive as bits, never through a double.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { asBits, evaluate, fixed } from './numeric-model.mjs';

const llvm = '20.1.8';
const windows = process.platform === 'win32';
const names = ['i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'i64', 'u64', 'f32', 'f64'];
const types = ['int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t', 'float', 'double'];

const source = String.raw`
#include <bit>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string>
#include <type_traits>
#include <utility>
using namespace std;
using word = uint64_t;

template<class T> T unpack(word bits) {
	if constexpr (is_same_v<T, float>) return bit_cast<float>(uint32_t(bits));
	else if constexpr (is_same_v<T, double>) return bit_cast<double>(bits);
	else return static_cast<T>(bits);
}

template<class T> void emit(T value) {
	if constexpr (is_same_v<T, bool>) cout << "bool:" << value;
	else {
		constexpr bool fp = is_floating_point_v<T>;
		cout << (fp ? 'f' : is_signed_v<T> ? 'i' : 'u') << sizeof(T) * 8 << ':';
		if constexpr (fp) {
			if (isnan(value)) cout << "NaN";
			else if constexpr (sizeof(T) == 4) cout << bit_cast<uint32_t>(value);
			else cout << bit_cast<word>(value);
		} else cout << word(make_unsigned_t<T>(value));
	}
}

// Every integer cast below is in range or an integer-to-integer modular
// conversion. In particular, never compare x against double(UINT64_MAX).
template<class T, class A> T saturate(A x) {
	if constexpr (is_floating_point_v<T>) return static_cast<T>(x);
	else if constexpr (is_integral_v<A>) {
		if (cmp_less(x, numeric_limits<T>::min())) return numeric_limits<T>::min();
		if (cmp_greater(x, numeric_limits<T>::max())) return numeric_limits<T>::max();
		return static_cast<T>(x);
	} else {
		const double limit = ldexp(1.0, numeric_limits<T>::digits);
		if (isnan(x)) return 0;
		if (x >= limit) return numeric_limits<T>::max();
		if (x <= (is_signed_v<T> ? -limit : 0)) return numeric_limits<T>::min();
		return static_cast<T>(x);
	}
}

template<class T, class A> T implicit(A x) {
	if constexpr (is_integral_v<T> && is_floating_point_v<A>) return saturate<T>(x);
	else return static_cast<T>(x);
}

template<class T, class A> void convert(const string& op, A x) {
	if constexpr (is_floating_point_v<T>) return emit(static_cast<T>(x));
	else {
		if (op == "implicit") return emit(implicit<T>(x));
		if (op == "saturate") return emit(saturate<T>(x));
		if (op == "wrap") {
			if constexpr (is_floating_point_v<A>) {
				if (!isfinite(x)) return emit(T(0));
				const word low = word(fmod(fabs(double(x)), 0x1p64));
				return emit(T(x < 0 ? -low : low));
			} else return emit(T(x));
		}
		bool fits;
		if constexpr (is_integral_v<A>) fits = in_range<T>(x);
		else {
			const double limit = ldexp(1.0, numeric_limits<T>::digits);
			const A whole = trunc(x);
			fits = (op == "trunc" || whole == x) && whole >= (is_signed_v<T> ? -limit : 0) && whole < limit;
		}
		if (fits) emit(T(x));
		else cout << (op == "tryFrom" || op == "parse" ? "undefined" : "conversion");
	}
}

template<class A, class B> int order(A a, B b) {
	if constexpr (is_integral_v<A> && is_integral_v<B>) return cmp_less(a,b) ? -1 : cmp_greater(a,b) ? 1 : 0;
	else if constexpr (is_floating_point_v<A> && is_floating_point_v<B>) return a < b ? -1 : a > b ? 1 : 0;
	else if constexpr (is_floating_point_v<A>) return -order(b,a);
	else {
		// Keep the integer exact. Only the integral part of the real is
		// converted, and only after proving the signed/unsigned bound.
		if (b < -0x1p63) return 1;
		if (b >= 0x1p64) return -1;
		const int c = b < 0 ? order(a, int64_t(b)) : order(a, word(b));
		return c || b == trunc(b) ? c : b < 0 ? 1 : -1;
	}
}

template<class T> void format(T x) {
	cout << "string:";
	if constexpr (is_integral_v<T>) cout << +x;
	else {
		if (isnan(x)) { cout << "NaN"; return; }
		if (x == 0) { cout << '0'; return; }
		if (x < 0) { cout << '-'; x = -x; }
		if (isinf(x)) { cout << "Infinity"; return; }
		char buf[64];
		auto converted = to_chars(buf, buf + sizeof buf, x, chars_format::scientific);
		if (converted.ec != errc{}) abort();
		string text(buf, converted.ptr);
		auto e = text.find('e');
		int exponent = stoi(text.substr(e + 1));
		text.resize(e);
		if (exponent < -6 || exponent >= 21) {
			cout << text << 'e' << (exponent < 0 ? "" : "+") << exponent;
			return;
		}
		if (text.size() > 1) text.erase(1, 1);
		int point = exponent + 1;
		if (point <= 0) cout << "0." << string(-point, '0') << text;
		else if (point >= int(text.size())) cout << text << string(point - text.size(), '0');
		else cout << text.insert(point, ".");
	}
}

template<class T> void parse(const string& op, string s, int radix) {
	const char* bad = op == "parse" ? "undefined" : "conversion";
	const char* spaces = " \t\n\r\f\v";
	s.erase(0, s.find_first_not_of(spaces));
	s.erase(s.find_last_not_of(spaces) + 1);
	bool neg = s.starts_with('-');
	if (neg || s.starts_with('+')) s.erase(0, 1);
	if (s.empty() || s.starts_with('-') || s.starts_with('+')) { cout << bad; return; }
	if constexpr (is_integral_v<T>) {
		if (!radix) {
			radix = 10;
			if (s.starts_with("0x") || s.starts_with("0X")) radix = 16;
			if (s.starts_with("0b") || s.starts_with("0B")) radix = 2;
			if (s.starts_with("0o") || s.starts_with("0O")) radix = 8;
			if (radix != 10) s.erase(0, 2);
		}
		if (radix < 2 || radix > 36) { cout << bad; return; }
		word value;
		auto parsed = from_chars(s.data(), s.data() + s.size(), value, radix);
		const word max = neg ? word(0) - word(numeric_limits<T>::min()) : word(numeric_limits<T>::max());
		if (parsed.ec != errc{} || parsed.ptr != s.data() + s.size() || value > max) cout << bad;
		else emit(T(neg ? -value : value));
	} else {
		T value;
		auto parsed = from_chars(s.data(), s.data() + s.size(), value, chars_format::general);
		if (parsed.ptr != s.data() + s.size() || parsed.ec == errc::invalid_argument || s.find('(') != string::npos) {
			cout << bad;
			return;
		}
		if (parsed.ec == errc::result_out_of_range) {
			if constexpr (is_same_v<T, float>) value = strtof(s.c_str(), nullptr);
			else value = strtod(s.c_str(), nullptr);
		}
		emit(neg ? -value : value);
	}
}

template<class A> void unary(const string& op, A a, bool single) {
	if (op == "format") return format(a);
	if (op == "min" || op == "max") return emit(a);
	if (op == "truthy") return emit(a != 0 && !isnan(a));
	if (op == "+") return emit(+a);
	if (op == "-") return emit(-a);
	if (op == "++") return emit(++a);
	if (op == "--") return emit(--a);
	if constexpr (is_integral_v<A>) {
		if (op == "~") return emit(~a);
		if (op == "clz32") return emit(countl_zero(uint32_t(a)));
		if (op == "abs") return emit(A(a < 0 ? -a : a));
		if (op == "sign") return emit((a > 0) - (a < 0));
		if (op == "trunc" || op == "floor" || op == "ceil" || op == "round") return emit(a);
		if (single) return unary(op, float(a), true);
	} else {
		if (op == "abs") return emit(fabs(a));
		if (op == "sign") return emit(a == 0 || isnan(a) ? a : copysign(A(1), a));
		if (op == "floor") return emit(floor(a));
		if (op == "ceil") return emit(ceil(a));
		if (op == "trunc") return emit(trunc(a));
		if (op == "round") {
			// Half toward +infinity, preserving negative zero.
			A integral;
			const A f = modf(a, &integral);
			return emit(f >= A(0.5) ? integral + A(1) : f < A(-0.5) ? integral - A(1) : integral);
		}
	}
	// Select the double overload before evaluating the real function.
	if constexpr (is_same_v<A, float>) {
		if (!single) return unary(op, double(a), false);
	}
	if (op == "sqrt") return emit(sqrt(a));
	if (op == "sin") return emit(sin(a));
	if (op == "cos") return emit(cos(a));
	if (op == "tan") return emit(tan(a));
	if (op == "exp") return emit(exp(a));
	if (op == "log") return emit(log(a));
	abort();
}

template<class A, class B> void binary(string op, A a, B b, bool single) {
	using R = decltype(a + b);
	constexpr bool integral = is_integral_v<R>;
	const bool unordered = isnan(a) || isnan(b);
	if (op == "sameValueZero" && unordered) return emit(isnan(a) && isnan(b));
	if (op == "===" || op == "==" || op == "sameValueZero") return emit(!unordered && order(a,b) == 0);
	if (op == "!==" || op == "!=") return emit(unordered || order(a,b) != 0);
	if (op == "<") return emit(!unordered && order(a,b) < 0);
	if (op == ">") return emit(!unordered && order(a,b) > 0);
	if (op == "<=") return emit(!unordered && order(a,b) <= 0);
	if (op == ">=") return emit(!unordered && order(a,b) >= 0);
	if (op == "min" || op == "max") {
		using C = common_type_t<A,B>;
		if (unordered) return emit(numeric_limits<C>::quiet_NaN());
		int c = order(a,b);
		if (a == 0 && b == 0) c = int(signbit(b)) - int(signbit(a));
		return emit((op == "min" ? c <= 0 : c >= 0) ? C(a) : C(b));
	}
	const bool store = op.ends_with('=');
	if (store) op.pop_back();
	auto finish = [&](auto value) { if (store) emit(implicit<A>(value)); else emit(value); };
	if (op == "+") return finish(a + b);
	if (op == "-") return finish(a - b);
	if (op == "*") return finish(a * b);
	if (op == "pow" || op == "**") {
		// Force both arguments to the selected width before C++ overload resolution.
		if (!is_same_v<R, double> && (single || store)) return finish(pow(float(a), float(b)));
		return finish(pow(double(a), double(b)));
	}
	if constexpr (integral) {
		if (op == "/" || op == "%") {
			const R x = a, y = b;
			if (y == 0) { cout << "division by zero"; return; }
			if (is_signed_v<R> && x == numeric_limits<R>::min() && y == R(-1)) return finish(op == "/" ? x : R(0));
			return finish(op == "/" ? x / y : x % y);
		}
		if (op == "&") return finish(a & b);
		if (op == "|") return finish(a | b);
		if (op == "^") return finish(a ^ b);
		if (op == "imul") return emit(int32_t(uint32_t(a) * uint32_t(b)));
		using Left = decltype(+a);
		const unsigned count = unsigned(b) & (sizeof(Left) * 8 - 1);
		if (op == "<<") return finish(a << count);
		if (op == ">>") return finish(a >> count);
		if (op == ">>>") return finish(make_unsigned_t<Left>(a) >> count);
	} else {
		if (op == "/") return finish(a / b);
		if (op == "%") return finish(fmod(R(a), R(b)));
	}
	abort();
}

template<class A> void dispatch(const string& op, A a, int target, word bits, bool single) {
	switch (target) {
		case -1: return unary(op, a, single);
${types.map((type, i) => '\t\tcase ' + i + ': return binary(op, a, unpack<' + type + '>(bits), single);').join('\n')}
${types.map((type, i) => '\t\tcase ' + (10 + i) + ': return convert<' + type + '>(op, a);').join('\n')}
		default: abort();
	}
}

int main() {
	ios::sync_with_stdio(false);
	cin.tie(nullptr);
	int type, target, extra;
	string op, arg;
	word other;
	while (cin >> op >> type >> arg >> target >> other >> extra) {
		if (type == -1) {
			string s;
			if (arg != "-") for (size_t i = 0; i < arg.size(); i += 2) s += char(stoul(arg.substr(i, 2), nullptr, 16));
			switch (target) {
${types.map((type, i) => '\t\t\t\tcase ' + (10 + i) + ': parse<' + type + '>(op, s, extra); break;').join('\n')}
				default: abort();
			}
		} else {
			const word bits = stoull(arg);
			switch (type) {
${types.map((type, i) => '\t\t\t\tcase ' + i + ': dispatch(op, unpack<' + type + '>(bits), target, other, extra != 0); break;').join('\n')}
				default: abort();
			}
		}
		cout << '\n';
	}
}
`;

function invoke(command, args, cwd, input) {
	const run = spawnSync(command, args, { cwd, input, encoding: 'utf8', windowsHide: true,
		timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
	if (run.error) throw run.error;
	if (run.status !== 0) throw new Error(command + ' exited ' + (run.signal ?? run.status) + '\n' + run.stderr);
	return run.stdout.replaceAll('\r\n', '\n');
}

function pinnedClang(dir) {
	const name = windows ? 'clang.exe' : 'clang';
	const paths = process.env.UVM_CLANG ? [process.env.UVM_CLANG] : [
		process.env.UVM_LLVM_DIR && join(process.env.UVM_LLVM_DIR, 'bin', name),
		fileURLToPath(new URL('../../.cache/llvm/' + llvm + '/bin/' + name, import.meta.url)),
		'clang',
	];
	for (const path of paths.filter(Boolean)) {
		try {
			const version = invoke(path, ['--version'], dir).match(/clang version (\d+\.\d+\.\d+)/i);
			if (version?.[1] === llvm) return path;
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
	}
	throw new Error('Numeric reference needs Clang ' + llvm + '. Set UVM_CLANG to the pinned executable.');
}

function typeIndex(kind, pointer) {
	const i = names.indexOf(fixed(kind, pointer));
	if (i === -1) throw new Error('unsupported numeric kind ' + kind);
	return i;
}

function encode({ op, a, b, to, pointer = 32, radix }) {
	const text = a.kind === 'string';
	const left = text ? -1 : typeIndex(a.kind, pointer);
	const arg = text ? (Buffer.from(a.value).toString('hex') || '-') : asBits(a, pointer);
	const conversion = to && ['implicit', 'checked', 'saturate', 'wrap', 'tryFrom', 'trunc', 'parse'].includes(op);
	const target = conversion ? 10 + typeIndex(to, pointer) : b ? typeIndex(b.kind, pointer) : -1;
	return [op.replace(/^Math\./, ''), left, arg, target, b ? asBits(b, pointer) : 0, text ? radix ?? 0 : Number(to !== 'f64')].join(' ');
}

export function resultBits(value, pointer = 32) {
	if (value.error) return value.error;
	if (value.kind === 'undefined') return 'undefined';
	if (value.kind === 'string') return 'string:' + value.value;
	const bits = Number.isNaN(value.value) ? 'NaN' : asBits(value, pointer);
	return fixed(value.kind, pointer) + ':' + bits;
}

// A bounded stream keeps the full product from generating a giant translation
// unit, command line or log. Disagreements include both source operands.
export function compareCxx(cases) {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-numeric-'));
	try {
		const exe = join(dir, windows ? 'reference.exe' : 'reference');
		const cpp = join(dir, 'reference.cpp');
		writeFileSync(cpp, source);
		invoke(pinnedClang(dir), ['--driver-mode=g++', '-std=c++20', '-O0', '-fwrapv', '-ffp-contract=off',
			...(windows ? ['-fuse-ld=lld'] : []), cpp, '-o', exe], dir);
		let count = 0;
		const batch = [];
		const digest = text => createHash('sha256').update(text).digest('hex');
		function check() {
			if (!batch.length) return;
			const output = invoke(exe, [], dir, batch.map(encode).join('\n') + '\n');
			const expected = batch.map(item => resultBits(evaluate(item), item.pointer));
			if (digest(output) !== digest(expected.join('\n') + '\n')) {
				const actual = output.split('\n');
				const diff = [];
				for (let i = 0; i < batch.length && diff.length < 8; i++) {
					if (actual[i] !== expected[i]) diff.push({ index: count + i, ...batch[i], model: expected[i], cpp: actual[i] });
				}
				throw new Error('Numeric reference mismatch (expected ' + batch.length + ' lines, got ' + (actual.length - 1)
					+ ')\n' + inspect(diff, { depth: 4 }));
			}
			count += batch.length;
			batch.length = 0;
		}
		for (const item of cases) {
			batch.push(item);
			if (batch.length === 16384) check();
		}
		check();
		return count;
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	}
}
