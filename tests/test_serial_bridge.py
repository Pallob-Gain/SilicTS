# uVM prototype. Project license not yet selected; see README.md.
"""uVM native PTY, explicit TCP, and mock COM tests; never opens real COM ports."""

import errno
import importlib.util
import os
from pathlib import Path
import select
import socket
import sys
import threading
import time
import types
import unittest
from unittest import mock


SOURCE = Path(__file__).resolve().parents[1] / "platforms" / "desktop" / "serial_bridge.py"
sys.path.insert(0, str(SOURCE.parent))
SPEC = importlib.util.spec_from_file_location("uvm_serial_bridge_tests", SOURCE)
bridge_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge_module)
import posix_pty


def descriptor(**overrides):
    result = {
        "port": 1, "pins": {"tx": 17, "rx": 18}, "baudRate": 115200,
        "dataBits": 8, "parity": "none", "stopBits": 1, "onReadable": 1,
    }
    result.update(overrides)
    return result


class FakeSerial:
    """Nonblocking byte stream with controllable short writes and cancellation."""

    def __init__(self, *, incoming=b"", max_write=7):
        self.incoming = bytearray(incoming)
        self.written = bytearray()
        self.max_write = max_write
        self.lock = threading.Lock()
        self.read_requests = []
        self.write_requests = []
        self.closed = threading.Event()
        self.cancelled_read = threading.Event()
        self.cancelled_write = threading.Event()

    def read(self, size):
        with self.lock:
            self.read_requests.append(size)
            result = bytes(self.incoming[:size])
            del self.incoming[:size]
            return result

    def write(self, data):
        with self.lock:
            self.write_requests.append(bytes(data))
            count = min(self.max_write, len(data))
            self.written.extend(data[:count])
            return count

    @property
    def in_waiting(self):
        with self.lock:
            return len(self.incoming)

    def cancel_read(self):
        self.cancelled_read.set()

    def cancel_write(self):
        self.cancelled_write.set()

    def close(self):
        self.closed.set()


class BridgeTestCase(unittest.TestCase):
    def wait_for(self, predicate, *, message="condition was not reached", timeout=3):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            threading.Event().wait(0.005)
        self.fail(message)

    def bridge(self, endpoint="tcp:0", config=None):
        bridge = bridge_module.SerialBridge(config or descriptor(), endpoint)

        def cleanup():
            bridge.close()
            self.assertFalse(bridge.worker.is_alive(), "bridge worker leaked after close")

        self.addCleanup(cleanup)
        return bridge

    def client(self, bridge):
        client = socket.create_connection(bridge.address, timeout=2)
        client.settimeout(2)
        self.addCleanup(client.close)
        self.wait_for(lambda: bridge.status == "TCP client connected")
        return client

    def receive_exact(self, client, length):
        received = bytearray()
        while len(received) < length:
            part = client.recv(length - len(received))
            self.assertTrue(part, "socket closed before all bytes arrived")
            received.extend(part)
        return bytes(received)

    def consume_input(self, bridge, length):
        result = bytearray()
        deadline = time.monotonic() + 3
        while len(result) < length and time.monotonic() < deadline:
            with bridge.lock:
                self.assertLessEqual(len(bridge.rx), bridge_module.MAX_RX_BYTES)
            chunk = bridge.take_input()
            self.assertLessEqual(len(chunk), bridge_module.MAX_INPUT_CHUNK)
            result.extend(chunk)
            if not chunk:
                threading.Event().wait(0.005)
        self.assertEqual(len(result), length, bridge.error)
        return bytes(result)

    def mock_serial(self, driver):
        factory = mock.Mock(return_value=driver)
        patcher = mock.patch.dict(sys.modules, {"serial": types.SimpleNamespace(Serial=factory)})
        patcher.start()
        self.addCleanup(patcher.stop)
        return factory


