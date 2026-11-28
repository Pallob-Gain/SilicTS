"""uVM desktop byte transports. Project license not yet selected.

Transport threads only move bytes. All application instructions run in Rust.
"""

import os
import re
import socket
import threading

from posix_pty import PosixPtyStream


MAX_RX_BYTES = 4096
MAX_TX_BYTES = 65536
MAX_INPUT_CHUNK = 256
HOST_OS = os.name


class SetupRequiredError(ValueError):
    """The host cannot create a native serial device without external setup."""


def _normalize_endpoint(endpoint):
    if not isinstance(endpoint, str):
        raise ValueError("Serial endpoint must be a string")
    if endpoint.lower() in ("auto", "pty"):
        return endpoint.lower()
    if re.fullmatch(r"tcp:[0-9]{1,5}", endpoint, re.IGNORECASE):
        number = int(endpoint[4:])
        if number > 65535:
            raise ValueError("TCP port must be from 0 to 65535")
        return f"tcp:{number}"
    if re.fullmatch(r"COM[1-9][0-9]{0,3}(?::COM[1-9][0-9]{0,3})?", endpoint, re.IGNORECASE):
        ports = endpoint.upper().split(":")
        if len(ports) == 2 and ports[0] == ports[1]:
            raise ValueError("Simulator and monitor COM ports must be different")
        return ":".join(ports)
    raise ValueError("Serial endpoint must be auto, pty, COM11:COM12, COM11, or explicit tcp:9001")


def parse_mapping(value):
    match = re.fullmatch(r"UART([0-2])=(.+)", value, re.IGNORECASE) if isinstance(value, str) else None
    if not match:
        raise ValueError("Serial mapping must be UART1=auto, UART1=pty, or UART1=COM11:COM12; TCP requires explicit UART1=tcp:9001")
    return int(match[1]), _normalize_endpoint(match[2])


