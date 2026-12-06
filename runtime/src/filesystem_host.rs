// SilicTS confined desktop disk simulation. Project license not selected.
use super::*;
use crate::hardware::DriveConfig;
use crate::native_async::{
    CompletionSender, NativeHandle, OperationId, Outcome, OwnedValue, Request, SendErrorKind,
    StartError,
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, File, Metadata, OpenOptions};
use std::collections::BTreeMap;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    Arc,
};
use std::time::Duration;

const MAX_PENDING: usize = 16;
const MAX_TREE_ENTRIES: usize = 4096;
const MAX_DEPTH: usize = 16;
static WORKERS: AtomicUsize = AtomicUsize::new(0);
static GENERATION: AtomicUsize = AtomicUsize::new(1);

fn error(code: &str, message: &str) -> String {
    format!("{code}: {message}")
}
fn io_error(value: io::Error) -> String {
    use io::ErrorKind::*;
    let code = match value.kind() {
        NotFound => "ENOENT",
        AlreadyExists => "EEXIST",
        PermissionDenied => "EACCES",
        InvalidInput | InvalidData => "EINVAL",
        NotADirectory => "ENOTDIR",
        IsADirectory => "EISDIR",
        DirectoryNotEmpty => "ENOTEMPTY",
        StorageFull => "ENOSPC",
        _ => "EIO",
    };
    error(code, &value.to_string())
}
fn text(arguments: &[OwnedValue], index: usize) -> Result<&str, String> {
    match arguments.get(index) {
        Some(OwnedValue::String(value)) => Ok(value),
        _ => Err(error("EINVAL", "Expected a string")),
    }
}
fn number(arguments: &[OwnedValue], index: usize, min: i64, max: i64) -> Result<i64, String> {
    match arguments.get(index) {
        Some(OwnedValue::Number(value))
            if value.is_finite()
                && value.fract() == 0.0
                && *value >= min as f64
                && *value <= max as f64 =>
        {
            Ok(*value as i64)
        }
        _ => Err(error("EINVAL", "Invalid filesystem integer")),
    }
}
fn token(arguments: &[OwnedValue], generation: u64) -> Result<u64, String> {
    match arguments.first() {
        Some(OwnedValue::Handle(value))
            if value.kind == FILE_HANDLE && value.generation == generation =>
        {
            Ok(value.id)
        }
        _ => Err(error("EBADF", "Invalid or stale file handle")),
    }
}
fn valid_name(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_NAME_BYTES
        || value == "."
        || value == ".."
        || value.ends_with(['.', ' '])
    {
        return false;
    }
    if value
        .chars()
        .any(|c| c.is_control() || "\\/:<>\"|?*".contains(c))
    {
        return false;
    }
    let base = value.split('.').next().unwrap().to_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return false;
    }
    if let Some(suffix) = base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"))
    {
        if matches!(
            suffix,
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        ) {
            return false;
        }
    }
    true
}
fn path(value: &str) -> Result<(&str, &str), String> {
    if value.len() > MAX_PATH_BYTES || !value.starts_with('/') {
        return Err(error(
            "EINVAL",
            "Expected /drive/path within 256 UTF-8 bytes",
        ));
    }
    let value = &value[1..];
    if value.split('/').count() > MAX_DEPTH + 1 || value.split('/').any(|name| !valid_name(name)) {
        return Err(error("EINVAL", "Invalid filesystem path component"));
    }
    Ok(value.split_once('/').unwrap_or((value, "")))
}
fn linked(metadata: &Metadata) -> bool {
    if metadata.is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}
fn regular(metadata: &Metadata) -> Result<(), String> {
    if linked(metadata) || (!metadata.is_file() && !metadata.is_dir()) {
        return Err(error("EACCES", "Links and special files are not supported"));
    }
    Ok(())
}
fn file_links(file: &File) -> Result<(), String> {
    let metadata = file.metadata().map_err(io_error)?;
    regular(&metadata)?;
    if !metadata.is_file() {
        return Err(error("EISDIR", "Expected a regular file"));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(error("EFBIG", "File exceeds 16 MiB"));
    }
    #[cfg(unix)]
    {
        use cap_std::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(error("EACCES", "Hard-linked files are not supported"));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        struct Information {
            attributes: u32,
            times: [u32; 6],
            serial: u32,
            size: [u32; 2],
            links: u32,
            index: [u32; 2],
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetFileInformationByHandle(
                handle: *mut std::ffi::c_void,
                info: *mut Information,
            ) -> i32;
        }
        let mut information = Information {
            attributes: 0,
            times: [0; 6],
            serial: 0,
            size: [0; 2],
            links: 0,
            index: [0; 2],
        };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        if information.links != 1 {
            return Err(error("EACCES", "Hard-linked files are not supported"));
        }
    }
    Ok(())
}

fn path_key(path: &str) -> String {
    // Windows file names are normally case-insensitive. Conservatively retain
    // that rule for busy checks even on a case-sensitive Windows directory.
    #[cfg(windows)]
    {
        path.to_uppercase()
    }
    #[cfg(not(windows))]
    {
        path.to_owned()
    }
}
fn check_entry_space(dir: &Dir, path: &str, moving_from: Option<&str>) -> Result<(), String> {
    let parent = path.rsplit_once('/').map_or(".", |(parent, _)| parent);
    let same_parent = moving_from
        .is_some_and(|source| source.rsplit_once('/').map_or(".", |(parent, _)| parent) == parent);
    let mut count = 0;
    for entry in dir.read_dir(parent).map_err(io_error)? {
        entry.map_err(io_error)?;
        count += 1;
        if count >= MAX_ENTRIES && !same_parent {
            return Err(error("ENOSPC", "Directory is limited to 64 entries"));
        }
    }
    let mut total = 0;
    scan(dir, 0, &mut total)?;
    // Moving a file or subtree preserves the total number of entries. A rename
    // within one directory also consumes no additional directory slot.
    if total >= MAX_TREE_ENTRIES && moving_from.is_none() {
        return Err(error("ENOSPC", "Drive entry limit reached"));
    }
    Ok(())
}
fn open_read(dir: &Dir, path: impl AsRef<std::path::Path>) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    dir.open_with(path, &options).map_err(io_error)
}

