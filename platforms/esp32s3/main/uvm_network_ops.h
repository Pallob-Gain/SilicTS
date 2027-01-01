/* SilicTS ESP networking operation codes. Project license not selected.
 * The Rust bridge maps each verified binding to one code at submission, so
 * workers switch on a number instead of comparing operation names. Keep in
 * step with OPERATIONS in platforms/esp32s3/src/network.rs. */
#pragma once

typedef enum {
    UVM_NET_WIFI_START = 1,
    UVM_NET_WIFI_START_ACCESS_POINT,
    UVM_NET_WIFI_STOP,
    UVM_NET_WIFI_WAIT,
    UVM_NET_INFO,
    UVM_NET_LOOKUP,
    UVM_NET_TCP_LISTEN,
    UVM_NET_TCP_ACCEPT,
    UVM_NET_TCP_CONNECT,
    UVM_NET_TCP_READ,
    UVM_NET_TCP_WRITE,
    UVM_NET_TCP_CLOSE,
    UVM_NET_TCP_INFO,
    UVM_NET_HTTP_LISTEN,
    UVM_NET_HTTP_NEXT,
    UVM_NET_HTTP_INFO,
    UVM_NET_HTTP_BODY,
    UVM_NET_HTTP_RESPOND_START,
    UVM_NET_HTTP_WRITE,
    UVM_NET_HTTP_FINISH,
    UVM_NET_HTTP_CLOSE,
    UVM_NET_UDP_BIND,
    UVM_NET_UDP_RECEIVE,
    UVM_NET_UDP_SEND,
    UVM_NET_UDP_INFO,
    UVM_NET_UDP_CLOSE,
    UVM_NET_TLS_SET_TIME,
    UVM_NET_TLS_LISTEN,
    UVM_NET_TLS_CONNECT,
    UVM_NET_TLS_ACCEPT,
    UVM_NET_TLS_READ,
    UVM_NET_TLS_WRITE,
    UVM_NET_TLS_INFO,
    UVM_NET_TLS_CLOSE,
    UVM_NET_TLS_HTTP_LISTEN,
    UVM_NET_WS_UPGRADE,
    UVM_NET_WS_READ,
    UVM_NET_WS_WRITE,
    UVM_NET_WS_CLOSE,
    UVM_NET_TLS_CONNECT_DEFAULT,
    UVM_NET_OPERATION_END
} uvm_network_operation;

#define UVM_NET_IS_HTTP(op) ((op) >= UVM_NET_HTTP_LISTEN && (op) <= UVM_NET_HTTP_CLOSE)
#define UVM_NET_IS_WS(op) ((op) >= UVM_NET_WS_UPGRADE && (op) <= UVM_NET_WS_CLOSE)
