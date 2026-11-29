/* SilicTS HTTP async ownership guard. Project license not yet selected. */
#include "uvm_network_request.h"
#include <stddef.h>

void *uvm_http_acquire(uvm_http_owner *owner) {
    if (!owner->request || owner->busy || owner->closing) return NULL;
    owner->busy = true;
    return owner->request;
}

void uvm_http_return(uvm_http_owner *owner) { owner->busy = false; }

void uvm_http_interrupt(uvm_http_owner *owner, uvm_http_release_fn interrupt) {
    if (!owner->request || owner->closing) return;
    owner->closing = true;
    interrupt(owner->request);
}

bool uvm_http_dispose(uvm_http_owner *owner, uvm_http_release_fn complete) {
    if (owner->busy) return false;
    if (owner->request) {
        void *request = owner->request;
        owner->request = NULL;
        owner->closing = true;
        complete(request);
    }
    return true;
}
