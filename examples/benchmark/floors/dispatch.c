// SilicTS NG5 message dispatch, C11. Project license not selected.
#include <string.h>
#include <stdlib.h>

typedef struct { char type[9]; size_t length; } message_t;

static void prepare(message_t *message, const char *name) {
	message->length = strlen(name);
	if (message->length >= sizeof message->type) abort();
	memcpy(message->type, name, message->length + 1);
}

#define MATCH(name) (m->length == sizeof(name) - 1 && !memcmp(m->type, name, sizeof(name) - 1))
#include "dispatch.inc"
