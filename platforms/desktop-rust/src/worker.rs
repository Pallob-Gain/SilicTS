// uVM simulator execution worker. Project license not yet selected.
// Runtime and its Rc-backed resources are constructed and owned on this thread.
use super::load_package;
use std::collections::BTreeMap;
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
    canvas_acks: BTreeMap<usize, (u64, u64)>,
    control: ExecutionControl,
    closed: bool,
    /// A worker thread completed one of the owner's joins or Promise waits.
    woken: bool,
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
    pub fn start_with_audio(
        path: PathBuf,
        budget: u64,
        description: String,
        audio: crate::audio::Settings,
    ) -> Result<Self, String> {
        let control = ExecutionControl::default();
        let mailbox = Arc::new((
            Mutex::new(Mailbox {
                pending: None,
                canvas_acks: BTreeMap::new(),
                control: control.clone(),
                woken: false,
                closed: false,
            }),
            Condvar::new(),
        ));
        // Replies are bounded independently of application logs and UART queues.
        let (send, replies) = mpsc::sync_channel(4);
        let shared = mailbox.clone();
        let thread = thread::Builder::new()
            .name("uvm-application".into())
            .spawn(move || run(path, budget, description, control, shared, send, audio))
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

    /// Renderer acknowledgements are owner-thread messages, not application
    /// commands: they neither execute callbacks nor change the busy generation.
    pub fn acknowledge_canvas(
        &mut self,
        generation: u64,
        values: &[(usize, u64)],
    ) -> Result<(), String> {
        if generation != self.generation {
            return Ok(());
        }
        let (lock, ready) = &*self.mailbox;
        let mut mailbox = lock.lock().map_err(|_| "Application worker lock failed")?;
        if mailbox.closed {
            return Ok(());
        }
        if values.len() > 4096 || values.iter().any(|(id, _)| *id >= 4096) {
            return Err("Invalid Canvas acknowledgement table".into());
        }
        for &(id, through) in values {
            let entry = mailbox
                .canvas_acks
                .entry(id)
                .or_insert((generation, through));
            if entry.0 != generation {
                *entry = (generation, through);
            } else {
                entry.1 = entry.1.max(through);
            }
        }
        ready.notify_one();
        Ok(())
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
            mailbox.canvas_acks.clear();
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
            mailbox.canvas_acks.clear();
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
    audio: crate::audio::Settings,
) {
    let mounted = load_package(&path).and_then(|package| {
        if package.description_json() != description {
            return Err("Package metadata changed while opening; reopen the simulator".into());
        }
        let provider = if audio.enabled {
            package
                .hardware()
                .and_then(|hardware| hardware.audio.clone())
                .map(|config| {
                    std::rc::Rc::new(std::cell::RefCell::new(crate::audio::Service::new(
                        config, audio,
                    ))) as uvm_runtime::host_services::Shared
                })
        } else {
            None
        };
        if let Some(provider) = provider {
            uvm_runtime::host_services::with_provider(provider, || {
                Runtime::new_controlled(package, budget, control)
            })
        } else {
            Runtime::new_controlled(package, budget, control)
        }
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
    // Workers end the idle wait below when they complete an owner join or
    // Promise wait, so it settles now rather than after up to 10 ms.
    {
        let shared = shared.clone();
        runtime.set_thread_wake(Arc::new(move || {
            if let Ok(mut mailbox) = shared.0.lock() {
                mailbox.woken = true;
                shared.1.notify_all();
            }
        }));
    }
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
    // Animation frames run at most 60 times a second; the window renders the
    // reply that carries their drawing as one frame.
    let mut frame_started = std::time::Instant::now();
    loop {
        // Wake in time for a requested animation frame.
        let wait = if runtime.has_animation_frames() {
            Duration::from_micros(16_667)
                .saturating_sub(frame_started.elapsed())
                .clamp(Duration::from_millis(1), Duration::from_millis(10))
        } else {
            Duration::from_millis(10)
        };
        let (lock, ready) = &*shared;
        let mut mailbox = match lock.lock() {
            Ok(mailbox) => mailbox,
            Err(_) => break,
        };
        if mailbox.closed {
            break;
        }
        if mailbox.pending.is_none() && mailbox.canvas_acks.is_empty() && !mailbox.woken {
            mailbox = match ready.wait_timeout(mailbox, wait) {
                Ok((mailbox, _)) => mailbox,
                Err(_) => break,
            };
        }
        mailbox.woken = false;
        if mailbox.closed {
            break;
        }
        let request = mailbox.pending.take();
        let canvas_acks = std::mem::take(&mut mailbox.canvas_acks);
        drop(mailbox);
        // Apply acknowledgements before subsequent application work can enqueue
        // another frame. Old generations may never release a reset's new queue.
        for (id, (ack_generation, through)) in canvas_acks {
            if ack_generation != generation || runtime.is_faulted() {
                continue;
            }
            if let Err(error) = runtime.acknowledge_canvas(id, through) {
                if !reply(
                    &shared,
                    &send,
                    Reply {
                        generation,
                        command: "canvas-ack".into(),
                        result: Err(error),
                    },
                ) {
                    return;
                }
            }
        }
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
        if runtime.has_animation_frames()
            && frame_started.elapsed() >= Duration::from_micros(16_667)
        {
            frame_started = std::time::Instant::now();
            if runtime.animation_frame()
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
    }
    // Disposal is performed on the owner thread, after active code unwinds.
    let _ = runtime.command("dispose");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canvas_acknowledgements_coalesce_without_changing_application_commands() {
        let (_send, replies) = mpsc::channel();
        let mut worker = Worker {
            mailbox: Arc::new((
                Mutex::new(Mailbox {
                    pending: None,
                    canvas_acks: BTreeMap::new(),
                    control: ExecutionControl::default(),
                    closed: false,
                    woken: false,
                }),
                Condvar::new(),
            )),
            replies,
            thread: None,
            generation: 7,
            busy: true,
            disconnected: false,
        };
        worker
            .acknowledge_canvas(7, &[(2, 4), (2, 9), (3, 5)])
            .unwrap();
        worker.acknowledge_canvas(7, &[(2, 6)]).unwrap();
        worker.acknowledge_canvas(6, &[(4, 100)]).unwrap();
        {
            let mailbox = worker.mailbox.0.lock().unwrap();
            assert_eq!(mailbox.canvas_acks.get(&2), Some(&(7, 9)));
            assert_eq!(mailbox.canvas_acks.get(&3), Some(&(7, 5)));
            assert_eq!(mailbox.canvas_acks.len(), 2);
            assert!(mailbox.pending.is_none());
        }
        assert!(worker.busy);
        assert_eq!(worker.generation, 7);
        assert!(worker.acknowledge_canvas(7, &[(4096, 1)]).is_err());
        worker.command("reset").unwrap();
        assert_eq!(worker.generation, 8);
        assert!(worker.mailbox.0.lock().unwrap().canvas_acks.is_empty());
        worker.acknowledge_canvas(7, &[(2, 100)]).unwrap();
        assert!(worker.mailbox.0.lock().unwrap().canvas_acks.is_empty());
        worker.acknowledge_canvas(8, &[(2, 1)]).unwrap();
        assert_eq!(
            worker.mailbox.0.lock().unwrap().canvas_acks.get(&2),
            Some(&(8, 1))
        );
        worker.close();
        assert!(worker.mailbox.0.lock().unwrap().canvas_acks.is_empty());
    }
}
