/* SilicTS Canvas2D: native paths and persistent alpha bitmap. No VM callbacks. */
#if UVM_LVGL_USE_CANVAS2D
#include "src/libs/thorvg/thorvg_capi.h"
#include <math.h>
#define C2_PATH_LIMIT 4096
#define C2_STACK_LIMIT 32
#define C2_CLIP_LIMIT 16
#define C2_BITMAP_LIMIT (4u*1024u*1024u)
typedef struct c2_clip { unsigned refs,depth,empty; Tvg_Paint *path; struct c2_clip *previous; } c2_clip;
typedef struct {
    float m[6],alpha,fill_alpha,stroke_alpha,line_width,miter;
    uint32_t fill,stroke,cap,join;
    c2_clip *clip;
} c2_state;
typedef struct {
    uint32_t width,height,*pixels;
    lv_image_dsc_t image;
    Tvg_Canvas *canvas;
    Tvg_Paint *path;
    c2_state state,stack[C2_STACK_LIMIT];
    unsigned depth,path_count,has_point;
    float x,y,start_x,start_y;
    uint64_t sequence;
} canvas2d;
static size_t c2_bitmap_bytes;
static unsigned c2_instances;
static void c2_clip_drop(c2_clip *c) {
    if(c && --c->refs==0) { tvg_paint_del(c->path); c2_clip_drop(c->previous); free(c); }
}
static c2_state c2_default(void) {
    c2_state s={0}; s.m[0]=s.m[3]=s.alpha=s.fill_alpha=s.stroke_alpha=s.line_width=1; s.miter=10; return s;
}
static void c2_release_states(canvas2d *c) {
    c2_clip_drop(c->state.clip);
    for(unsigned i=0;i<c->depth;i++) c2_clip_drop(c->stack[i].clip);
    c->depth=0; c->state=c2_default();
}
static void c2_destroy(canvas2d *c) {
    if(!c) return;
    c2_release_states(c);
    if(c->canvas) tvg_canvas_destroy(c->canvas);
    if(c->path) tvg_paint_del(c->path);
    if(c->pixels) { c2_bitmap_bytes-=(size_t)c->width*c->height*4; free(c->pixels); }
    free(c);
    if(--c2_instances==0) tvg_engine_term(TVG_ENGINE_SW);
}
static canvas2d *c2_create(uint32_t w,uint32_t h) {
    if(!w || !h || w>1024 || h>1024 || (size_t)w*h>524288 || (size_t)w*h*4>C2_BITMAP_LIMIT-c2_bitmap_bytes) return NULL;
    if(!c2_instances && tvg_engine_init(TVG_ENGINE_SW,0)!=TVG_RESULT_SUCCESS) return NULL;
    canvas2d *c=calloc(1,sizeof(*c));
    if(!c) { if(!c2_instances)tvg_engine_term(TVG_ENGINE_SW); return NULL; }
    c2_instances++; c->width=w; c->height=h; c->state=c2_default();
    c->pixels=calloc((size_t)w*h,4);
    if(c->pixels)c2_bitmap_bytes+=(size_t)w*h*4;
    c->canvas=tvg_swcanvas_create(); c->path=tvg_shape_new();
    if(c->canvas && tvg_swcanvas_set_mempool(c->canvas,TVG_MEMPOOL_POLICY_INDIVIDUAL)!=TVG_RESULT_SUCCESS){c2_destroy(c);return NULL;}
    if(!c->pixels || !c->canvas || !c->path || tvg_swcanvas_set_target(c->canvas,c->pixels,w,w,h,TVG_COLORSPACE_ARGB8888)!=TVG_RESULT_SUCCESS) { c2_destroy(c); return NULL; }
    c->image.header.magic=LV_IMAGE_HEADER_MAGIC; c->image.header.cf=LV_COLOR_FORMAT_ARGB8888;
    c->image.header.w=w; c->image.header.h=h; c->image.header.stride=w*4;
    c->image.data_size=w*h*4; c->image.data=(uint8_t *)c->pixels;
    return c;
}
static int c2_identity(const float *m) { return m[0]==1&&!m[1]&&!m[2]&&m[3]==1&&!m[4]&&!m[5]; }
static int c2_full_clear(const canvas2d *c,const uvm_canvas_command *v) {
    const float *a=v->args;
    return v->opcode==13&&!c->state.clip&&c2_identity(c->state.m)&&a[0]<=0&&a[1]<=0&&a[0]+a[2]>=c->width&&a[1]+a[3]>=c->height;
}
static void c2_point(const float *m,float x,float y,float *ox,float *oy) { *ox=m[0]*x+m[2]*y+m[4]; *oy=m[1]*x+m[3]*y+m[5]; }
static int c2_multiply(float *m,const float *n) {
    float r[6]={m[0]*n[0]+m[2]*n[1],m[1]*n[0]+m[3]*n[1],m[0]*n[2]+m[2]*n[3],m[1]*n[2]+m[3]*n[3],m[0]*n[4]+m[2]*n[5]+m[4],m[1]*n[4]+m[3]*n[5]+m[5]};
    for(unsigned i=0;i<6;i++)if(!isfinite(r[i]) || fabsf(r[i])>(i<4?4096:32768))return 0;
    memcpy(m,r,sizeof(r));return 1;
}
static int c2_matrix(c2_state *s,const uvm_canvas_command *c) {
    float n[6]={1,0,0,1,0,0};
    switch(c->opcode) {
        case 16:memcpy(s->m,c->args,24);return 1;
        case 17:return c2_multiply(s->m,c->args);
        case 18:memcpy(s->m,n,24);return 1;
        case 28:n[4]=c->args[0];n[5]=c->args[1];break;
        case 29:n[0]=n[3]=cosf(c->args[0]);n[1]=sinf(c->args[0]);n[2]=-n[1];break;
        case 30:n[0]=c->args[0];n[3]=c->args[1];break;
        default:return 1;
    }
    return c2_multiply(s->m,n);
}
static int c2_coordinate(const c2_state *s,float x,float y) {
    float a,b;c2_point(s->m,x,y,&a,&b);return isfinite(a)&&isfinite(b)&&fabsf(a)<=32768&&fabsf(b)<=32768;
}
/* Dry-run the complete batch before mutating pixels, paths or visible state. */
static int c2_validate(canvas2d *ctx,const uvm_canvas_command *list,size_t count) {
    c2_state s=ctx->state,stack[C2_STACK_LIMIT];unsigned depth=ctx->depth,path=ctx->path_count,clip=ctx->state.clip?ctx->state.clip->depth:0,clips[C2_STACK_LIMIT];
    memcpy(stack,ctx->stack,sizeof(stack));for(unsigned i=0;i<depth;i++)clips[i]=stack[i].clip?stack[i].clip->depth:0;
    static const uint8_t argc[31]={0,0,2,2,4,6,5,7,4,0,0,4,4,4,0,0,6,6,0,1,1,1,1,0,0,1,0,0,2,1,2};
    for(size_t j=0;j<count;j++) {
        const uvm_canvas_command *c=&list[j]; unsigned op=c->opcode;
        if(op>30)return 0;
        for(unsigned i=0;i<8;i++)if(!isfinite(c->args[i]) || (i>=argc[op] && c->args[i]!=0))return 0;
        if(op!=19&&op!=20&&c->color)return 0;
        unsigned maxflag=(op==23||op==24)?2:((op==6||op==7||op==9||op==26)?1:0);
        if(c->flags>maxflag)return 0;
        if((op==19||op==20) && (c->color>0xffffff||c->args[0]<0||c->args[0]>1))return 0;
        if(op==21&&(c->args[0]<0||c->args[0]>1))return 0;
        if((op==22||op==25)&&(c->args[0]<=0||c->args[0]>256))return 0;
        if(op==16||op==17)for(unsigned i=0;i<6;i++)if(fabsf(c->args[i])>(i<4?4096:32768))return 0;
        if(op==28 && (fabsf(c->args[0])>32768||fabsf(c->args[1])>32768))return 0;
        if(op==29&&fabsf(c->args[0])>1000000)return 0;
        if(op==30&&(fabsf(c->args[0])>4096||fabsf(c->args[1])>4096))return 0;
        if(!c2_matrix(&s,c))return 0;
        if(op>=2&&op<=13 && op!=9&&op!=10) {
            unsigned raw_count=(op==6||op==7)?2:argc[op];
            for(unsigned k=0;k<raw_count;k++)if(fabsf(c->args[k])>32768)return 0;
            if(op==6||op==7) {
                float r=op==6?c->args[2]:fmaxf(c->args[2],c->args[3]);
                if(c->args[2]<0||(op==7&&c->args[3]<0)||r>32768)return 0;
                unsigned angle=op==6?3:4;
                for(unsigned k=angle;k<argc[op];k++)if(fabsf(c->args[k])>1000000)return 0;
                for(unsigned k=0;k<4;k++)if(!c2_coordinate(&s,c->args[0]+(k&1?r:-r),c->args[1]+(k&2?r:-r)))return 0;
            } else if(op==8||op>=11) {
                for(unsigned k=0;k<4;k++)if(!c2_coordinate(&s,c->args[0]+(k&1?c->args[2]:0),c->args[1]+(k&2?c->args[3]:0)))return 0;
            } else for(unsigned k=0;k<argc[op];k+=2)if(!c2_coordinate(&s,c->args[k],c->args[k+1]))return 0;
        }
        if(op==0)path=0;
        else if(op>=1&&op<=8)path+=(op>=6?5:1);
        if(path>C2_PATH_LIMIT)return 0;
        if(op==14){if(depth==C2_STACK_LIMIT)return 0;stack[depth]=s;clips[depth++]=clip;}
        if(op==15&&depth){s=stack[--depth];clip=clips[depth];}
        if(op==26&&++clip>C2_CLIP_LIMIT)return 0;
        if(op==27){s=c2_default();depth=path=clip=0;}
    }
    return 1;
}
static int c2_move(canvas2d *c,float x,float y,int line) {
    float a,b;c2_point(c->state.m,x,y,&a,&b);
    Tvg_Result r=(line&&c->has_point)?tvg_shape_line_to(c->path,a,b):tvg_shape_move_to(c->path,a,b);
    if(!line||!c->has_point){c->start_x=a;c->start_y=b;}
    c->x=a;c->y=b;c->has_point=1;return r==TVG_RESULT_SUCCESS;
}
static int c2_curve(canvas2d *c,const float *a,int quad) {
    float p[6];for(unsigned i=0;i<(quad?4:6);i+=2)c2_point(c->state.m,a[i],a[i+1],p+i,p+i+1);
    if(!c->has_point){if(tvg_shape_move_to(c->path,p[0],p[1])!=TVG_RESULT_SUCCESS)return 0;c->x=c->start_x=p[0];c->y=c->start_y=p[1];c->has_point=1;}
    if(quad){p[4]=p[2];p[5]=p[3];p[2]=p[4]+(p[0]-p[4])*2/3;p[3]=p[5]+(p[1]-p[5])*2/3;p[0]=c->x+(p[0]-c->x)*2/3;p[1]=c->y+(p[1]-c->y)*2/3;}
    c->x=p[4];c->y=p[5];return tvg_shape_cubic_to(c->path,p[0],p[1],p[2],p[3],p[4],p[5])==TVG_RESULT_SUCCESS;
}
static int c2_rect_path(Tvg_Paint *p,const float *m,const float *a) {
    for(unsigned k=0;k<4;k++){float x,y;unsigned ix=(k==1||k==2),iy=k>=2;c2_point(m,a[0]+(ix?a[2]:0),a[1]+(iy?a[3]:0),&x,&y);if((k?tvg_shape_line_to(p,x,y):tvg_shape_move_to(p,x,y))!=TVG_RESULT_SUCCESS)return 0;}
    return tvg_shape_close(p)==TVG_RESULT_SUCCESS;
}
static int c2_arc(canvas2d *c,const uvm_canvas_command *cmd) {
    const float *a=cmd->args;float rx=a[2],ry=cmd->opcode==6?rx:a[3],rotation=cmd->opcode==6?0:a[4],start=cmd->opcode==6?a[3]:a[5],end=cmd->opcode==6?a[4]:a[6];
    const float tau=6.2831853071795864769f;float sweep=end-start;
    if(!cmd->flags){if(sweep>=tau)sweep=tau;else {sweep=fmodf(sweep,tau);if(sweep<0)sweep+=tau;}}
    else {if(sweep<=-tau)sweep=-tau;else {sweep=fmodf(sweep,tau);if(sweep>0)sweep-=tau;}}
    start=fmodf(start,tau);float cr=cosf(rotation),sr=sinf(rotation),cs=cosf(start),ss=sinf(start);
    if(!c2_move(c,a[0]+cr*rx*cs-sr*ry*ss,a[1]+sr*rx*cs+cr*ry*ss,1))return 0;
    if(!rx||!ry||sweep==0)return 1;
    unsigned parts=(unsigned)ceilf(fabsf(sweep)/(tau/4));if(parts>4)parts=4;
    float step=sweep/parts;
    for(unsigned i=0;i<parts;i++){
        float t=start+i*step,u=t+step,k=4.0f/3.0f*tanf(step/4),ct=cosf(t),st=sinf(t),cu=cosf(u),su=sinf(u);
        float v[6]={rx*(ct-k*st),ry*(st+k*ct),rx*(cu+k*su),ry*(su-k*cu),rx*cu,ry*su};
        for(unsigned j=0;j<6;j+=2){float x=v[j],y=v[j+1];v[j]=a[0]+cr*x-sr*y;v[j+1]=a[1]+sr*x+cr*y;}
        if(!c2_curve(c,v,0))return 0;
    }
    return 1;
}
/* A path whose complete control-point hull lies on a line has zero area,
 * including Bezier curves. Prove collinearity exactly on the 1/64 pixel grid;
 * leave other fractional coordinates to ThorVG rather than applying epsilon. */