#[derive(Default)]
pub struct Service {
    source: Option<PathBuf>,
    drives: Vec<DriveConfig>,
    worker: Option<Worker>,
    pending: BTreeMap<OperationId, Pending>,
}
struct Pending {
    cancelled: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    bytes: usize,
}
struct Worker {
    send: SyncSender<Job>,
    stopped: Arc<AtomicBool>,
}
struct Job {
    request: Request,
    completion: CompletionSender,
    cancelled: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
}
impl Service {
    pub fn configure(&mut self, source: Option<PathBuf>, drives: &[DriveConfig]) {
        self.shutdown();
        self.source = source;
        self.drives = drives.to_vec();
    }
    pub fn storage_bytes(&self) -> usize {
        self.pending.values().map(|value| value.bytes).sum()
    }
    pub fn poll(&mut self) {
        self.pending
            .retain(|_, value| !value.done.load(Ordering::Acquire));
    }
    pub fn cancel(&mut self, id: OperationId) {
        if let Some(value) = self.pending.remove(&id) {
            value.cancelled.store(true, Ordering::Release);
        }
    }
    pub fn shutdown(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.stopped.store(true, Ordering::Release);
        }
        for (_, value) in std::mem::take(&mut self.pending) {
            value.cancelled.store(true, Ordering::Release);
        }
    }
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        self.poll();
        if request.arguments.iter().any(|value| match value {
            OwnedValue::String(value) => value.len() > MAX_PATH_BYTES,
            OwnedValue::Buffer(value) => value.len() > MAX_CHUNK,
            _ => false,
        }) {
            return Err(StartError::Rejected(error(
                "EINVAL",
                "Filesystem request exceeds path or transfer limits",
            )));
        }
        if self.pending.len() >= MAX_PENDING {
            return Err(StartError::Rejected(error(
                "EBUSY",
                "Filesystem operation queue is full",
            )));
        }
        if self.worker.is_none() {
            let source = self.source.clone().ok_or_else(|| {
                StartError::Rejected(error(
                    "ENODEV",
                    "Filesystem host storage has not been configured",
                ))
            })?;
            if self.drives.is_empty() {
                return Err(StartError::Rejected(error(
                    "ENODEV",
                    "No storage drives are compiled into this application",
                )));
            }
            self.worker =
                Some(Worker::start(source, self.drives.clone()).map_err(StartError::Rejected)?);
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let bytes = request
            .arguments
            .iter()
            .map(|value| match value {
                OwnedValue::String(v) => v.len(),
                OwnedValue::Buffer(v) => v.len(),
                _ => 32,
            })
            .sum();
        let id = request.id;
        let job = Job {
            request,
            completion,
            cancelled: cancelled.clone(),
            done: done.clone(),
        };
        self.worker
            .as_ref()
            .unwrap()
            .send
            .try_send(job)
            .map_err(|_| {
                StartError::Rejected(error("EBUSY", "Filesystem worker is unavailable or full"))
            })?;
        self.pending.insert(
            id,
            Pending {
                cancelled,
                done,
                bytes,
            },
        );
        Ok(())
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        self.shutdown();
    }
}
impl Worker {
    fn start(source: PathBuf, drives: Vec<DriveConfig>) -> Result<Self, String> {
        if WORKERS
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                (value < 2).then_some(value + 1)
            })
            .is_err()
        {
            return Err(error(
                "EBUSY",
                "Filesystem workers from an earlier mount are still finishing",
            ));
        }
        let (send, receive) = mpsc::sync_channel(MAX_PENDING);
        let stopped = Arc::new(AtomicBool::new(false));
        let signal = stopped.clone();
        let result = std::thread::Builder::new()
            .name("silicts-filesystem".into())
            .spawn(move || {
                struct Permit;
                impl Drop for Permit {
                    fn drop(&mut self) {
                        WORKERS.fetch_sub(1, Ordering::AcqRel);
                    }
                }
                let _permit = Permit;
                run_worker(source, drives, receive, signal);
            });
        if let Err(value) = result {
            WORKERS.fetch_sub(1, Ordering::AcqRel);
            return Err(io_error(value));
        }
        Ok(Self { send, stopped })
    }
}
fn run_worker(
    source: PathBuf,
    drives: Vec<DriveConfig>,
    receive: Receiver<Job>,
    stopped: Arc<AtomicBool>,
) {
    let mut disk = Disk::new(source, drives);
    while !stopped.load(Ordering::Acquire) {
        disk.files
            .retain(|_, value| !value.cancelled.load(Ordering::Acquire));
        let job = match receive.recv_timeout(Duration::from_millis(10)) {
            Ok(job) => job,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        if stopped.load(Ordering::Acquire) || job.cancelled.load(Ordering::Acquire) {
            job.done.store(true, Ordering::Release);
            continue;
        }
        let mut outcome = match disk.execute(
            match (job.request.operation, job.request.version) {
                ("silicts.fs.stat", 2) => "silicts.fs.stat.typed",
                ("silicts.fs.readdir", 2) => "silicts.fs.readdir.typed",
                (name, _) => name,
            },
            &job.request.arguments,
            &job.cancelled,
        ) {
            Ok(value) => Outcome::Resolved(value),
            Err(message) => Outcome::Rejected(message),
        };
        loop {
            if stopped.load(Ordering::Acquire) || job.cancelled.load(Ordering::Acquire) {
                disk.discard(&outcome);
                break;
            }
            match job.completion.complete(outcome) {
                Ok(()) => break,
                Err(failure) if failure.kind == SendErrorKind::Full => {
                    outcome = failure.outcome;
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(failure) => {
                    disk.discard(&failure.outcome);
                    if failure.kind == SendErrorKind::TooLarge {
                        outcome = Outcome::Trap(
                            "Filesystem metadata completion exceeds its bound".into(),
                        );
                    } else {
                        break;
                    }
                }
            }
        }
        job.done.store(true, Ordering::Release);
    }
}

struct OpenFile {
    file: File,
    drive: String,
    path: String,
    read: bool,
    write: bool,
    append: bool,
    cancelled: Arc<AtomicBool>,
}
struct Disk {
    source: PathBuf,
    drives: Vec<DriveConfig>,
    root: Option<Dir>,
    mounted: BTreeMap<String, Dir>,
    files: BTreeMap<u64, OpenFile>,
    generation: u64,
    next: u64,
}
impl Disk {
    fn new(source: PathBuf, drives: Vec<DriveConfig>) -> Self {
        Self {
            source,
            drives,
            root: None,
            mounted: BTreeMap::new(),
            files: BTreeMap::new(),
            generation: GENERATION.fetch_add(1, Ordering::Relaxed) as u64,
            next: 0,
        }
    }
    fn root(&mut self) -> Result<&Dir, String> {
        if self.root.is_none() {
            let parent = self
                .source
                .parent()
                .ok_or_else(|| error("EINVAL", "Invalid filesystem root"))?;
            let name = self
                .source
                .file_name()
                .ok_or_else(|| error("EINVAL", "Invalid filesystem root"))?;
            let parent =
                Dir::open_ambient_dir(parent, cap_std::ambient_authority()).map_err(io_error)?;
            match parent.create_dir(name) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(io_error(e)),
            }
            regular(&parent.symlink_metadata(name).map_err(io_error)?)?;
            self.root = Some(parent.open_dir_nofollow(name).map_err(io_error)?);
        }
        Ok(self.root.as_ref().unwrap())
    }
    fn known(&self, name: &str) -> Result<(), String> {
        if !valid_name(name) || !self.drives.iter().any(|drive| drive.name == name) {
            return Err(error("ENODEV", "Unknown compiled storage drive"));
        }
        Ok(())
    }
    fn mounted(&self, name: &str) -> Result<&Dir, String> {
        self.mounted
            .get(name)
            .ok_or_else(|| error("ENODEV", "Storage drive is not mounted"))
    }
    fn busy(&self, drive: &str, path: &str) -> bool {
        let path = path_key(path);
        self.files.values().any(|file| {
            let file_path = path_key(&file.path);
            file.drive == drive
                && (path.is_empty()
                    || file_path == path
                    || file_path
                        .strip_prefix(&path)
                        .is_some_and(|rest| rest.starts_with('/')))
        })
    }
    fn validate(&self, drive: &str, path: &str, missing: bool) -> Result<(), String> {
        let dir = self.mounted(drive)?;
        if path.is_empty() {
            return Ok(());
        }
        let parts: Vec<_> = path.split('/').collect();
        let mut current = String::new();
        for (index, part) in parts.iter().enumerate() {
            if index != 0 {
                current.push('/');
            }
            current.push_str(part);
            match dir.symlink_metadata(&current) {
                Ok(metadata) => {
                    regular(&metadata)?;
                    if index + 1 < parts.len() && !metadata.is_dir() {
                        return Err(error("ENOTDIR", "Parent is not a directory"));
                    }
                }
                Err(value)
                    if missing
                        && index + 1 == parts.len()
                        && value.kind() == io::ErrorKind::NotFound =>
                {
                    ()
                }
                Err(value) => return Err(io_error(value)),
            }
        }
        Ok(())
    }
    fn discard(&mut self, outcome: &Outcome) {
        if let Outcome::Resolved(OwnedValue::Handle(value)) = outcome {
            if value.kind == FILE_HANDLE {
                self.files.remove(&value.id);
            }
        }
    }
    fn execute(
        &mut self,
        operation: &str,
        args: &[OwnedValue],
        cancelled: &Arc<AtomicBool>,
    ) -> Result<OwnedValue, String> {
        match operation {
            "silicts.fs.mount" | "silicts.fs.unmount" | "silicts.fs.format" => {
                let name = text(args, 0)?;
                self.known(name)?;
                if operation == "silicts.fs.unmount" {
                    if self.busy(name, "") {
                        return Err(error("EBUSY", "Close files before unmounting"));
                    }
                    self.mounted
                        .remove(name)
                        .ok_or_else(|| error("ENODEV", "Storage drive is not mounted"))?;
                } else if operation == "silicts.fs.format" {
                    if self.mounted.contains_key(name) || self.busy(name, "") {
                        return Err(error("EBUSY", "Unmount before formatting"));
                    }
                    let root = self.root()?;
                    match root.symlink_metadata(name) {
                        Ok(metadata) => {
                            regular(&metadata)?;
                            let dir = root.open_dir_nofollow(name).map_err(io_error)?;
                            scan(&dir, 0, &mut 0)?;
                            erase(&dir, 0, &mut 0)?;
                        }
                        Err(value) if value.kind() == io::ErrorKind::NotFound => {
                            root.create_dir(name).map_err(io_error)?
                        }
                        Err(value) => return Err(io_error(value)),
                    }
                } else {
                    if self.mounted.contains_key(name) {
                        return Err(error("EBUSY", "Storage drive is already mounted"));
                    }
                    let root = self.root()?;
                    let metadata = root.symlink_metadata(name).map_err(|e| {
                        if e.kind() == io::ErrorKind::NotFound {
                            error(
                                "ENODEV",
                                "Simulated drive is not formatted; call format explicitly",
                            )
                        } else {
                            io_error(e)
                        }
                    })?;
                    regular(&metadata)?;
                    let dir = root.open_dir_nofollow(name).map_err(io_error)?;
                    scan(&dir, 0, &mut 0)?;
                    self.mounted.insert(name.to_owned(), dir);
                }
                Ok(OwnedValue::Null)
            }
            "silicts.fs.open" => self.open(text(args, 0)?, text(args, 1)?, cancelled.clone()),
            "silicts.fs.close" | "silicts.fs.sync" | "silicts.fs.read" | "silicts.fs.write" => {
                self.file_operation(operation, args)
            }
            "silicts.fs.rename" => {
                let (drive, from) = path(text(args, 0)?)?;
                let (destination, to) = path(text(args, 1)?)?;
                if drive != destination {
                    return Err(error("EXDEV", "Rename requires one volume"));
                }
                if from.is_empty() || to.is_empty() {
                    return Err(error("EBUSY", "Cannot rename a volume root"));
                }
                self.validate(drive, from, false)?;
                self.validate(drive, to, true)?;
                if from == to {
                    return Ok(OwnedValue::Null);
                }
                if self.busy(drive, from) || self.busy(drive, to) {
                    return Err(error("EBUSY", "Close affected files before renaming"));
                }
                let dir = self.mounted(drive)?;
                let source_metadata = dir.symlink_metadata(from).map_err(io_error)?;
                if source_metadata.is_file() {
                    file_links(&open_read(dir, from)?)?;
                }
                match dir.symlink_metadata(to) {
                    Ok(_) => return Err(error("EEXIST", "Rename destination already exists")),
                    Err(value) if value.kind() == io::ErrorKind::NotFound => {
                        check_entry_space(dir, to, Some(from))?
                    }
                    Err(value) => return Err(io_error(value)),
                }
                dir.rename(from, dir, to).map_err(io_error)?;
                Ok(OwnedValue::Null)
            }
            "silicts.fs.stat"
            | "silicts.fs.readdir"
            | "silicts.fs.mkdir"
            | "silicts.fs.unlink"
            | "silicts.fs.rmdir"
            | "silicts.fs.stat.typed"
            | "silicts.fs.readdir.typed" => self.path_operation(operation, args),
            _ => Err(error("ENOSYS", "Unknown filesystem operation")),
        }
    }
    fn open(
        &mut self,
        value: &str,
        flags: &str,
        cancelled: Arc<AtomicBool>,
    ) -> Result<OwnedValue, String> {
        if self.files.len() >= MAX_FILES {
            return Err(error("EMFILE", "At most eight files may be open"));
        }
        let (drive, path) = path(value)?;
        if path.is_empty() {
            return Err(error("EISDIR", "Cannot open a drive root as a file"));
        }
        let (read, write, create, append, truncate, exclusive) = match flags {
            "r" => (true, false, false, false, false, false),
            "r+" => (true, true, false, false, false, false),
            "w" => (false, true, true, false, true, false),
            "w+" => (true, true, true, false, true, false),
            "a" => (false, true, true, true, false, false),
            "a+" => (true, true, true, true, false, false),
            "wx" => (false, true, true, false, true, true),
            "wx+" => (true, true, true, false, true, true),
            "ax" => (false, true, true, true, false, true),
            "ax+" => (true, true, true, true, false, true),
            _ => return Err(error("EINVAL", "Unsupported file open flag")),
        };
        self.validate(drive, path, create)?;
        if self
            .mounted(drive)?
            .symlink_metadata(path)
            .is_ok_and(|metadata| metadata.is_dir())
        {
            return Err(error("EISDIR", "Cannot open a directory as a file"));
        }
        if create && !self.mounted(drive)?.try_exists(path).map_err(io_error)? {
            check_entry_space(self.mounted(drive)?, path, None)?;
        }
        let mut options = OpenOptions::new();
        options
            .read(read)
            .write(write)
            .create(create)
            .create_new(exclusive)
            .follow(FollowSymlinks::No);
        // Never truncate until the opened capability has been checked for links.
        let file = self
            .mounted(drive)?
            .open_with(path, &options)
            .map_err(io_error)?;
        file_links(&file)?;
        if file.metadata().map_err(io_error)?.len() > MAX_FILE_BYTES {
            return Err(error("EFBIG", "File exceeds 16 MiB"));
        }
        if truncate {
            file.set_len(0).map_err(io_error)?;
        }
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| error("EMFILE", "File identity exhausted"))?;
        self.files.insert(
            self.next,
            OpenFile {
                file,
                drive: drive.to_owned(),
                path: path.to_owned(),
                read,
                write,
                append,
                cancelled,
            },
        );
        Ok(OwnedValue::Handle(NativeHandle {
            kind: FILE_HANDLE,
            id: self.next,
            generation: self.generation,
        }))
    }
    fn file_operation(
        &mut self,
        operation: &str,
        args: &[OwnedValue],
    ) -> Result<OwnedValue, String> {
        let id = token(args, self.generation)?;
        if operation == "silicts.fs.close" {
            self.files
                .remove(&id)
                .ok_or_else(|| error("EBADF", "File is closed"))?;
            return Ok(OwnedValue::Null);
        }
        let entry = self
            .files
            .get(&id)
            .ok_or_else(|| error("EBADF", "File is closed"))?;
        file_links(&entry.file)?;
        let usage = if operation == "silicts.fs.write" {
            scan(self.mounted(&entry.drive)?, 0, &mut 0)?
        } else {
            0
        };
        let entry = self.files.get_mut(&id).unwrap();
        if operation == "silicts.fs.sync" {
            entry.file.sync_all().map_err(io_error)?;
            return Ok(OwnedValue::Null);
        }
        let position = number(args, 2, -1, MAX_FILE_BYTES as i64)?;
        if operation == "silicts.fs.write" && entry.append && position >= 0 {
            return Err(error("EINVAL", "Append writes cannot specify a position"));
        }
        let old_position = entry.file.stream_position().map_err(io_error)?;
        let offset = if entry.append && operation == "silicts.fs.write" {
            entry.file.metadata().map_err(io_error)?.len()
        } else if position >= 0 {
            position as u64
        } else {
            old_position
        };
        let result = (|| {
            if operation == "silicts.fs.read" {
                if !entry.read {
                    Err(error("EBADF", "File is not open for reading"))
                } else {
                    let count = number(args, 1, 1, MAX_CHUNK as i64)? as usize;
                    entry.file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
                    let mut bytes = vec![0; count];
                    let read = entry.file.read(&mut bytes).map_err(io_error)?;
                    bytes.truncate(read);
                    Ok(OwnedValue::Buffer(bytes))
                }
            } else {
                if !entry.write {
                    Err(error("EBADF", "File is not open for writing"))
                } else {
                    let bytes = match args.get(1) {
                        Some(OwnedValue::Buffer(value)) if value.len() <= MAX_CHUNK => value,
                        _ => return Err(error("EINVAL", "Write size exceeds 4096 bytes")),
                    };
                    let end = offset + bytes.len() as u64;
                    let before = entry.file.metadata().map_err(io_error)?.len();
                    if end > MAX_FILE_BYTES {
                        Err(error("EFBIG", "File exceeds 16 MiB"))
                    } else if usage.saturating_add(end.saturating_sub(before)) > MAX_DRIVE_BYTES {
                        Err(error("ENOSPC", "Simulated drive exceeds 64 MiB"))
                    } else {
                        entry.file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
                        Ok(OwnedValue::Number(
                            entry.file.write(bytes).map_err(io_error)? as f64,
                        ))
                    }
                }
            }
        })();
        if position >= 0 {
            entry
                .file
                .seek(SeekFrom::Start(old_position))
                .map_err(io_error)?;
        }
        result
    }
    fn path_operation(&self, operation: &str, args: &[OwnedValue]) -> Result<OwnedValue, String> {
        let typed = operation.ends_with(".typed");
        let operation = operation.strip_suffix(".typed").unwrap_or(operation);
        use crate::native_async::OwnedData;
        let (drive, path) = path(text(args, 0)?)?;
        self.validate(drive, path, operation == "silicts.fs.mkdir")?;
        let dir = self.mounted(drive)?;
        let relative = if path.is_empty() { "." } else { path };
        match operation {
            "silicts.fs.stat" => {
                let metadata = dir.symlink_metadata(relative).map_err(io_error)?;
                regular(&metadata)?;
                if metadata.is_file() {
                    file_links(&open_read(dir, relative)?)?;
                }
                let modified = metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.into_std().duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |duration| duration.as_millis());
                if typed {
                    return Ok(OwnedValue::Data(OwnedData::Object(vec![
                        (
                            "size".into(),
                            OwnedData::Number(if metadata.is_file() {
                                metadata.len() as f64
                            } else {
                                0.0
                            }),
                        ),
                        ("mtimeMs".into(), OwnedData::Number(modified as f64)),
                        ("isFile".into(), OwnedData::Boolean(metadata.is_file())),
                        ("isDirectory".into(), OwnedData::Boolean(metadata.is_dir())),
                    ])));
                }
                Ok(OwnedValue::String(format!(
                    "{{\"size\":{},\"mtimeMs\":{},\"isFile\":{},\"isDirectory\":{}}}",
                    if metadata.is_file() {
                        metadata.len()
                    } else {
                        0
                    },
                    modified,
                    metadata.is_file(),
                    metadata.is_dir()
                )))
            }
            "silicts.fs.readdir" => {
                let mut names = Vec::new();
                let listing = dir.open_dir_nofollow(relative).map_err(io_error)?;
                for entry in listing.entries().map_err(io_error)? {
                    if names.len() >= MAX_ENTRIES {
                        return Err(error("EOVERFLOW", "Directory exceeds 64 entries"));
                    }
                    let entry = entry.map_err(io_error)?;
                    let name = entry
                        .file_name()
                        .into_string()
                        .map_err(|_| error("EINVAL", "Filename is not UTF-8"))?;
                    if !valid_name(&name) {
                        return Err(error("EINVAL", "Unsupported directory entry name"));
                    }
                    let metadata = entry.metadata().map_err(io_error)?;
                    regular(&metadata)?;
                    if metadata.is_file() {
                        file_links(&open_read(&listing, entry.file_name())?)?;
                    }
                    names.push(name);
                }
                names.sort();
                if typed {
                    return Ok(OwnedValue::Data(OwnedData::Array(
                        names.into_iter().map(OwnedData::String).collect(),
                    )));
                }
                let mut output = String::from("[");
                for (index, name) in names.iter().enumerate() {
                    if index != 0 {
                        output.push(',');
                    }
                    crate::json_string(&mut output, name);
                }
                output.push(']');
                if output.len() > MAX_JSON_BYTES {
                    return Err(error("EOVERFLOW", "Directory listing exceeds 16 KiB"));
                }
                Ok(OwnedValue::String(output))
            }
            "silicts.fs.mkdir" => {
                if path.is_empty() {
                    return Err(error("EEXIST", "Drive root exists"));
                }
                if dir.try_exists(path).map_err(io_error)? {
                    return Err(error("EEXIST", "Filesystem entry already exists"));
                }
                check_entry_space(dir, path, None)?;
                dir.create_dir(path).map_err(io_error)?;
                Ok(OwnedValue::Null)
            }
            "silicts.fs.unlink" | "silicts.fs.rmdir" => {
                if path.is_empty() || self.busy(drive, path) {
                    return Err(error("EBUSY", "Close affected files before removal"));
                }
                let metadata = dir.symlink_metadata(path).map_err(io_error)?;
                if operation == "silicts.fs.unlink" {
                    if !metadata.is_file() {
                        return Err(error("EISDIR", "unlink requires a regular file"));
                    }
                    file_links(&open_read(dir, path)?)?;
                    dir.remove_file(path).map_err(io_error)?;
                } else {
                    if !metadata.is_dir() {
                        return Err(error("ENOTDIR", "rmdir requires a directory"));
                    }
                    dir.remove_dir(path).map_err(io_error)?;
                }
                Ok(OwnedValue::Null)
            }
            _ => unreachable!(),
        }
    }
}
fn scan(dir: &Dir, depth: usize, total: &mut usize) -> Result<u64, String> {
    if depth > MAX_DEPTH {
        return Err(error("EOVERFLOW", "Directory nesting exceeds its limit"));
    }
    let mut size = 0u64;
    let mut count = 0;
    for entry in dir.entries().map_err(io_error)? {
        count += 1;
        *total += 1;
        if count > MAX_ENTRIES || *total > MAX_TREE_ENTRIES {
            return Err(error("EOVERFLOW", "Filesystem entry limit exceeded"));
        }
        let entry = entry.map_err(io_error)?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| error("EINVAL", "Filename is not UTF-8"))?;
        if !valid_name(&name) {
            return Err(error("EINVAL", "Unsupported filesystem name"));
        }
        let metadata = entry.metadata().map_err(io_error)?;
        regular(&metadata)?;
        if metadata.is_dir() {
            size = size.saturating_add(scan(
                &dir.open_dir_nofollow(&name).map_err(io_error)?,
                depth + 1,
                total,
            )?);
        } else {
            file_links(&open_read(dir, &name)?)?;
            if metadata.len() > MAX_FILE_BYTES {
                return Err(error("EFBIG", "File exceeds 16 MiB"));
            }
            size = size.saturating_add(metadata.len());
        }
        if size > MAX_DRIVE_BYTES {
            return Err(error("ENOSPC", "Simulated drive exceeds 64 MiB"));
        }
    }
    Ok(size)
}
fn erase(dir: &Dir, depth: usize, total: &mut usize) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(error("EOVERFLOW", "Directory nesting exceeds its limit"));
    }
    let mut count = 0;
    for entry in dir.entries().map_err(io_error)? {
        count += 1;
        *total += 1;
        if count > MAX_ENTRIES || *total > MAX_TREE_ENTRIES {
            return Err(error("EOVERFLOW", "Filesystem entry limit exceeded"));
        }
        let entry = entry.map_err(io_error)?;
        let metadata = entry.metadata().map_err(io_error)?;
        regular(&metadata)?;
        if metadata.is_dir() {
            erase(
                &dir.open_dir_nofollow(entry.file_name()).map_err(io_error)?,
                depth + 1,
                total,
            )?;
            entry.remove_dir().map_err(io_error)?;
        } else {
            file_links(&open_read(dir, entry.file_name())?)?;
            entry.remove_file().map_err(io_error)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    static FIXTURES: AtomicUsize = AtomicUsize::new(0);
    struct Fixture {
        disk: Option<Disk>,
        base: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!(
                "silicts-fs-{}-{}",
                std::process::id(),
                FIXTURES.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&base).unwrap();
            let drives = ["flash", "sd"]
                .map(|name| DriveConfig {
                    name: name.into(),
                    kind: "directory".into(),
                    filesystem: "host".into(),
                    partition: None,
                    connection: None,
                })
                .to_vec();
            Self {
                disk: Some(Disk::new(base.join("app.uvm.storage"), drives)),
                base,
            }
        }
        fn call(&mut self, operation: &str, args: Vec<OwnedValue>) -> Result<OwnedValue, String> {
            self.disk
                .as_mut()
                .unwrap()
                .execute(operation, &args, &Arc::new(AtomicBool::new(false)))
        }
        fn mount(&mut self) {
            self.call("silicts.fs.format", vec![s("flash")]).unwrap();
            self.call("silicts.fs.mount", vec![s("flash")]).unwrap();
        }
        fn open(&mut self, path: &str, flags: &str) -> NativeHandle {
            match self
                .call("silicts.fs.open", vec![s(path), s(flags)])
                .unwrap()
            {
                OwnedValue::Handle(handle) => handle,
                _ => panic!("Expected file handle"),
            }
        }
        fn volume(&self) -> PathBuf {
            self.base.join("app.uvm.storage/flash")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            self.disk.take();
            std::fs::remove_dir_all(&self.base).unwrap();
        }
    }
    fn s(value: &str) -> OwnedValue {
        OwnedValue::String(value.into())
    }
    fn h(value: NativeHandle) -> OwnedValue {
        OwnedValue::Handle(value)
    }
    fn n(value: i64) -> OwnedValue {
        OwnedValue::Number(value as f64)
    }
    fn b(value: &[u8]) -> OwnedValue {
        OwnedValue::Buffer(value.to_vec())
    }
    fn code(result: Result<OwnedValue, String>, expected: &str) {
        assert!(result.unwrap_err().starts_with(&format!("{expected}:")));
    }

    #[test]
    fn filesystem_requires_explicit_format_and_close_before_unmount() {
        let mut fixture = Fixture::new();
        code(fixture.call("silicts.fs.mount", vec![s("flash")]), "ENODEV");
        fixture.mount();
        code(fixture.call("silicts.fs.format", vec![s("flash")]), "EBUSY");
        let file = fixture.open("/flash/test", "wx+");
        fixture
            .call("silicts.fs.write", vec![h(file), b(b"persistent"), n(-1)])
            .unwrap();
        code(
            fixture.call("silicts.fs.unmount", vec![s("flash")]),
            "EBUSY",
        );
        fixture.call("silicts.fs.close", vec![h(file)]).unwrap();
        code(
            fixture.call("silicts.fs.read", vec![h(file), n(1), n(-1)]),
            "EBADF",
        );
        fixture
            .call("silicts.fs.unmount", vec![s("flash")])
            .unwrap();
        fixture.call("silicts.fs.mount", vec![s("flash")]).unwrap();
        let file = fixture.open("/flash/test", "r");
        assert_eq!(
            fixture
                .call("silicts.fs.read", vec![h(file), n(4096), n(-1)])
                .unwrap(),
            b(b"persistent")
        );
        fixture.call("silicts.fs.close", vec![h(file)]).unwrap();
        fixture
            .call("silicts.fs.unmount", vec![s("flash")])
            .unwrap();
        fixture.call("silicts.fs.format", vec![s("flash")]).unwrap();
        fixture.call("silicts.fs.mount", vec![s("flash")]).unwrap();
        code(
            fixture.call("silicts.fs.open", vec![s("/flash/test"), s("r")]),
            "ENOENT",
        );
    }

    #[test]
    fn filesystem_positioned_io_preserves_cursor_and_append_is_explicit() {
        let mut fixture = Fixture::new();
        fixture.mount();
        let file = fixture.open("/flash/file", "w+");
        assert_eq!(
            fixture
                .call("silicts.fs.write", vec![h(file), b(b"abcd"), n(-1)])
                .unwrap(),
            n(4)
        );
        fixture
            .call("silicts.fs.write", vec![h(file), b(b"X"), n(1)])
            .unwrap();
        assert_eq!(
            fixture
                .call("silicts.fs.read", vec![h(file), n(2), n(0)])
                .unwrap(),
            b(b"aX")
        );
        assert_eq!(
            fixture
                .call("silicts.fs.read", vec![h(file), n(4), n(-1)])
                .unwrap(),
            b(b"")
        );
        code(
            fixture.call(
                "silicts.fs.write",
                vec![h(file), b(b"bad"), n(MAX_FILE_BYTES as i64)],
            ),
            "EFBIG",
        );
        fixture
            .call("silicts.fs.write", vec![h(file), b(b"!"), n(-1)])
            .unwrap();
        fixture.call("silicts.fs.close", vec![h(file)]).unwrap();
        let file = fixture.open("/flash/file", "a+");
        assert_eq!(
            fixture
                .call("silicts.fs.read", vec![h(file), n(1), n(2)])
                .unwrap(),
            b(b"c")
        );
        assert_eq!(
            fixture
                .call("silicts.fs.read", vec![h(file), n(1), n(-1)])
                .unwrap(),
            b(b"a")
        );
        code(
            fixture.call("silicts.fs.write", vec![h(file), b(b"x"), n(0)]),
            "EINVAL",
        );
        fixture
            .call("silicts.fs.write", vec![h(file), b(b"z"), n(-1)])
            .unwrap();
        assert_eq!(
            fixture
                .call("silicts.fs.read", vec![h(file), n(20), n(0)])
                .unwrap(),
            b(b"aXcd!z")
        );
        code(
            fixture.call("silicts.fs.read", vec![h(file), n(4097), n(-1)]),
            "EINVAL",
        );
        let mut stale = file;
        stale.generation += 1;
        code(fixture.call("silicts.fs.sync", vec![h(stale)]), "EBADF");
    }

    #[test]
    fn filesystem_paths_and_rename_are_confined() {
        let mut fixture = Fixture::new();
        fixture.mount();
        for invalid in [
            "file",
            "/",
            "/flash/",
            "/flash/../escape",
            "/flash//file",
            "/flash/./file",
            "/flash/C:foo",
            "/flash/a\\b",
            "/flash/CON.txt",
            "/flash/NUL",
            "/flash/com1",
            "/flash/trailing.",
            "/flash/trailing ",
        ] {
            code(
                fixture.call("silicts.fs.open", vec![s(invalid), s("w")]),
                "EINVAL",
            );
        }
        fixture
            .call("silicts.fs.mkdir", vec![s("/flash/folder")])
            .unwrap();
        let file = fixture.open("/flash/folder/from", "w");
        code(
            fixture.call(
                "silicts.fs.rename",
                vec![s("/flash/folder"), s("/flash/new")],
            ),
            "EBUSY",
        );
        fixture.call("silicts.fs.close", vec![h(file)]).unwrap();
        fixture
            .call(
                "silicts.fs.rename",
                vec![s("/flash/folder/from"), s("/flash/folder/to")],
            )
            .unwrap();
        code(
            fixture.call(
                "silicts.fs.rename",
                vec![s("/flash/folder/to"), s("/sd/out")],
            ),
            "EXDEV",
        );
        code(
            fixture.call(
                "silicts.fs.rename",
                vec![s("/flash/folder/to"), s("/flash/folder")],
            ),
            "EEXIST",
        );
        assert_eq!(
            fixture
                .call("silicts.fs.readdir", vec![s("/flash/folder")])
                .unwrap(),
            s("[\"to\"]")
        );
        code(
            fixture.call("silicts.fs.rmdir", vec![s("/flash/folder")]),
            "ENOTEMPTY",
        );
        fixture
            .call("silicts.fs.unlink", vec![s("/flash/folder/to")])
            .unwrap();
        fixture
            .call("silicts.fs.rmdir", vec![s("/flash/folder")])
            .unwrap();
    }

    #[test]
    fn filesystem_hardlinks_never_truncate_outside_files() {
        let mut fixture = Fixture::new();
        fixture.mount();
        let outside = fixture.base.join("outside.txt");
        std::fs::write(&outside, b"keep").unwrap();
        std::fs::hard_link(&outside, fixture.volume().join("link")).unwrap();
        for flag in ["r", "w", "a"] {
            code(
                fixture.call("silicts.fs.open", vec![s("/flash/link"), s(flag)]),
                "EACCES",
            );
        }
        code(
            fixture.call("silicts.fs.unlink", vec![s("/flash/link")]),
            "EACCES",
        );
        fixture
            .call("silicts.fs.unmount", vec![s("flash")])
            .unwrap();
        code(
            fixture.call("silicts.fs.format", vec![s("flash")]),
            "EACCES",
        );
        assert_eq!(std::fs::read(outside).unwrap(), b"keep");
    }

    #[test]
    fn filesystem_links_cannot_escape_volume_or_format_target() {
        let mut fixture = Fixture::new();
        fixture.mount();
        let outside = fixture.base.join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("keep"), b"keep").unwrap();
        // Windows configurations without Developer Mode may deny symlink creation.
        #[cfg(windows)]
        let link = std::os::windows::fs::symlink_dir(&outside, fixture.volume().join("link"));
        #[cfg(unix)]
        let link = std::os::unix::fs::symlink(&outside, fixture.volume().join("link"));
        if let Err(error) = link {
            #[cfg(windows)]
            if error.raw_os_error() == Some(1314) {
                return;
            }
            panic!("Cannot construct link test: {error}");
        }
        code(
            fixture.call("silicts.fs.open", vec![s("/flash/link/keep"), s("w")]),
            "EACCES",
        );
        code(
            fixture.call("silicts.fs.readdir", vec![s("/flash")]),
            "EACCES",
        );
        fixture
            .call("silicts.fs.unmount", vec![s("flash")])
            .unwrap();
        code(
            fixture.call("silicts.fs.format", vec![s("flash")]),
            "EACCES",
        );
        assert_eq!(std::fs::read(outside.join("keep")).unwrap(), b"keep");
    }

    #[test]
    fn filesystem_files_entries_and_growth_are_bounded() {
        let mut fixture = Fixture::new();
        fixture.mount();
        for index in 0..MAX_FILES {
            fixture.open(&format!("/flash/{index}"), "w");
        }
        code(
            fixture.call("silicts.fs.open", vec![s("/flash/ninth"), s("w")]),
            "EMFILE",
        );
        fixture.disk.as_mut().unwrap().files.clear();
        for index in MAX_FILES..MAX_ENTRIES {
            std::fs::write(fixture.volume().join(index.to_string()), []).unwrap();
        }
        code(
            fixture.call("silicts.fs.open", vec![s("/flash/extra"), s("w")]),
            "ENOSPC",
        );
        code(
            fixture.call("silicts.fs.mkdir", vec![s("/flash/extra")]),
            "ENOSPC",
        );
        fixture
            .call("silicts.fs.unmount", vec![s("flash")])
            .unwrap();
        fixture.call("silicts.fs.format", vec![s("flash")]).unwrap();
        fixture.call("silicts.fs.mount", vec![s("flash")]).unwrap();
        for index in 0..4 {
            std::fs::File::create(fixture.volume().join(index.to_string()))
                .unwrap()
                .set_len(MAX_FILE_BYTES)
                .unwrap();
        }
        let file = fixture.open("/flash/extra", "w");
        code(
            fixture.call("silicts.fs.write", vec![h(file), b(&[1]), n(-1)]),
            "ENOSPC",
        );
        assert_eq!(
            std::fs::metadata(fixture.volume().join("extra"))
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn filesystem_full_directory_preserves_recursive_mkdir_and_rename() {
        let mut fixture = Fixture::new();
        fixture.mount();
        fixture
            .call("silicts.fs.mkdir", vec![s("/flash/existing")])
            .unwrap();
        for index in 0..MAX_ENTRIES - 1 {
            std::fs::write(fixture.volume().join(index.to_string()), []).unwrap();
        }
        // The SDK's recursive mkdir handles EEXIST by checking isDirectory().
        // It must not receive ENOSPC for a directory that already exists.
        code(
            fixture.call("silicts.fs.mkdir", vec![s("/flash/existing")]),
            "EEXIST",
        );
        assert!(
            matches!(fixture.call("silicts.fs.stat", vec![s("/flash/existing")]).unwrap(), OwnedValue::String(value) if value.contains("\"isDirectory\":true"))
        );
        fixture
            .call(
                "silicts.fs.rename",
                vec![s("/flash/0"), s("/flash/renamed")],
            )
            .unwrap();
        fixture
            .call(
                "silicts.fs.rename",
                vec![s("/flash/existing"), s("/flash/moved")],
            )
            .unwrap();
        assert_eq!(
            std::fs::read_dir(fixture.volume()).unwrap().count(),
            MAX_ENTRIES
        );
        for index in 0..MAX_ENTRIES {
            std::fs::write(fixture.volume().join("moved").join(index.to_string()), []).unwrap();
        }
        code(
            fixture.call(
                "silicts.fs.rename",
                vec![s("/flash/renamed"), s("/flash/moved/extra")],
            ),
            "ENOSPC",
        );
        fixture
            .call("silicts.fs.unlink", vec![s("/flash/moved/0")])
            .unwrap();
        fixture
            .call(
                "silicts.fs.rename",
                vec![s("/flash/renamed"), s("/flash/moved/accepted")],
            )
            .unwrap();
        assert_eq!(
            std::fs::read_dir(fixture.volume().join("moved"))
                .unwrap()
                .count(),
            MAX_ENTRIES
        );
    }

    #[test]
    fn filesystem_rename_preserves_total_entry_quota() {
        let mut fixture = Fixture::new();
        fixture.mount();
        // 64 directories plus 63 children each reaches the 4096-entry quota.
        for directory in 0..MAX_ENTRIES {
            let path = fixture.volume().join(directory.to_string());
            std::fs::create_dir(&path).unwrap();
            for file in 0..MAX_ENTRIES - 1 {
                std::fs::write(path.join(file.to_string()), []).unwrap();
            }
        }
        code(
            fixture.call("silicts.fs.mkdir", vec![s("/flash/0/new")]),
            "ENOSPC",
        );
        fixture
            .call(
                "silicts.fs.rename",
                vec![s("/flash/0/0"), s("/flash/1/moved")],
            )
            .unwrap();
        fixture
            .call(
                "silicts.fs.rename",
                vec![s("/flash/0"), s("/flash/renamed")],
            )
            .unwrap();
        assert!(fixture.volume().join("renamed").is_dir());
        assert!(fixture.volume().join("1/moved").is_file());
    }

    #[cfg(windows)]
    #[test]
    fn filesystem_windows_case_aliases_remain_busy() {
        let mut fixture = Fixture::new();
        fixture.mount();
        fixture
            .call("silicts.fs.mkdir", vec![s("/flash/folder")])
            .unwrap();
        let file = fixture.open("/flash/folder/data", "w+");
        for (operation, arguments) in [
            ("silicts.fs.unlink", vec![s("/flash/FOLDER/DATA")]),
            (
                "silicts.fs.rename",
                vec![s("/flash/FOLDER/DATA"), s("/flash/new")],
            ),
            (
                "silicts.fs.rename",
                vec![s("/flash/FOLDER"), s("/flash/new")],
            ),
            ("silicts.fs.rmdir", vec![s("/flash/FOLDER")]),
        ] {
            code(fixture.call(operation, arguments), "EBUSY");
        }
        fixture.call("silicts.fs.close", vec![h(file)]).unwrap();
        fixture
            .call("silicts.fs.unlink", vec![s("/flash/FOLDER/DATA")])
            .unwrap();
        fixture
            .call("silicts.fs.rmdir", vec![s("/flash/FOLDER")])
            .unwrap();
    }
}
