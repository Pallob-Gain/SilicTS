/* SilicTS native controls and owned input queue. Project license not yet selected.
 * Included in uvm_lvgl.c: no application code is called from LVGL callbacks. */
static void queue_event(widget_slot *slot,uint32_t kind,int32_t number,const char *text) {
    uvm_lvgl *ctx=slot->owner;
    if(ctx->updating) return;
    /* Coalesce consecutive value observations; preserve button click ordering. */
    input_event *event=NULL;
    if(kind!=1 && ctx->event_count) {
        input_event *last=&ctx->events[ctx->event_count-1];
        if(last->id==slot->id && last->kind==kind) event=last;
    }
    if(!event && ctx->event_count==UVM_EVENT_COUNT) return;
#if UVM_TEXT_EVENTS
    size_t bytes=text?strlen(text)+1:0;
    if(bytes>4097) return;
    size_t old_bytes=event && event->text?strlen(event->text)+1:0;
    if(ctx->event_bytes-old_bytes+bytes>UVM_EVENT_BYTES) return;
    char *copy=NULL;
    if(bytes) { copy=malloc(bytes); if(!copy) return; memcpy(copy,text,bytes); }
#else
    (void)text;
#endif
    if(!event) event=&ctx->events[ctx->event_count++];
#if UVM_TEXT_EVENTS
    free(event->text); ctx->event_bytes=(uint32_t)(ctx->event_bytes-old_bytes+bytes);
    event->text=copy;
#endif
    event->id=slot->id; event->kind=kind; event->number=number;
}
#if LV_USE_KEYBOARD
static void hide_keyboard(uvm_lvgl *ctx) {
    if(ctx->keyboard_scroll) {
        lv_obj_set_style_pad_bottom(ctx->keyboard_scroll,0,0);
        ctx->keyboard_scroll=NULL;
    }
    if(ctx->keyboard) {
        lv_keyboard_set_textarea(ctx->keyboard,NULL);
        lv_obj_add_flag(ctx->keyboard,LV_OBJ_FLAG_HIDDEN);
    }
}
static void keyboard_event(lv_event_t *event) {
    uvm_lvgl *ctx=lv_event_get_user_data(event);
    lv_event_code_t code=lv_event_get_code(event);
    if(code==LV_EVENT_READY || code==LV_EVENT_CANCEL) {
        lv_obj_t *textarea=lv_keyboard_get_textarea(ctx->keyboard);
        if(textarea) lv_obj_remove_state(textarea,LV_STATE_FOCUSED);
        hide_keyboard(ctx);
    }
}
static void show_keyboard(widget_slot *slot) {
    uvm_lvgl *ctx=slot->owner;
    if(!slot->keyboard) return;
    if(!ctx->keyboard) {
        ctx->keyboard=lv_keyboard_create(lv_display_get_layer_top(ctx->display));
        if(!ctx->keyboard) return;
        lv_obj_add_event_cb(ctx->keyboard,keyboard_event,LV_EVENT_ALL,ctx);
    }
    if(lv_keyboard_get_textarea(ctx->keyboard)!=slot->obj) hide_keyboard(ctx);
    lv_obj_set_style_text_font(ctx->keyboard,lv_obj_get_style_text_font(slot->obj,LV_PART_MAIN),LV_PART_ITEMS);
    lv_keyboard_set_textarea(ctx->keyboard,slot->obj);
    lv_obj_set_size(ctx->keyboard,ctx->width,ctx->height/2);
    lv_obj_align(ctx->keyboard,LV_ALIGN_BOTTOM_MID,0,0);
    lv_obj_remove_flag(ctx->keyboard,LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(ctx->keyboard);
    lv_obj_scroll_to_view_recursive(slot->obj,LV_ANIM_OFF);
    lv_obj_update_layout(slot->obj);
    lv_area_t area; lv_obj_get_coords(slot->obj,&area);
    int32_t overlap=area.y2-(int32_t)(ctx->height/2)+8;
    if(overlap>0) {
        lv_obj_t *parent=lv_obj_get_parent(slot->obj);
        while(parent && !lv_obj_has_flag(parent,LV_OBJ_FLAG_SCROLLABLE)) parent=lv_obj_get_parent(parent);
        if(parent) {
            ctx->keyboard_scroll=parent;
            lv_obj_set_style_pad_bottom(parent,(int32_t)ctx->height/2,0);
            lv_obj_update_layout(parent);
            lv_obj_scroll_by(parent,0,-overlap,LV_ANIM_OFF);
        }
    }
}
#endif
#if LV_USE_CALENDAR
/* Dates already pass runtime validation. Keep the native boundary bounded too,
 * without pulling general scanf/float parsing into calendar-only firmware. */
static int calendar_date(const char *text,int32_t minimum,int32_t maximum,lv_calendar_date_t *date) {
    if(!text || minimum>maximum) return 0;
    unsigned parts[3]={0,0,0},part=0;
    for(unsigned i=0;i<10;i++) {
        unsigned char ch=(unsigned char)text[i];
        if(i==4 || i==7) {
            if(ch!='-') return 0;
            part++;
        } else {
            /* An early NUL fails here before any later byte is read. */
            if(ch<'0' || ch>'9') return 0;
            parts[part]=parts[part]*10+(ch-'0');
        }
    }
    unsigned year=parts[0],month=parts[1],day=parts[2];
    if(text[10]!='\0' || (int32_t)year<minimum || (int32_t)year>maximum || month<1 || month>12) return 0;
    static const uint8_t days[12]={31,28,31,30,31,30,31,31,30,31,30,31};
    unsigned limit=days[month-1]+(month==2 && year%4==0 && (year%100!=0 || year%400==0));
    if(day<1 || day>limit) return 0;
    date->year=(uint16_t)year; date->month=(uint8_t)month; date->day=(uint8_t)day;
    return 1;
}
#endif
static void control_event(lv_event_t *event) {
    widget_slot *slot=lv_event_get_user_data(event);
    uvm_lvgl *ctx=slot->owner;
    if(ctx->updating || !slot->obj) return;
    lv_event_code_t code=lv_event_get_code(event);
#if LV_USE_KEYBOARD
    if(slot->kind==7 && (code==LV_EVENT_FOCUSED || code==LV_EVENT_CLICKED)) show_keyboard(slot);
    if(slot->kind==7 && code==LV_EVENT_DEFOCUSED && ctx->keyboard && lv_keyboard_get_textarea(ctx->keyboard)==slot->obj) {
        hide_keyboard(ctx);
    }
#endif
#if LV_USE_BUTTON
    if(slot->kind==2 && code==LV_EVENT_CLICKED) queue_event(slot,1,0,NULL);
#endif
    if(code!=LV_EVENT_VALUE_CHANGED) return;
    switch(slot->kind) {
#if LV_USE_SLIDER
        case 6: queue_event(slot,2,(lv_slider_get_value(slot->child)+50)/100,NULL); break;
#endif
#if LV_USE_TEXTAREA
        case 7: queue_event(slot,5,0,lv_textarea_get_text(slot->obj)); break;
#endif
#if LV_USE_SWITCH || LV_USE_CHECKBOX
        case 8: case 9: queue_event(slot,3,lv_obj_has_state(slot->obj,LV_STATE_CHECKED),NULL); break;
#endif
#if LV_USE_DROPDOWN
        case 10: queue_event(slot,4,(int32_t)lv_dropdown_get_selected(slot->obj),NULL); break;
#endif
#if LV_USE_CALENDAR
        case 11: {
            lv_calendar_date_t date;
            if(lv_calendar_get_pressed_date(slot->obj,&date)==LV_RESULT_OK) {
                char text[16]; snprintf(text,sizeof(text),"%04u-%02u-%02u",date.year,date.month,date.day);
                queue_event(slot,5,0,text);
            }
            break;
        }
#endif
#if LV_USE_TABVIEW
        case 15: queue_event(slot,4,(int32_t)lv_tabview_get_tab_active(slot->obj),NULL); break;
#endif
        default: break;
    }
}
#if LV_USE_TABVIEW
static void set_tab_input(widget_slot *slot) {
    lv_obj_t *bar=lv_tabview_get_tab_bar(slot->obj);
    lv_obj_t *content=lv_tabview_get_content(slot->obj);
    if(slot->native_active) {
        lv_obj_add_flag(content,LV_OBJ_FLAG_SCROLLABLE);
    } else {
        lv_obj_remove_flag(content,LV_OBJ_FLAG_SCROLLABLE);
    }
    lv_obj_remove_flag(bar,LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_style_opa(bar,slot->enabled?LV_OPA_COVER:LV_OPA_50,0);
    for(uint32_t i=0;i<lv_obj_get_child_count(bar);i++) {
        lv_obj_t *button=lv_obj_get_child(bar,(int32_t)i);
        if(slot->native_active) lv_obj_add_flag(button,LV_OBJ_FLAG_CLICKABLE);
        else lv_obj_remove_flag(button,LV_OBJ_FLAG_CLICKABLE);
    }
}
#endif
#if LV_USE_TEXTAREA || LV_USE_DROPDOWN || LV_USE_CALENDAR
static void block_compound_input(widget_slot *slot,int input) {
    if(input) {
        if(slot->blocker) lv_obj_add_flag(slot->blocker,LV_OBJ_FLAG_HIDDEN);
        return;
    }
    if(!slot->blocker) {
        slot->blocker=lv_obj_create(slot->obj);
        if(!slot->blocker) return;
        lv_obj_remove_style_all(slot->blocker);
        lv_obj_remove_flag(slot->blocker,LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_add_flag(slot->blocker,LV_OBJ_FLAG_IGNORE_LAYOUT|LV_OBJ_FLAG_FLOATING|LV_OBJ_FLAG_CLICKABLE);
        lv_obj_set_pos(slot->blocker,0,0);
        lv_obj_set_size(slot->blocker,LV_PCT(100),LV_PCT(100));
    }
    lv_obj_remove_flag(slot->blocker,LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(slot->blocker);
}
#endif
static void set_input(widget_slot *slot,const uvm_lvgl_widget *v) {
    const uvm_lvgl_control *c=v->control;
    int enabled=!c || c->enabled;
    int input=c && c->native_input && enabled && c->interactive;
    /* LVGL 9.2's LV_STATE_DISABLED resets every display's input device.
     * Keep disable scoped to this display using public input flags instead. */
    if(slot->native_active && !input) lv_indev_reset(slot->owner->pointer,slot->obj);
    slot->native_active=input;
    if(v->kind==2 || (v->kind>=7 && v->kind<=13)) lv_obj_set_style_opa(slot->obj,enabled?LV_OPA_COVER:LV_OPA_50,0);
    /* Containers retain their own scroll behaviour. Labels never intercept input. */
    if(v->kind==2 || (v->kind>=7 && v->kind<=11)) {
        if(input) lv_obj_add_flag(slot->obj,LV_OBJ_FLAG_CLICKABLE);
        else lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_CLICKABLE);
    } else if(v->kind<7) lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_CLICKABLE);
#if LV_USE_SLIDER
    if(v->kind==6 && slot->child) {
        lv_obj_set_style_opa(slot->child,enabled?LV_OPA_COVER:LV_OPA_50,0);
        if(input) lv_obj_add_flag(slot->child,LV_OBJ_FLAG_CLICKABLE);
        else lv_obj_remove_flag(slot->child,LV_OBJ_FLAG_CLICKABLE);
    }
#endif
#if LV_USE_TABVIEW
    if(v->kind==15) {
        slot->enabled=enabled;
        set_tab_input(slot);
    }
#endif
    if(v->kind==14 || v->kind==16) {
        if(enabled) lv_obj_add_flag(slot->obj,LV_OBJ_FLAG_SCROLLABLE);
        else lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_SCROLLABLE);
    }
#if LV_USE_TEXTAREA || LV_USE_DROPDOWN || LV_USE_CALENDAR
    if(v->kind==7 || v->kind==10 || v->kind==11) block_compound_input(slot,input);
#endif
#if LV_USE_DROPDOWN
    if(v->kind==10 && !input && lv_dropdown_is_open(slot->obj)) lv_dropdown_close(slot->obj);
#endif
    if(slot->child && v->kind!=6) lv_obj_remove_flag(slot->child,LV_OBJ_FLAG_CLICKABLE);
#if LV_USE_KEYBOARD
    if((!enabled || v->hidden) && slot->owner->keyboard && lv_keyboard_get_textarea(slot->owner->keyboard)==slot->obj) {
        hide_keyboard(slot->owner);
    }
#endif
}
/* Canvas (kind 17): execute the bounded, pre-validated drawing command list
 * natively during this object's main draw phase. Rows are 8 int32 values:
 * [op, a, b, c, d, e, color, width]; op 0 skip, 1 line, 2 rect, 3 arc. */
static void canvas_draw(lv_event_t *event) {
    widget_slot *slot=lv_event_get_user_data(event);
#if UVM_LVGL_USE_CANVAS2D
    if(slot->canvas) {
        lv_layer_t *layer=lv_event_get_layer(event);lv_area_t area;lv_obj_get_coords(slot->obj,&area);
        lv_draw_image_dsc_t d;lv_draw_image_dsc_init(&d);d.src=&slot->canvas->image;
        d.scale_x=(uint32_t)lv_area_get_width(&area)*256/slot->canvas->width;
        d.scale_y=(uint32_t)lv_area_get_height(&area)*256/slot->canvas->height;
        d.pivot.x=d.pivot.y=0;lv_draw_image(layer,&d,&area);return;
    }
#endif
    if(!slot->commands || !slot->point_count) return;
    lv_layer_t *layer=lv_event_get_layer(event);
    lv_area_t area; lv_obj_get_coords(slot->obj,&area);
    for(uint32_t i=0;i+8<=slot->point_count;i+=8) {
        const int32_t *c=slot->commands+i;
        lv_color_t color=lv_color_hex((uint32_t)c[6]&0xffffff);
        int32_t width=c[7]>0?c[7]:1;
        switch(c[0]) {
            case 1: {
                lv_draw_line_dsc_t line; lv_draw_line_dsc_init(&line);
                line.color=color; line.width=width; line.opa=LV_OPA_COVER;
                line.round_start=1; line.round_end=1;
                line.p1.x=(lv_value_precise_t)(area.x1+c[1]); line.p1.y=(lv_value_precise_t)(area.y1+c[2]);
                line.p2.x=(lv_value_precise_t)(area.x1+c[3]); line.p2.y=(lv_value_precise_t)(area.y1+c[4]);
                lv_draw_line(layer,&line);
                break;
            }
            case 2: {
                if(c[3]<=0 || c[4]<=0) break;
                lv_draw_rect_dsc_t rect; lv_draw_rect_dsc_init(&rect);
                rect.bg_color=color; rect.bg_opa=LV_OPA_COVER; rect.border_width=0;
                rect.radius=c[5]>0?c[5]:0;
                lv_area_t box={area.x1+c[1],area.y1+c[2],area.x1+c[1]+c[3]-1,area.y1+c[2]+c[4]-1};
                lv_draw_rect(layer,&rect,&box);
                break;
            }
            case 3: {
                if(c[3]<=0) break;
                lv_draw_arc_dsc_t arc; lv_draw_arc_dsc_init(&arc);
                arc.color=color; arc.width=width; arc.opa=LV_OPA_COVER;
                arc.center.x=area.x1+c[1]; arc.center.y=area.y1+c[2];
                arc.radius=(uint16_t)c[3];
                arc.start_angle=(lv_value_precise_t)c[4]; arc.end_angle=(lv_value_precise_t)c[5];
                lv_draw_arc(layer,&arc);
                break;
            }
            default: break;
        }
    }
}
#if LV_USE_ARC
/* The Gauge label is "value\nlabel". Join the two validated strings directly
 * (labels are at most 256 bytes) instead of linking printf-style formatting. */
static int gauge_label(lv_obj_t *label,const char *value,const char *name) {
    size_t a=strlen(value),b=strlen(name);
    char local[320],*text=a+b+2<=sizeof(local)?local:malloc(a+b+2);
    if(!text) return 0;
    memcpy(text,value,a); text[a]='\n'; memcpy(text+a+1,name,b+1);
    lv_label_set_text(label,text);
    if(text!=local) free(text);
    return 1;
}
#endif
static int upsert_control(uvm_lvgl *ctx,widget_slot *slot,lv_obj_t *parent,const uvm_lvgl_widget *v) {
    const uvm_lvgl_control *c=v->control;
    if(!c) return 0;
    ctx->updating++;
    if(!slot->obj) {
        slot->kind=v->kind; slot->parent=v->parent; slot->id=v->id; slot->owner=ctx;
        switch(v->kind) {
#if LV_USE_TEXTAREA
            case 7: slot->obj=lv_textarea_create(parent); break;
#endif
#if LV_USE_SWITCH
            case 8: slot->obj=lv_switch_create(parent); break;
#endif
#if LV_USE_CHECKBOX
            case 9: slot->obj=lv_checkbox_create(parent); break;
#endif
#if LV_USE_DROPDOWN
            case 10: slot->obj=lv_dropdown_create(parent); break;
#endif
#if LV_USE_CALENDAR
            case 11: slot->obj=lv_calendar_create(parent); break;
#endif
#if LV_USE_CHART
            case 12: slot->obj=lv_chart_create(parent); break;
#endif
#if LV_USE_ARC
            case 13: slot->obj=lv_arc_create(parent); break;
#endif
            case 14: slot->obj=lv_obj_create(parent); break;
#if LV_USE_TABVIEW
            case 15: slot->obj=lv_tabview_create(parent); break;
            case 16: slot->obj=lv_tabview_add_tab(parent,c->label?c->label:""); break;
#endif
#if LV_USE_IMAGE
            case 18:
                slot->obj=lv_image_create(parent);
                if(slot->obj) { lv_obj_remove_style_all(slot->obj);lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_SCROLLABLE|LV_OBJ_FLAG_CLICKABLE);lv_image_set_antialias(slot->obj,0);lv_image_set_inner_align(slot->obj,LV_IMAGE_ALIGN_STRETCH); }
                break;
#endif
            case 17:
                slot->obj=lv_obj_create(parent);
                if(slot->obj) {
                    lv_obj_remove_style_all(slot->obj);
                    lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_SCROLLABLE|LV_OBJ_FLAG_CLICKABLE);
                    lv_obj_add_event_cb(slot->obj,canvas_draw,LV_EVENT_DRAW_MAIN,slot);
                }
                break;
        }
        if(!slot->obj) { ctx->updating--; return 0; }
#if LV_USE_TABVIEW
        if(v->kind==16) set_tab_input(&ctx->widgets[v->parent]);
#endif
        /* The host owns frame scheduling. Immediate native states avoid
         * depending on an independently ticking LVGL animation task. */
        lv_obj_set_style_anim_duration(slot->obj,0,0);
        lv_obj_add_event_cb(slot->obj,control_event,LV_EVENT_ALL,slot);
#if LV_USE_TEXTAREA
        if(v->kind==7) lv_textarea_set_one_line(slot->obj,true);
#endif
#if LV_USE_CALENDAR
        if(v->kind==11) {
            slot->child=lv_calendar_header_dropdown_create(slot->obj);
            size_t capacity=(size_t)(c->maximum-c->minimum+1)*5+1;
            slot->options=malloc(capacity);
            if(!slot->options) { ctx->updating--; return 0; }
            size_t used=0;
            for(int32_t year=c->maximum;year>=c->minimum;year--) used+=(size_t)snprintf(slot->options+used,capacity-used,"%04d%s",(int)year,year>c->minimum?"\n":"");
            lv_calendar_header_dropdown_set_year_list(slot->obj,slot->options);
        }
#endif
#if LV_USE_ARC
        if(v->kind==13) {
            slot->child=lv_label_create(slot->obj);
            lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_CLICKABLE);
        }