static int c2_collinear(Tvg_Paint *path) {
    const Tvg_Point *p;uint32_t n;
    if(tvg_shape_get_path_coords(path,&p,&n)!=TVG_RESULT_SUCCESS)return 0;
    if(n<3)return 1;
    int32_t origin[2],direction[2]={0,0};
    for(uint32_t i=0;i<n;i++){
        float x=p[i].x*64,y=p[i].y*64;
        if(!isfinite(x)||!isfinite(y)||fabsf(x)>8388608||fabsf(y)>8388608)return 0;
        int32_t ix=(int32_t)x,iy=(int32_t)y;if((float)ix!=x||(float)iy!=y)return 0;
        if(!i){origin[0]=ix;origin[1]=iy;continue;}
        int32_t dx=ix-origin[0],dy=iy-origin[1];
        if(!direction[0]&&!direction[1]){direction[0]=dx;direction[1]=dy;}
        else if((int64_t)dx*direction[1]!=(int64_t)dy*direction[0])return 0;
    }
    return 1;
}
static Tvg_Paint *c2_clip_copy(c2_clip *c) {
    if(!c)return NULL;
    Tvg_Paint *p=tvg_paint_duplicate(c->path);if(!p)return NULL;
    if(c->previous){Tvg_Paint *q=c2_clip_copy(c->previous);if(!q||tvg_paint_set_composite_method(p,q,TVG_COMPOSITE_METHOD_CLIP_PATH)!=TVG_RESULT_SUCCESS){tvg_paint_del(p);return NULL;}}
    return p;
}
static int c2_paint(canvas2d *c,Tvg_Paint *paint,int stroke,unsigned rule,int clear) {
    c2_state *s=&c->state;
    for(c2_clip *clip=s->clip;clip;clip=clip->previous)if(clip->empty){tvg_paint_del(paint);return 1;}
    uint32_t color=stroke?s->stroke:s->fill;
    uint8_t alpha=(uint8_t)lroundf(255*s->alpha*(stroke?s->stroke_alpha:s->fill_alpha));
    if(clear){color=0xffffff;alpha=255;}
    if(stroke&&!c2_identity(s->m)){
        /* Paths hold device coordinates. Rebase to current user space before
         * applying the stroke transform, preserving affine pen geometry. */
        float det=s->m[0]*s->m[3]-s->m[1]*s->m[2];
        if(det==0){tvg_paint_del(paint);return 1;}
        const Tvg_Point *pts;const Tvg_Path_Command *ops;uint32_t np,no;
        if(tvg_shape_get_path_coords(paint,&pts,&np)!=TVG_RESULT_SUCCESS||tvg_shape_get_path_commands(paint,&ops,&no)!=TVG_RESULT_SUCCESS){tvg_paint_del(paint);return 0;}
        Tvg_Point *copy=np?malloc(np*sizeof(*copy)):NULL;if(np&&!copy){tvg_paint_del(paint);return 0;}
        for(uint32_t i=0;i<np;i++){float x=pts[i].x-s->m[4],y=pts[i].y-s->m[5];copy[i].x=(s->m[3]*x-s->m[2]*y)/det;copy[i].y=(-s->m[1]*x+s->m[0]*y)/det;if(!isfinite(copy[i].x)||!isfinite(copy[i].y)){free(copy);tvg_paint_del(paint);return 0;}}
        Tvg_Paint *p=tvg_shape_new();
        if(!p||tvg_shape_append_path(p,ops,no,copy,np)!=TVG_RESULT_SUCCESS){free(copy);if(p)tvg_paint_del(p);tvg_paint_del(paint);return 0;}
        free(copy);tvg_paint_del(paint);paint=p;
        Tvg_Matrix m={s->m[0],s->m[2],s->m[4],s->m[1],s->m[3],s->m[5],0,0,1};
        if(tvg_paint_set_transform(paint,&m)!=TVG_RESULT_SUCCESS){tvg_paint_del(paint);return 0;}
    }
    Tvg_Result r=tvg_shape_set_fill_color(paint,(color>>16)&255,(color>>8)&255,color&255,stroke?0:alpha);
    if(r==TVG_RESULT_SUCCESS)r=tvg_shape_set_fill_rule(paint,rule?TVG_FILL_RULE_EVEN_ODD:TVG_FILL_RULE_WINDING);
    if(stroke&&r==TVG_RESULT_SUCCESS){
        r=tvg_shape_set_stroke_color(paint,(color>>16)&255,(color>>8)&255,color&255,alpha);
        if(r==TVG_RESULT_SUCCESS)r=tvg_shape_set_stroke_width(paint,s->line_width);
        if(r==TVG_RESULT_SUCCESS)r=tvg_shape_set_stroke_cap(paint,s->cap==0?TVG_STROKE_CAP_BUTT:s->cap==1?TVG_STROKE_CAP_ROUND:TVG_STROKE_CAP_SQUARE);
        if(r==TVG_RESULT_SUCCESS)r=tvg_shape_set_stroke_join(paint,s->join==0?TVG_STROKE_JOIN_MITER:s->join==1?TVG_STROKE_JOIN_ROUND:TVG_STROKE_JOIN_BEVEL);
        if(r==TVG_RESULT_SUCCESS)r=tvg_shape_set_stroke_miterlimit(paint,s->miter);
    }
    if(s->clip&&r==TVG_RESULT_SUCCESS){Tvg_Paint *clip=c2_clip_copy(s->clip);if(!clip)r=TVG_RESULT_FAILED_ALLOCATION;else r=tvg_paint_set_composite_method(paint,clip,TVG_COMPOSITE_METHOD_CLIP_PATH);}
    uint32_t *mask=NULL;
    if(clear&&r==TVG_RESULT_SUCCESS){mask=calloc((size_t)c->width*c->height,4);if(!mask)r=TVG_RESULT_FAILED_ALLOCATION;else r=tvg_swcanvas_set_target(c->canvas,mask,c->width,c->width,c->height,TVG_COLORSPACE_ARGB8888);}
    if(r!=TVG_RESULT_SUCCESS){
        if(mask)tvg_swcanvas_set_target(c->canvas,c->pixels,c->width,c->width,c->height,TVG_COLORSPACE_ARGB8888);
        free(mask);tvg_paint_del(paint);return 0;
    }
    /* ThorVG consumes paint on every push result: it either destroys it or
     * retains it in the canvas. Never delete the submitted pointer ourselves. */
    r=tvg_canvas_push(c->canvas,paint);
    int pushed=r==TVG_RESULT_SUCCESS;
    if(pushed)r=tvg_canvas_draw(c->canvas);
    if(pushed&&r==TVG_RESULT_SUCCESS)r=tvg_canvas_sync(c->canvas);
    /* Degenerate and completely clipped paths are successful no-ops, but a
     * rejected submission must still report failure. clear releases ownership. */
    int ok=pushed&&(r==TVG_RESULT_SUCCESS||r==TVG_RESULT_INSUFFICIENT_CONDITION);
    tvg_canvas_clear(c->canvas,true);
    if(mask){
        if(ok)for(size_t i=0,n=(size_t)c->width*c->height;i<n;i++){unsigned a=255-(mask[i]>>24);uint32_t p=c->pixels[i];c->pixels[i]=(((p>>24)*a/255)<<24)|((((p>>16)&255)*a/255)<<16)|((((p>>8)&255)*a/255)<<8)|((p&255)*a/255);}
        if(tvg_swcanvas_set_target(c->canvas,c->pixels,c->width,c->width,c->height,TVG_COLORSPACE_ARGB8888)!=TVG_RESULT_SUCCESS)ok=0;
        free(mask);
    }
    return ok;
}
/* LVGL's software image compositor uses straight alpha. ThorVG rasterizes in
 * premultiplied alpha. Convert only nontrivial-alpha pixels at batch boundaries. */
