/* SilicTS bounded RFC 6455 server handshake. Project license not selected. */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <ctype.h>
#include "uvm_network_http.h"
#include "mbedtls/sha1.h"
#include "mbedtls/base64.h"

static bool uvm_ws_token(const char *value, size_t length) {
    if (!length || length > 128) return false;
    for (size_t i=0;i<length;i++) if (!isalnum((unsigned char)value[i]) && !strchr("!#$%&'*+-.^_`|~",value[i])) return false;
    return true;
}
static bool uvm_ws_equal_fold(const char *left,const char *right,size_t length) {
    for(size_t i=0;i<length;i++)if(tolower((unsigned char)left[i])!=tolower((unsigned char)right[i]))return false;
    return true;
}
static const char *uvm_ws_header(const char *headers,unsigned count,const char *name) {
    const char *value=uvm_http_header(headers,count,name);
    return value?value:"";
}
/* Require well-formed comma-separated tokens; match uses HTTP case folding
 * for Connection and exact matching for application subprotocols. */
static bool uvm_ws_tokens(const char *list,const char *wanted,bool fold,bool forbid_close) {
    bool found=false;
    const char *at=list;
    for (;;) {
        while (*at==' ' || *at=='\t') at++;
        const char *end=strchr(at,',');if(!end)end=at+strlen(at);
        const char *trim=end;while(trim>at && (trim[-1]==' ' || trim[-1]=='\t'))trim--;
        size_t n=(size_t)(trim-at);
        if(!uvm_ws_token(at,n))return false;
        if(forbid_close && n==5 && uvm_ws_equal_fold(at,"close",n))return false;
        if(strlen(wanted)==n && (fold?uvm_ws_equal_fold(at,wanted,n):!strncmp(at,wanted,n)))found=true;
        if(!*end)break;
        at=end+1;
    }
    return found;
}
/* Returns the complete 101 response length, or -1. Input headers must already
 * have passed the HTTP parser's duplicate/header-size/framing checks. */
static int uvm_ws_handshake(const char *method,bool http11,const char *headers,unsigned count,size_t body_length,
    const char *protocol,char *output,size_t capacity) {
    const char *key=uvm_ws_header(headers,count,"sec-websocket-key");
    const char *offered=uvm_ws_header(headers,count,"sec-websocket-protocol");
    const char *upgrade=uvm_ws_header(headers,count,"upgrade");
    if(!method || strcmp(method,"GET") || !http11 || body_length || !*uvm_ws_header(headers,count,"host") ||
       strlen(upgrade)!=9 || !uvm_ws_equal_fold(upgrade,"websocket",9) ||
       !uvm_ws_tokens(uvm_ws_header(headers,count,"connection"),"upgrade",true,true) ||
       strcmp(uvm_ws_header(headers,count,"sec-websocket-version"),"13") || strlen(key)!=24 ||
       uvm_http_header(headers,count,"transfer-encoding") || !protocol || !output)return -1;
    if(*offered) {
        /* Validate every offered token even when selecting no protocol. */
        const char *at=offered;
        for(;;) {
            while(*at==' '||*at=='\t')at++;
            const char *end=strchr(at,',');
            if(!end)end=at+strlen(at);
            const char *trim=end;
            while(trim>at&&(trim[-1]==' '||trim[-1]=='\t'))trim--;
            if(!uvm_ws_token(at,(size_t)(trim-at)))return -1;
            if(!*end)break;
            at=end+1;
        }
    }
    if(*protocol && (!uvm_ws_token(protocol,strlen(protocol)) || !uvm_ws_tokens(offered,protocol,false,false)))return -1;
    unsigned char decoded[18],canonical[25],digest[20],accept[29];size_t n=0;
    if(mbedtls_base64_decode(decoded,sizeof(decoded),&n,(const unsigned char*)key,24) || n!=16)return -1;
    if(mbedtls_base64_encode(canonical,sizeof(canonical),&n,decoded,16) || n!=24 || memcmp(canonical,key,24))return -1;
    unsigned char challenge[60];memcpy(challenge,key,24);memcpy(challenge+24,"258EAFA5-E914-47DA-95CA-C5AB0DC85B11",36);
    if(mbedtls_sha1(challenge,sizeof(challenge),digest) || mbedtls_base64_encode(accept,sizeof(accept),&n,digest,20) || n!=28)return -1;
    accept[28]=0;
    int length=snprintf(output,capacity,"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n%s%s%s\r\n",
        accept,*protocol?"Sec-WebSocket-Protocol: ":"",protocol,*protocol?"\r\n":"");
    return length>0 && (size_t)length<capacity?length:-1;
}
