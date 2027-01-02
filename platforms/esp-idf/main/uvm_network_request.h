/* SilicTS HTTP async ownership guard. Project license not yet selected. */
#pragma once
#include <stdbool.h>
typedef struct {
    void *request;
    bool busy;
    bool closing;
} uvm_http_owner;
typedef void (*uvm_http_release_fn)(void *request);
void *uvm_http_acquire(uvm_http_owner *owner);
void uvm_http_return(uvm_http_owner *owner);
void uvm_http_interrupt(uvm_http_owner *owner, uvm_http_release_fn interrupt);
bool uvm_http_dispose(uvm_http_owner *owner, uvm_http_release_fn complete);
