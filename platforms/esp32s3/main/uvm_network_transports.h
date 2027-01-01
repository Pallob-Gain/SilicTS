/* SilicTS datagram, TLS and WebSocket adapters. Project license not selected.
 * Included by uvm_network.c after the bounded resource/worker primitives. */
#pragma once
__attribute__((unused)) static unsigned transport_connections(void) {
    unsigned count=count_kind(TCP_SOCKET)+count_kind(TLS_SOCKET)+count_kind(UDP_SOCKET);
#ifdef UVM_WITH_HTTP_SERVER
    count+=count_kind(RESOURCE_HTTP_REQUEST)+count_kind(WS_SOCKET);
#endif
    return count;
}
#ifdef UVM_WITH_UDP
static void udp_operation(job_t *j,int op) {
    if(op==UVM_NET_UDP_BIND) {
        const char *host=text_arg(j,0);double port=number_arg(j,1);struct sockaddr_in address={.sin_family=AF_INET};
        if(!host||inet_pton(AF_INET,host,&address.sin_addr)!=1||!integer(port,0,65535)){fail(j,"UDP bind requires an IPv4 address and port 0..65535");return;}
        if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
        address.sin_port=htons((uint16_t)port);int fd=socket(AF_INET,SOCK_DGRAM,IPPROTO_UDP);
        if(fd<0){fail_errno(j,"UDP socket");return;}
        if(fcntl(fd,F_SETFL,O_NONBLOCK)<0||bind(fd,(struct sockaddr *)&address,sizeof(address))<0){int saved=errno;close(fd);errno=saved;fail_errno(j,"UDP bind");return;}
        resource_t *r=allocate(UDP_SOCKET);if(!r){close(fd);fail(j,"Network resource capacity reached");return;}
        r->fd=fd;handle_result(j,r);return;
    }
    resource_t *r=handle(j,UDP_SOCKET);if(!r)return;
    if(op==UVM_NET_UDP_CLOSE){release(r);void_result(j);return;}
    if(op==UVM_NET_UDP_INFO){socket_info(j,r,false);return;}
    bool receiving=op==UVM_NET_UDP_RECEIVE,sending=op==UVM_NET_UDP_SEND;
    if(!receiving&&!sending){fail(j,"Unknown UDP operation");return;}
    if(j->phase==0){deadline(j,receiving?2:4,0);if(j->phase==-1)return;j->phase=1;}
    if(receiving) {
        double limit=number_arg(j,1);if(!integer(limit,1,CHUNK)){fail(j,"UDP receive size must be 1..4096");return;}
        uint8_t *packet=payload_allocate((size_t)limit+9);if(!packet){fail(j,"UDP receive allocation failed");return;}
        struct sockaddr_in peer;socklen_t length=sizeof(peer);
        int n=recvfrom(r->fd,packet+8,(size_t)limit+1,MSG_DONTWAIT,(struct sockaddr *)&peer,&length),saved=errno;
        if(n>=0) {
            memcpy(packet,&peer.sin_addr.s_addr,4);memcpy(packet+4,&peer.sin_port,2);packet[6]=n>(int)limit;packet[7]=0;
            result_owned(j,RESULT_BUFFER,packet,8+(n>(int)limit?(size_t)limit:(size_t)n));return;
        }
        free(packet);errno=saved;
    } else {
        const char *host=text_arg(j,1);double port=number_arg(j,2);struct sockaddr_in peer={.sin_family=AF_INET};
        if(!host||inet_pton(AF_INET,host,&peer.sin_addr)!=1||!integer(port,1,65535)){fail(j,"UDP peer requires an IPv4 address and port 1..65535");return;}
        peer.sin_port=htons((uint16_t)port);
        int n=sendto(r->fd,j->input,j->input_len,MSG_DONTWAIT,(struct sockaddr *)&peer,sizeof(peer));
        if(n>=0){if((size_t)n!=j->input_len)fail(j,"UDP datagram was not sent atomically");else{j->number=n;result(j,RESULT_NUMBER,NULL,0);}return;}
    }
    if(errno!=EAGAIN&&errno!=EWOULDBLOCK&&errno!=EINTR){fail_errno(j,"UDP I/O");return;}
    if(expired(j))fail(j,"UDP operation timed out");
    else wait_socket(j,r->fd,sending);
}
#endif

#ifdef UVM_WITH_TLS
/* Typed arguments 2 and 3 are certificate/privateKey for servers and
 * ca/serverName for explicit trust. Only the separate default-trust operation
 * omits ca, shifting serverName to argument 2. The resource owns one "first\0second\0" copy
 * because ESP-TLS keeps the pointers. Submission already rejected NULs. */
