// SilicTS JSON objects for the C++ references. Project license not selected.
#include <algorithm>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

static std::string read_text(reader_t &r) {
	const slice_t s = read_string(&r);
	if (!s.escaped) return std::string(s.bytes, s.length);
	std::string text(s.length, '\0');
	text.resize(copy_string(&text[0], s));
	return text;
}

using Value = std::variant<std::monostate, bool, num_t, std::string>;
using Object = std::vector<std::pair<std::string, Value>>;

static Value read_value(reader_t &r) {
	switch (next_token(&r)) {
		case '"': return read_text(r);
		case 't': read_word(&r, "true", 4); return true;
		case 'f': read_word(&r, "false", 5); return false;
		case 'n': read_word(&r, "null", 4); return {};
		default: return num_t(read_integer(&r));
	}
}

static const Value *find_member(const Object &object, std::string_view key) {
	for (const auto &member : object) if (member.first == key) return &member.second;
	return nullptr;
}

// Properties keep their order. A repeated key replaces the earlier value.
static std::unique_ptr<Object> parse_object(const char *text, int length) {
	reader_t r = {text, text + length};
	auto object = std::make_unique<Object>();
	take(&r, '{');
	if (next_token(&r) == '}') r.at++;
	else for (;;) {
		std::string key = read_text(r);
		take(&r, ':');
		Value value = read_value(r);
		if (const Value *found = find_member(*object, key)) const_cast<Value &>(*found) = std::move(value);
		else object->emplace_back(std::move(key), std::move(value));
		if (object->size() > 8) abort();
		if (next_token(&r) == ',') { r.at++; continue; }
		take(&r, '}');
		break;
	}
	if (next_token(&r)) abort();
	return object;
}

static inline bool is_device(const Object &object, int id, std::string_view name, bool on) {
	const Value *a = find_member(object, "id"), *b = find_member(object, "name"), *c = find_member(object, "on");
	const num_t *number = a ? std::get_if<num_t>(a) : nullptr;
	const std::string *text = b ? std::get_if<std::string>(b) : nullptr;
	const bool *flag = c ? std::get_if<bool>(c) : nullptr;
	return number && *number == id && text && *text == name && flag && *flag == on;
}

struct Device { num_t id; std::string name; bool on; };

static std::unique_ptr<Device> parse_device(const char *text, int length) {
	reader_t r = {text, text + length};
	auto device = std::make_unique<Device>();
	int seen = 0;
	take(&r, '{');
	do {
		const slice_t key = read_string(&r);
		take(&r, ':');
		const char token = next_token(&r);
		if (KEY_IS(key, "id")) {
			device->id = read_integer(&r);
			seen |= 1;
		} else if (KEY_IS(key, "name")) {
			device->name = read_text(r);
			seen |= 2;
		} else if (KEY_IS(key, "on")) {
			device->on = token == 't';
			if (device->on) read_word(&r, "true", 4);
			else read_word(&r, "false", 5);
			seen |= 4;
		} else abort();
	} while (next_token(&r) == ',' && r.at++);
	take(&r, '}');
	if (seen != 7 || next_token(&r)) abort();
	return device;
}

static inline bool same_device(const Device &device, int id, std::string_view name, bool on) {
	return device.id == id && device.name == name && device.on == on;
}
