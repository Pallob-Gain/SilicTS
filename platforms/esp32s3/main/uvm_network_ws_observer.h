/* SilicTS HTTP request-version observation for the pinned IDF adapter.
 * Project license not selected. IDF validates but discards HTTP's minor version.
 * Observe each request's first line and preserve custom/TLS transport callbacks. */
#pragma once
#include <errno.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include "esp_log.h"
#include "esp_http_server.h"
#include "esp_httpd_priv.h"
#include "uvm_network_socket.h"

typedef struct {
    httpd_recv_func_t receive;
    size_t length;
    char tail[11];
    bool complete, http11, overflow;
    atomic_bool local_shutdown;
} uvm_ws_request_line;

/* Async WebSocket reads deliberately use short socket timeouts. IDF's default
 * callback warns on every EAGAIN, even though it returns a retry status. Keep
 * expected waits quiet without hiding real errors or retrying recv twice. */
static int uvm_ws_plain_receive(httpd_handle_t server,int fd,char *buffer,size_t capacity,int flags) {
    if(!buffer)return HTTPD_SOCK_ERR_INVALID;
    int received=recv(fd,buffer,capacity,flags);
    if(received>=0)return received;
    int saved=errno;
    if(saved==EAGAIN || saved==EWOULDBLOCK || saved==EINTR)return HTTPD_SOCK_ERR_TIMEOUT;
    /* Completing an intentionally shut-down async request returns it to IDF,
     * which may receive once more before closing the session. lwIP reports
     * ENOTCONN for that expected local shutdown. */
    bool expected_close=false;
    if(saved==ENOTCONN) {
        const uvm_ws_request_line *line=httpd_sess_get_ctx(server,fd);
        expected_close=line && atomic_load_explicit(&line->local_shutdown,memory_order_acquire);
    }
    /* A peer reset is an ordinary disconnect (a cancelled request, a closed
     * tab), so it logs at debug level; other failures still warn. */
    if(uvm_socket_peer_gone(saved))ESP_LOGD("silicts-ws","peer closed the connection (errno %d)",saved);
    else if(!expected_close)ESP_LOGW("silicts-ws","socket receive failed (errno %d)",saved);
    /* Console writes can change errno. Classify the original socket error. */
    errno=saved;
    switch(saved) {
        case EINVAL:case EBADF:case EFAULT:case ENOTSOCK:return HTTPD_SOCK_ERR_INVALID;
        default:return HTTPD_SOCK_ERR_FAIL;
    }
}

static void uvm_ws_line_feed(uvm_ws_request_line *line,const char *bytes,size_t count) {
    if(line->complete)return;
    for(size_t i=0;i<count;i++) {
        if(line->length>=2048)line->overflow=true;
        else line->length++;
        memmove(line->tail,line->tail+1,sizeof(line->tail)-1);
        line->tail[sizeof(line->tail)-1]=bytes[i];
        if(bytes[i]=='\n') {
            line->complete=true;
            line->http11=!line->overflow && line->length>=sizeof(line->tail) &&
                !memcmp(line->tail," HTTP/1.1\r\n",sizeof(line->tail));
            return;
        }
    }
}
static int uvm_ws_observe_receive(httpd_handle_t server,int fd,char *buffer,size_t capacity,int flags) {
    uvm_ws_request_line *line=httpd_sess_get_ctx(server,fd);
    if(!line || !line->receive)return HTTPD_SOCK_ERR_FAIL;
    int received=line->receive(server,fd,buffer,capacity,flags);
    if(received>0 && !(flags&MSG_PEEK))uvm_ws_line_feed(line,buffer,(size_t)received);
    return received;
}
/* Called before shutdown while a receive may still be outside the owner
 * mutex. Session lifetime remains held by the async request until it returns. */
static void uvm_ws_observer_shutdown(httpd_req_t *request) {
    struct httpd_req_aux *aux=request->aux;
    if(aux->sd->recv_fn!=uvm_ws_observe_receive)return;
    uvm_ws_request_line *line=aux->sd->ctx;
    if(line)atomic_store_explicit(&line->local_shutdown,true,memory_order_release);
}
static esp_err_t uvm_ws_observer_install(httpd_handle_t server,int fd) {
    struct sock_db *session=httpd_sess_get(server,fd);
    if(!session || session->ctx || !session->recv_fn)return ESP_FAIL;
    uvm_ws_request_line *line=calloc(1,sizeof(*line));
    if(!line)return ESP_ERR_NO_MEM;
    atomic_init(&line->local_shutdown,false);
    /* HTTPS installs its decrypting callback before open_fn. Only replace the
     * exact plaintext default; custom transports must retain their own I/O. */
    line->receive=session->recv_fn==httpd_default_recv?uvm_ws_plain_receive:session->recv_fn;
    httpd_sess_set_ctx(server,fd,line,free);
    esp_err_t result=httpd_sess_set_recv_override(server,fd,uvm_ws_observe_receive);
    if(result!=ESP_OK)httpd_sess_set_ctx(server,fd,NULL,NULL);
    return result;
}
static bool uvm_ws_request_http11(httpd_req_t *request) {
    struct httpd_req_aux *aux=request->aux;
    const uvm_ws_request_line *line=aux->sd->ctx;
    return line && line->complete && line->http11;
}
/* Rearm only when the HTTP request body has been consumed and the response is
 * complete. IDF may already hold the next request in its right-aligned pending
 * buffer; observe those bytes now because draining it bypasses recv_fn. */
static void uvm_ws_observer_arm(httpd_req_t *request) {
    struct httpd_req_aux *aux=request->aux;
    struct sock_db *session=aux->sd;
    uvm_ws_request_line *line=session->ctx;
    if(!line)return;
    /* Keep the transport and shutdown marker across async completion. A local
     * shutdown is terminal for this session, not a new HTTP request. */
    line->length=0;memset(line->tail,0,sizeof(line->tail));
    line->complete=false;line->http11=false;line->overflow=false;
    if(session->pending_len<=sizeof(session->pending_data))
        uvm_ws_line_feed(line,session->pending_data+sizeof(session->pending_data)-session->pending_len,session->pending_len);
}
