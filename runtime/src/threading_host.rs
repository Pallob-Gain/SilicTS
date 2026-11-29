// SilicTS desktop application-thread scheduling. Project license not selected.
// Called by the new worker itself before any application code executes.

pub(crate) fn configure(core: i32, priority: u32) -> Result<(), String> {
    if core < -1 || priority > 2 {
        return Err("invalid thread core or priority".into());
    }
    platform::configure(core, priority)
}

#[cfg(target_os = "windows")]
mod platform {
    use std::ffi::c_void;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn GetCurrentThread() -> *mut c_void;
        fn GetProcessAffinityMask(
            process: *mut c_void,
            allowed: *mut usize,
            system: *mut usize,
        ) -> i32;
        fn SetThreadAffinityMask(thread: *mut c_void, mask: usize) -> usize;
        fn SetThreadPriority(thread: *mut c_void, priority: i32) -> i32;
    }

    pub(super) fn configure(core: i32, priority: u32) -> Result<(), String> {
        // SAFETY: process/thread pseudo-handles are current-context-only. All
        // output pointers point to initialized stack values and remain valid.
        unsafe {
            if core >= 0 {
                let (mut allowed, mut system) = (0usize, 0usize);
                if GetProcessAffinityMask(GetCurrentProcess(), &mut allowed, &mut system) == 0 {
                    return Err(format!(
                        "cannot query thread CPU affinity: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let mask = 1usize.checked_shl(core as u32).unwrap_or(0);
                if mask == 0 || allowed & mask == 0 {
                    return Err(format!(
                        "CPU {core} is outside this process's allowed processor group"
                    ));
                }
                if SetThreadAffinityMask(GetCurrentThread(), mask) == 0 {
                    return Err(format!(
                        "cannot apply thread CPU affinity: {}",
                        std::io::Error::last_os_error()
                    ));
                }
            }
            // Relative priority within the process's existing priority class;
            // never change process priority or request realtime scheduling.
            if SetThreadPriority(GetCurrentThread(), priority as i32 - 1) == 0 {
                return Err(format!(
                    "cannot apply thread priority: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::ffi::c_int;

    extern "C" {
        fn sched_getaffinity(pid: c_int, size: usize, mask: *mut u8) -> c_int;
        fn sched_setaffinity(pid: c_int, size: usize, mask: *const u8) -> c_int;
        fn setpriority(which: c_int, who: u32, priority: c_int) -> c_int;
    }

    pub(super) fn configure(core: i32, priority: u32) -> Result<(), String> {
        // Linux affinity masks use native-word bit ordering. This buffer covers
        // at least 4096 CPUs without assuming the libc cpu_set_t layout.
        // pid/who=0 target only the calling thread on Linux.
        unsafe {
            if core >= 0 {
                let mut allowed = [0usize; 128];
                let size = std::mem::size_of_val(&allowed);
                if sched_getaffinity(0, size, allowed.as_mut_ptr().cast()) != 0 {
                    return Err(format!(
                        "cannot query thread CPU affinity: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let index = core as usize;
                let bits = usize::BITS as usize;
                if index >= allowed.len() * bits
                    || allowed[index / bits] & (1 << (index % bits)) == 0
                {
                    return Err(format!(
                        "CPU {core} is outside this process's allowed CPU set"
                    ));
                }
                let mut selected = [0usize; 128];
                selected[index / bits] = 1 << (index % bits);
                if sched_setaffinity(0, size, selected.as_ptr().cast()) != 0 {
                    return Err(format!(
                        "cannot apply thread CPU affinity: {}",
                        std::io::Error::last_os_error()
                    ));
                }
            }
            // A request above ordinary SCHED_OTHER priority can require host
            // privileges. Surface denial, never claim a priority was applied.
            if priority != 1 && setpriority(0, 0, if priority == 0 { 5 } else { -5 }) != 0 {
                return Err(format!(
                    "cannot apply thread priority (host permission may be required): {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod platform {
    pub(super) fn configure(core: i32, priority: u32) -> Result<(), String> {
        if core != -1 || priority != 1 {
            return Err(
                "explicit thread affinity/priority is unsupported on this desktop platform".into(),
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn default_configuration_runs_on_a_real_child_and_invalid_options_are_reported() {
        std::thread::spawn(|| {
            super::configure(-1, 1).unwrap();
            assert!(super::configure(-2, 1).is_err());
            assert!(super::configure(-1, 3).is_err());
            assert!(super::configure(i32::MAX, 1).is_err());
        })
        .join()
        .unwrap();
    }
}
