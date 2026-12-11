// SilicTS WebSocket client natives for @silicts/websocket/client. Project
// license not selected.
// No exceptions or RTTI: firmware may build this library without them.
#include "silicts_websocket.h"

#include <cstring>

#if defined(ESP_PLATFORM)
#include "esp_random.h"
#else
#include <random>
#endif

namespace {
constexpr size_t MAX_PAYLOAD = 65536 - 14;
constexpr size_t MAX_REQUEST = 8192;
const char GUID[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// 32 bits from the platform's cryptographic random source: the hardware
// generator on ESP32, the operating system's generator on desktop hosts.
uint32_t randomWord() {
#if defined(ESP_PLATFORM)
	return esp_random();
#else
	// Non-deterministic on the supported hosts: the CRT's rand_s on Windows,
	// getrandom or /dev/urandom on Linux and arc4random on macOS.
	thread_local std::random_device device;
	return static_cast<uint32_t>(device());
#endif
}

uint32_t rotate(uint32_t value, int bits) { return (value << bits) | (value >> (32 - bits)); }

void sha1(const uint8_t* data, size_t length, uint8_t digest[20]) {
	uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
	// Padding: 0x80, zeros, then the bit length in the last eight bytes.
	const size_t total = ((length + 8) / 64 + 1) * 64;
	const uint64_t bits = static_cast<uint64_t>(length) * 8;
	uint8_t block[64];
	uint32_t w[80];
	for (size_t offset = 0; offset < total; offset += 64) {
		for (size_t index = 0; index < 64; index++) {
			const size_t at = offset + index;
			block[index] = at < length ? data[at] : at == length ? 0x80 : 0;
		}
		if (offset + 64 == total)
			for (int index = 0; index < 8; index++) block[56 + index] = static_cast<uint8_t>(bits >> (56 - 8 * index));
		for (int index = 0; index < 16; index++)
			w[index] = static_cast<uint32_t>(block[4 * index]) << 24 | static_cast<uint32_t>(block[4 * index + 1]) << 16
				| static_cast<uint32_t>(block[4 * index + 2]) << 8 | block[4 * index + 3];
		for (int index = 16; index < 80; index++) w[index] = rotate(w[index - 3] ^ w[index - 8] ^ w[index - 14] ^ w[index - 16], 1);
		uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
		for (int index = 0; index < 80; index++) {
			uint32_t f, k;
			if (index < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
			else if (index < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
			else if (index < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
			else { f = b ^ c ^ d; k = 0xCA62C1D6; }
			const uint32_t next = rotate(a, 5) + f + e + k + w[index];
			e = d; d = c; c = rotate(b, 30); b = a; a = next;
		}
		h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
	}
	for (int index = 0; index < 20; index++) digest[index] = static_cast<uint8_t>(h[index / 4] >> (24 - 8 * (index % 4)));
}

std::string base64(const uint8_t* data, size_t length) {
	static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	std::string text;
	for (size_t index = 0; index < length; index += 3) {
		const uint32_t chunk = static_cast<uint32_t>(data[index]) << 16
			| (index + 1 < length ? static_cast<uint32_t>(data[index + 1]) << 8 : 0) | (index + 2 < length ? data[index + 2] : 0);
		text += alphabet[chunk >> 18 & 63];
		text += alphabet[chunk >> 12 & 63];
		text += index + 1 < length ? alphabet[chunk >> 6 & 63] : '=';
		text += index + 2 < length ? alphabet[chunk & 63] : '=';
	}
	return text;
}

struct Field {
	const char* text;
	size_t length;
};

char lower(char value) { return value >= 'A' && value <= 'Z' ? static_cast<char>(value + 32) : value; }

bool same(Field field, const char* text) {
	const size_t length = std::strlen(text);
	if (field.length != length) return false;
	for (size_t index = 0; index < length; index++)
		if (lower(field.text[index]) != text[index]) return false;
	return true;
}

bool sameFold(Field left, Field right) {
	if (left.length != right.length) return false;
	for (size_t index = 0; index < left.length; index++)
		if (lower(left.text[index]) != lower(right.text[index])) return false;
	return true;
}

// RFC 9110 token characters.
bool token(Field field, size_t maximum) {
	if (field.length == 0 || field.length > maximum) return false;
	for (size_t index = 0; index < field.length; index++) {
		const char value = field.text[index];
		if (!((value >= '0' && value <= '9') || (value >= 'A' && value <= 'Z') || (value >= 'a' && value <= 'z')
			|| std::strchr("!#$%&'*+-.^_`|~", value) != nullptr) || value == 0)
			return false;
	}
	return true;
}

Field trim(Field field) {
	while (field.length && (field.text[0] == ' ' || field.text[0] == '\t')) { field.text++; field.length--; }
	while (field.length && (field.text[field.length - 1] == ' ' || field.text[field.length - 1] == '\t')) field.length--;
	return field;
}

bool hasToken(Field list, const char* wanted) {
	size_t start = 0;
	for (size_t index = 0; index <= list.length; index++) {
		if (index < list.length && list.text[index] != ',') continue;
		if (same(trim(Field{list.text + start, index - start}), wanted)) return true;
		start = index + 1;
	}
	return false;
}

std::string accepted(const std::string& key) {
	const std::string input = key + GUID;
	uint8_t digest[20];
	sha1(reinterpret_cast<const uint8_t*>(input.data()), input.size(), digest);
	return base64(digest, 20);
}

const char* const MANAGED[] = {"host", "upgrade", "connection", "content-length", "transfer-encoding", "sec-websocket-key",
	"sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions"};

// The start of a refused handshake's body as printable ASCII: a JSON
// "message" string when there is one, else its first line; at most 200 bytes.
std::string refusal(const char* body, size_t length) {
	if (length > 1024) length = 1024;
	Field text{body, length};
	const char* label = nullptr;
	for (size_t index = 0; index + 9 <= length; index++)
		if (std::memcmp(body + index, "\"message\"", 9) == 0) { label = body + index + 9; break; }
	if (label != nullptr) {
		const char* open = static_cast<const char*>(std::memchr(label, '"', body + length - label));
		if (open != nullptr) {
			const char* close = static_cast<const char*>(std::memchr(open + 1, '"', body + length - open - 1));
			text = Field{open + 1, static_cast<size_t>((close != nullptr ? close : body + length) - open - 1)};
		}
	}
	const char* line = static_cast<const char*>(std::memchr(text.text, '\n', text.length));
	if (line != nullptr) text.length = static_cast<size_t>(line - text.text);
	text = trim(Field{text.text, text.length});
	while (text.length && text.text[text.length - 1] == '\r') text = trim(Field{text.text, text.length - 1});
	std::string reason;
	for (size_t index = 0; index < text.length && reason.size() < 200; index++) {
		const char value = text.text[index];
		reason += value >= 32 && value < 127 ? value : '?';
	}
	return reason;
}
}  // namespace

std::vector<uint8_t> clientFrame(uint8_t first, const uint8_t* payload, size_t length) {
	if (length > MAX_PAYLOAD) return {};
	const size_t header = length < 126 ? 6 : 8;
	std::vector<uint8_t> frame(header + length);
	uint8_t* bytes = frame.data();
	bytes[0] = first;
	if (header == 6) {
		bytes[1] = static_cast<uint8_t>(0x80 | length);
	} else {
		bytes[1] = 0x80 | 126;
		bytes[2] = static_cast<uint8_t>(length >> 8);
		bytes[3] = static_cast<uint8_t>(length);
	}
	const uint32_t key = randomWord();
	uint8_t mask[4] = {static_cast<uint8_t>(key >> 24), static_cast<uint8_t>(key >> 16), static_cast<uint8_t>(key >> 8), static_cast<uint8_t>(key)};
	std::memcpy(bytes + header - 4, mask, 4);
	uint8_t* out = bytes + header;
	// Four bytes at a time: the key repeats every four bytes, so one 32-bit
	// word of the key in memory order masks one word of payload.
	uint32_t word;
	std::memcpy(&word, mask, 4);
	size_t index = 0;
	for (; index + 4 <= length; index += 4) {
		uint32_t chunk;
		std::memcpy(&chunk, payload + index, 4);
		chunk ^= word;
		std::memcpy(out + index, &chunk, 4);
	}
	for (; index < length; index++) out[index] = payload[index] ^ mask[index & 3];
	return frame;
}

double frameHeader(const uint8_t* bytes, size_t length, uint32_t count) {
	if (count > length) return -8;
	length = count;
	if (length < 2) return 0;
	const uint8_t first = bytes[0], second = bytes[1];
	if ((first & 0x70) != 0) return -1;
	if ((second & 0x80) != 0) return -2;
	const unsigned opcode = first & 15;
	const bool final = (first & 0x80) != 0;
	uint64_t size = second & 127;
	unsigned header = 2;
	if (size == 126) {
		if (length < 4) return 0;
		size = static_cast<uint64_t>(bytes[2]) << 8 | bytes[3];
		if (size < 126) return -3;
		header = 4;
	} else if (size == 127) {
		if (length < 10) return 0;
		size = 0;
		for (int index = 2; index < 10; index++) size = size << 8 | bytes[index];
		if ((size >> 63) != 0 || size < 65536) return -4;
		if ((size >> 32) != 0) return -5;
		header = 10;
	}
	if (opcode >= 8 && (opcode > 10 || !final || size > 125)) return -6;
	if (opcode > 2 && opcode < 8) return -7;
	return static_cast<double>(header) + 16.0 * (opcode + 16.0 * ((final ? 1 : 0) + 2.0 * static_cast<double>(size)));
}

std::string clientHandshake(const uint8_t* spec, size_t length, uint32_t protocolCount, uint32_t headerCount) {
	if (protocolCount > 16) return "-WebSocket offers at most 16 subprotocols";
	if (headerCount > 32) return "-Too many WebSocket request headers";
	const size_t expected = 2 + protocolCount + 2 * static_cast<size_t>(headerCount);
	Field fields[2 + 16 + 64];
	size_t count = 0, start = 0;
	const char* text = reinterpret_cast<const char*>(spec);
	for (size_t index = 0; index <= length; index++) {
		if (index < length && text[index] != '\n') continue;
		if (count == expected) return "-WebSocket host, path, subprotocols and headers cannot contain line breaks";
		fields[count++] = Field{text + start, index - start};
		start = index + 1;
	}
	if (count != expected) return "-WebSocket host, path, subprotocols and headers cannot contain line breaks";
	const Field host = fields[0], path = fields[1];
	if (host.length < 1 || host.length > 259) return "-Invalid WebSocket host";
	for (size_t index = 0; index < host.length; index++) {
		const char value = host.text[index];
		if (!((value >= '0' && value <= ':') || (value >= 'A' && value <= 'Z') || (value >= 'a' && value <= 'z') || value == '-' || value == '.'))
			return "-WebSocket host must be an ASCII hostname or IPv4 address with an optional port";
	}
	if (path.length < 1 || path.length > 2048 || path.text[0] != '/') return "-WebSocket path must be a bounded origin-form path";
	for (size_t index = 0; index < path.length; index++) {
		const unsigned char value = static_cast<unsigned char>(path.text[index]);
		if (value <= 32 || value >= 127 || value == '#') return "-WebSocket path requires ASCII with percent-encoded data and no fragment";
	}
	uint8_t nonce[16];
	for (int index = 0; index < 16; index += 4) {
		const uint32_t word = randomWord();
		for (int byte = 0; byte < 4; byte++) nonce[index + byte] = static_cast<uint8_t>(word >> (24 - 8 * byte));
	}
	const std::string key = base64(nonce, 16);
	std::string request = "GET ";
	request.append(path.text, path.length);
	request += " HTTP/1.1\r\nHost: ";
	request.append(host.text, host.length);
	request += "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key + "\r\n";
	for (uint32_t index = 0; index < protocolCount; index++) {
		const Field protocol = fields[2 + index];
		if (!token(protocol, 128)) return "-Invalid WebSocket subprotocol";
		request += index == 0 ? "Sec-WebSocket-Protocol: " : ", ";
		request.append(protocol.text, protocol.length);
		if (index + 1 == protocolCount) request += "\r\n";
	}
	for (uint32_t index = 0; index < headerCount; index++) {
		const Field name = fields[2 + protocolCount + 2 * index], value = fields[3 + protocolCount + 2 * index];
		if (!token(name, 256)) return "-Invalid WebSocket header name";
		for (const char* managed : MANAGED)
			if (same(name, managed)) return "-WebSocket upgrade headers are managed by the client";
		for (uint32_t other = 0; other < index; other++)
			if (sameFold(name, fields[2 + protocolCount + 2 * other])) return "-Duplicate WebSocket request header";
		if (value.length > 4096) return "-Invalid WebSocket header value";
		for (size_t at = 0; at < value.length; at++) {
			const unsigned char byte = static_cast<unsigned char>(value.text[at]);
			if ((byte < 32 && byte != 9) || byte == 127) return "-Invalid WebSocket header value";
		}
		request.append(name.text, name.length);
		request += ": ";
		request.append(value.text, value.length);
		request += "\r\n";
	}
	request += "\r\n";
	if (request.size() > MAX_REQUEST) return "-WebSocket request head exceeds 8 KiB";
	return "+" + accepted(key) + request;
}

std::string clientHandshakeReply(const uint8_t* reply, size_t length, const char* accept, const char* protocols) {
	const char* text = reinterpret_cast<const char*>(reply);
	size_t end = 0;
	while (end + 4 <= length && std::memcmp(text + end, "\r\n\r\n", 4) != 0) end++;
	if (end + 4 > length) return "";
	const Field status{text, end < 12 ? end : 12};
	if (status.length < 12 || std::memcmp(text, "HTTP/1.1 ", 9) != 0 || !(text[9] >= '0' && text[9] <= '9')
		|| !(text[10] >= '0' && text[10] <= '9') || !(text[11] >= '0' && text[11] <= '9'))
		return "-WebSocket handshake refused: HTTP 0";
	if (std::memcmp(text + 9, "101", 3) != 0) {
		const std::string reason = refusal(text + end + 4, length - end - 4);
		return "-WebSocket handshake refused: HTTP " + std::string(text + 9, 3) + (reason.empty() ? "" : ": " + reason);
	}
	const char* const names[] = {"upgrade", "connection", "sec-websocket-accept", "sec-websocket-extensions", "sec-websocket-protocol"};
	Field values[5] = {};
	bool present[5] = {};
	size_t at = static_cast<const char*>(std::memchr(text, '\n', end)) != nullptr
		? static_cast<size_t>(static_cast<const char*>(std::memchr(text, '\n', end)) - text) + 1 : end;
	while (at < end) {
		const char* stop = static_cast<const char*>(std::memchr(text + at, '\r', end - at));
		const size_t lineEnd = stop != nullptr ? static_cast<size_t>(stop - text) : end;
		const char* colon = static_cast<const char*>(std::memchr(text + at, ':', lineEnd - at));
		if (colon == nullptr || colon == text + at) return "-Invalid WebSocket handshake reply header";
		const Field name{text + at, static_cast<size_t>(colon - text - at)};
		for (int index = 0; index < 5; index++) {
			if (!same(name, names[index])) continue;
			if (present[index]) return std::string("-Repeated WebSocket reply header ") + names[index];
			present[index] = true;
			values[index] = trim(Field{colon + 1, static_cast<size_t>(text + lineEnd - colon - 1)});
		}
		at = lineEnd + 2;
	}
	if (!present[0] || !same(values[0], "websocket") || !present[1] || !hasToken(values[1], "upgrade"))
		return "-The server did not upgrade to WebSocket";
	const size_t acceptLength = std::strlen(accept);
	if (!present[2] || values[2].length != acceptLength || std::memcmp(values[2].text, accept, acceptLength) != 0)
		return "-The server did not accept the WebSocket key";
	if (present[3]) return "-The server selected a WebSocket extension that was not offered";
	std::string selected;
	if (present[4] && values[4].length != 0) {
		bool offered = false;
		size_t start = 0;
		const size_t offeredLength = std::strlen(protocols);
		for (size_t index = 0; index <= offeredLength && !offered; index++) {
			if (index < offeredLength && protocols[index] != ',') continue;
			offered = index - start == values[4].length && std::memcmp(protocols + start, values[4].text, values[4].length) == 0;
			start = index + 1;
		}
		if (!offered) return "-The server selected a WebSocket subprotocol that was not offered";
		selected.assign(values[4].text, values[4].length);
	}
	return "+" + std::to_string(end + 4) + "\n" + selected;
}
