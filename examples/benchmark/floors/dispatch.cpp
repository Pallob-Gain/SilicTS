// SilicTS NG5 message dispatch, C++17. Project license not selected.
#include <string>

struct message_t { std::string type; };

static void prepare(message_t *message, const char *name) {
	message->type = name;
}

#define MATCH(name) (m->type == name)
#include "dispatch.inc"