static char *tls_configuration(job_t *j,bool server) {
    bool bundled=false;
#ifdef UVM_WITH_TLS_BUNDLE
    bundled=!server && j->op==UVM_NET_TLS_CONNECT_DEFAULT;
#endif
    const char *first=bundled?"":text_arg(j,2),*second=text_arg(j,bundled?2:3);
    if(!first||!second){fail(j,"Invalid TLS configuration");return NULL;}
    size_t a=strlen(first),b=strlen(second);
    if(a>8192||b>8192||a+b>12288){fail(j,"TLS configuration exceeds 12288 bytes");return NULL;}
    if((!a&&!bundled)||(server&&!b)){fail(j,"TLS requires certificate trust or server identity");return NULL;}
    char *config=malloc(a+b+2);
    if(!config){fail(j,"TLS configuration allocation failed");return NULL;}
    memcpy(config,first,a+1);memcpy(config+a+1,second,b+1);
    return config;
}
static const char *tls_second(const char *config) { return config+strlen(config)+1; }
#ifdef UVM_WITH_TLS_SERVER
/* TLS listeners, accepted sessions and HTTPS listeners need mbedTLS's server
 * role; client-only firmware selects CONFIG_MBEDTLS_TLS_CLIENT_ONLY. */
static char *tls_config_copy(const char *config) {
    size_t size=strlen(config)+1;size+=strlen(config+size)+1;
    char *copy=malloc(size);if(copy)memcpy(copy,config,size);
    return copy;
}
static void tls_server_config(resource_t *r) {
    const char *certificate=r->tls_config,*key=tls_second(r->tls_config);
    r->tls_server=(esp_tls_cfg_server_t){.servercert_buf=(const unsigned char *)certificate,.servercert_bytes=strlen(certificate)+1,
        .serverkey_buf=(const unsigned char *)key,.serverkey_bytes=strlen(key)+1,.tls_handshake_timeout_ms=5000};
}
#endif
#ifdef UVM_WITH_HTTPS_SERVER
/* HTTPS listeners (UVM_NET_TLS_HTTP_LISTEN, dispatched to listen_http) belong
 * to the HTTP server group; TLS streams alone link no esp_https_server. */
