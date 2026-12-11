// SilicTS WebSocket client natives for @silicts/websocket/client, bound as the
// SDK native library silicts-websocket. Project license not selected.
// Work that touches every byte (masking, SHA-1, header scanning) runs here in
// C++; the TypeScript client keeps the connection state and the protocol's
// control flow. Results are plain values: no state is kept between calls.
#pragma once
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

// One complete client frame: the first header byte `first` (FIN bit and
// opcode), the payload length, a fresh random masking key, and the payload
// masked with that key. `payload` is read, never kept or changed. At most
// 65522 payload bytes, so the frame fits the 64 KiB native result bound; a
// longer payload returns an empty vector, which is never a valid frame.
std::vector<uint8_t> clientFrame(uint8_t first, const uint8_t* payload, size_t length);

// Decodes and checks the server frame header in the first `count` bytes of
// `bytes` (count <= the buffer's length). Returns 0 while the header is
// incomplete; a negative error number (see FRAME_ERRORS in client.ts); or
// header length + 16 * (opcode + 16 * (FIN + 2 * payload length)), exact in
// a double for every accepted length. Headers are at most 10 bytes.
double frameHeader(const uint8_t* bytes, size_t length, uint32_t count);

// The opening handshake request. `spec` holds '\n'-separated fields: the Host
// value, the request path, `protocolCount` offered subprotocols, then
// `headerCount` header name/value pairs. Every field is validated; a field
// containing a line break changes the field count and is rejected. Returns
// '+', the 28-character Sec-WebSocket-Accept value the server must send, then
// the request text; or '-' and an error message.
std::string clientHandshake(const uint8_t* spec, size_t length, uint32_t protocolCount, uint32_t headerCount);

// Checks the server's reply against `accept` and the comma-separated offered
// subprotocols. Returns "" while the reply head is incomplete; '+', the
// offset just past the head, '\n' and the selected subprotocol on success; or
// '-' and an error message, which for a refusal names the HTTP status and the
// start of the server's explanation.
std::string clientHandshakeReply(const uint8_t* reply, size_t length, const char* accept, const char* protocols);
