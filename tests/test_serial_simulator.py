"""uVM serial GUI integration. Compiled bytecode and native windows; all are closed."""

import copy
import gc
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
import unittest
from types import SimpleNamespace
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "platforms" / "desktop"))
import simulator
import serial_panel
import serial_bridge


class FakeComStream:
    """A byte sink for native-driver open/retry tests; no TCP listener involved."""
    def __init__(self):
        self.written = bytearray()
        self.in_waiting = 0
        self.closed = False

    def read(self, _size):
        return b""

    def write(self, data):
        self.written.extend(data)
        return len(data)

    def close(self):
        self.closed = True


class SerialSimulatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target"))
        cls.runtime = target / "debug" / ("uvm-runtime.exe" if os.name == "nt" else "uvm-runtime")
        if not cls.runtime.is_file():
            raise unittest.SkipTest("Build the Rust host with cargo build --workspace first")
        (ROOT / "out").mkdir(exist_ok=True)
        cls.temporary = tempfile.TemporaryDirectory(prefix="serial-gui-", dir=ROOT / "out")
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.package = Path(cls.temporary.name) / "echo.uvm"
        cls.compile(ROOT / "examples" / "serial" / "src" / "main.ts", cls.package)

    @classmethod
    def compile(cls, source, output):
        result = subprocess.run(
            ["node", "tools/uvm.mjs", "build", str(source), "--target", "uvm-esp32s3-reference", "-o", str(output)],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode:
            raise AssertionError(result.stderr)

    def mount(self, package=None, *, mappings=None):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.root.attributes("-alpha", 0)
        self.app = None
        self.clients = []
        self.serial_fds = []
        self.addCleanup(self.cleanup)
        transport, snapshot = simulator.start_runtime(self.runtime, package or self.package)
        self.transport = transport
        self.app = simulator.Simulator(
            self.root, self.runtime, package or self.package,
            transport=transport, initial_snapshot=snapshot, allow_headless_gui=True,
            serial_mappings=mappings,
        )
        self.root.deiconify()
        self.pump(lambda: self.app.last_snapshot is not None)

    def cleanup(self):
        for client in self.clients:
            client.close()
        for descriptor in self.serial_fds:
            os.close(descriptor)
        if self.app is not None:
            bridges = list(self.app.serial_panel.bridges.values())
            self.app.close()
            self.assertTrue(all(not bridge.worker.is_alive() for bridge in bridges))
            self.assertIsNotNone(self.transport.process.poll())
            self.assertTrue(all(not thread.is_alive() for thread in self.transport.readers))
        else:
            if hasattr(self, "transport"):
                self.transport.close()
            self.root.destroy()
        self.app = None
        self.root = None
        gc.collect()

    def pump(self, predicate, timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.root.update()
            if predicate():
                return
            time.sleep(0.005)
        self.fail("Simulator condition timed out")

    def connect(self):
        bridge = self.app.serial_panel.bridges[1]
        client = socket.create_connection(bridge.address, timeout=1)
        client.setblocking(False)
        self.clients.append(client)
        return client

    def receive(self, client, expected):
        received = bytearray()
        def ready():
            try:
                received.extend(client.recv(65536))
            except BlockingIOError:
                pass
            return len(received) >= len(expected)
        self.pump(ready)
        self.assertEqual(bytes(received), expected)
        self.pump(lambda: self.app.pending is None)

    def test_tcp_client_exchanges_binary_bytes_with_compiled_callback_and_lifecycle(self):
        self.mount(mappings={1: "tcp:0"})
        self.assertEqual(self.package.read_bytes()[:4], b"UVM7")
        uart = self.app.last_snapshot["application"]["uarts"][0]
        self.assertIsNone(uart["onReadable"])
        self.assertIs(type(uart["onData"]), int)
        self.assertTrue(self.app.hardware_only)
        self.assertEqual(self.app.inspector_tabs.select(), str(self.app.serial_panel.tab))
        self.assertTrue(self.app.console_text.winfo_ismapped())
        self.assertEqual(self.app.serial_panel.bridges[1].kind, "tcp")
        self.assertIn("not an OS serial device", self.app.serial_panel.rows[1]["transport"].get())
        client = self.connect()
        self.receive(client, b"SilicTS serial ready\r\n")
        payload = bytes(range(256))
        client.sendall(payload)
        self.receive(client, payload)
        self.assertIn("Serial echo received", self.app.console_text.get("1.0", "end-1c"))
        self.assertEqual(self.app.last_snapshot["serial"][0]["rxPending"], 0)
        self.assertTrue(self.app.command("snapshot"))
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(self.app.last_snapshot["serialTx"], [])
        with self.assertRaises(BlockingIOError):
            client.recv(1)
        old_bridge = self.app.serial_panel.bridges[1]
        self.assertTrue(self.app.command("reset"))
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(old_bridge.worker.is_alive())
        self.assertIsNot(self.app.serial_panel.bridges[1], old_bridge)
        replacement = self.connect()
        self.receive(replacement, b"SilicTS serial ready\r\n")
        self.assertTrue(self.app.command("dispose"))
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(self.app.serial_panel.bridges, {})
        self.assertEqual(self.app.last_snapshot["serial"], [])

    def test_callback_fault_closes_endpoint_and_requires_reset(self):
        source = Path(self.temporary.name) / "fault.ts"
        source.write_text("import { uart } from '@uvm/hardware'; const port = uart.open({port:'UART1',pins:{tx:17,rx:18}}); port.onReadable(() => { port.write('never delivered'); while (true) {} });", encoding="utf-8")
        package = source.with_suffix(".uvm")
        self.compile(source, package)
        self.mount(package, mappings={1: "tcp:0"})
        bridge = self.app.serial_panel.bridges[1]
        client = self.connect()
        client.sendall(b"x")
        with mock.patch.object(simulator.sys, "stderr"):
            self.pump(lambda: self.app.faulted)
        self.assertFalse(bridge.worker.is_alive())
        self.assertEqual(self.app.serial_panel.bridges, {})
        self.assertIn("budget", self.app.last_snapshot["failure"]["message"])
        self.assertIn("PANIC:", self.app.console_text.get("1.0", "end-1c"))
        self.assertEqual(client.recv(65536), b"")
        self.assertFalse(self.app.command("serial 1 78"))

    def test_malformed_serial_snapshots_never_reach_external_transport(self):
        self.mount(mappings={1: "tcp:0"})
        variants = []
        for value in ([{"port": 2, "data": "78"}], [{"port": 1, "data": "0"}], [{"port": 1, "data": "gg"}], [{"port": 1, "data": "00" * 65537}]):
            snapshot = copy.deepcopy(self.app.last_snapshot)
            snapshot["serialTx"] = value
            variants.append(snapshot)
        missing = copy.deepcopy(self.app.last_snapshot)
        missing["serial"] = []
        variants.append(missing)
        for handler in (-1, 4096, True, "1"):
            snapshot = copy.deepcopy(self.app.last_snapshot)
            snapshot["application"]["uarts"][0]["onData"] = handler
            variants.append(snapshot)
        both_callbacks = copy.deepcopy(self.app.last_snapshot)
        both_callbacks["application"]["uarts"][0]["onReadable"] = 1
        variants.append(both_callbacks)
        bridge = self.app.serial_panel.bridges[1]
        with mock.patch.object(bridge, "enqueue") as send:
            for snapshot in variants:
                with self.assertRaises(simulator.SimulatorError):
                    self.app.accept(snapshot)
            send.assert_not_called()

    def test_windows_default_waits_for_explicit_pair_and_flushes_startup_without_tcp(self):
        pairs = [{"simulator": "COM11", "monitor": "COM12", "provider": "com0com"}]
        provider = SimpleNamespace(list_windows_pairs=mock.Mock(return_value=pairs))
        bridge = SimpleNamespace(
            kind="com", endpoint="COM11:COM12", simulator_endpoint="COM11", monitor_endpoint="COM12",
            status="COM connected", received=0, sent=0, error=None,
            enqueue=mock.Mock(), take_input=mock.Mock(return_value=b""), close=mock.Mock(),
            worker=mock.Mock(), ready=threading.Event(),
        )
        bridge.ready.set()
        bridge.worker.is_alive.return_value = True
        bridge.close.side_effect = lambda: bridge.worker.is_alive.configure_mock(return_value=False)
        with mock.patch.object(serial_panel, "WINDOWS", True), mock.patch.dict(sys.modules, {"windows_serial": provider}), \
                mock.patch.object(serial_panel, "SerialBridge", return_value=bridge) as open_bridge:
            self.mount()
            panel = self.app.serial_panel
            row = panel.rows[1]
            open_bridge.assert_not_called()
            self.assertEqual(panel.bridges, {})
            self.assertEqual(row["mapping"].get(), "auto")
            self.assertIn("Setup required", row["status"].get())
            self.assertEqual(bytes(panel.pending_tx[1]), b"SilicTS serial ready\r\n")
            self.assertIn("COM11:COM12", row["entry"].cget("values"))
            panel.refresh_button.invoke()
            self.assertEqual(provider.list_windows_pairs.call_count, 2)
            open_bridge.assert_not_called()
            row["mapping"].set("COM11:COM12")
            row["connect"].invoke()
            open_bridge.assert_called_once_with(row["descriptor"], "COM11:COM12")
            self.assertEqual(row["simulator_address"].get(), "COM11")
            self.assertEqual(row["address"].get(), "COM12")
            self.assertEqual(row["transport"].get(), "OS serial — COM pair")
            bridge.enqueue.assert_called_once_with(b"SilicTS serial ready\r\n")
            self.assertEqual(panel.pending_tx[1], b"")
            self.assertFalse(row["waiting_setup"])
            row["disconnect"].invoke()
            bridge.close.assert_called_once()
            self.assertEqual(row["address"].get(), "")

    def test_explicit_com_setup_failure_keeps_startup_until_successful_retry(self):
        provider = SimpleNamespace(list_windows_pairs=lambda: [])
        with mock.patch.object(serial_panel, "WINDOWS", True), mock.patch.object(serial_bridge, "HOST_OS", "nt"), \
                mock.patch.dict(sys.modules, {"windows_serial": provider, "serial": None}):
            self.mount(mappings={1: "COM11:COM12"})
            panel = self.app.serial_panel
            self.assertEqual(panel.bridges, {})
            self.assertIn("pyserial", panel.rows[1]["status"].get())
            self.assertEqual(bytes(panel.pending_tx[1]), b"SilicTS serial ready\r\n")
            stream = FakeComStream()
            serial_module = SimpleNamespace(Serial=mock.Mock(return_value=stream))
            with mock.patch.dict(sys.modules, {"serial": serial_module}):
                panel.rows[1]["connect"].invoke()
                self.pump(lambda: bytes(stream.written) == b"SilicTS serial ready\r\n")
                self.assertEqual(panel.pending_tx[1], b"")
                self.assertEqual(panel.bridges[1].kind, "com")
                self.assertIsNone(panel.bridges[1].address)
                self.assertEqual(serial_module.Serial.call_args.kwargs["port"], "COM11")
                self.assertEqual(panel.rows[1]["address"].get(), "COM12")

    def test_delayed_com_open_failure_keeps_startup_and_smoke_requires_readiness(self):
        provider = SimpleNamespace(list_windows_pairs=lambda: [])
        entered, release = threading.Event(), threading.Event()
        def fail_open(**_kwargs):
            entered.set()
            release.wait(timeout=3)
            raise OSError("COM11 is busy")
        with mock.patch.object(serial_panel, "WINDOWS", True), mock.patch.object(serial_bridge, "HOST_OS", "nt"), \
                mock.patch.dict(sys.modules, {"windows_serial": provider, "serial": SimpleNamespace(Serial=fail_open)}):
            try:
                self.mount(mappings={1: "COM11:COM12"})
                panel = self.app.serial_panel
                self.pump(entered.is_set)
                bridge = panel.bridges[1]
                self.assertFalse(bridge.ready.is_set())
                self.assertEqual(bytes(panel.pending_tx[1]), b"SilicTS serial ready\r\n")
                self.assertEqual(bridge.tx, b"")
                # A bridge object alone cannot pass either smoke connection stage.
                with mock.patch.object(self.root, "after") as retry:
                    for phase in ("mount", "serial-reset"):
                        self.app.smoke_phase = phase
                        self.assertFalse(self.app._serial_smoke_ready(self.app.last_snapshot))
                    self.assertEqual(retry.call_count, 2)
                release.set()
                with mock.patch.object(simulator.sys, "stderr"):
                    self.pump(lambda: 1 not in panel.bridges)
                self.assertFalse(bridge.worker.is_alive())
                self.assertFalse(self.app.faulted)
                self.assertEqual(bytes(panel.pending_tx[1]), b"SilicTS serial ready\r\n")
                self.assertIn("COM11 is busy", panel.rows[1]["status"].get())
                stream = FakeComStream()
                with mock.patch.dict(sys.modules, {"serial": SimpleNamespace(Serial=lambda **_kwargs: stream)}):
                    panel.rows[1]["connect"].invoke()
                    self.pump(lambda: bytes(stream.written) == b"SilicTS serial ready\r\n")
                    self.assertEqual(panel.pending_tx[1], b"")
            finally:
                release.set()

    def test_setup_pending_bytes_are_bounded_and_cleared_on_reset_close_and_disposal(self):
        provider = SimpleNamespace(list_windows_pairs=lambda: [])
        with mock.patch.object(serial_panel, "WINDOWS", True), mock.patch.dict(sys.modules, {"windows_serial": provider}), \
                mock.patch.object(serial_panel, "SerialBridge") as open_bridge:
            self.mount()
            panel = self.app.serial_panel
            self.assertTrue(self.app.command("serial 1 ff"))
            self.pump(lambda: self.app.pending is None)
            self.assertEqual(bytes(panel.pending_tx[1]), b"SilicTS serial ready\r\n\xff")
            self.assertTrue(self.app.command("reset"))
            self.pump(lambda: self.app.pending is None)
            self.assertEqual(bytes(panel.pending_tx[1]), b"SilicTS serial ready\r\n")
            panel.rows[1]["disconnect"].invoke()
            self.assertEqual(panel.pending_tx[1], b"")
            self.assertFalse(panel.rows[1]["waiting_setup"])
            self.assertTrue(self.app.command("serial 1 01"))
            self.pump(lambda: self.app.pending is None)
            self.assertEqual(panel.pending_tx[1], b"")
            self.assertTrue(self.app.command("reset"))
            self.pump(lambda: self.app.pending is None)
            snapshot = copy.deepcopy(self.app.last_snapshot)
            snapshot["serialTx"] = [{"port": 1, "data": "00" * serial_panel.MAX_TX_BYTES}]
            self.app.accept(snapshot)
            self.assertEqual(panel.pending_tx[1], b"")
            self.assertIn("exceeded 65536", panel.rows[1]["status"].get())
            self.assertTrue(self.app.command("reset"))
            self.pump(lambda: self.app.pending is None)
            self.assertTrue(panel.pending_tx[1])
            self.assertTrue(self.app.command("dispose"))
            self.pump(lambda: self.app.pending is None)
            self.assertEqual(panel.pending_tx[1], b"")
            self.assertEqual(str(panel.rows[1]["connect"].cget("state")), "disabled")
            self.assertFalse(panel.connect(1, from_entry=True))
            open_bridge.assert_not_called()

    def test_duplicate_com_pair_sides_are_rejected_before_opening_devices(self):
        with mock.patch.object(serial_panel, "SerialBridge") as open_bridge:
            for mappings in ({0: "COM11:COM12", 1: "COM12:COM13"},
                             {0: "COM11:COM12", 1: "COM13:COM11"},
                             {0: "COM11", 1: "COM12:COM11"}, {0: "COM11:COM11"}):
                with self.subTest(mappings=mappings), self.assertRaises(ValueError):
                    serial_panel.validate_mappings(mappings)
            open_bridge.assert_not_called()

    @unittest.skipUnless(os.name == "posix", "Native PTY devices require POSIX")
    def test_native_default_pty_exposes_monitor_device_and_runs_compiled_echo(self):
        self.mount()
        panel = self.app.serial_panel
        bridge = panel.bridges[1]
        self.assertEqual(bridge.kind, "pty")
        self.assertIsNone(bridge.address)
        self.assertEqual(panel.rows[1]["address"].get(), bridge.monitor_endpoint)
        fd = os.open(bridge.monitor_endpoint, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        self.serial_fds.append(fd)
        self.assertTrue(os.isatty(fd))
        self.assertTrue(stat.S_ISCHR(os.fstat(fd).st_mode))

        def receive(expected):
            incoming = bytearray()
            def ready():
                try:
                    incoming.extend(os.read(fd, 65536))
                except BlockingIOError:
                    pass
                return len(incoming) >= len(expected)
            self.pump(ready)
            self.assertEqual(bytes(incoming), expected)

        receive(b"SilicTS serial ready\r\n")
        payload = bytes(range(256))
        self.assertEqual(os.write(fd, payload), len(payload))
        receive(payload)
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(self.app.last_snapshot["serial"][0]["rxPending"], 0)
        self.assertIn("Serial echo received", self.app.console_text.get("1.0", "end-1c"))
        self.assertTrue(self.app.command("reset"))
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(bridge.worker.is_alive())
        self.assertIsNone(bridge.stream.master_fd)
        self.assertIsNone(bridge.stream.slave_fd)
        self.assertIsNot(panel.bridges[1], bridge)
        self.assertTrue(self.app.command("dispose"))
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(panel.bridges, {})


if __name__ == "__main__":
    unittest.main()