#endif
#if LV_USE_TABVIEW
        if(v->kind==15) {
            lv_tabview_set_tab_bar_size(slot->obj,44);
            lv_obj_set_style_pad_all(lv_tabview_get_content(slot->obj),0,0);
            lv_obj_set_style_border_width(lv_tabview_get_content(slot->obj),0,0);
            lv_obj_set_style_anim_duration(slot->obj,0,0);
        }
#endif
    }
    lv_obj_t *obj=slot->obj;
    if(v->hidden) lv_obj_add_flag(obj,LV_OBJ_FLAG_HIDDEN); else lv_obj_remove_flag(obj,LV_OBJ_FLAG_HIDDEN);
    /* A tab's position and size are owned by lv_tabview's content layout. */
    if(v->kind!=16) { lv_obj_set_pos(obj,v->x,v->y); lv_obj_set_size(obj,v->width,v->height); }
    const lv_font_t *face=font(ctx,v->font_size,v->font_face,v->font_fallback);
    if(!face) { ctx->updating--; return 0; }
    lv_obj_set_style_text_font(obj,face,0);
    colors(obj,v->foreground,0,1);
    if(v->kind>=14) {
        lv_obj_set_style_pad_all(obj,0,0);
#if LV_USE_KEYBOARD
        if(ctx->keyboard_scroll==obj) lv_obj_set_style_pad_bottom(obj,(int32_t)ctx->height/2,0);
#endif
        lv_obj_set_style_border_width(obj,0,0);
        lv_obj_set_style_radius(obj,0,0);
        colors(obj,v->background,0,0);
        if(v->kind==14 || v->kind==16) {
            lv_obj_add_flag(obj,LV_OBJ_FLAG_SCROLLABLE);
            lv_obj_set_scroll_dir(obj,c->direction==1?LV_DIR_HOR:c->direction==2?LV_DIR_ALL:LV_DIR_VER);
            lv_obj_set_scrollbar_mode(obj,LV_SCROLLBAR_MODE_AUTO);
            lv_obj_set_style_anim_duration(obj,0,0);
        }
    }