static void c2_alpha(canvas2d *c,int premultiply) {
    for(size_t i=0,n=(size_t)c->width*c->height;i<n;i++){
        uint32_t p=c->pixels[i];unsigned a=p>>24;if(!a){c->pixels[i]=0;continue;}if(a==255)continue;
        unsigned r=(p>>16)&255,g=(p>>8)&255,b=p&255;
        if(premultiply){r=(r*a+127)/255;g=(g*a+127)/255;b=(b*a+127)/255;}
        else {r=(r*255+a/2)/a;g=(g*255+a/2)/a;b=(b*255+a/2)/a;if(r>255)r=255;if(g>255)g=255;if(b>255)b=255;}
        c->pixels[i]=(a<<24)|(r<<16)|(g<<8)|b;
    }
}
/* A hidden canvas (draw=0) applies state and path commands, so a later frame
 * continues from the same state, but draws nothing: its pixels keep what they
 * showed when it was hidden. */
static int c2_apply(canvas2d *c,uint64_t first,const uvm_canvas_command *list,size_t count,int draw) {
    if(!first||count>1024||first>UINT64_MAX-count)return 0;
    if(first>c->sequence+1)return 0;
    size_t skip=c->sequence>=first?(size_t)(c->sequence-first+1):0;
    if(skip>=count)return 1;
    list+=skip;count-=skip;first+=skip;
    if(!c2_validate(c,list,count))return 0;
    /* A leading full clear discards every old pixel. Do not walk and convert
     * a bitmap that the next command immediately overwrites. */
    if(draw&&list[0].opcode!=27&&!c2_full_clear(c,list))c2_alpha(c,1);
    int ok=1;
    for(size_t i=0;i<count&&ok;i++){
        const uvm_canvas_command *v=&list[i];const float *a=v->args;unsigned op=v->opcode;
        if(!c2_matrix(&c->state,v)){ok=0;break;}
        switch(op){
            case 0:ok=tvg_shape_reset(c->path)==TVG_RESULT_SUCCESS;c->has_point=c->path_count=0;break;
            case 1:if(c->has_point){ok=tvg_shape_close(c->path)==TVG_RESULT_SUCCESS;c->x=c->start_x;c->y=c->start_y;}break;
            case 2:case 3:ok=c2_move(c,a[0],a[1],op==3);break;
            case 4:case 5:ok=c2_curve(c,a,op==4);break;
            case 6:case 7:ok=c2_arc(c,v);break;
            case 8:ok=c2_rect_path(c->path,c->state.m,a);c2_point(c->state.m,a[0],a[1],&c->x,&c->y);c->start_x=c->x;c->start_y=c->y;c->has_point=1;break;
            case 9:case 10:{if(!draw)break;Tvg_Paint *p=tvg_paint_duplicate(c->path);ok=p&&c2_paint(c,p,op==10,v->flags,0);break;}
            case 11:case 12:case 13:{
                if(!draw||(!a[2]&&!a[3])||(op!=12&&(!a[2]||!a[3])))break;
                /* Common full-canvas clear needs no temporary mask or raster work. */
                if(c2_full_clear(c,v)){memset(c->pixels,0,(size_t)c->width*c->height*4);break;}
                Tvg_Paint *p=tvg_shape_new();if(!p){ok=0;break;}
                if(op==12&&(!a[2]||!a[3])){
                    /* A degenerate strokeRect is one open line; lineCap applies. */
                    float x,y,end_x,end_y;c2_point(c->state.m,a[0],a[1],&x,&y);c2_point(c->state.m,a[0]+a[2],a[1]+a[3],&end_x,&end_y);
                    ok=tvg_shape_move_to(p,x,y)==TVG_RESULT_SUCCESS&&tvg_shape_line_to(p,end_x,end_y)==TVG_RESULT_SUCCESS;
                }else ok=c2_rect_path(p,c->state.m,a);
                if(!ok){tvg_paint_del(p);break;}ok=c2_paint(c,p,op==12,0,op==13);break;
            }
            case 14:c->stack[c->depth++]=c->state;if(c->state.clip)c->state.clip->refs++;break;
            case 15:if(c->depth){c2_clip_drop(c->state.clip);c->state=c->stack[--c->depth];}break;
            case 19:c->state.fill=v->color;c->state.fill_alpha=a[0];break;
            case 20:c->state.stroke=v->color;c->state.stroke_alpha=a[0];break;
            case 21:c->state.alpha=a[0];break;
            case 22:c->state.line_width=a[0];break;
            case 23:c->state.cap=v->flags;break;
            case 24:c->state.join=v->flags;break;
            case 25:c->state.miter=a[0];break;
            case 26:{c2_clip *q=calloc(1,sizeof(*q));if(!q){ok=0;break;}q->path=tvg_paint_duplicate(c->path);if(!q->path){free(q);ok=0;break;}tvg_shape_set_fill_rule(q->path,v->flags?TVG_FILL_RULE_EVEN_ODD:TVG_FILL_RULE_WINDING);float bx,by,bw,bh;q->empty=tvg_paint_get_bounds(q->path,&bx,&by,&bw,&bh,false)!=TVG_RESULT_SUCCESS||bw<=0||bh<=0||c2_collinear(q->path);q->refs=1;q->previous=c->state.clip;q->depth=q->previous?q->previous->depth+1:1;c->state.clip=q;break;}
            case 27:c2_release_states(c);tvg_shape_reset(c->path);c->has_point=c->path_count=0;if(draw)memset(c->pixels,0,(size_t)c->width*c->height*4);break;
        }
        if(op>=1&&op<=8)c->path_count+=(op>=6?5:1);
        if(ok)c->sequence=first+i;
    }
    if(draw)c2_alpha(c,0);
    return ok;
}
#endif
