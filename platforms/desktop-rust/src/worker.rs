// uVM simulator execution worker. Project license not yet selected.
// Runtime and its Rc-backed resources are constructed and owned on this thread.
use super::load_package;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use uvm_runtime::{ExecutionControl, Runtime};

struct Request {
    generation: u64,
    command: String,
    control: ExecutionControl,
}

struct Mailbox {
    pending: Option<Request>,
    control: ExecutionControl,
    closed: bool,
}

pub(super) struct Reply {
    pub generation: u64,
    pub command: String,
    pub result: Result<String, String>,
}

pub(super) struct Worker {
    mailbox: Arc<(Mutex<Mailbox>, Condvar)>,
    replies: mpsc::Receiver<Reply>,
    thread: Option<JoinHandle<()>>,
    generation: u64,
    busy: bool,
    disconnected: bool,
}

impl Worker {
    pub fn start(path: PathBuf, budget: u64, description: String) -> Result<Self, String> {
        let control = ExecutionControl::default();
        let mailbox = Arc::new((
            Mutex::new(Mailbox {
                pending: None,
                control: control.clone(),
                closed: false,
            }),
            Condvar::new(),
        ));
        // Replies are bounded independently of application logs and UART queues.
        let (send, replies) = mpsc::sync_channel(4);
        let shared = mailbox.clone();
        let thread = thread::Builder::new()
            .name("uvm-application".into())
            .spawn(move || run(path, budget, description, control, shared, send))
            .map_err(|error| format!("Cannot start application worker: {error}"))?;
        Ok(Self {
            mailbox,
            replies,
            thread: Some(thread),
            generation: 0,
            busy: true,
            disconnected: false,
        })
    }

    pub fn busy(&self) -> bool {
        self.busy
    }

    pub fn command(&mut self, command: &str) -> Result<(), String> {
        let interrupt = matches!(command, "reset" | "dispose");
        if self.busy && !interrupt {
            return Err("Application is busy; wait for completion or use Stop/Reset".into());
        }
        let (lock, ready) = &*self.mailbox;
        let mut mailbox = lock.lock().map_err(|_| "Application worker lock failed")?;
        if mailbox.closed {
            return Err("Application worker is closed".into());
        }
        if interrupt {
            // The old token remains cancelled forever. A reset's new token is
            // installed only after the worker has unwound the old execution.
            mailbox.control.cancel();
        }
        if command == "reset" {
            mailbox.control = ExecutionControl::default();
        }
        self.generation = self.generation.wrapping_add(1);
        mailbox.pending = Some(Request {
            generation: self.generation,
            command: command.into(),
            control: mailbox.control.clone(),
        });
        self.busy = true;
        ready.notify_one();
        Ok(())
    }

    pub fn poll(&mut self) -> Result<Option<Reply>, String> {
        if self.disconnected {
            return Ok(None);
        }
        loop {
            match self.replies.try_recv() {
                Ok(reply) if reply.generation == self.generation => {
                    self.busy = false;
                    return Ok(Some(reply));
                }
                Ok(_) => {} // A stopped/reset execution cannot overwrite its successor.
                Err(mpsc::TryRecvError::Empty) => return Ok(None),
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.busy = false;
                    self.disconnected = true;
                    if let Ok(mut mailbox) = self.mailbox.0.lock() {
                        mailbox.closed = true;
                    }
                    return Err("Application worker stopped unexpectedly".into());
                }
            }
        }
    }

    pub fn close(&mut self) {
        let (lock, ready) = &*self.mailbox;
        if let Ok(mut mailbox) = lock.lock() {
            mailbox.control.cancel();
            mailbox.closed = true;
            mailbox.pending = None;
            ready.notify_one();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        self.busy = false;
        self.disconnected = true;
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.close();
    }
}

type Shared = Arc<(Mutex<Mailbox>, Condvar)>;

fn closed(shared: &Shared) -> bool {
    shared.0.lock().map_or(true, |mailbox| mailbox.closed)
}

fn reply(shared: &Shared, send: &mpsc::SyncSender<Reply>, mut reply: Reply) -> bool {
    loop {
        if closed(shared) {
            return false;
        }
        match send.try_send(reply) {
            Ok(()) => return true,
            Err(mpsc::TrySendError::Disconnected(_)) => return false,
            Err(mpsc::TrySendError::Full(value)) => {
                reply = value;
                // Closing must never block behind an undrained UI reply queue.
                thread::sleep(Duration::from_millis(1));
            }
        }
    }
}

fn run(
    path: PathBuf,
    budget: u64,
    description: String,
    control: ExecutionControl,
    shared: Shared,
    send: mpsc::SyncSender<Reply>,
) {
    let mounted = load_package(&path).and_then(|package| {
        if package.description_json() != description {
            return Err("Package metadata changed while opening; reopen the simulator".into());
        }
        Runtime::new_controlled(package, budget, control)
    });
    let mut runtime = match mounted {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = reply(
                &shared,
                &send,
                Reply {
                    generation: 0,
                    command: "startup".into(),
                    result: Err(error),
                },
            );
            return;
        }
    };
    let mut generation = 0;
    if !reply(
        &shared,
        &send,
        Reply {
            generation,
            command: "startup".into(),
            result: runtime.snapshot_json(),
        },
    ) {
        return;
    }
    loop {
        let (lock, ready) = &*shared;
        let mut mailbox = match lock.lock() {
            Ok(mailbox) => mailbox,
            Err(_) => break,
        };
        if mailbox.closed {
            break;
        }
        if mailbox.pending.is_none() {
            mailbox = match ready.wait_timeout(mailbox, Duration::from_millis(10)) {
                Ok((mailbox, _)) => mailbox,
                Err(_) => break,
            };
        }
        if mailbox.closed {
            break;
        }
        let request = mailbox.pending.take();
        drop(mailbox);
        if let Some(request) = request {
            generation = request.generation;
            if request.command == "reset" {
                runtime.set_execution_control(request.control);
            }
            let result = if runtime.is_faulted()
                && !matches!(request.command.as_str(), "reset" | "dispose")
            {
                // A watchdog may expire between the UI's last poll and this
                // command. Deliver its diagnostic with the current generation
                // instead of replacing it with a generic disposed-state error.
                runtime.snapshot_json()
            } else {
                let result = runtime
                    .command(&request.command)
                    .ok_or_else(|| "Runtime session ended".into());
                if runtime.is_faulted() {
                    runtime.snapshot_json()
                } else {
                    result
                }
            };
            if !reply(
                &shared,
                &send,
                Reply {
                    generation,
                    command: request.command,
                    result,
                },
            ) {
                break;
            }
        }
        if runtime.poll_events()
            && !reply(
                &shared,
                &send,
                Reply {
                    generation,
                    command: "events".into(),
                    result: runtime.snapshot_json(),
                },
            )
        {
            break;
        }
    }
    // Disposal is performed on the owner thread, after active code unwinds.
    let _ = runtime.command("dispose");
}