class SerialBridge:
    """Bounded native serial bytes; TCP is available only by explicit selection."""

    def __init__(self, descriptor, endpoint="auto"):
        endpoint = _normalize_endpoint(endpoint)
        self.descriptor = descriptor
        self.endpoint = endpoint
        if endpoint == "auto":
            if HOST_OS != "posix":
                raise SetupRequiredError("Native serial setup required: select an existing virtual COM pair, such as COM11:COM12 (simulator:monitor). Windows needs an installed virtual COM driver; no device or TCP fallback was opened.")
            endpoint = "pty"
        self.kind = "pty" if endpoint == "pty" else "tcp" if endpoint.startswith("tcp:") else "com"
        if self.kind == "pty" and HOST_OS != "posix":
            raise ValueError("PTY devices require a POSIX host such as Linux; on Windows select an existing virtual COM pair")
        if self.kind == "com" and HOST_OS != "nt":
            raise ValueError("COM endpoints require Windows; on POSIX use auto or pty")
        self.simulator_endpoint = None
        self.monitor_endpoint = None
        self.rx = bytearray()
        self.tx = bytearray()
        self.lock = threading.Lock()
        self.stopped = threading.Event()
        self.ready = threading.Event()
        self.error = None
        self.cleanup_error = None
        self.status = "Opening"
        self.received = 0
        self.sent = 0
        self.listener = None
        self.stream = None
        self.address = None
        self.serial_module = None
        if self.kind == "tcp":
            port = int(endpoint[4:])
            self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                    self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                self.listener.bind(("127.0.0.1", port))
                self.listener.listen(1)
                self.listener.setblocking(False)
                self.address = self.listener.getsockname()
                self.simulator_endpoint = f"{self.address[0]}:{self.address[1]}"
                self.monitor_endpoint = self.simulator_endpoint
                self.status = "Listening for a TCP client"
                self.ready.set()
            except BaseException:
                self.listener.close()
                raise
        elif self.kind == "pty":
            self.stream = PosixPtyStream()
            self.simulator_endpoint = "PTY master"
            self.monitor_endpoint = self.stream.monitor_endpoint
            self.status = f"PTY ready; open {self.monitor_endpoint} in a serial monitor"
            self.ready.set()
        else:
            ports = endpoint.split(":")
            self.simulator_endpoint = ports[0]
            self.monitor_endpoint = ports[1] if len(ports) == 2 else None
            try:
                import serial
                if not hasattr(serial, "Serial"):
                    raise ImportError("The installed serial module is not pyserial")
            except ImportError as error:
                raise ValueError("COM mode needs pyserial. Install platforms/desktop/requirements.txt with the simulator's Python.") from error
            self.serial_module = serial
        self.worker = threading.Thread(target=self._run, name=f"uvm-UART{descriptor['port']}", daemon=True)
        try:
            self.worker.start()
        except BaseException:
            self.ready.clear()
            self.stopped.set()
            for resource in (self.stream, self.listener):
                if resource is not None:
                    resource.close()
            raise

    def enqueue(self, data):
        with self.lock:
            if self.stopped.is_set() or self.error:
                raise ValueError(self.error or "Serial endpoint is closed")
            if len(data) > MAX_TX_BYTES - len(self.tx):
                raise ValueError("Serial transmit queue is full; reconnect or reset")
            self.tx.extend(data)

    def take_input(self):
        with self.lock:
            data = bytes(self.rx[:MAX_INPUT_CHUNK])
            del self.rx[:len(data)]
            return data

    def _run(self):
        try:
            if self.kind == "com":
                config = self.descriptor
                self.stream = self.serial_module.Serial(
                    port=self.simulator_endpoint, baudrate=config["baudRate"], bytesize=config["dataBits"],
                    parity={"none": "N", "odd": "O", "even": "E"}[config["parity"]],
                    stopbits=config["stopBits"], timeout=0, write_timeout=0.1,
                    xonxoff=False, rtscts=False, dsrdtr=False,
                )
                self.status = f"COM connected; open {self.monitor_endpoint or 'the paired port'} in a serial monitor"
                if not self.stopped.is_set():
                    self.ready.set()
            while not self.stopped.is_set():
                if self.listener is not None and self.stream is None:
                    try:
                        self.stream, _ = self.listener.accept()
                        self.stream.setblocking(False)
                        self.status = "TCP client connected"
                    except BlockingIOError:
                        self.stopped.wait(0.01)
                        continue
                with self.lock:
                    available = MAX_RX_BYTES - len(self.rx)
                    outgoing = bytes(self.tx[:4096])
                try:
                    if available:
                        incoming = self.stream.recv(min(MAX_INPUT_CHUNK, available)) if self.listener is not None else self.stream.read(min(MAX_INPUT_CHUNK, available))
                        if not incoming and self.listener is not None:
                            self._disconnect_client()
                            continue
                        if incoming:
                            with self.lock:
                                self.rx.extend(incoming)
                                self.received += len(incoming)
                    elif self.kind == "com" and self.stream.in_waiting:
                        raise ValueError("Serial receive queue is full; reset the application")
                except BlockingIOError:
                    pass
                except (ConnectionResetError, ConnectionAbortedError):
                    if self.listener is None:
                        raise
                    self._disconnect_client()
                    continue
                if outgoing:
                    try:
                        count = self.stream.send(outgoing) if self.listener is not None else self.stream.write(outgoing)
                    except BlockingIOError:
                        count = 0
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        if self.listener is None:
                            raise
                        self._disconnect_client()
                        continue
                    if not isinstance(count, int) or not 0 <= count <= len(outgoing):
                        raise ValueError("Invalid serial write result")
                    with self.lock:
                        del self.tx[:count]
                        self.sent += count
                self.stopped.wait(0.005)
        except Exception as error:
            if not self.stopped.is_set():
                self.error = str(error)
                self.status = f"Disconnected: {error}"
        finally:
            self.ready.clear()
            self.stopped.set()
            for resource in (self.stream, self.listener):
                if resource is not None:
                    try:
                        resource.close()
                    except Exception as error:
                        self.cleanup_error = f"Could not close serial endpoint: {error}"
                        self.error = self.error or self.cleanup_error
                        self.status = self.cleanup_error
            with self.lock:
                self.rx.clear()
                self.tx.clear()

    def _disconnect_client(self):
        self.stream.close()
        self.stream = None
        with self.lock:
            self.rx.clear()
            self.tx.clear()
        self.status = "Client disconnected; listening for a new client"

    def close(self):
        self.ready.clear()
        self.stopped.set()
        stream = self.stream
        if stream is not None and self.listener is None:
            for method in ("cancel_read", "cancel_write"):
                try:
                    getattr(stream, method, lambda: None)()
                except (OSError, ValueError):
                    pass
        self.worker.join(timeout=1)
        if self.worker.is_alive() and stream is not None:
            try:
                stream.close()
            except Exception as error:
                self.cleanup_error = f"Could not close serial endpoint: {error}"
            self.worker.join(timeout=1)
        if self.worker.is_alive():
            raise ValueError("Serial driver did not stop within the shutdown timeout")
        if self.cleanup_error:
            raise ValueError(self.cleanup_error)

