/* SilicTS HTTP socket sends for the pinned IDF adapter.
 * Project license not selected. A browser that cancels a request, closes a tab
 * or sleeps resets its connection: an ordinary disconnect, not a device fault. */
#pragma once
#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <sys/socket.h>
#include "esp_log.h"
#include "esp_http_server.h"
#include "esp_httpd_priv.h"

/* The peer reset or closed the connection. IDF ends the session as usual. */
static inline bool uvm_socket_peer_gone(int error) {
    return error==ECONNRESET || error==EPIPE;
}

/* IDF's default send warns on every failure. Keep its result codes, but log a
 * peer that went away at debug level; every other failure still warns. */
static int uvm_http_plain_send(httpd_handle_t server,int fd,const char *buffer,size_t length,int flags) {
    (void)server;
    if(!buffer)return HTTPD_SOCK_ERR_INVALID;
    int sent=send(fd,buffer,length,flags);
    if(sent>=0)return sent;
    int saved=errno;
    if(uvm_socket_peer_gone(saved))ESP_LOGD("silicts-http","peer closed the connection during send (errno %d)",saved);
    else ESP_LOGW("silicts-http","socket send failed (errno %d)",saved);
    /* Console writes can change errno. Classify the original socket error. */
    errno=saved;
    switch(saved) {
        case EAGAIN:case EINTR:return HTTPD_SOCK_ERR_TIMEOUT;
        case EINVAL:case EBADF:case EFAULT:case ENOTSOCK:return HTTPD_SOCK_ERR_INVALID;
        default:return HTTPD_SOCK_ERR_FAIL;
    }
}

/* HTTPS installs its encrypting callback before open_fn, so replace only the
 * exact plaintext default. Without a session IDF's own send stays in place. */
static void uvm_http_send_install(httpd_handle_t server,int fd) {
    const struct sock_db *session=httpd_sess_get(server,fd);
    if(session && session->send_fn==httpd_default_send)httpd_sess_set_send_override(server,fd,uvm_http_plain_send);
}
