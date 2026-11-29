// SilicTS ESP-IDF deferred TLS destructor regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findClang } from '../tools/aot.mjs';
import { patchPthreadLocalStorage, preparePthreadCompatibility } from '../tools/firmware-pthread.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const original=await readFile(join(root,'tests/fixtures/pthread-tls-cleanup-idf-5.5.1.c'),'utf8');
let clang,missing;
try {clang=findClang();}catch(error){missing=error.message;}

test('pthread compatibility preserves source notices, accepts line endings, and rejects changed upstream cleanup',()=>{
	const patched=patchPthreadLocalStorage(original);
	assert.match(patched,/SPDX-License-Identifier: Apache-2.0/);
	assert.equal(patchPthreadLocalStorage(original.replaceAll('\r\n','\n').replaceAll('\n','\r\n')),patched);
	assert.throws(()=>patchPthreadLocalStorage(original.replace('assert(tls != NULL);','assert(tls);')),/Unsupported ESP-IDF pthread TLS/);
	assert.throws(()=>patchPthreadLocalStorage(''),/Unsupported ESP-IDF pthread TLS/);
});

test('pthread source override stays in generated output and preserves other component sources',async()=>{
	const output=join(root,'out');await mkdir(output,{recursive:true});
	const directory=await mkdtemp(join(output,'pthread-generation-'));
	try {
		const idf=join(directory,'idf'),component=join(idf,'components/pthread'),project=join(directory,'project');
		await mkdir(component,{recursive:true});await mkdir(project,{recursive:true});
		const source=join(component,'pthread_local_storage.c');await writeFile(source,original);
		const cmake=await preparePthreadCompatibility(idf,project);
		assert.equal(await readFile(source,'utf8'),original,'the cached IDF source must remain untouched');
		assert.equal(await readFile(join(project,'compat/pthread_local_storage.c'),'utf8'),patchPthreadLocalStorage(original));
		assert.match(cmake,/idf_component_get_property\(silicts_pthread_lib pthread COMPONENT_LIB\)/);
		assert.match(cmake,/list\(APPEND silicts_pthread_kept_sources "\$\{silicts_pthread_source\}"\)/);
		assert.match(cmake,/NOT silicts_pthread_replaced EQUAL 1/);
		assert.match(cmake,/target_sources\(\$\{silicts_pthread_lib\} PRIVATE/);
	}finally{await rm(directory,{recursive:true,force:true});}
});

const harness=`#include <assert.h>
#include <stdint.h>
#include <stdlib.h>
typedef void (*pthread_destructor_t)(void *);
typedef struct key_entry_t_ { unsigned key; pthread_destructor_t destructor; } key_entry_t;
typedef struct value_entry_t_ { unsigned key; void *value; struct { struct value_entry_t_ *sle_next; } next; } value_entry_t;
typedef struct values_list_t_ { value_entry_t *slh_first; } values_list_t;
#define SLIST_FIRST(h) ((h)->slh_first)
#define SLIST_REMOVE_HEAD(h,f) ((h)->slh_first=(h)->slh_first->f.sle_next)
#define SLIST_FOREACH(e,h,f) for((e)=SLIST_FIRST(h); (e); (e)=(e)->f.sle_next)
#define SLIST_REMOVE(h,e,t,f) do { value_entry_t **link=&(h)->slh_first; while(*link!=(e)) link=&(*link)->f.sle_next; *link=(e)->f.sle_next; } while(0)
static unsigned live,failed,cleanup_calls,finalized,mutations,unexpected;
static key_entry_t keys[12];
static values_list_t *active;
static void *allocate(size_t n) { void *p=calloc(1,n); assert(p); live++; return p; }
static void release(void *p) { assert(p && live); live--; free(p); }
#define free release
static key_entry_t *find_key(unsigned key) { return keys[key].key ? &keys[key] : NULL; }
static void *get(unsigned key) { value_entry_t *e; SLIST_FOREACH(e,active,next) if(e->key==key) return e->value; return NULL; }
static void set(unsigned key, uintptr_t value) {
    value_entry_t *e; SLIST_FOREACH(e,active,next) if(e->key==key) break;
    if(e) { if(value) e->value=(void*)value; else { SLIST_REMOVE(active,e,value_entry_t_,next); free(e); } return; }
    if(!value) return;
    e=allocate(sizeof(*e)); e->key=key; e->value=(void*)value;
    value_entry_t **tail=&active->slh_first; while(*tail) tail=&(*tail)->next.sle_next; *tail=e;
}
static void cleanup(void *state) {
    cleanup_calls++;
    if((uintptr_t)state==1) { set(2,2); return; }
    if((uintptr_t)get(1)!=0x1234) failed++;
    else { finalized++; set(1,0x5678); }
}
static void final_mutation(void *value) {
    if((uintptr_t)value!=9 || (uintptr_t)get(1)!=0x1234) failed++;
    mutations++;
    set(1,0); // Removing another live entry must not invalidate iteration.
}
static void never(void *value) { (void)value; unexpected++; }
static void mutate(void *value) {
    (void)value; mutations++;
    set(4,0); // Remove another destructor's entry before it can run.
    keys[6].key=0; // Delete a key while leaving its value for final cleanup.
    set(5,9); // Register a new callback during cleanup.
}
/* CLEANUP_FUNCTION */
int main(void) {
    keys[1]=(key_entry_t){1,NULL}; keys[2]=(key_entry_t){2,cleanup};
    active=allocate(sizeof(*active));
    set(2,1); set(1,0x1234); // Rust installs its DEFER guard before CURRENT.
    pthread_cleanup_thread_specific_data_callback(0,active); active=NULL;
    if(failed || cleanup_calls!=2 || finalized!=1 || live) return 23;
    keys[3]=(key_entry_t){3,mutate}; keys[4]=(key_entry_t){4,never};
    keys[5]=(key_entry_t){5,final_mutation}; keys[6]=(key_entry_t){6,never};
    active=allocate(sizeof(*active));
    set(1,0x1234);set(3,1);set(4,1);set(6,1);set(7,1); // key 7 was already deleted.
    pthread_cleanup_thread_specific_data_callback(0,active); active=NULL;
    if(failed || mutations!=2 || unexpected || live) return 24;
    active=allocate(sizeof(*active));
    pthread_cleanup_thread_specific_data_callback(0,active);active=NULL;
    return live ? 25 : 0;
}
`;

test('deferred cleanup retains CURRENT, handles callback mutations, and frees all TLS entries',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:30000,
},async()=>{
	assert.ok(clang,missing);
	const output=join(root,'out');await mkdir(output,{recursive:true});
	const directory=await mkdtemp(join(output,'pthread-cleanup-'));
	try {
		for(const [name,source,expected]of[['upstream',original,23],['patched',patchPthreadLocalStorage(original),0]]) {
			const c=join(directory,name+'.c'),executable=join(directory,name+(process.platform==='win32'?'.exe':''));
			await writeFile(c,harness.replace('/* CLEANUP_FUNCTION */',source));
			const built=spawnSync(clang,['-std=c11','-Wall','-Wextra','-Werror','-Wno-unused-parameter',c,'-o',executable],{windowsHide:true,encoding:'utf8',timeout:20000});
			assert.equal(built.error,undefined);assert.equal(built.status,0,built.stderr);
			const ran=spawnSync(executable,[],{windowsHide:true,encoding:'utf8',timeout:5000});
			assert.equal(ran.error,undefined);assert.equal(ran.status,expected,ran.stderr);
		}
	}finally{await rm(directory,{recursive:true,force:true});}
});