esp_err_t tls_http_start(job_t *j,resource_t *r,httpd_config_t *http) {
    r->tls_config=tls_configuration(j,true);if(!r->tls_config)return ESP_ERR_INVALID_ARG;
    tls_server_config(r);
    httpd_ssl_config_t cfg=HTTPD_SSL_CONFIG_DEFAULT();size_t tls_stack=cfg.httpd.stack_size;cfg.httpd=*http;
    if(cfg.httpd.stack_size<tls_stack)cfg.httpd.stack_size=tls_stack;
    cfg.port_secure=http->server_port;cfg.servercert=r->tls_server.servercert_buf;cfg.servercert_len=r->tls_server.servercert_bytes;
    cfg.prvtkey_pem=r->tls_server.serverkey_buf;cfg.prvtkey_len=r->tls_server.serverkey_bytes;
    r->secure=true;return httpd_ssl_start(&r->server,&cfg);
}
#endif
static bool tls_pending(int status) { return status==ESP_TLS_ERR_SSL_WANT_READ||status==ESP_TLS_ERR_SSL_WANT_WRITE; }
/* mbedTLS reports which direction a pending operation needs. */
static void tls_wait(job_t *j,resource_t *r,int status) { wait_socket(j,r->fd,status==ESP_TLS_ERR_SSL_WANT_WRITE); }
static void tls_operation(job_t *j,int op) {
    if(op==UVM_NET_TLS_SET_TIME) {
        double milliseconds=number_arg(j,0);
        if(!isfinite(milliseconds)||milliseconds<1577836800000.0||milliseconds>4102444800000.0||floor(milliseconds)!=milliseconds){fail(j,"TLS time must be Unix milliseconds in 2020..2100");return;}
        struct timeval time={.tv_sec=(time_t)(milliseconds/1000),.tv_usec=((long long)milliseconds%1000)*1000};
        if(settimeofday(&time,NULL))fail_errno(j,"TLS clock update");else void_result(j);return;
    }
#ifndef UVM_WITH_TLS_SERVER
    if(op==UVM_NET_TLS_LISTEN||op==UVM_NET_TLS_ACCEPT){fail(j,"TLS server support is not linked");return;}
#else
    if(op==UVM_NET_TLS_LISTEN) {
        char *config=tls_configuration(j,true);if(!config)return;
        stream_listen(j,"TLS listen requires an IPv4 address and port 0..65535");resource_t *r=j->created?by_id(j->created):NULL;
        if(!r){free(config);return;}
        free(j->output);j->output=NULL;j->output_len=0;j->phase=0;r->kind=TLS_LISTENER;r->tls_config=config;r->secure=true;tls_server_config(r);handle_result(j,r);return;
    }
#endif
    bool bundled=false;
#ifdef UVM_WITH_TLS_BUNDLE
    bundled=op==UVM_NET_TLS_CONNECT_DEFAULT;
#endif
    if(op==UVM_NET_TLS_CONNECT||bundled) {
        if(j->phase==0) {
            const char *host=text_arg(j,0);double port=number_arg(j,1);char literal[16];
            if(!network_hostname(host,literal)||!integer(port,1,65535)){fail(j,"TLS connect requires an IPv4 address or ASCII hostname and port 1..65535");return;}
            if(time(NULL)<1577836800){fail(j,"TLS requires a valid clock; call tls.setTime with trusted Unix time before connecting");return;}
            if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
            deadline(j,bundled?3:4,5000);if(j->phase==-1)return;if(!j->deadline||j->deadline>now_ms()+5000)j->deadline=now_ms()+5000;
            j->phase=2;
        }
        if(j->phase==2) {
            if(lookup_ipv4(j,text_arg(j,0))!=1)return;
            if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
            char *config=tls_configuration(j,false);if(!config)return;
            /* ESP-TLS receives a literal socket address; keep the original name
             * separately for both certificate verification and TLS SNI. The
             * resource owns this copy after the connect job is disposed. */
            if(!*tls_second(config)) {
                const char *host=text_arg(j,0);size_t ca=strlen(config),length=strlen(host);
                char *named=realloc(config,ca+length+2);
                if(!named){free(config);fail(j,"TLS configuration allocation failed");return;}
                config=named;memcpy(config+ca+1,host,length+1);
            }
            const char *name=tls_second(config);char literal[16];
            if(!network_hostname(name,literal)){free(config);fail(j,"Invalid TLS serverName");return;}
            resource_t *r=allocate(TLS_SOCKET);if(!r){free(config);fail(j,"Network resource capacity reached");return;}
            r->tls_config=config;r->secure=true;r->tls=esp_tls_init();
            if(!r->tls){release(r);fail(j,"TLS session allocation failed");return;}
            r->tls_client=(esp_tls_cfg_t){.common_name=name,.skip_common_name=false,.non_block=true,.timeout_ms=5000};
#ifdef UVM_WITH_TLS_BUNDLE
            if(bundled)r->tls_client.crt_bundle_attach=esp_crt_bundle_attach;
            else
#endif
            {
                r->tls_client.cacert_buf=(const unsigned char *)config;
                r->tls_client.cacert_bytes=strlen(config)+1;
            }
            j->created=r->id;j->phase=1;
        }
        resource_t *r=by_id(j->created);if(!r){fail(j,"TLS connection closed");return;}
        if(expired(j)){release(r);j->created=0;fail(j,"TLS connect timed out");return;}
        esp_tls_conn_state_t state=ESP_TLS_INIT;esp_tls_get_conn_state(r->tls,&state);
        /* The first call opens the socket and waits in ESP-TLS's own select()
         * for the TCP connection, which it cannot resume after a timeout. Let
         * it wait until the deadline outside the resources lock, counted as
         * blocked so the pool can grow. Only this job touches the unpublished
         * resource; reset waits for running workers. */
        bool connecting=state==ESP_TLS_INIT;
        if(connecting) {
            int64_t left=j->deadline-now_ms();r->tls_client.timeout_ms=(int)(left<1?1:left);
            portENTER_CRITICAL(&job_mux);workers_blocked++;portEXIT_CRITICAL(&job_mux);unlock();
        }
        const char *host=j->resolved_host;int status=esp_tls_conn_new_async(host,strlen(host),(int)number_arg(j,1),&r->tls_client,r->tls);
        if(connecting){portENTER_CRITICAL(&job_mux);workers_blocked--;portEXIT_CRITICAL(&job_mux);lock();}
        esp_tls_get_conn_sockfd(r->tls,&r->fd);
        if(status==1&&!expired(j)){handle_result(j,r);return;}
        if(status<0||expired(j)){release(r);j->created=0;fail(j,"TLS handshake or certificate verification failed or timed out");return;}
        esp_tls_get_conn_state(r->tls,&state);
        if(state!=ESP_TLS_HANDSHAKE){release(r);j->created=0;fail(j,"TLS connect timed out");return;}
        /* ESP-TLS hides whether the handshake waits to read or to write.
         * Reading is the usual case; a 10 ms cap covers a full send buffer. */
        wait_socket(j,r->fd,false);j->wake_at=now_ms()+10;return;
    }
    resource_t *r;
    if(op==UVM_NET_TLS_ACCEPT&&j->created)r=by_id(j->created);
    else r=handle(j,op==UVM_NET_TLS_ACCEPT?TLS_LISTENER:op==UVM_NET_TLS_INFO||op==UVM_NET_TLS_CLOSE?0:TLS_SOCKET);
    if(!r){if(j->phase!=-1)fail(j,"TLS connection closed");return;}
    if(r->kind!=TLS_LISTENER&&r->kind!=TLS_SOCKET){fail(j,"Expected TLS handle");return;}
    if(op==UVM_NET_TLS_CLOSE){
        if(r->kind==TLS_SOCKET && r->tls && !r->tls_writer) {
            r->tls_closing=true;
            if(j->phase==0){j->deadline=now_ms()+5000;j->phase=1;}
            int status=mbedtls_ssl_close_notify(esp_tls_get_ssl_context(r->tls));
            if(tls_pending(status)&&!expired(j)){tls_wait(j,r,status);return;}
        }
        release(r);void_result(j);return;
    }
    if(op==UVM_NET_TLS_INFO){socket_info(j,r,r->kind==TLS_SOCKET);return;}
    if(j->phase==0){deadline(j,op==UVM_NET_TLS_ACCEPT?1:2,0);if(j->phase==-1)return;j->phase=1;}
#ifdef UVM_WITH_TLS_SERVER
    if(op==UVM_NET_TLS_ACCEPT) {
        if(!j->created) {
            if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
            int fd=accept(r->fd,NULL,NULL);if(fd<0){if(errno!=EAGAIN&&errno!=EWOULDBLOCK&&errno!=EINTR)fail_errno(j,"TLS accept");else if(expired(j))fail(j,"TLS accept timed out");else wait_socket(j,r->fd,false);return;}
            if(fcntl(fd,F_SETFL,O_NONBLOCK)<0){close(fd);fail_errno(j,"TLS accept setup");return;}
            resource_t *child=allocate(TLS_SOCKET);if(!child){close(fd);fail(j,"Network resource capacity reached");return;}
            child->fd=fd;child->parent=r->id;child->secure=true;child->tls_server_side=true;child->tls_config=tls_config_copy(r->tls_config);child->tls=esp_tls_init();
            if(!child->tls_config||!child->tls){release(child);fail(j,"TLS accept allocation failed");return;}
            tls_server_config(child);
            esp_err_t status=esp_tls_server_session_init(&child->tls_server,fd,child->tls);
            if(status!=ESP_OK){release(child);fail_esp(j,"TLS accept setup",status);return;}
            r=child;j->created=r->id;if(!j->deadline||j->deadline>now_ms()+5000)j->deadline=now_ms()+5000;
        }
        int status=esp_tls_server_session_continue_async(r->tls);
        if(status==0){r->parent=0;handle_result(j,r);return;}
        if(!tls_pending(status)||expired(j)){release(r);j->created=0;fail(j,"TLS server handshake failed or timed out");return;}
        tls_wait(j,r,status);return;
    }
#endif
    bool reading=op==UVM_NET_TLS_READ,writing=op==UVM_NET_TLS_WRITE;
    if(!reading&&!writing){fail(j,"Unknown TLS operation");return;}
    if(r->tls_closing){fail(j,"TLS socket is closing");return;}
    if(writing&&!j->input_len){j->number=0;result(j,RESULT_NUMBER,NULL,0);return;}
    /* mbedTLS requires the identical buffer and length on a WANT_READ/WRITE
     * retry. Keep writer ownership across worker polls, not just while holding
     * the resources mutex. Closing a pending writer aborts the session above. */
    if(writing) {
        if(r->tls_writer && r->tls_writer!=j->token) {
            if(expired(j))fail(j,"TLS write queue timed out");
            return;
        }
        r->tls_writer=j->token;
    }
    double limit=reading?number_arg(j,1):0;
    if(reading&&!integer(limit,1,CHUNK)){fail(j,"TLS read size must be 1..4096");return;}
    uint8_t *bytes=reading?payload_allocate((size_t)limit):NULL;
    if(reading&&!bytes){fail(j,"TLS read allocation failed");return;}
    int count=reading?esp_tls_conn_read(r->tls,bytes,(size_t)limit):esp_tls_conn_write(r->tls,j->input,j->input_len);
    if(count>=0){if(reading)result_owned(j,RESULT_BUFFER,bytes,count);else{r->tls_writer=0;j->number=count;result(j,RESULT_NUMBER,NULL,0);}return;}
    free(bytes);
    if(!tls_pending(count)){release(r);fail(j,"TLS I/O failed");}
    else if(expired(j)){if(writing)release(r);fail(j,"TLS I/O timed out");}
    else tls_wait(j,r,count);
}
#endif

