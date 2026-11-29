/* SilicTS HTTP request-version observation for the pinned IDF adapter.
 * Project license not selected. IDF validates but discards HTTP's minor version.
 * Observe only each request's first line, delegating all transport/TLS I/O. */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include "esp_http_server.h"
#include "esp_httpd_priv.h"

typedef struct {
    httpd_recv_func_t receive;
    size_t length;
    char tail[11];
    bool complete, http11, overflow;
} uvm_ws_request_line;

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
static esp_err_t uvm_ws_observer_install(httpd_handle_t server,int fd) {
    struct sock_db *session=httpd_sess_get(server,fd);
    if(!session || session->ctx || !session->recv_fn)return ESP_FAIL;
    uvm_ws_request_line *line=calloc(1,sizeof(*line));
    if(!line)return ESP_ERR_NO_MEM;
    line->receive=session->recv_fn;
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
    httpd_recv_func_t receive=line->receive;
    memset(line,0,sizeof(*line));line->receive=receive;
    if(session->pending_len<=sizeof(session->pending_data))
        uvm_ws_line_feed(line,session->pending_data+sizeof(session->pending_data)-session->pending_len,session->pending_len);
}
