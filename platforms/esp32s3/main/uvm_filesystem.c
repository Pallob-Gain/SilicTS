/* SilicTS bounded FATFS service. Project license not selected.
 * One native worker owns files and mounts; callers exchange copied bytes only. */
#include "uvm_owner.h"
#include "uvm_native_data.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <stdint.h>
#include <ctype.h>
#include <math.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <sys/stat.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_vfs_fat.h"
#include "esp_timer.h"
#include "cJSON.h"
#include "uvm_native_transport.h"
#ifdef UVM_FS_SDSPI
#include "driver/spi_master.h"
#include "driver/sdspi_host.h"
#endif
#ifdef UVM_FS_SDMMC
#include "driver/sdmmc_host.h"
#endif

#define FS_FILES 8
#define FS_JOBS 16
#define FS_CHUNK 4096
#define FS_FILE_LIMIT (16*1024*1024)
#define FS_RESULT_LIMIT 16384
typedef struct { const char *name,*partition; unsigned kind,port,width,frequency; int pins[10]; } fs_config_t;
#include "uvm_fs_config.h"
typedef struct { bool mounted,spi_owned,poisoned; wl_handle_t wl; sdmmc_card_t *card; } fs_drive_t;
typedef struct { int fd,drive; uint64_t id; bool used,readable,writable,append; char path[258]; } fs_file_t;
typedef struct {
    /* input aliases the owned arguments allocation until worker cleanup. */
    uint64_t token; char *operation; uvm_native_arguments *arguments; uint8_t *input; size_t input_length;
    bool busy,done,delivered,cancelled,acknowledged; int kind; double number;
    uint8_t *output;size_t output_length;uint64_t created_file;int created_mount;
} fs_job_t;
static fs_drive_t drives[UVM_FS_DRIVE_COUNT];
static fs_file_t files[FS_FILES];
static fs_job_t *jobs[FS_JOBS];
static portMUX_TYPE fs_mux=portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t worker;
static bool stopping,cleanup_failed;
static uint64_t generation=1,next_file=1;
static const char *error_code(int value) {
    switch(value){case ENOENT:return "ENOENT";case EEXIST:return "EEXIST";case ENOTDIR:return "ENOTDIR";case EISDIR:return "EISDIR";
    case ENOSPC:return "ENOSPC";case EACCES:return "EACCES";case EBUSY:return "EBUSY";case EBADF:return "EBADF";case ENOTEMPTY:return "ENOTEMPTY";
    case EINVAL:return "EINVAL";case ENOMEM:return "ENOMEM";case EMFILE:return "EMFILE";case EFBIG:return "EFBIG";default:return "EIO";}
}
static void result(fs_job_t *j,int kind,const void *bytes,size_t length) {
    if(length>FS_RESULT_LIMIT){kind=5;bytes="EFBIG: filesystem result exceeds 16 KiB";length=strlen(bytes);}
    free(j->output);j->output=NULL;j->output_length=0;j->kind=kind;
    if(length){j->output=malloc(length);if(!j->output){j->kind=5;return;}memcpy(j->output,bytes,length);j->output_length=length;}
}
static void fail(fs_job_t *j,const char *code,const char *message) {char text[192];snprintf(text,sizeof(text),"%s: %s",code,message);result(j,5,text,strlen(text));}
static void fail_errno(fs_job_t *j,const char *operation){fail(j,error_code(errno),operation);}
static const uvm_native_argument *argument(fs_job_t *j,int index){return uvm_native_arg(j->arguments,index);}
static const char *text(fs_job_t *j,int index){return uvm_native_text(argument(j,index));}
static double number(fs_job_t *j,int index){return uvm_native_number(argument(j,index));}
static bool integer(double value,double minimum,double maximum){return isfinite(value)&&floor(value)==value&&value>=minimum&&value<=maximum;}
static void json_result(fs_job_t *j,int kind,cJSON *value){if(!value){fail(j,"ENOMEM","filesystem JSON allocation failed");return;}char *s=cJSON_PrintUnformatted(value);cJSON_Delete(value);if(!s){fail(j,"ENOMEM","filesystem JSON allocation failed");return;}result(j,kind,s,strlen(s));free(s);}
static int drive_index(const char *name){if(!name)return -1;for(int n=0;n<UVM_FS_DRIVE_COUNT;n++)if(!strcmp(name,uvm_fs_config[n].name))return n;return -1;}
static bool reserved_name(const char *s,size_t count){
    char name[129];size_t n=0;while(n<count&&s[n]!='.'){name[n]=(char)toupper((unsigned char)s[n]);n++;}name[n]=0;
    if(!strcmp(name,"CON")||!strcmp(name,"PRN")||!strcmp(name,"AUX")||!strcmp(name,"NUL"))return true;
    return (!strncmp(name,"COM",3)||!strncmp(name,"LPT",3))&&((n==4&&name[3]>='1'&&name[3]<='9')||(n==5&&(unsigned char)name[3]==0xc2&&((unsigned char)name[4]==0xb9||(unsigned char)name[4]==0xb2||(unsigned char)name[4]==0xb3)));
}
/* Only the logical /drive namespace is accepted. FAT reserved syntax cannot
 * create aliases that bypass these same rules on the desktop provider. */
