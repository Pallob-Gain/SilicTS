"""uVM application console view. Project license not yet selected."""

from collections import deque
import tkinter as tk
from tkinter import ttk


MAX_CONSOLE_LINES = 256
MAX_CONSOLE_CHARS = 65536


class ConsolePanel:
    def __init__(self, parent, palette):
        self.lines = deque()
        self.levels = deque()
        self.frame = tk.Frame(parent, background=palette["panel"])
        header = tk.Frame(self.frame, background=palette["panel"])
        header.pack(fill="x", padx=12, pady=(8, 4))
        tk.Label(
            header, text="Console", background=palette["panel"],
            foreground=palette["text"], font=("Segoe UI", 11, "bold"),
        ).pack(side="left")
        self.hint = tk.Label(
            header, text="No output yet. Use console.log(...) or console.error(...).",
            background=palette["panel"], foreground=palette["muted"],
            font=("Segoe UI", 9), anchor="w",
        )
        self.hint.pack(side="left", padx=16)
        self.clear_button = tk.Button(
            header, text="Clear console", command=self.clear,
            background=palette["border"], foreground=palette["text"], relief="flat",
            activebackground="#425873", activeforeground=palette["text"], padx=12, pady=4,
        )
        self.clear_button.pack(side="right")
        body = tk.Frame(self.frame, background=palette["panel"])
        body.pack(fill="both", expand=True)
        scrollbar = ttk.Scrollbar(body, orient="vertical")
        scrollbar.pack(side="right", fill="y")
        self.text = tk.Text(
            body, background=palette["panel"], foreground=palette["text"],
            insertbackground=palette["text"], relief="flat", wrap="word",
            font=("Consolas", 10), padx=12, pady=6, state="disabled",
            yscrollcommand=scrollbar.set, height=6,
        )
        self.text.pack(fill="both", expand=True)
        self.text.tag_configure("error", foreground=palette["error"])
        scrollbar.configure(command=self.text.yview)

    @staticmethod
    def prepare(snapshot):
        """Validate a command's logs before applying any part of its snapshot."""
        logs = snapshot.get("logs", [])
        if not isinstance(logs, list) or len(logs) > MAX_CONSOLE_LINES or any(not isinstance(line, str) for line in logs):
            raise ValueError("Invalid runtime log list")
        if sum(len(line) for line in logs) > MAX_CONSOLE_CHARS:
            raise ValueError("Runtime logs exceed the console command limit")
        levels = snapshot.get("logLevels", ["log"] * len(logs))
        if not isinstance(levels, list) or len(levels) != len(logs) or any(level not in ("log", "error") for level in levels):
            raise ValueError("Invalid runtime log levels")
        return logs, levels

    @staticmethod
    def prepare_failure(snapshot):
        faulted = snapshot.get("faulted", False)
        failure = snapshot.get("failure")
        if type(faulted) is not bool:
            raise ValueError("Invalid application fault state")
        if not faulted:
            if failure is not None:
                raise ValueError("Healthy application contains a failure")
            return None
        if snapshot.get("disposed") is not True or not isinstance(failure, dict):
            raise ValueError("Panicked application has active resources or no failure")
        if any(snapshot.get(field) for field in ("states", "widgets", "gpio", "serial", "serialTx")):
            raise ValueError("Panicked application still has active resources")
        if failure.get("kind") not in ("exception", "runtime") or failure.get("phase") not in ("startup", "click", "serial", "binding"):
            raise ValueError("Invalid application failure kind or phase")
        for field in ("name", "message", "function"):
            if not isinstance(failure.get(field), str) or len(failure[field]) > MAX_CONSOLE_CHARS:
                raise ValueError(f"Invalid application failure {field}")
        if type(failure.get("pc")) is not int or not 0 <= failure["pc"] <= 65535:
            raise ValueError("Invalid application failure instruction")
        return failure

    def append_failure(self, failure):
        if failure["kind"] == "runtime":
            description = "Runtime error"
        elif failure["name"] == "Error":
            description = "Uncaught Error"
        else:
            description = "Uncaught throw"
        function = " ".join(failure["function"].splitlines())
        context = f"\n  in {function} ({failure['phase']})"
        prefix = f"PANIC: {description}: "
        # Keep the panic marker and context even when a thrown message is huge.
        context = context[:256]
        message = failure["message"][:MAX_CONSOLE_CHARS - len(prefix) - len(context) - 2]
        message = "\n".join(message.splitlines()[:MAX_CONSOLE_LINES - 2])
        self.append([prefix + message + context], levels=["error"])

    def append(self, logs, *, levels=None, reset=False):
        if not logs and not reset:
            return
        follow = reset or not self.lines or self.text.yview()[1] >= 0.999
        position = self.text.yview()[0]
        if reset:
            self.lines.clear()
            self.levels.clear()
        for message, level in zip(logs, levels if levels is not None else ["log"] * len(logs)):
            for line in message.splitlines() or [""]:
                self.lines.append(line)
                self.levels.append(level)
                while len(self.lines) > MAX_CONSOLE_LINES:
                    self.lines.popleft()
                    self.levels.popleft()
        while self.lines and sum(len(line) + 1 for line in self.lines) > MAX_CONSOLE_CHARS:
            if len(self.lines) == 1:
                self.lines[0] = self.lines[0][-(MAX_CONSOLE_CHARS - 1):]
                break
            self.lines.popleft()
            self.levels.popleft()
        self._refresh()
        if follow:
            self.text.see("end")
        else:
            self.text.yview_moveto(position)

    def _refresh(self):
        self.text.configure(state="normal")
        self.text.delete("1.0", "end")
        self.text.insert("1.0", "\n".join(self.lines))
        for index, level in enumerate(self.levels, start=1):
            if level == "error":
                self.text.tag_add("error", f"{index}.0", f"{index}.end")
        self.text.configure(state="disabled")
        self.hint.configure(text="Application output" if self.lines else "No output yet. Use console.log(...) or console.error(...).")

    def clear(self):
        self.lines.clear()
        self.levels.clear()
        self._refresh()
