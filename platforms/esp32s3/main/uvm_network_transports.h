/* SilicTS datagram, TLS and WebSocket adapters. Project license not selected.
 * Included by uvm_network.c after the bounded resource/worker primitives. */
#pragma once
static unsigned transport_connections(void) {
    return count_kind(TCP_SOCKET)+count_kind(TLS_SOCKET)+count_kind(UDP_SOCKET)+count_kind(RESOURCE_HTTP_REQUEST)+count_kind(WS_SOCKET);
}
#if defined(UVM_WITH_TLS) || defined(UVM_WITH_UDP)
static void transport_info(job_t *j,resource_t *r,bool peer) {
    struct sockaddr_in address;socklen_t length=sizeof(address);char ip[INET_ADDRSTRLEN];
    cJSON *info=cJSON_CreateObject();
    if(getsockname(r->fd,(struct sockaddr *)&address,&length)==0) {
        inet_ntop(AF_INET,&address.sin_addr,ip,sizeof(ip));cJSON_AddStringToObject(info,"address",ip);cJSON_AddNumberToObject(info,"port",ntohs(address.sin_port));
    }
    length=sizeof(address);
    if(peer && getpeername(r->fd,(struct sockaddr *)&address,&length)==0) {
        inet_ntop(AF_INET,&address.sin_addr,ip,sizeof(ip));cJSON_AddStringToObject(info,"remoteAddress",ip);cJSON_AddNumberToObject(info,"remotePort",ntohs(address.sin_port));
    }
    json_result(j,info);
}
#endif
#ifdef UVM_WITH_UDP
static void udp_operation(job_t *j,const char *op) {
    if(!strcmp(op,"bind")) {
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
    if(!strcmp(op,"close")){release(r);void_result(j);return;}
    if(!strcmp(op,"info")){transport_info(j,r,false);return;}
    bool receiving=!strcmp(op,"receive"),sending=!strcmp(op,"send");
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
}
#endif

#ifdef UVM_WITH_TLS
/* cJSON strings do not retain decoded lengths. Reject active JSON NUL escapes
 * before parsing so a peer name or key cannot be truncated during validation.
 * Escaped backslashes remain ordinary text ("\\\\u0000" is not a NUL). */
static bool tls_json_has_nul(const char *raw) {
    for(const char *cursor=raw;*cursor;cursor++) {
        if(*cursor!='\\')continue;
        if(!*++cursor)break;
        if(*cursor=='u'&&!strncmp(cursor+1,"0000",4))return true;
    }
    return false;
}
static cJSON *tls_configuration(job_t *j,bool server) {
    const char *raw=text_arg(j,2);
    if(!raw||strlen(raw)>12288){fail(j,"TLS configuration exceeds 12288 bytes");return NULL;}
    if(tls_json_has_nul(raw)){fail(j,"TLS configuration cannot contain NUL characters");return NULL;}
    cJSON *config=cJSON_Parse(raw);if(!cJSON_IsObject(config)){cJSON_Delete(config);fail(j,"Invalid TLS configuration");return NULL;}
    const cJSON *field;
    cJSON_ArrayForEach(field,config) {
        bool known=server?(!strcmp(field->string,"certificate")||!strcmp(field->string,"privateKey")):(!strcmp(field->string,"ca")||!strcmp(field->string,"serverName"));
        if(!known||!cJSON_IsString(field)||strlen(field->valuestring)>8192){cJSON_Delete(config);fail(j,"Invalid TLS configuration field");return NULL;}
    }
    const cJSON *certificate=cJSON_GetObjectItemCaseSensitive(config,server?"certificate":"ca");
    const cJSON *key=server?cJSON_GetObjectItemCaseSensitive(config,"privateKey"):NULL;
    if(!cJSON_IsString(certificate)||!*certificate->valuestring||(server&&(!cJSON_IsString(key)||!*key->valuestring))){cJSON_Delete(config);fail(j,"TLS requires certificate trust or server identity");return NULL;}
    return config;
}
static void tls_server_config(resource_t *r) {
    const char *certificate=cJSON_GetObjectItemCaseSensitive(r->tls_config,"certificate")->valuestring;
    const char *key=cJSON_GetObjectItemCaseSensitive(r->tls_config,"privateKey")->valuestring;
    r->tls_server=(esp_tls_cfg_server_t){.servercert_buf=(const unsigned char *)certificate,.servercert_bytes=strlen(certificate)+1,
        .serverkey_buf=(const unsigned char *)key,.serverkey_bytes=strlen(key)+1,.tls_handshake_timeout_ms=5000};
}
esp_err_t tls_http_start(job_t *j,resource_t *r,httpd_config_t *http) {
    r->tls_config=tls_configuration(j,true);if(!r->tls_config)return ESP_ERR_INVALID_ARG;
    tls_server_config(r);
    httpd_ssl_config_t cfg=HTTPD_SSL_CONFIG_DEFAULT();size_t tls_stack=cfg.httpd.stack_size;cfg.httpd=*http;
    if(cfg.httpd.stack_size<tls_stack)cfg.httpd.stack_size=tls_stack;
    cfg.port_secure=http->server_port;cfg.servercert=r->tls_server.servercert_buf;cfg.servercert_len=r->tls_server.servercert_bytes;
    cfg.prvtkey_pem=r->tls_server.serverkey_buf;cfg.prvtkey_len=r->tls_server.serverkey_bytes;
    r->secure=true;return httpd_ssl_start(&r->server,&cfg);
}
static bool tls_pending(int status) { return status==ESP_TLS_ERR_SSL_WANT_READ||status==ESP_TLS_ERR_SSL_WANT_WRITE; }
static void tls_operation(job_t *j,const char *op) {
    if(!strcmp(op,"setTime")) {
        double milliseconds=number_arg(j,0);
        if(!isfinite(milliseconds)||milliseconds<1577836800000.0||milliseconds>4102444800000.0||floor(milliseconds)!=milliseconds){fail(j,"TLS time must be Unix milliseconds in 2020..2100");return;}
        struct timeval time={.tv_sec=(time_t)(milliseconds/1000),.tv_usec=((long long)milliseconds%1000)*1000};
        if(settimeofday(&time,NULL))fail_errno(j,"TLS clock update");else void_result(j);return;
    }
    if(!strcmp(op,"httpListen")){listen_http(j);return;}
    if(!strcmp(op,"listen")) {
        cJSON *config=tls_configuration(j,true);if(!config)return;
        tcp_listen(j);resource_t *r=j->created?by_id(j->created):NULL;
        if(!r){cJSON_Delete(config);return;}
        free(j->output);j->output=NULL;j->output_len=0;j->phase=0;r->kind=TLS_LISTENER;r->tls_config=config;r->secure=true;tls_server_config(r);handle_result(j,r);return;
    }
    if(!strcmp(op,"connect")) {
        if(j->phase==0) {
            const char *host=text_arg(j,0);double port=number_arg(j,1);char literal[16];
            if(!network_hostname(host,literal)||!integer(port,1,65535)){fail(j,"TLS connect requires an IPv4 address or ASCII hostname and port 1..65535");return;}
            if(time(NULL)<1577836800){fail(j,"TLS requires a valid clock; call tls.setTime with trusted Unix time before connecting");return;}
            if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
            deadline(j,3,5000);if(j->phase==-1)return;if(!j->deadline||j->deadline>now_ms()+5000)j->deadline=now_ms()+5000;
            j->phase=2;
        }
        if(j->phase==2) {
            if(lookup_ipv4(j,text_arg(j,0))!=1)return;
            if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
            cJSON *config=tls_configuration(j,false);if(!config)return;
            /* ESP-TLS receives a literal socket address; keep the original name
             * separately for both certificate verification and TLS SNI. The
             * resource owns this copy after the connect job is disposed. */
            const cJSON *name=cJSON_GetObjectItemCaseSensitive(config,"serverName");
            if(!name)name=cJSON_AddStringToObject(config,"serverName",text_arg(j,0));
            char literal[16];
            if(!name||!network_hostname(name->valuestring,literal)){cJSON_Delete(config);fail(j,"Invalid TLS serverName");return;}
            resource_t *r=allocate(TLS_SOCKET);if(!r){cJSON_Delete(config);fail(j,"Network resource capacity reached");return;}
            r->tls_config=config;r->secure=true;r->tls=esp_tls_init();
            if(!r->tls){release(r);fail(j,"TLS session allocation failed");return;}
            const cJSON *ca=cJSON_GetObjectItemCaseSensitive(config,"ca");
            r->tls_client=(esp_tls_cfg_t){.cacert_buf=(const unsigned char *)ca->valuestring,.cacert_bytes=strlen(ca->valuestring)+1,
                .common_name=name->valuestring,.skip_common_name=false,.non_block=true,.timeout_ms=5000};
            j->created=r->id;j->phase=1;
        }
        resource_t *r=by_id(j->created);if(!r){fail(j,"TLS connection closed");return;}
        if(expired(j)){release(r);j->created=0;fail(j,"TLS connect timed out");return;}
        const char *host=j->resolved_host;int status=esp_tls_conn_new_async(host,strlen(host),(int)number_arg(j,1),&r->tls_client,r->tls);
        esp_tls_get_conn_sockfd(r->tls,&r->fd);
        if(status==1&&!expired(j)){handle_result(j,r);return;}
        if(status<0||expired(j)){release(r);j->created=0;fail(j,"TLS handshake or certificate verification failed or timed out");}return;
    }
    resource_t *r;
    if(!strcmp(op,"accept")&&j->created)r=by_id(j->created);
    else r=handle(j,!strcmp(op,"accept")?TLS_LISTENER:!strcmp(op,"info")||!strcmp(op,"close")?0:TLS_SOCKET);
    if(!r){if(j->phase!=-1)fail(j,"TLS connection closed");return;}
    if(r->kind!=TLS_LISTENER&&r->kind!=TLS_SOCKET){fail(j,"Expected TLS handle");return;}
    if(!strcmp(op,"close")){
        if(r->kind==TLS_SOCKET && r->tls && !r->tls_writer) {
            r->tls_closing=true;
            if(j->phase==0){j->deadline=now_ms()+5000;j->phase=1;}
            int status=mbedtls_ssl_close_notify(esp_tls_get_ssl_context(r->tls));
            if(tls_pending(status)&&!expired(j))return;
        }
        release(r);void_result(j);return;
    }
    if(!strcmp(op,"info")){transport_info(j,r,r->kind==TLS_SOCKET);return;}
    if(j->phase==0){deadline(j,!strcmp(op,"accept")?1:2,0);if(j->phase==-1)return;j->phase=1;}
    if(!strcmp(op,"accept")) {
        if(!j->created) {
            if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
            int fd=accept(r->fd,NULL,NULL);if(fd<0){if(errno!=EAGAIN&&errno!=EWOULDBLOCK&&errno!=EINTR)fail_errno(j,"TLS accept");else if(expired(j))fail(j,"TLS accept timed out");return;}
            if(fcntl(fd,F_SETFL,O_NONBLOCK)<0){close(fd);fail_errno(j,"TLS accept setup");return;}
            resource_t *child=allocate(TLS_SOCKET);if(!child){close(fd);fail(j,"Network resource capacity reached");return;}
            child->fd=fd;child->parent=r->id;child->secure=true;child->tls_server_side=true;child->tls_config=cJSON_Duplicate(r->tls_config,true);child->tls=esp_tls_init();
            if(!child->tls_config||!child->tls){release(child);fail(j,"TLS accept allocation failed");return;}
            tls_server_config(child);
            esp_err_t status=esp_tls_server_session_init(&child->tls_server,fd,child->tls);
            if(status!=ESP_OK){release(child);fail_esp(j,"TLS accept setup",status);return;}
            r=child;j->created=r->id;if(!j->deadline||j->deadline>now_ms()+5000)j->deadline=now_ms()+5000;
        }
        int status=esp_tls_server_session_continue_async(r->tls);
        if(status==0){r->parent=0;handle_result(j,r);return;}
        if(!tls_pending(status)||expired(j)){release(r);j->created=0;fail(j,"TLS server handshake failed or timed out");}return;
    }
    bool reading=!strcmp(op,"read"),writing=!strcmp(op,"write");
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
}
#endif

#ifdef UVM_WITH_WEBSOCKET
#include "uvm_network_ws_io.h"
static void ws_operation(job_t *j,const char *op) {
    bool upgrade=!strcmp(op,"upgrade"),reading=!strcmp(op,"read"),writing=!strcmp(op,"write");
    resource_t *r=handle(j,upgrade?RESOURCE_HTTP_REQUEST:WS_SOCKET);if(!r)return;
    if(!strcmp(op,"close")){if(r->owner.busy){uvm_http_interrupt(&r->owner,interrupt_request);return;}release(r);void_result(j);return;}
    if(upgrade) {
        if(r->owner.busy)return;
        if(r->response_started||r->body_left){fail(j,"WebSocket upgrade requires an unused body-free request");return;}
        cJSON *metadata=cJSON_Parse(r->metadata);const cJSON *headers=cJSON_GetObjectItemCaseSensitive(metadata,"headers"),*method=cJSON_GetObjectItemCaseSensitive(metadata,"method");
        char wire[512];int count=uvm_ws_handshake(cJSON_IsString(method)?method->valuestring:"",r->http11,headers,r->body_left,text_arg(j,1),wire,sizeof(wire));
        cJSON_Delete(metadata);if(count<0){fail(j,"Invalid WebSocket upgrade request");return;}
        httpd_req_t *request=uvm_http_acquire(&r->owner);if(!request){fail(j,"HTTP request is closing");return;}
        unlock();int offset=0;while(offset<count){int n=httpd_send(request,wire+offset,count-offset);if(n<=0)break;offset+=n;}lock();uvm_http_return(&r->owner);
        if(offset!=count||r->owner.closing){release_request(r,true);fail(j,"WebSocket upgrade write failed");return;}
        r->kind=WS_SOCKET;r->response_started=true;handle_result(j,r);return;
    }
    if(!reading&&!writing){fail(j,"Unknown WebSocket operation");return;}
    if(j->phase==0){deadline(j,2,0);if(j->phase==-1)return;j->phase=1;}
    if(expired(j)){if(writing)release_request(r,true);fail(j,"WebSocket I/O timed out");return;}
    /* Reserve a pending writer before checking the current I/O owner. An idle
     * read holds that owner for up to 50 ms; repeatedly reacquiring it could
     * otherwise starve a server push until its deadline. The existing reader
     * may finish, but its next poll yields to the reserved writer.
     * HTTPS retains one owner and the same write buffer on WANT_READ/WRITE. */
    if(writing){if(r->ws_writer&&r->ws_writer!=j->token)return;r->ws_writer=j->token;}
    else if(r->ws_writer)return;
    if(r->owner.busy)return;
    double limit=reading?number_arg(j,1):0;
    if(reading&&!integer(limit,1,CHUNK)){fail(j,"WebSocket read size must be 1..4096");return;}
    uint8_t *bytes=reading?payload_allocate((size_t)limit):NULL;if(reading&&!bytes){fail(j,"WebSocket read allocation failed");return;}
    httpd_req_t *request=uvm_http_acquire(&r->owner);if(!request){free(bytes);fail(j,"WebSocket is closing");return;}
    int64_t remaining=j->deadline?j->deadline-now_ms():50;if(remaining>50)remaining=50;if(remaining<1)remaining=1;
    struct timeval timeout={.tv_sec=0,.tv_usec=remaining*1000};setsockopt(httpd_req_to_sockfd(request),SOL_SOCKET,reading?SO_RCVTIMEO:SO_SNDTIMEO,&timeout,sizeof(timeout));
    portENTER_CRITICAL(&job_mux);workers_blocked++;portEXIT_CRITICAL(&job_mux);
    unlock();int count=reading?uvm_ws_stream_read(request,(char *)bytes,(size_t)limit):httpd_send(request,(const char *)j->input,j->input_len);
    portENTER_CRITICAL(&job_mux);workers_blocked--;portEXIT_CRITICAL(&job_mux);
    lock();uvm_http_return(&r->owner);
    if(r->owner.closing){free(bytes);release_request(r,true);fail(j,"WebSocket closed");return;}
    if(count>=0){if(reading)result_owned(j,RESULT_BUFFER,bytes,count);else{r->ws_writer=0;j->number=count;result(j,RESULT_NUMBER,NULL,0);}return;}
    free(bytes);if(uvm_ws_io_pending(count)&&!expired(j))return;
    release_request(r,true);fail(j,"WebSocket I/O failed or timed out");
}
#endif
