/* SilicTS WebSocket HTTP/TLS stream adaptation. Project license not selected.
 * Included after the pinned HTTP server and optional ESP-TLS declarations. */
#pragma once

static int uvm_ws_stream_read(httpd_req_t *request,char *bytes,size_t length) {
    /* A TLS WANT result after draining pending data would hide those bytes.
     * Return pending HTTP-parser bytes immediately, then read transport later. */
    return httpd_recv_with_opt(request,bytes,length,HTTPD_RECV_OPT_HALT_AFTER_PENDING);
}

static bool uvm_ws_io_pending(int status) {
    if(status==HTTPD_SOCK_ERR_TIMEOUT)return true;
#ifdef UVM_WITH_TLS
    /* HTTPS callbacks return ESP-TLS retry codes without HTTP translation. */
    if(status==ESP_TLS_ERR_SSL_WANT_READ || status==ESP_TLS_ERR_SSL_WANT_WRITE)return true;
#endif
    return false;
}

/* The socket readiness a pending WebSocket operation waits for. */
static bool uvm_ws_io_wants_write(int status,bool writing) {
#ifdef UVM_WITH_TLS
    if(status==ESP_TLS_ERR_SSL_WANT_READ)return false;
    if(status==ESP_TLS_ERR_SSL_WANT_WRITE)return true;
#endif
    (void)status;
    return writing;
}