#if LV_USE_KEYBOARD
    slot->keyboard=c->keyboard;
#endif
    set_input(slot,v);
    switch(v->kind) {
#if LV_USE_TEXTAREA
        case 7: {
            lv_textarea_set_max_length(obj,(uint32_t)c->max_length);
            lv_textarea_set_password_mode(obj,c->password!=0);
            lv_textarea_set_placeholder_text(obj,c->placeholder?c->placeholder:"");
            const char *text=c->string_value?c->string_value:"";
            if(strcmp(lv_textarea_get_text(obj),text)) {
                uint32_t cursor=lv_textarea_get_cursor_pos(obj);
                lv_textarea_set_text(obj,text);
                lv_textarea_set_cursor_pos(obj,(int32_t)cursor);
            }
            break;
        }
#endif
#if LV_USE_SWITCH || LV_USE_CHECKBOX
        case 8: case 9:
            lv_obj_set_style_bg_color(obj,lv_color_hex(v->foreground&0xffffff),LV_PART_INDICATOR|LV_STATE_CHECKED);
            if(c->selected) lv_obj_add_state(obj,LV_STATE_CHECKED); else lv_obj_remove_state(obj,LV_STATE_CHECKED);
#if LV_USE_CHECKBOX
            if(v->kind==9) lv_checkbox_set_text(obj,c->label?c->label:"");
#endif
            break;
#endif
#if LV_USE_DROPDOWN
        case 10:
            if(strcmp(lv_dropdown_get_options(obj),c->options?c->options:"")) lv_dropdown_set_options(obj,c->options?c->options:"");
            if(lv_dropdown_get_selected(obj)!=(uint32_t)c->selected) lv_dropdown_set_selected(obj,(uint32_t)c->selected);
            break;
#endif
#if LV_USE_CALENDAR
        case 11: {
            lv_calendar_date_t date;
            if(calendar_date(c->string_value,c->minimum,c->maximum,&date) &&
                (slot->date.year!=date.year || slot->date.month!=date.month || slot->date.day!=date.day)) {
                slot->date=date;
                lv_calendar_set_today_date(obj,date.year,date.month,date.day);
                lv_calendar_set_showed_date(obj,date.year,date.month);
                lv_calendar_set_highlighted_dates(obj,&slot->date,1);
            }
            break;
        }
#endif
#if LV_USE_CHART
        case 12:
            lv_chart_set_type(obj,c->variant?LV_CHART_TYPE_BAR:LV_CHART_TYPE_LINE);
            lv_chart_set_range(obj,LV_CHART_AXIS_PRIMARY_Y,c->minimum,c->maximum);
            if(slot->point_count!=c->point_count) { lv_chart_set_point_count(obj,c->point_count); slot->point_count=c->point_count; }
            while(slot->series_count>c->series_count) lv_chart_remove_series(obj,slot->series[--slot->series_count]);
            while(slot->series_count<c->series_count) {
                uint32_t i=slot->series_count++;
                slot->series[i]=lv_chart_add_series(obj,lv_color_hex(c->series_colors[i]),LV_CHART_AXIS_PRIMARY_Y);
            }
            for(uint32_t i=0;i<c->series_count;i++) {
                lv_chart_set_series_color(obj,slot->series[i],lv_color_hex(c->series_colors[i]));
                int32_t *points=lv_chart_get_y_array(obj,slot->series[i]);
                if(memcmp(points,c->points+i*c->point_count,c->point_count*sizeof(int32_t))) {
                    memcpy(points,c->points+i*c->point_count,c->point_count*sizeof(int32_t));
                    lv_chart_refresh(obj);
                }
            }
            break;
#endif
#if LV_USE_ARC
        case 13:
            lv_obj_set_style_arc_color(obj,lv_color_hex(v->foreground&0xffffff),LV_PART_INDICATOR);
            colors(obj,v->foreground,LV_PART_KNOB,0);
            lv_arc_set_range(obj,c->minimum,c->maximum);
            lv_arc_set_value(obj,c->selected);
            if(!gauge_label(slot->child,c->string_value?c->string_value:"",c->label?c->label:"")) { ctx->updating--; return 0; }
            lv_obj_set_style_text_align(slot->child,LV_TEXT_ALIGN_CENTER,0);
            lv_obj_align(slot->child,LV_ALIGN_CENTER,0,0);
            break;
#endif
#if LV_USE_TABVIEW
        case 15:
            /* Reapplied after children exist, including the first frame. */
            slot->point_count=(uint32_t)c->selected;
            slot->tab_selection_pending=1;
            if(lv_tabview_get_tab_count(obj) && lv_tabview_get_tab_active(obj)!=(uint32_t)c->selected)
                lv_tabview_set_active(obj,(uint32_t)c->selected,LV_ANIM_OFF);
            break;
#endif
        case 17: {
            if(c->variant==2) {
#if UVM_LVGL_USE_CANVAS2D
                if(!slot->canvas)slot->canvas=c2_create(c->minimum>0?(uint32_t)c->minimum:(uint32_t)v->width,c->maximum>0?(uint32_t)c->maximum:(uint32_t)v->height);
                if(!slot->canvas){ctx->updating--;return 0;}
                break;
#else
                ctx->updating--;return 0;
#endif
            }
            size_t count=(size_t)c->series_count*c->point_count;
            if(count>512){ctx->updating--;return 0;}
            if(slot->point_count!=(uint32_t)count ||
               (count && memcmp(slot->commands,c->points,count*sizeof(int32_t)))) {
                int32_t *copy=count?malloc(count*sizeof(int32_t)):NULL;
                if(count && !copy){ctx->updating--;return 0;}
                if(count) memcpy(copy,c->points,count*sizeof(int32_t));
                free(slot->commands);
                slot->commands=copy;
                slot->point_count=(uint32_t)count;
                lv_obj_invalidate(obj);
            }
            break;
        }
        default: break;
    }
    ctx->updating--;
    return 1;
}
void uvm_lvgl_pointer(uvm_lvgl *ctx,int32_t x,int32_t y,int32_t pressed) {
    if(!ctx) return;
    lv_display_set_default(ctx->display);
    ctx->point.x=x; ctx->point.y=y; ctx->pressed=pressed!=0;
    lv_obj_update_layout(lv_display_get_screen_active(ctx->display));
    lv_indev_read(ctx->pointer);
}
void uvm_lvgl_cancel_pointer(uvm_lvgl *ctx) {
    if(!ctx || !ctx->pointer) return;
    /* LVGL 9.2 leaves scroll-throw animations attached to an input device
     * after reset/delete. Remove them while their device is still alive. */
    lv_anim_delete(ctx->pointer,NULL);
    ctx->pressed=0; lv_indev_reset(ctx->pointer,NULL);
    clear_events(ctx);
}
/* Returns 0 when empty, 1 when the head event was taken, or 2 when its text
 * needs a larger buffer: *length then holds the text bytes and the event stays
 * queued, so callers allocate only for text events. */