static bool path(fs_job_t *j,const char *source,char output[258],int *drive) {
    if(!source||source[0]!='/'||strlen(source)>256||!source[1]){fail(j,"EINVAL","expected an absolute filesystem path");return false;}
    size_t length=strlen(source),start=1;int first=-1;unsigned depth=0;
    for(size_t i=1;i<=length;i++) {
        unsigned char c=(unsigned char)source[i];
        if(c=='/'||c==0){size_t count=i-start;
            if(!count||count>128||source[i-1]=='.'||source[i-1]==' '||reserved_name(source+start,count)||++depth>17){fail(j,"EINVAL","invalid filesystem path component or depth");return false;}
            if(first<0){char name[129];memcpy(name,source+start,count);name[count]=0;first=drive_index(name);if(first<0){fail(j,"ENODEV","unknown filesystem drive");return false;}}
            start=i+1;
        } else if(c<32||c==127||(c==0xc2&&(unsigned char)source[i+1]>=0x80&&(unsigned char)source[i+1]<=0x9f)||strchr("\\:*?\"<>|",c)){fail(j,"EINVAL","unsupported filesystem path character");return false;}
    }
    if(!drives[first].mounted){fail(j,"ENODEV","filesystem drive is not mounted");return false;}
    if(drives[first].poisoned){fail(j,"EIO","filesystem shutdown failed; reboot before reusing storage");return false;}
    strcpy(output,source);*drive=first;return true;
}
static bool root_path(const char *p){return strchr(p+1,'/')==NULL;}
static bool affected_file(const char *path){
    for(int n=0;n<FS_FILES;n++)if(files[n].used){size_t i=0;while(path[i]&&files[n].path[i]&&toupper((unsigned char)path[i])==toupper((unsigned char)files[n].path[i]))i++;
        if(!path[i]&&(!files[n].path[i]||files[n].path[i]=='/'))return true;}
    return false;
}
static void base_path(int n,char out[40]){snprintf(out,40,"/%s",uvm_fs_config[n].name);}
static esp_err_t unmount_drive(int n) {
    if(drives[n].poisoned)return ESP_FAIL;
    if(!drives[n].mounted)return ESP_OK;
    char base[40];base_path(n,base);esp_err_t status=ESP_FAIL;
    if(uvm_fs_config[n].kind==1) {
#ifdef UVM_FS_FLASH
        status=esp_vfs_fat_spiflash_unmount_rw_wl(base,drives[n].wl);
#endif
    } else {
#if defined(UVM_FS_SDMMC) || defined(UVM_FS_SDSPI)
        status=esp_vfs_fat_sdcard_unmount(base,drives[n].card);
#endif
    }
    if(status==ESP_OK){drives[n].mounted=false;drives[n].card=NULL;
#ifdef UVM_FS_SDSPI
        if(drives[n].spi_owned){status=spi_bus_free((spi_host_device_t)(uvm_fs_config[n].port-1));if(status==ESP_OK)drives[n].spi_owned=false;}
#endif
    }
    if(status!=ESP_OK)drives[n].poisoned=true;
    return status;
}
static void mount_drive(fs_job_t *j,int n) {
    if(drives[n].poisoned){fail(j,"EIO","filesystem shutdown failed; reboot before reusing storage");return;}
    if(drives[n].mounted){fail(j,"EBUSY","filesystem drive is already mounted");return;}
    char base[40];base_path(n,base);const fs_config_t *c=&uvm_fs_config[n];
    esp_vfs_fat_mount_config_t cfg=VFS_FAT_MOUNT_DEFAULT_CONFIG();cfg.format_if_mount_failed=false;cfg.max_files=FS_FILES;
    esp_err_t status=ESP_ERR_NOT_SUPPORTED;
    if(c->kind==1) {
#ifdef UVM_FS_FLASH
        status=esp_vfs_fat_spiflash_mount_rw_wl(base,c->partition,&cfg,&drives[n].wl);
#endif
    } else if(c->kind==2||c->kind==4) {
#ifdef UVM_FS_SDMMC
        sdmmc_host_t host=SDMMC_HOST_DEFAULT();host.slot=c->port;host.max_freq_khz=c->frequency/1000;
        host.flags=(host.flags&~(SDMMC_HOST_FLAG_8BIT|SDMMC_HOST_FLAG_4BIT|SDMMC_HOST_FLAG_1BIT|SDMMC_HOST_FLAG_DDR))|(c->width==8?SDMMC_HOST_FLAG_8BIT:c->width==4?SDMMC_HOST_FLAG_4BIT:SDMMC_HOST_FLAG_1BIT);
        sdmmc_slot_config_t slot=SDMMC_SLOT_CONFIG_DEFAULT();slot.width=c->width;slot.clk=c->pins[0];slot.cmd=c->pins[1];slot.d0=c->pins[2];
        slot.d1=c->pins[3];slot.d2=c->pins[4];slot.d3=c->pins[5];slot.d4=c->pins[6];slot.d5=c->pins[7];slot.d6=c->pins[8];slot.d7=c->pins[9];
        status=esp_vfs_fat_sdmmc_mount(base,&host,&slot,&cfg,&drives[n].card);
        if(status==ESP_OK&&((c->kind==4)!=!!drives[n].card->is_mmc)){esp_vfs_fat_sdcard_unmount(base,drives[n].card);drives[n].card=NULL;status=ESP_ERR_NOT_SUPPORTED;}
#endif
    } else if(c->kind==3) {
#ifdef UVM_FS_SDSPI
        spi_host_device_t port=(spi_host_device_t)(c->port-1);
        spi_bus_config_t bus={.sclk_io_num=c->pins[0],.mosi_io_num=c->pins[1],.miso_io_num=c->pins[2],.quadwp_io_num=-1,.quadhd_io_num=-1,.max_transfer_sz=4096};
        status=spi_bus_initialize(port,&bus,SPI_DMA_CH_AUTO);
        if(status==ESP_OK){drives[n].spi_owned=true;sdmmc_host_t host=SDSPI_HOST_DEFAULT();host.slot=port;host.max_freq_khz=c->frequency/1000;
            sdspi_device_config_t slot=SDSPI_DEVICE_CONFIG_DEFAULT();slot.host_id=port;slot.gpio_cs=c->pins[3];
            status=esp_vfs_fat_sdspi_mount(base,&host,&slot,&cfg,&drives[n].card);
            if(status!=ESP_OK){spi_bus_free(port);drives[n].spi_owned=false;}}
#endif
    }
    if(status!=ESP_OK){char message[128];snprintf(message,sizeof(message),"mount failed (%s); storage was not formatted",esp_err_to_name(status));fail(j,"EIO",message);return;}
    drives[n].mounted=true;j->created_mount=n;
}
static fs_file_t *file_handle(fs_job_t *j) {
    const uvm_native_handle *value=uvm_native_handle_arg(argument(j,0));
    if(!value || value->kind!=17 || !value->id || value->id>9007199254740991ULL || value->generation!=generation){fail(j,"EBADF","stale or invalid filesystem handle");return NULL;}
    for(int n=0;n<FS_FILES;n++)if(files[n].used&&files[n].id==value->id)return &files[n];
    fail(j,"EBADF","filesystem handle is closed");return NULL;
}
static bool file_flags(const char *s,int *flags,bool *readable,bool *writable,bool *append) {
    if(!s)return false;
    *append=false;
    if(!strcmp(s,"r")){*flags=O_RDONLY;*readable=true;*writable=false;}
    else if(!strcmp(s,"r+")){*flags=O_RDWR;*readable=true;*writable=true;}
    else if(!strcmp(s,"w")||!strcmp(s,"wx")){*flags=O_WRONLY|O_CREAT|O_TRUNC|(!strcmp(s,"wx")?O_EXCL:0);*readable=false;*writable=true;}
    else if(!strcmp(s,"w+")||!strcmp(s,"wx+")){*flags=O_RDWR|O_CREAT|O_TRUNC|(!strcmp(s,"wx+")?O_EXCL:0);*readable=true;*writable=true;}
    else if(!strcmp(s,"a")||!strcmp(s,"ax")){*flags=O_WRONLY|O_CREAT|O_APPEND|(!strcmp(s,"ax")?O_EXCL:0);*readable=false;*writable=true;*append=true;}
    else if(!strcmp(s,"a+")||!strcmp(s,"ax+")){*flags=O_RDWR|O_CREAT|O_APPEND|(!strcmp(s,"ax+")?O_EXCL:0);*readable=true;*writable=true;*append=true;}
    else return false;
    return true;
}
static void open_file(fs_job_t *j) {
    char name[258];int drive;if(!path(j,text(j,0),name,&drive))return;
    if(root_path(name)){fail(j,"EISDIR","cannot open drive root as a file");return;}
    fs_file_t *file=NULL;for(int n=0;n<FS_FILES;n++)if(!files[n].used){file=&files[n];break;}
    if(!file){fail(j,"EMFILE","filesystem permits at most eight open files");return;}
    int flags;bool readable,writable,append;if(!file_flags(text(j,1),&flags,&readable,&writable,&append)){fail(j,"EINVAL","unsupported file open flags");return;}
    struct stat metadata;if(stat(name,&metadata)==0&&(S_ISDIR(metadata.st_mode)||metadata.st_size>FS_FILE_LIMIT)){fail(j,S_ISDIR(metadata.st_mode)?"EISDIR":"EFBIG","cannot open this filesystem entry");return;}
    int fd=open(name,flags,0666);if(fd<0){fail_errno(j,"open failed");return;}
    if(next_file>=9007199254740991ULL){close(fd);fail(j,"EMFILE","filesystem identity exhausted");return;}
    *file=(fs_file_t){.fd=fd,.drive=drive,.id=next_file++,.used=true,.readable=readable,.writable=writable,.append=append};j->created_file=file->id;
    strcpy(file->path,name);
    uint8_t descriptor[UVM_NATIVE_HANDLE_BYTES];uvm_native_encode_handle(descriptor,17,file->id,generation);result(j,4,descriptor,sizeof(descriptor));
}
static void file_io(fs_job_t *j,bool writing) {
    fs_file_t *f=file_handle(j);if(!f)return;
    double pos=number(j,2),amount=writing?(double)j->input_length:number(j,1);
    if(!integer(pos,-1,FS_FILE_LIMIT)||!integer(amount,writing?0:1,FS_CHUNK)){fail(j,"EINVAL","invalid bounded file range");return;}
    if(writing?!f->writable:!f->readable){fail(j,"EBADF","file was opened with incompatible access");return;}
    if(writing&&f->append&&pos>=0){fail(j,"EINVAL","append writes cannot specify a position");return;}
    off_t previous=lseek(f->fd,0,SEEK_CUR);if(previous<0){fail_errno(j,"file position failed");return;}
    off_t effective=pos<0?previous:(off_t)pos;
    if(writing&&f->append){struct stat metadata;if(fstat(f->fd,&metadata)!=0){fail_errno(j,"file size failed");return;}effective=metadata.st_size;}
    if(effective>FS_FILE_LIMIT||(writing&&amount>FS_FILE_LIMIT-effective)){fail(j,"EFBIG","file exceeds 16 MiB");return;}
    if(pos>=0&&(!writing||!f->append)&&lseek(f->fd,effective,SEEK_SET)<0){fail_errno(j,"file seek failed");return;}
    if(writing){ssize_t count=write(f->fd,j->input,j->input_length);int saved=errno;
        if(pos>=0&&!f->append&&lseek(f->fd,previous,SEEK_SET)<0){fail_errno(j,"file cursor restore failed");return;}
        errno=saved;if(count<0){fail_errno(j,"file write failed");return;}j->kind=1;j->number=count;
    }else{size_t limit=(size_t)amount;if(limit>FS_FILE_LIMIT-effective)limit=FS_FILE_LIMIT-effective;
        uint8_t *bytes=malloc(limit?limit:1);if(!bytes){if(pos>=0&&lseek(f->fd,previous,SEEK_SET)<0){fail_errno(j,"file cursor restore failed");return;}fail(j,"ENOMEM","read allocation failed");return;}
        ssize_t count=read(f->fd,bytes,limit);int saved=errno;
        if(pos>=0&&lseek(f->fd,previous,SEEK_SET)<0){free(bytes);fail_errno(j,"file cursor restore failed");return;}
        errno=saved;if(count<0)fail_errno(j,"file read failed");else result(j,3,bytes,count);free(bytes);
    }
}
static void inspect(fs_job_t *j,bool listing,bool typed) {
    char name[258];int drive;if(!path(j,text(j,0),name,&drive))return;
    if(!listing){struct stat s;if(stat(name,&s)!=0){fail_errno(j,"stat failed");return;}
        if(typed){uvm_data_writer w=uvm_data_begin();uvm_data_object(&w,4);
            uvm_data_field_number(&w,"size",S_ISDIR(s.st_mode)?0:(double)s.st_size);uvm_data_field_number(&w,"mtimeMs",(double)s.st_mtime*1000);
            uvm_data_field_bool(&w,"isFile",S_ISREG(s.st_mode));uvm_data_field_bool(&w,"isDirectory",S_ISDIR(s.st_mode));
            if(w.failed)fail(j,"ENOMEM","metadata allocation failed");else result(j,6,w.bytes,w.length);free(w.bytes);return;}
        cJSON *v=cJSON_CreateObject();if(v&&(!cJSON_AddNumberToObject(v,"size",S_ISDIR(s.st_mode)?0:s.st_size)||!cJSON_AddNumberToObject(v,"mtimeMs",(double)s.st_mtime*1000)||!cJSON_AddBoolToObject(v,"isFile",S_ISREG(s.st_mode))||!cJSON_AddBoolToObject(v,"isDirectory",S_ISDIR(s.st_mode)))){cJSON_Delete(v);v=NULL;}json_result(j,2,v);return;}
    DIR *dir=opendir(name);if(!dir){fail_errno(j,"readdir failed");return;}
    cJSON *v=typed?NULL:cJSON_CreateArray();uvm_data_writer w={0};
    if(typed){w=uvm_data_begin();uvm_data_array(&w,0);}else if(!v){closedir(dir);fail(j,"ENOMEM","directory result allocation failed");return;}
    unsigned count=0;size_t bytes=2;struct dirent *entry;
    while(true){errno=0;entry=readdir(dir);if(!entry){if(errno){fail_errno(j,"readdir failed");goto listing_done;}break;}if(!strcmp(entry->d_name,".")||!strcmp(entry->d_name,".."))continue;
        bytes+=strlen(entry->d_name)*6+3;if(++count>64||bytes>FS_RESULT_LIMIT){fail(j,"EFBIG","directory listing exceeds its bound");goto listing_done;}
        if(typed){uvm_data_string(&w,entry->d_name);if(w.failed){fail(j,"ENOMEM","directory result allocation failed");goto listing_done;}}
        else if(!cJSON_AddItemToArray(v,cJSON_CreateString(entry->d_name))){fail(j,"ENOMEM","directory result allocation failed");goto listing_done;}}
    if(typed){uint16_t entries=(uint16_t)count;if(!w.failed)memcpy(w.bytes+5,&entries,2);if(w.failed)fail(j,"ENOMEM","metadata allocation failed");else result(j,6,w.bytes,w.length);}
    else {json_result(j,2,v);v=NULL;}
listing_done:
    closedir(dir);cJSON_Delete(v);free(w.bytes);
}
static void execute(fs_job_t *j) {
    const char *op=j->operation+11; /* silicts.fs. */
    if(!strcmp(op,"mount")||!strcmp(op,"unmount")||!strcmp(op,"format")){
        int n=drive_index(text(j,0));if(n<0){fail(j,"ENODEV","unknown filesystem drive");return;}
        if(!strcmp(op,"mount")){mount_drive(j,n);return;}
        for(int f=0;f<FS_FILES;f++)if(files[f].used&&files[f].drive==n){fail(j,"EBUSY","close files before unmounting or formatting");return;}
        if(!strcmp(op,"unmount")){if(!drives[n].mounted)fail(j,"ENODEV","filesystem drive is not mounted");else if(unmount_drive(n)!=ESP_OK)fail(j,"EIO","unmount failed");return;}
        if(uvm_fs_config[n].kind!=1){fail(j,"ENOTSUP","only internal flash formatting is supported");return;}
        if(drives[n].mounted){fail(j,"EBUSY","unmount before formatting");return;}
#ifdef UVM_FS_FLASH
        char base[40];base_path(n,base);if(esp_vfs_fat_spiflash_format_rw_wl(base,uvm_fs_config[n].partition)!=ESP_OK)fail(j,"EIO","flash format failed");
#else
        fail(j,"ENOTSUP","flash formatting is not linked");
#endif
    }else if(!strcmp(op,"open"))open_file(j);
    else if(!strcmp(op,"read"))file_io(j,false);
    else if(!strcmp(op,"write"))file_io(j,true);
    else if(!strcmp(op,"close")||!strcmp(op,"sync")){
        fs_file_t *f=file_handle(j);if(!f)return;
        if(!strcmp(op,"sync")){if(fsync(f->fd)!=0)fail_errno(j,"sync failed");}
        else {int fd=f->fd;f->used=false;if(close(fd)!=0)fail_errno(j,"close failed");}
    }else if(!strcmp(op,"stat"))inspect(j,false,false);
    else if(!strcmp(op,"readdir"))inspect(j,true,false);
    else if(!strcmp(op,"stat.typed"))inspect(j,false,true);
    else if(!strcmp(op,"readdir.typed"))inspect(j,true,true);
    else {
        char name[258],destination[258];int drive,other;if(!path(j,text(j,0),name,&drive))return;
        if(root_path(name)){fail(j,"EBUSY","cannot modify a drive root");return;}
        int status;
        if(!strcmp(op,"mkdir"))status=mkdir(name,0777);
        else if(!strcmp(op,"unlink")||!strcmp(op,"rmdir")){
            if(affected_file(name)){fail(j,"EBUSY","close affected files before removal");return;}
            struct stat entry;if(stat(name,&entry)!=0){fail_errno(j,"filesystem entry unavailable");return;}
            bool directory=S_ISDIR(entry.st_mode);
            if(!strcmp(op,"unlink")&&directory){fail(j,"EISDIR","unlink requires a file");return;}
            if(!strcmp(op,"rmdir")&&!directory){fail(j,"ENOTDIR","rmdir requires a directory");return;}
            status=directory?rmdir(name):unlink(name);
        }
        else if(!strcmp(op,"rename")){
            if(!path(j,text(j,1),destination,&other))return;
            if(other!=drive){fail(j,"EXDEV","rename cannot cross drives");return;}
            if(root_path(destination)){fail(j,"EBUSY","cannot replace a drive root");return;}
            if(affected_file(name)||affected_file(destination)){fail(j,"EBUSY","close affected files before renaming");return;}
            struct stat entry;if(stat(name,&entry)!=0){fail_errno(j,"rename source unavailable");return;}
            if(!strcmp(name,destination))return;
            if(stat(destination,&entry)==0){fail(j,"EEXIST","rename destination already exists");return;}
            if(errno!=ENOENT){fail_errno(j,"rename destination unavailable");return;}
            status=rename(name,destination);
        } else {fail(j,"ENOTSUP","unknown filesystem operation");return;}
        if(status!=0)fail_errno(j,"filesystem mutation failed");
    }
}
static void free_job(fs_job_t *j){free(j->arguments);free(j->operation);free(j->output);free(j);}
static void rollback(fs_job_t *j){
    if(j->created_file)for(int n=0;n<FS_FILES;n++)if(files[n].used&&files[n].id==j->created_file){close(files[n].fd);files[n].used=false;}
    if(j->created_mount>=0){
        /* A concurrently accepted open may already own this mount. Cancellation
         * must not invalidate that file; normal unmount/reset releases it. */
        for(int n=0;n<FS_FILES;n++)if(files[n].used&&files[n].drive==j->created_mount)return;
        unmount_drive(j->created_mount);
    }
}
static bool cleanup(void){bool complete=true;for(int n=0;n<FS_FILES;n++)if(files[n].used){if(close(files[n].fd)!=0)complete=false;files[n].used=false;}for(int n=UVM_FS_DRIVE_COUNT-1;n>=0;n--)if(unmount_drive(n)!=ESP_OK)complete=false;generation++;return complete;}
static void worker_loop(void *unused) {
    (void)unused;
    while(true){bool active=false;
        for(int n=0;n<FS_JOBS;n++){
            portENTER_CRITICAL(&fs_mux);fs_job_t *j=jobs[n];bool discard=j&&(j->cancelled||j->acknowledged),run=j&&!j->done&&!discard;
            if(j&&discard)jobs[n]=NULL;else if(run)j->busy=true;portEXIT_CRITICAL(&fs_mux);
            if(discard){if(!j->acknowledged)rollback(j);free_job(j);continue;}
            if(run){execute(j);if(j->kind==5){rollback(j);j->created_file=0;j->created_mount=-1;}portENTER_CRITICAL(&fs_mux);j->busy=false;j->done=true;portEXIT_CRITICAL(&fs_mux);uvm_owner_notify();active=true;}
        }
        portENTER_CRITICAL(&fs_mux);bool stop=stopping;bool empty=true;for(int n=0;n<FS_JOBS;n++)if(jobs[n])empty=false;portEXIT_CRITICAL(&fs_mux);
        if(stop&&empty&&!cleanup_failed){bool complete=cleanup();portENTER_CRITICAL(&fs_mux);stopping=!complete;cleanup_failed=!complete;portEXIT_CRITICAL(&fs_mux);}
        if(active)vTaskDelay(1);
        else ulTaskNotifyTake(pdTRUE,portMAX_DELAY);
    }
}
int uvm_filesystem_submit(uint64_t token,const uint8_t *operation,const uvm_native_argument *arguments,uint32_t count) {
    if(!operation||strncmp((const char*)operation,"silicts.fs.",11)||strlen((const char*)operation)>40)return -1;
    if(!worker&&xTaskCreate(worker_loop,"silicts-fs",6144,NULL,5,&worker)!=pdPASS)return -1;
    fs_job_t *j=calloc(1,sizeof(*j));if(!j)return -1;j->token=token;j->created_mount=-1;
    j->operation=strdup((const char*)operation);
    j->arguments=uvm_native_copy_arguments(arguments,count,256,8192,malloc,&j->input,&j->input_length);
    if(!j->operation||!j->arguments){free_job(j);return -1;}
    bool stored=false;portENTER_CRITICAL(&fs_mux);if(!stopping)for(int n=0;n<FS_JOBS;n++)if(!jobs[n]){jobs[n]=j;stored=true;break;}portEXIT_CRITICAL(&fs_mux);
    if(!stored)free_job(j);else xTaskNotifyGive(worker);return stored?0:-1;
}
void uvm_filesystem_cancel(uint64_t token){portENTER_CRITICAL(&fs_mux);for(int n=0;n<FS_JOBS;n++)if(jobs[n]&&jobs[n]->token==token)jobs[n]->cancelled=true;portEXIT_CRITICAL(&fs_mux);if(worker)xTaskNotifyGive(worker);}
void uvm_filesystem_acknowledge(uint64_t token){portENTER_CRITICAL(&fs_mux);for(int n=0;n<FS_JOBS;n++)if(jobs[n]&&jobs[n]->token==token)jobs[n]->acknowledged=true;portEXIT_CRITICAL(&fs_mux);if(worker)xTaskNotifyGive(worker);}
int uvm_filesystem_next(uint64_t *token,int *kind,double *number,uint8_t *bytes,uint32_t capacity,uint32_t *length){
    int status=0;portENTER_CRITICAL(&fs_mux);for(int n=0;n<FS_JOBS;n++){fs_job_t *j=jobs[n];if(!j||!j->done||j->delivered||j->cancelled||j->acknowledged)continue;
        if(j->output_length>capacity){status=-1;break;}*token=j->token;*kind=j->kind;*number=j->number;*length=j->output_length;if(j->output_length)memcpy(bytes,j->output,j->output_length);j->delivered=true;status=1;break;}
    portEXIT_CRITICAL(&fs_mux);return status;
}
int uvm_filesystem_ready(void){portENTER_CRITICAL(&fs_mux);bool ready=!stopping;portEXIT_CRITICAL(&fs_mux);return ready?1:0;}
int uvm_filesystem_shutdown(void){
    if(!worker)return 0;
    portENTER_CRITICAL(&fs_mux);stopping=true;for(int n=0;n<FS_JOBS;n++)if(jobs[n])jobs[n]->cancelled=true;portEXIT_CRITICAL(&fs_mux);
    xTaskNotifyGive(worker);
    int64_t until=esp_timer_get_time()+5000000;
    while(!uvm_filesystem_ready()&&esp_timer_get_time()<until)vTaskDelay(pdMS_TO_TICKS(5));
    return uvm_filesystem_ready()?0:-1;
}