#ifdef UVM_WITH_WEBSOCKET
#include "uvm_network_ws_io.h"
static void ws_operation(job_t *j,int op) {
    bool upgrade=op==UVM_NET_WS_UPGRADE,reading=op==UVM_NET_WS_READ,writing=op==UVM_NET_WS_WRITE;
    resource_t *r=handle(j,upgrade?RESOURCE_HTTP_REQUEST:WS_SOCKET);if(!r)return;
    if(op==UVM_NET_WS_CLOSE){if(r->owner.busy){uvm_http_interrupt(&r->owner,interrupt_request);return;}release(r);void_result(j);return;}
    if(upgrade) {
        if(r->owner.busy)return;
        if(r->response_started||r->body_left){fail(j,"WebSocket upgrade requires an unused body-free request");return;}
        char wire[512];int count=uvm_ws_handshake(http_method_str(r->method),r->http11,r->request_headers,r->request_headers_count,r->body_left,text_arg(j,1),wire,sizeof(wire));
        if(count<0){fail(j,"Invalid WebSocket upgrade request");return;}
        httpd_req_t *request=uvm_http_acquire(&r->owner);if(!request){fail(j,"HTTP request is closing");return;}
        unlock();int offset=0;while(offset<count){int n=httpd_send(request,wire+offset,count-offset);if(n<=0)break;offset+=n;}lock();return_owner(&r->owner);
        if(offset!=count||r->owner.closing){release_request(r,true);fail(j,"WebSocket upgrade write failed");return;}
        r->kind=WS_SOCKET;r->response_started=true;handle_result(j,r);return;
    }
    if(!reading&&!writing){fail(j,"Unknown WebSocket operation");return;}
    if(j->phase==0){deadline(j,2,0);if(j->phase==-1)return;j->phase=1;}
    if(expired(j)){if(writing)release_request(r,true);fail(j,"WebSocket I/O timed out");return;}
    /* Reserve a pending writer before checking the current I/O owner, so
     * repeated reads cannot starve a server push until its deadline. The
     * existing reader may finish, but its next attempt yields to the reserved
     * writer. HTTPS retains one owner and the same write buffer on
     * WANT_READ/WRITE. An attempt holds the owner for at most 1 ms; then the
     * job sleeps on the socket without it. */
    if(writing){if(r->ws_writer&&r->ws_writer!=j->token)return;r->ws_writer=j->token;}
    else if(r->ws_writer)return;
    if(r->owner.busy)return;
    double limit=reading?number_arg(j,1):0;
    if(reading&&!integer(limit,1,CHUNK)){fail(j,"WebSocket read size must be 1..4096");return;}
    uint8_t *bytes=reading?payload_allocate((size_t)limit):NULL;if(reading&&!bytes){fail(j,"WebSocket read allocation failed");return;}
    httpd_req_t *request=uvm_http_acquire(&r->owner);if(!request){free(bytes);fail(j,"WebSocket is closing");return;}
    int fd=httpd_req_to_sockfd(request);
    struct timeval timeout={.tv_sec=0,.tv_usec=1000};setsockopt(fd,SOL_SOCKET,reading?SO_RCVTIMEO:SO_SNDTIMEO,&timeout,sizeof(timeout));
    portENTER_CRITICAL(&job_mux);workers_blocked++;portEXIT_CRITICAL(&job_mux);
    unlock();int count=reading?uvm_ws_stream_read(request,(char *)bytes,(size_t)limit):httpd_send(request,(const char *)j->input,j->input_len);
    portENTER_CRITICAL(&job_mux);workers_blocked--;portEXIT_CRITICAL(&job_mux);
    lock();return_owner(&r->owner);
    if(r->owner.closing){free(bytes);release_request(r,true);fail(j,"WebSocket closed");return;}
    if(count>=0){if(reading)result_owned(j,RESULT_BUFFER,bytes,count);else{r->ws_writer=0;j->number=count;result(j,RESULT_NUMBER,NULL,0);}return;}
    free(bytes);if(uvm_ws_io_pending(count)&&!expired(j)){wait_socket(j,fd,uvm_ws_io_wants_write(count,writing));return;}
    release_request(r,true);fail(j,"WebSocket I/O failed or timed out");
}
#endif