int uvm_lvgl_poll_event(uvm_lvgl *ctx,uint32_t *id,uint32_t *kind,int32_t *number,char *text,size_t capacity,size_t *length) {
    if(!ctx || !ctx->event_count) return 0;
    input_event event=ctx->events[0];
#if UVM_TEXT_EVENTS
    size_t size=event.text?strlen(event.text):0;
    *length=size;
    if(event.text && size>=capacity) return 2;
    if(event.text) {
        memcpy(text,event.text,size);
        text[size]=0;
        ctx->event_bytes-=(uint32_t)(size+1);
        free(event.text);
    }
#else
    (void)text; (void)capacity;
    *length=0;
#endif
    *id=event.id; *kind=event.kind; *number=event.number;
    memmove(ctx->events,ctx->events+1,(--ctx->event_count)*sizeof(input_event));
#if UVM_TEXT_EVENTS
    memset(ctx->events+ctx->event_count,0,sizeof(input_event));
#endif
    return 1;
}
static int object_rect(lv_obj_t *obj,int32_t *x,int32_t *y,int32_t *width,int32_t *height) {
    if(!obj) return 0;
    lv_obj_update_layout(obj);
    if(!lv_obj_is_visible(obj)) return 0;
    lv_area_t area; lv_obj_get_coords(obj,&area);
    *x=area.x1; *y=area.y1; *width=lv_area_get_width(&area); *height=lv_area_get_height(&area); return 1;
}
int uvm_lvgl_rect(uvm_lvgl *ctx,uint32_t id,int32_t *x,int32_t *y,int32_t *width,int32_t *height) {
    if(ctx) lv_display_set_default(ctx->display);
    return ctx && id<ctx->count?object_rect(ctx->widgets[id].obj,x,y,width,height):0;
}
int uvm_lvgl_keyboard_rect(uvm_lvgl *ctx,int32_t *x,int32_t *y,int32_t *width,int32_t *height) {
#if LV_USE_KEYBOARD
    if(ctx) lv_display_set_default(ctx->display);
    return ctx?object_rect(ctx->keyboard,x,y,width,height):0;
#else
    (void)ctx; (void)x; (void)y; (void)width; (void)height;
    return 0;
#endif
}
