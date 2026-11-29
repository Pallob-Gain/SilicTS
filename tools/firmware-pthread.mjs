// SilicTS build-local ESP-IDF pthread compatibility. Project license not selected.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// ESP-IDF 5.5.1 removes keys without destructors before later destructor rounds.
// Rust's deferred thread cleanup must still see its current-thread TLS pointer.
// Guard the exact upstream function, leaving the cached toolchain untouched.
const cleanupSignature='static void pthread_cleanup_thread_specific_data_callback(';
const originalCleanupSha256='ea419507a2267c5b60469be895c6ac5c093d8e20332dd211b5451420dd57e5b1';
const replacement=`static void pthread_cleanup_thread_specific_data_callback(int index, void *v_tls)
{
    values_list_t *tls = (values_list_t *)v_tls;
    assert(tls != NULL);

    /* SilicTS compatibility: keep keys without destructors visible until all
     * callbacks finish. Rust defers its thread-handle cleanup to a later pass.
     * Re-scan after each callback because it may change the TLS list. Preserve
     * IDF's existing draining of values re-registered by destructors. */
    while (1) {
        value_entry_t *entry;
        key_entry_t *key = NULL;
        SLIST_FOREACH(entry, tls, next) {
            key = find_key(entry->key);
            if (key != NULL && key->destructor != NULL) {
                break;
            }
        }
        if (entry == NULL) {
            break;
        }
        pthread_destructor_t destructor = key->destructor;
        SLIST_REMOVE(tls, entry, value_entry_t_, next);
        destructor(entry->value);
        free(entry);
    }
    while (SLIST_FIRST(tls) != NULL) {
        value_entry_t *entry = SLIST_FIRST(tls);
        SLIST_REMOVE_HEAD(tls, next);
        free(entry);
    }
    free(tls);
}
`;

export function patchPthreadLocalStorage(source) {
	const normalized=source.replaceAll('\r\n','\n');
	const start=normalized.indexOf(cleanupSignature);
	const finish=normalized.indexOf('\n}\n',start);
	const original=start<0||finish<0?'':normalized.slice(start,finish+3);
	if(createHash('sha256').update(original).digest('hex')!==originalCleanupSha256)
		throw new Error('Unsupported ESP-IDF pthread TLS cleanup implementation; review the SilicTS compatibility patch before building with this toolchain');
	return normalized.slice(0,start)+replacement+normalized.slice(finish+3);
}

export async function preparePthreadCompatibility(idfPath,project) {
	const component=join(idfPath,'components/pthread');
	const source=await readFile(join(component,'pthread_local_storage.c'),'utf8');
	const directory=join(project,'compat');
	await mkdir(directory,{recursive:true});
	const patched=join(directory,'pthread_local_storage.c');
	await writeFile(patched,patchPthreadLocalStorage(source));
	const quote=value=>JSON.stringify(value.replaceAll('\\','/'));
	return `# Keep pthread TLS values visible throughout deferred destructor cleanup.
idf_component_get_property(silicts_pthread_lib pthread COMPONENT_LIB)
get_target_property(silicts_pthread_sources \${silicts_pthread_lib} SOURCES)
set(silicts_pthread_kept_sources)
set(silicts_pthread_replaced 0)
foreach(silicts_pthread_source IN LISTS silicts_pthread_sources)
    get_filename_component(silicts_pthread_name "\${silicts_pthread_source}" NAME)
    if(silicts_pthread_name STREQUAL "pthread_local_storage.c")
        math(EXPR silicts_pthread_replaced "\${silicts_pthread_replaced}+1")
    else()
        list(APPEND silicts_pthread_kept_sources "\${silicts_pthread_source}")
    endif()
endforeach()
if(NOT silicts_pthread_replaced EQUAL 1)
    message(FATAL_ERROR "Unexpected ESP-IDF pthread TLS source layout")
endif()
set_property(TARGET \${silicts_pthread_lib} PROPERTY SOURCES "\${silicts_pthread_kept_sources}")
target_sources(\${silicts_pthread_lib} PRIVATE ${quote(patched)})
target_include_directories(\${silicts_pthread_lib} PRIVATE ${quote(component)})
`;
}