class TcpBridgeTests(BridgeTestCase):
    def test_startup_output_waits_for_client_and_preserves_raw_bytes(self):
        bridge = self.bridge()
        self.assertTrue(bridge.ready.is_set())
        self.assertEqual(bridge.address[0], "127.0.0.1")
        self.assertGreater(bridge.address[1], 0)
        startup = b"uVM ready\r\n\x00\xff"
        bridge.enqueue(startup)
        with bridge.lock:
            self.assertEqual(bytes(bridge.tx), startup)
            self.assertEqual(bridge.sent, 0)
        client = self.client(bridge)
        self.assertEqual(self.receive_exact(client, len(startup)), startup)
        self.wait_for(lambda: bridge.sent == len(startup))
        payload = bytes(range(256)) + b"\r\n\x00\xff"
        client.sendall(payload[:1])
        client.sendall(payload[1:17])
        client.sendall(payload[17:])
        self.assertEqual(self.consume_input(bridge, len(payload)), payload)
        self.assertEqual(bridge.received, len(payload))
        self.assertIsNone(bridge.error)

    def test_large_input_is_bounded_and_delivered_in_runtime_sized_chunks(self):
        bridge = self.bridge()
        client = self.client(bridge)
        payload = bytes(range(256)) * 36
        client.sendall(payload)
        self.wait_for(lambda: len(bridge.rx) == bridge_module.MAX_RX_BYTES)
        with bridge.lock:
            self.assertEqual(bridge.received, bridge_module.MAX_RX_BYTES)
        self.assertEqual(self.consume_input(bridge, len(payload)), payload)
        self.assertEqual(bridge.received, len(payload))
        self.assertFalse(bridge.stopped.is_set())
        self.assertIsNone(bridge.error)

    def test_transmit_bound_rejects_whole_write_and_recovers_after_drain(self):
        bridge = self.bridge()
        payload = bytes(range(256)) * (bridge_module.MAX_TX_BYTES // 256)
        bridge.enqueue(payload)
        with self.assertRaisesRegex(ValueError, "queue is full"):
            bridge.enqueue(b"overflow")
        with bridge.lock:
            self.assertEqual(bytes(bridge.tx), payload)
        client = self.client(bridge)
        self.assertEqual(self.receive_exact(client, len(payload)), payload)
        self.wait_for(lambda: not bridge.tx)
        bridge.enqueue(b"after")
        self.assertEqual(self.receive_exact(client, 5), b"after")
        self.assertIsNone(bridge.error)

    def test_disconnect_clears_old_input_and_accepts_another_client(self):
        bridge = self.bridge()
        first = self.client(bridge)
        first.sendall(b"old client")
        self.wait_for(lambda: bridge.received == 10)
        first.close()
        self.wait_for(lambda: bridge.stream is None and bridge.status.startswith("Client disconnected"))
        self.assertEqual(bridge.take_input(), b"")
        self.assertFalse(bridge.stopped.is_set())
        bridge.enqueue(b"second client")
        second = self.client(bridge)
        self.assertEqual(self.receive_exact(second, 13), b"second client")
        second.sendall(b"new\x00\xff")
        self.assertEqual(self.consume_input(bridge, 5), b"new\x00\xff")
        self.assertIsNone(bridge.error)

    def test_close_is_idempotent_releases_listener_and_stops_worker(self):
        for connected in (False, True):
            with self.subTest(connected=connected):
                bridge = self.bridge()
                listener = bridge.listener
                client = self.client(bridge) if connected else None
                bridge.enqueue(b"pending")
                bridge.close()
                bridge.close()
                self.assertTrue(bridge.stopped.is_set())
                self.assertFalse(bridge.ready.is_set())
                self.assertFalse(bridge.worker.is_alive())
                self.assertEqual(listener.fileno(), -1)
                self.assertEqual(bridge.take_input(), b"")
                self.assertEqual(bytes(bridge.tx), b"")
                with self.assertRaisesRegex(ValueError, "closed"):
                    bridge.enqueue(b"late")
                if client is not None:
                    # A successful write before shutdown may already be in the OS buffer.
                    while client.recv(32):
                        pass


class ComAdapterTests(BridgeTestCase):
    def setUp(self):
        patcher = mock.patch.object(bridge_module, "HOST_OS", "nt")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_pair_opens_only_simulator_port_and_exposes_monitor_port(self):
        driver = FakeSerial()
        factory = self.mock_serial(driver)
        bridge = self.bridge("com11:com12")
        self.wait_for(lambda: bridge.status.startswith("COM connected"))
        self.assertEqual(factory.call_args.kwargs["port"], "COM11")
        self.assertEqual(factory.call_count, 1)
        self.assertEqual(bridge.endpoint, "COM11:COM12")
        self.assertEqual(bridge.kind, "com")
        self.assertEqual(bridge.simulator_endpoint, "COM11")
        self.assertEqual(bridge.monitor_endpoint, "COM12")
        self.assertIsNone(bridge.address)

    def test_ready_waits_for_driver_open_and_clears_on_failure_or_close(self):
        for fail in (False, True):
            with self.subTest(fail=fail):
                driver = FakeSerial()
                started = threading.Event()
                release = threading.Event()

                def open_driver(**_settings):
                    started.set()
                    release.wait(2)
                    if fail:
                        raise OSError("pair is unavailable")
                    return driver

                with mock.patch.dict(sys.modules, {"serial": types.SimpleNamespace(Serial=open_driver)}):
                    bridge = self.bridge("COM11:COM12")
                    try:
                        self.assertTrue(started.wait(1))
                        self.assertFalse(bridge.ready.is_set())
                    finally:
                        release.set()
                    if fail:
                        self.wait_for(lambda: not bridge.worker.is_alive())
                        self.assertIn("pair is unavailable", bridge.error)
                        self.assertFalse(bridge.ready.is_set())
                    else:
                        self.wait_for(bridge.ready.is_set)
                        bridge.close()
                        self.assertFalse(bridge.ready.is_set())
                        self.assertTrue(driver.closed.is_set())

    def test_compiled_settings_are_forwarded_without_flow_control(self):
        for parity, encoded in (("none", "N"), ("odd", "O"), ("even", "E")):
            with self.subTest(parity=parity):
                driver = FakeSerial()
                factory = self.mock_serial(driver)
                bridge = self.bridge("COM11", descriptor(baudRate=9600, dataBits=7, parity=parity, stopBits=2))
                self.wait_for(lambda: bridge.status.startswith("COM connected"))
                factory.assert_called_once_with(
                    port="COM11", baudrate=9600, bytesize=7, parity=encoded, stopbits=2,
                    timeout=0, write_timeout=0.1, xonxoff=False, rtscts=False, dsrdtr=False,
                )
                bridge.close()
                self.assertTrue(driver.cancelled_read.is_set())
                self.assertTrue(driver.cancelled_write.is_set())
                self.assertTrue(driver.closed.is_set())

    def test_nonblocking_reads_and_short_writes_preserve_bytes(self):
        received = bytes(range(256)) + b"\x00\xff"
        sent = b"raw\r\n\x00\xff" * 23
        driver = FakeSerial(incoming=received, max_write=7)
        self.mock_serial(driver)
        bridge = self.bridge("COM99")
        bridge.enqueue(sent)
        self.assertEqual(self.consume_input(bridge, len(received)), received)
        self.wait_for(lambda: bridge.sent == len(sent), message=bridge.error)
        with driver.lock:
            self.assertEqual(bytes(driver.written), sent)
            self.assertTrue(all(0 < size <= 256 for size in driver.read_requests))
            self.assertGreater(len(driver.write_requests), 1)
        self.assertIsNone(bridge.error)

    def test_close_cancels_an_in_progress_driver_write(self):
        driver = FakeSerial()
        started = threading.Event()

        def write(data):
            started.set()
            driver.cancelled_write.wait(2)
            return 0

        driver.write = write
        self.mock_serial(driver)
        bridge = self.bridge("COM11")
        bridge.enqueue(b"pending")
        self.assertTrue(started.wait(2))
        start = time.monotonic()
        bridge.close()
        self.assertLess(time.monotonic() - start, 1)
        self.assertTrue(driver.cancelled_read.is_set())
        self.assertTrue(driver.cancelled_write.is_set())
        self.assertTrue(driver.closed.is_set())
        self.assertFalse(bridge.worker.is_alive())
        self.assertEqual(bytes(bridge.tx), b"")

    def test_cancel_errors_do_not_prevent_closing_a_nonblocking_driver(self):
        driver = FakeSerial()
        driver.cancel_read = mock.Mock(side_effect=OSError("already closing"))
        driver.cancel_write = mock.Mock(side_effect=ValueError("already closed"))
        self.mock_serial(driver)
        bridge = self.bridge("COM11")
        self.wait_for(lambda: bridge.status.startswith("COM connected"))
        bridge.close()
        self.assertTrue(driver.closed.is_set())
        self.assertFalse(bridge.worker.is_alive())

    def test_driver_close_error_is_reported_after_buffers_are_cleared(self):
        driver = FakeSerial(incoming=b"pending", max_write=0)
        driver.close = mock.Mock(side_effect=OSError("driver close failed"))
        self.mock_serial(driver)
        bridge = bridge_module.SerialBridge(descriptor(), "COM11")

        def cleanup():
            if bridge.worker.is_alive():
                try:
                    bridge.close()
                except ValueError:
                    pass
            self.assertFalse(bridge.worker.is_alive())

        self.addCleanup(cleanup)
        bridge.enqueue(b"unsent")
        self.wait_for(lambda: bridge.received == 7)
        thread_errors = []
        with mock.patch.object(threading, "excepthook", lambda args: thread_errors.append(args.exc_value)):
            with self.assertRaisesRegex(ValueError, "driver close failed"):
                bridge.close()
        self.assertEqual(thread_errors, [])
        self.assertFalse(bridge.worker.is_alive())
        self.assertIn("driver close failed", bridge.error)
        self.assertEqual(bridge.take_input(), b"")
        self.assertEqual(bytes(bridge.tx), b"")

    def test_receive_overflow_faults_and_releases_buffers_and_driver(self):
        driver = FakeSerial(incoming=b"x" * (bridge_module.MAX_RX_BYTES + 1))
        self.mock_serial(driver)
        bridge = self.bridge("COM11")
        self.wait_for(lambda: not bridge.worker.is_alive())
        self.assertIn("receive queue is full", bridge.error)
        self.assertTrue(driver.closed.is_set())
        self.assertEqual(bridge.take_input(), b"")
        self.assertEqual(bytes(bridge.tx), b"")
        with self.assertRaisesRegex(ValueError, "receive queue is full"):
            bridge.enqueue(b"ignored")

    def test_invalid_driver_write_result_faults_and_closes(self):
        for returned in (None, -1, 99):
            with self.subTest(returned=returned):
                driver = FakeSerial()
                driver.write = mock.Mock(return_value=returned)
                self.mock_serial(driver)
                bridge = self.bridge("COM11")
                bridge.enqueue(b"one")
                self.wait_for(lambda: not bridge.worker.is_alive())
                self.assertIn("Invalid serial write result", bridge.error)
                self.assertTrue(driver.closed.is_set())
                self.assertEqual(bytes(bridge.tx), b"")

    def test_open_failure_is_reported_and_worker_stops(self):
        factory = mock.Mock(side_effect=OSError("COM11 is unavailable"))
        with mock.patch.dict(sys.modules, {"serial": types.SimpleNamespace(Serial=factory)}):
            bridge = self.bridge("COM11")
            self.wait_for(lambda: not bridge.worker.is_alive())
            self.assertIn("COM11 is unavailable", bridge.error)
            self.assertTrue(bridge.stopped.is_set())
            with self.assertRaisesRegex(ValueError, "unavailable"):
                bridge.enqueue(b"x")

    def test_missing_or_wrong_serial_package_has_actionable_error(self):
        for module in (None, types.SimpleNamespace()):
            with self.subTest(module=module), mock.patch.dict(sys.modules, {"serial": module}):
                with self.assertRaisesRegex(ValueError, r"pyserial.*requirements\.txt"):
                    bridge_module.SerialBridge(descriptor(), "COM11")


class NativeSelectionTests(BridgeTestCase):
    def test_windows_default_requires_setup_without_opening_any_transport(self):
        with mock.patch.object(bridge_module, "HOST_OS", "nt"), \
                mock.patch.object(bridge_module.socket, "socket") as socket_factory, \
                mock.patch.object(bridge_module, "PosixPtyStream") as pty_factory, \
                mock.patch.dict(sys.modules, {"serial": types.SimpleNamespace(Serial=mock.Mock())}):
            with self.assertRaisesRegex(bridge_module.SetupRequiredError, "virtual COM pair.*COM11:COM12"):
                bridge_module.SerialBridge(descriptor())
            socket_factory.assert_not_called()
            pty_factory.assert_not_called()
            sys.modules["serial"].Serial.assert_not_called()

    def test_platform_mismatch_and_identical_pair_fail_before_opening(self):
        for host, endpoint in (("nt", "pty"), ("posix", "COM11"), ("posix", "COM11:COM12"),
                               ("nt", "COM11:COM11")):
            with self.subTest(host=host, endpoint=endpoint), \
                    mock.patch.object(bridge_module, "HOST_OS", host), \
                    mock.patch.object(bridge_module, "PosixPtyStream") as pty_factory, \
                    self.assertRaises(ValueError):
                bridge_module.SerialBridge(descriptor(), endpoint)
            pty_factory.assert_not_called()

    def test_posix_default_is_native_and_retains_bounded_binary_queues(self):
        payload = bytes(range(256)) * 24
        driver = FakeSerial(incoming=payload, max_write=7)
        driver.monitor_endpoint = "/dev/pts/123"
        with mock.patch.object(bridge_module, "HOST_OS", "posix"), \
                mock.patch.object(bridge_module, "PosixPtyStream", return_value=driver) as pty_factory, \
                mock.patch.object(bridge_module.socket, "socket") as socket_factory:
            bridge = bridge_module.SerialBridge(descriptor())
            self.addCleanup(bridge.close)
            self.assertEqual(bridge.kind, "pty")
            self.assertTrue(bridge.ready.is_set())
            self.assertEqual(bridge.endpoint, "auto")
            self.assertEqual(bridge.simulator_endpoint, "PTY master")
            self.assertEqual(bridge.monitor_endpoint, "/dev/pts/123")
            self.assertIsNone(bridge.address)
            self.assertIsNone(bridge.listener)
            pty_factory.assert_called_once_with()
            socket_factory.assert_not_called()
            self.wait_for(lambda: len(bridge.rx) == bridge_module.MAX_RX_BYTES)
            self.assertFalse(bridge.stopped.is_set(), bridge.error)
            self.assertEqual(self.consume_input(bridge, len(payload)), payload)
            sent = bytes(range(256)) + b"\x00\xff\r\n"
            bridge.enqueue(sent)
            self.wait_for(lambda: bridge.sent == len(sent))
            self.assertEqual(bytes(driver.written), sent)
            bridge.close()
            self.assertFalse(bridge.ready.is_set())
            self.assertTrue(driver.closed.is_set())
            self.assertFalse(bridge.worker.is_alive())
            self.assertEqual(bridge.take_input(), b"")

    def test_failed_worker_start_closes_created_pty(self):
        driver = FakeSerial()
        driver.monitor_endpoint = "/dev/pts/123"
        with mock.patch.object(bridge_module, "HOST_OS", "posix"), \
                mock.patch.object(bridge_module, "PosixPtyStream", return_value=driver), \
                mock.patch.object(threading.Thread, "start", side_effect=RuntimeError("no thread")):
            with self.assertRaisesRegex(RuntimeError, "no thread"):
                bridge_module.SerialBridge(descriptor())
        self.assertTrue(driver.closed.is_set())


class PosixPtyLifecycleTests(unittest.TestCase):
    def fake_os(self):
        return types.SimpleNamespace(
            name="posix", openpty=mock.Mock(return_value=(51, 52)),
            set_inheritable=mock.Mock(), set_blocking=mock.Mock(),
            ttyname=mock.Mock(return_value="/dev/pts/123"), close=mock.Mock(),
            read=mock.Mock(return_value=b"\x00\xff"), write=mock.Mock(return_value=2),
        )

    def environment(self, fake_os):
        for patcher in (
                mock.patch.object(posix_pty, "os", fake_os),
                mock.patch.dict(sys.modules, {
                    "tty": types.SimpleNamespace(setraw=mock.Mock()),
                    "termios": types.SimpleNamespace(TCSANOW=0),
                })):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_stream_is_raw_nonblocking_private_and_closes_both_descriptors(self):
        fake_os = self.fake_os()
        self.environment(fake_os)
        stream = posix_pty.PosixPtyStream()
        sys.modules["tty"].setraw.assert_called_once_with(52, when=0)
        fake_os.set_inheritable.assert_has_calls([mock.call(51, False), mock.call(52, False)])
        fake_os.set_blocking.assert_called_once_with(51, False)
        self.assertEqual(stream.monitor_endpoint, "/dev/pts/123")
        self.assertEqual(stream.read(256), b"\x00\xff")
        self.assertEqual(stream.write(b"\x00\xffremaining"), 2)
        fake_os.read.assert_called_once_with(51, 256)
        fake_os.write.assert_called_once_with(51, b"\x00\xffremaining")
        stream.close()
        stream.close()
        fake_os.close.assert_has_calls([mock.call(51), mock.call(52)])
        self.assertEqual(fake_os.close.call_count, 2)
        self.assertIsNone(stream.master_fd)
        self.assertIsNone(stream.slave_fd)
        for operation in (lambda: stream.read(1), lambda: stream.write(b"x")):
            with self.assertRaisesRegex(ValueError, "closed"):
                operation()

    def test_setup_error_and_close_error_still_release_both_descriptors(self):
        fake_os = self.fake_os()
        self.environment(fake_os)
        fake_os.set_blocking.side_effect = OSError("configuration failed")
        with self.assertRaisesRegex(OSError, "configuration failed"):
            posix_pty.PosixPtyStream()
        self.assertEqual(fake_os.close.call_args_list, [mock.call(51), mock.call(52)])
        fake_os.set_blocking.side_effect = None
        fake_os.close.reset_mock()
        stream = posix_pty.PosixPtyStream()
        fake_os.close.side_effect = [OSError("master close failed"), None]
        with self.assertRaisesRegex(OSError, "master close failed"):
            stream.close()
        self.assertEqual(fake_os.close.call_args_list, [mock.call(51), mock.call(52)])
        stream.close()
        self.assertEqual(fake_os.close.call_count, 2)


@unittest.skipUnless(os.name == "posix" and hasattr(os, "openpty"), "real PTY integration requires POSIX")
class NativePtyIntegrationTests(BridgeTestCase):
    def monitor(self, bridge):
        handle = [os.open(bridge.monitor_endpoint, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)]

        def close():
            if handle[0] is not None:
                os.close(handle[0])
                handle[0] = None

        self.addCleanup(close)
        return handle, close

    def receive_pty(self, fd, length):
        data = bytearray()
        deadline = time.monotonic() + 3
        while len(data) < length and time.monotonic() < deadline:
            readable, _, _ = select.select([fd], [], [], 0.05)
            if readable:
                chunk = os.read(fd, min(4096, length - len(data)))
                self.assertTrue(chunk, "PTY hung up before expected output")
                data.extend(chunk)
        self.assertEqual(len(data), length)
        return bytes(data)

    def test_auto_creates_native_device_with_startup_output_and_binary_roundtrip(self):
        with mock.patch.object(bridge_module.socket, "socket") as socket_factory:
            bridge = self.bridge("auto")
            socket_factory.assert_not_called()
        self.assertEqual(bridge.kind, "pty")
        self.assertTrue(os.path.exists(bridge.monitor_endpoint))
        if sys.platform.startswith("linux"):
            self.assertRegex(bridge.monitor_endpoint, r"^/dev/pts/[0-9]+$")
        payload = bytes(range(256)) + b"\r\n\x00\xff"
        bridge.enqueue(payload)
        self.wait_for(lambda: bridge.sent == len(payload))
        monitor, _ = self.monitor(bridge)
        self.assertEqual(self.receive_pty(monitor[0], len(payload)), payload)
        self.assertEqual(os.write(monitor[0], payload), len(payload))
        self.assertEqual(self.consume_input(bridge, len(payload)), payload)
        self.assertEqual(select.select([monitor[0]], [], [], 0.02)[0], [], "PTY must not echo input")
        self.assertIsNone(bridge.error)

    def test_large_transfers_apply_backpressure_without_byte_loss(self):
        bridge = self.bridge("pty")
        monitor, _ = self.monitor(bridge)
        payload = bytes(range(256)) * 36
        sent = 0
        received = bytearray()
        deadline = time.monotonic() + 5
        while (sent < len(payload) or len(received) < len(payload)) and time.monotonic() < deadline:
            if sent < len(payload):
                try:
                    sent += os.write(monitor[0], payload[sent:sent + 512])
                except BlockingIOError:
                    pass
            chunk = bridge.take_input()
            self.assertLessEqual(len(chunk), bridge_module.MAX_INPUT_CHUNK)
            received.extend(chunk)
            with bridge.lock:
                self.assertLessEqual(len(bridge.rx), bridge_module.MAX_RX_BYTES)
            if not chunk:
                bridge.stopped.wait(0.002)
        self.assertEqual(bytes(received), payload, bridge.error)
        output = bytes(range(256)) * (bridge_module.MAX_TX_BYTES // 256)
        bridge.enqueue(output)
        self.assertEqual(self.receive_pty(monitor[0], len(output)), output)
        self.wait_for(lambda: bridge.sent == len(output))
        self.assertIsNone(bridge.error)

    def test_monitor_reopens_and_reset_closes_old_device_and_discards_old_bytes(self):
        bridge = self.bridge("auto")
        monitor, close_monitor = self.monitor(bridge)
        close_monitor()
        bridge.enqueue(b"while monitor closed")
        self.wait_for(lambda: bridge.sent == 20)
        monitor, _ = self.monitor(bridge)
        self.assertEqual(self.receive_pty(monitor[0], 20), b"while monitor closed")
        os.write(monitor[0], b"old input")
        self.wait_for(lambda: bridge.received == 9)
        old_path = bridge.monitor_endpoint
        old_stream = bridge.stream
        bridge.close()
        self.assertFalse(bridge.worker.is_alive())
        self.assertIsNone(old_stream.master_fd)
        self.assertIsNone(old_stream.slave_fd)
        self.assertEqual(bridge.take_input(), b"")
        self.assertEqual(bytes(bridge.tx), b"")
        if sys.platform.startswith("linux"):
            self.assertFalse(os.path.exists(old_path))
        readable, _, _ = select.select([monitor[0]], [], [], 1)
        self.assertEqual(readable, [monitor[0]])
        try:
            self.assertEqual(os.read(monitor[0], 1), b"")
        except OSError as error:
            self.assertEqual(error.errno, errno.EIO)
        with self.assertRaises((OSError, ValueError)):
            os.write(monitor[0], b"after shutdown")
        replacement = self.bridge("auto")
        self.assertEqual(replacement.take_input(), b"")
        replacement_monitor, _ = self.monitor(replacement)
        replacement.enqueue(b"new startup")
        self.assertEqual(self.receive_pty(replacement_monitor[0], 11), b"new startup")
        self.assertIsNone(replacement.error)


class MappingTests(unittest.TestCase):
    def test_valid_mappings_normalize_names_and_dynamic_tcp_port(self):
        self.assertEqual(bridge_module.parse_mapping("uart1=com11"), (1, "COM11"))
        self.assertEqual(bridge_module.parse_mapping("UART0=TCP:00000"), (0, "tcp:0"))
        self.assertEqual(bridge_module.parse_mapping("UART2=tcp:65535"), (2, "tcp:65535"))
        self.assertEqual(bridge_module.parse_mapping("UART1=AUTO"), (1, "auto"))
        self.assertEqual(bridge_module.parse_mapping("UART2=PTY"), (2, "pty"))
        self.assertEqual(bridge_module.parse_mapping("uart0=com11:com12"), (0, "COM11:COM12"))

    def test_malformed_or_out_of_range_mappings_are_rejected(self):
        for value in ("", "UART3=COM1", "UART1=COM0", "UART1=COM10000", "UART1=tcp:65536",
                      "UART1=tcp:-1", "UART1=tcp:127.0.0.1:9001", "UART1=COM11 extra",
                      " UART1=COM11", "UART1=COM11\n", "UART1=/dev/ttyUSB0",
                      "UART1=COM11:COM11", "UART1=COM11:COM12:COM13", "UART1=COM11: COM12",
                      "UART1=auto ", "UART1=pty:/dev/pts/1", None):
            with self.subTest(value=value), self.assertRaises(ValueError):
                bridge_module.parse_mapping(value)


if __name__ == "__main__":
    unittest.main()
