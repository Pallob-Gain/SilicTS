/* SilicTS bounded IPv4 name resolution. Project license not selected.
 * Included by the network worker after its owned job/result helpers. */
#ifndef SILICTS_NETWORK_DNS_H
#define SILICTS_NETWORK_DNS_H

/* Keep validation independent of inet_aton variants that accept octal, short
 * addresses or trailing characters. This matches the portable host resolver. */
static bool network_ipv4_literal(const char *host) {
    unsigned parts=0;
    const char *cursor=host;
    while(*cursor) {
        unsigned value=0,digits=0;const char *start=cursor;
        while(*cursor>='0'&&*cursor<='9') {
            value=value*10+(unsigned)(*cursor++-'0');
            if(++digits>3||value>255)return false;
        }
        if(!digits||(digits>1&&*start=='0'))return false;
        parts++;
        if(!*cursor)return parts==4;
        if(*cursor++!='.'||parts==4||!*cursor)return false;
    }
    return false;
}
static bool network_hostname(const char *host,char literal[16]) {
    literal[0]=0;
    if(!host)return false;
    size_t length=strlen(host);
    if(!length||length>253)return false;
    if(network_ipv4_literal(host)){memcpy(literal,host,length+1);return true;}
    size_t end=length-(host[length-1]=='.');
    if(!end)return false;
    size_t label=0,label_start=0;bool numeric=true;
    for(size_t index=0;index<end;index++) {
        unsigned char character=(unsigned char)host[index];
        if(character=='.') {
            if(!label||host[index-1]=='-')return false;
            bool hex=label>2&&host[label_start]=='0'&&(host[label_start+1]=='x'||host[label_start+1]=='X');
            for(size_t part=label_start+(hex?2:0);part<index;part++) {
                unsigned char digit=(unsigned char)host[part];
                numeric&=(digit>='0'&&digit<='9')||(hex&&((digit>='a'&&digit<='f')||(digit>='A'&&digit<='F')));
            }
            label_start=index+1;
            label=0;continue;
        }
        bool alphanumeric=(character>='a'&&character<='z')||(character>='A'&&character<='Z')||(character>='0'&&character<='9');
        if(!alphanumeric&&character!='-')return false;
        if(!label&&character=='-')return false;
        if(++label>63)return false;
    }
    if(!label||host[end-1]=='-')return false;
    bool hex=label>2&&host[label_start]=='0'&&(host[label_start+1]=='x'||host[label_start+1]=='X');
    for(size_t part=label_start+(hex?2:0);part<end;part++) {
        unsigned char digit=(unsigned char)host[part];
        numeric&=(digit>='0'&&digit<='9')||(hex&&((digit>='a'&&digit<='f')||(digit>='A'&&digit<='F')));
    }
    if(numeric)return false;
    if(!strcasecmp(host,"localhost")||!strcasecmp(host,"localhost."))strcpy(literal,"127.0.0.1");
    return true;
}

/* lwIP holds a persistent slot pointer, never a job pointer. Cancellation and
 * reset abandon a slot until its callback finishes; a later request reclaims it. */
typedef struct { bool used,done,abandoned,success;uint64_t token;char host[254];ip_addr_t address; } dns_query_t;
static dns_query_t dns_queries[4];
static void dns_complete(const char *name,const ip_addr_t *address,void *context) {
    (void)name;dns_query_t *query=context;
    portENTER_CRITICAL(&job_mux);
    if(address&&IP_IS_V4(address))query->address=*address;
    query->success=address&&IP_IS_V4(address);query->done=true;
    portEXIT_CRITICAL(&job_mux);
    wake_workers(); /* The lookup job sleeps until this answer arrives. */
}
static void dns_start(void *context) {
    dns_query_t *query=context;ip_addr_t address;
    err_t status=dns_gethostbyname_addrtype(query->host,&address,dns_complete,query,LWIP_DNS_ADDRTYPE_IPV4);
    if(status!=ERR_INPROGRESS)dns_complete(query->host,status==ERR_OK?&address:NULL,query);
}
static void abandon_dns(uint64_t token) {
    portENTER_CRITICAL(&job_mux);
    for(size_t index=0;index<4;index++)if(dns_queries[index].used&&dns_queries[index].token==token) {
        dns_queries[index].abandoned=true;
        if(dns_queries[index].done)dns_queries[index].used=false;
    }
    portEXIT_CRITICAL(&job_mux);
}

/* -1 is a completed rejection, 0 is pending, 1 is the job-owned literal IP. */
static int lookup_ipv4(job_t *j,const char *host) {
    if(expired(j)){abandon_dns(j->token);fail(j,"DNS lookup timed out");return -1;}
    if(j->resolved_host[0])return 1;
    if(!j->dns_pending) {
        if(!network_hostname(host,j->resolved_host)){fail(j,"Expected an IPv4 address or ASCII hostname of at most 253 characters");return -1;}
        if(j->resolved_host[0])return 1;
        dns_query_t *query=NULL;
        portENTER_CRITICAL(&job_mux);
        for(size_t index=0;index<4;index++) {
            if(dns_queries[index].used&&dns_queries[index].abandoned&&dns_queries[index].done)dns_queries[index].used=false;
            if(!dns_queries[index].used&&!query)query=&dns_queries[index];
        }
        if(query){memset(query,0,sizeof(*query));query->used=true;query->token=j->token;strcpy(query->host,host);}
        portEXIT_CRITICAL(&job_mux);
        if(!query){fail(j,"DNS lookup capacity reached");return -1;}
        if(tcpip_callback(dns_start,query)!=ERR_OK) {
            portENTER_CRITICAL(&job_mux);query->used=false;portEXIT_CRITICAL(&job_mux);
            fail(j,"DNS lookup could not be queued");return -1;
        }
        j->dns_pending=true;
    }
    ip_addr_t address;bool ready=false,success=false;
    portENTER_CRITICAL(&job_mux);
    for(size_t index=0;index<4;index++)if(dns_queries[index].used&&dns_queries[index].token==j->token&&dns_queries[index].done) {
        ready=true;success=dns_queries[index].success;address=dns_queries[index].address;dns_queries[index].used=false;break;
    }
    portEXIT_CRITICAL(&job_mux);
    if(!ready)return 0;
    j->dns_pending=false;
    if(!success){fail(j,"DNS host lookup failed");return -1;}
    struct in_addr ip={.s_addr=ip4_addr_get_u32(ip_2_ip4(&address))};
    if(!inet_ntop(AF_INET,&ip,j->resolved_host,sizeof(j->resolved_host))){fail(j,"DNS returned an invalid IPv4 address");return -1;}
    return 1;
}
static void net_lookup(job_t *j) {
    if(j->phase==0) {
        double milliseconds=number_arg(j,1);
        if(!integer(milliseconds,1,60000)){fail(j,"DNS timeout must be 1..60000 milliseconds");return;}
        j->deadline=now_ms()+(int64_t)milliseconds;j->phase=1;
    }
    if(lookup_ipv4(j,text_arg(j,0))==1)result(j,RESULT_STRING,j->resolved_host,strlen(j->resolved_host));
}
#endif
