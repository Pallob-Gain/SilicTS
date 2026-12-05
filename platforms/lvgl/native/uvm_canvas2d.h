/* SilicTS bounded native Canvas2D. Project license not yet selected. */
#ifndef UVM_CANVAS2D_H
#define UVM_CANVAS2D_H
#include <stdint.h>
typedef struct { uint32_t opcode, flags; float args[8]; uint32_t color; } uvm_canvas_command;
#ifdef __cplusplus
static_assert(sizeof(uvm_canvas_command)==44, "Canvas command ABI must be 44 bytes");
#else
_Static_assert(sizeof(uvm_canvas_command)==44, "Canvas command ABI must be 44 bytes");
#endif
#endif
