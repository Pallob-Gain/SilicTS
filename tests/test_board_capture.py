"""In-memory board-kit capture tests. Project license not selected."""
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
import tempfile
from unittest.mock import Mock
import zlib


spec = importlib.util.spec_from_file_location('board_capture', Path(__file__).parents[1] / 'tools' / 'board_capture.py')
kit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kit)
BOARD = {'port': 'COM46', 'vid': '0x303a', 'pid': 0x1001, 'serial': 'fake-board'}
DEVICE = SimpleNamespace(device='COM46', vid=0x303a, pid=0x1001, serial_number='fake-board')
JOB = {'timeoutSec': 3, 'final': 'BENCH 4 round-ms', 'rounds': [2, 3]}
ROWS = (b'console.log: BENCH 2 x -1.5\r\nBENCH 2 round-ms 1\n'
        b'BENCH 3 x 2.5\nBENCH 3 round-ms 1\nBENCH 4 round-ms 1\n')


class Port:
    """Each read advances a simulated clock. No serial module is loaded."""
    def __init__(self, chunks=()):
        self.now = 0
        self.chunks = list(chunks)
        self.sent = []
        self.in_waiting = 16384
        self.responses = {}

    def read(self, size):
        self.now += .05
        return self.chunks.pop(0) if self.chunks else b''

    def write(self, payload):
        self.sent.append(payload)
        self.chunks.extend(self.responses.get(payload, []))
        return len(payload)


def frame(payload, kind=1):
    body = bytes([kind]) + len(payload).to_bytes(4, 'little') + payload
    return kit.MAGIC + body + zlib.crc32(body).to_bytes(4, 'little')


def capture(port, job=JOB):
    raw, events = io.BytesIO(), io.StringIO()
    result = kit.capture(kit.Session(job), port, raw, events, clock=lambda: port.now)
    assert result == {'ok': True, 'bytes': len(raw.getvalue())}
    return raw.getvalue(), [json.loads(line) for line in events.getvalue().splitlines()]


class BoardCaptureTests(unittest.TestCase):
    def test_identity_and_hotplug(self):
        serial = Mock(SerialException=OSError)
        self.assertEqual(kit.run('check', BOARD, serial, lambda: [DEVICE]), {'ok': True})
        for ports in ([], [DEVICE, DEVICE], [SimpleNamespace(**{**vars(DEVICE), 'serial_number': None})]):
            with self.assertRaises(kit.CaptureError):
                kit.run('check', BOARD, serial, lambda: ports)
        with unittest.mock.patch.object(kit.time, 'sleep') as sleep:
            kit.run('check', {**BOARD, 'waitSec': 1}, serial, Mock(side_effect=[[], [DEVICE]]))
            sleep.assert_called_once()
            with self.assertRaises(kit.CaptureError):
                kit.run('check', {**BOARD, 'waitSec': 1}, serial, lambda: [DEVICE, DEVICE])
            sleep.assert_called_once()
        serial.Serial.assert_not_called()
        port = serial.Serial.return_value
        port.open.side_effect = [OSError(), None]
        expected = kit.identity(BOARD)
        self.assertIs(kit.connect(expected, serial, Mock(side_effect=[[], [DEVICE], [DEVICE], [DEVICE]]),
                                  sleep=lambda _: None), port)
        self.assertEqual((port.dtr, port.rts, port.port), (False, False, 'COM46'))
        serial.Serial.assert_called_with(None, baudrate=115200, timeout=.05, write_timeout=2)
        port.open.side_effect = None
        port.close.reset_mock()
        wrong = SimpleNamespace(**{**vars(DEVICE), 'vid': 0})
        with self.assertRaisesRegex(kit.CaptureError, 'mismatch'):
            kit.connect(expected, serial, Mock(side_effect=[[DEVICE], [wrong]]))
        port.close.assert_called_once()

    def test_timeout_on_reconnect_and_no_accidental_output_overwrite(self):
        serial = Mock(SerialException=OSError)
        now = [0]
        with self.assertRaisesRegex(kit.CaptureError, 'unavailable'):
            kit.connect(kit.identity(BOARD), serial, lambda: [], clock=lambda: now[0],
                        sleep=lambda delta: now.__setitem__(0, now[0] + delta))
        self.assertEqual(now[0], 30)
        with tempfile.TemporaryDirectory() as temp:
            raw = Path(temp) / 'raw.bin'
            raw.write_bytes(b'preserve')
            with self.assertRaises(FileExistsError):
                kit.run('capture', {**JOB, **BOARD, 'output': raw}, serial, lambda: [DEVICE])
            self.assertEqual(raw.read_bytes(), b'preserve')
            with self.assertRaisesRegex(kit.CaptureError, 'forbidden'):
                kit.run('capture', {**JOB, **BOARD, 'output': Path(temp) / 'echo-bot.bin'}, serial, lambda: [DEVICE])
        serial.Serial.assert_not_called()

    def test_complete_terminal_line_and_raw_bytes(self):
        parts = [b'rst:0x1\ncpu_start: Pro cpu start\n', ROWS[:20], ROWS[20:-3], ROWS[-3:]]
        raw, log = capture(Port(parts))
        self.assertEqual(raw, b''.join(parts))
        self.assertEqual([event['event'] for event in log], ['open', 'terminal', 'complete'])
        self.assertNotIn('BENCH', str(log))
        capture(Port([ROWS.replace(b' x ', b' x+forced ')]), {**JOB, 'cases': ['x+forced']})
        for bad in (ROWS[:-1], ROWS.replace(b'2.5', b'bad'), ROWS.replace(b'4 round-ms', b'4 round-ms-more'),
                    ROWS.replace(b'BENCH 3 x 2.5\n', b''), ROWS + b'BENCH 3 x 2\n'):
            with self.assertRaises(kit.CaptureError):
                capture(Port([bad]))
        with self.assertRaisesRegex(kit.CaptureError, 'inconsistent'):
            capture(Port([ROWS]), {**JOB, 'cases': ['never-seen', 'x', 'round-ms']})

    def test_cycle_and_async_markers(self):
        raw = b'CYC 2 x 1\nROUNDEND 2\nCYC 3 x 2\nROUNDEND 3\nROUNDEND 4\n'
        capture(Port([raw]), {**JOB, 'final': 'ROUNDEND 4'})
        console = raw.replace(b'CYC', b'BENCH').replace(b'ROUNDEND', b'console.log: ROUNDEND')
        capture(Port([console]), {**JOB, 'prefix': 'BENCH', 'final': 'ROUNDEND 4'})
        raw = b''.join(b'BENCH %d async-steady-us 0.123\n' % n for n in range(2, 45))
        capture(Port([raw]), {**JOB, 'rounds': [2, 43], 'final': 'BENCH 44 async-steady-us'})

    def test_faults_and_resets_including_trailing_fragments(self):
        for fault in (b'Guru Meditation', b'Backtrace:', b'task_wdt', b'abort()', b'panicked at',
                      b'assert failed', b'Brownout', b'rst:0x', b'cpu_start: Pro cpu start',
                      b'memory allocation of', b'console.error', b'Uncaught'):
            with self.subTest(fault=fault), self.assertRaisesRegex(kit.CaptureError, 'fault|reset'):
                capture(Port([ROWS, fault[:3], fault[3:]]))

    def test_display_requires_a_fresh_single_crc_valid_snapshot(self):
        payload = b'Tap here\nReset count\nBrightness'
        snapshot = frame(payload)
        job = {'timeoutSec': 2, 'confirm': ['Tap here', 'Reset count', 'Brightness']}
        for bad in ([], [payload], [frame(payload, 2)], [snapshot[:-1] + bytes([snapshot[-1] ^ 1])],
                    [frame(b'Tap here'), frame(b'Reset count Brightness')]):
            port = Port([snapshot])
            port.responses[b'snapshot\n'] = bad
            with self.assertRaises(kit.CaptureError):
                capture(port, job)
        port = Port()
        port.responses[b'snapshot\n'] = [snapshot[:1], snapshot[1:8], snapshot[8:]]
        raw, _ = capture(port, job)
        self.assertEqual(raw, snapshot)
        self.assertEqual(port.sent, [b'snapshot\n'])

    def test_restore_waits_for_the_console_before_arming_the_reset_guard(self):
        job = {'timeoutSec': 45, 'confirm': ['Tap here', 'Reset count', 'Brightness']}
        banner = b'SilicTS ESP32-S3 firmware: USB console ready (snapshot)\n'
        port = Port([b''] * 13 + [b'cpu_start: Pro cpu start user code\n', banner])
        port.responses[b'snapshot\n'] = [frame(b'Tap here Reset count Brightness')]
        _, events = capture(port, job)
        sends = [event['ms'] for event in events if event['event'] == 'send']
        self.assertEqual(len(sends), 1)
        self.assertGreaterEqual(sends[0], 750)
        port = Port([banner])
        port.responses[b'snapshot\n'] = [banner]
        with self.assertRaisesRegex(kit.CaptureError, 'reset'):
            capture(port, job)

    def test_initial_periodic_profile_survives_boot_and_one_lost_request(self):
        job = {'timeoutSec': 92, 'durationSec': 32, 'profileIntervalMs': 5000}
        ready = b'SilicTS ESP32-S3 firmware: USB console ready (profile)\n'
        reply = b'console.info: Physical memory bytes: internal_free=5000\n'

        class BootingPort(Port):
            def write(self, payload):
                # The port can accept a write before the application receives it.
                result = super().write(payload)
                self.responses[b'profile\n'] = [reply]
                return result

        port = BootingPort([ready[:20], ready[20:]])
        raw, events = capture(port, job)
        sends = [event['ms'] for event in events if event['event'] == 'send']
        self.assertGreaterEqual(sends[0], 100)
        self.assertGreaterEqual(sends[-1] - sends[1], 32000)
        self.assertEqual(raw.count(reply), 8)  # Initial, six intervals and final.
        self.assertEqual(port.sent, [b'profile\n'] * 9)

        # Opening after the boot banner must work too, but silence cannot pass.
        late = Port()
        late.responses[b'profile\n'] = [reply]
        self.assertEqual(capture(late, job)[0].count(reply), 8)
        with self.assertRaisesRegex(kit.CaptureError, 'timed out'):
            capture(Port([ready]), job)

    def test_widgets_steps_after_profile_and_captures_each_selection(self):
        port = Port([])
        port.responses[b'profile\n'] = [b'Physical memory bytes: internal_free=5000\n']
        port.responses[b'snapshot\n'] = [frame(b'widgets')]
        job = {'timeoutSec': 15, 'durationSec': 5, 'profileIntervalMs': 1000, 'tabs': [1, 2, 0]}
        capture(port, job)
        self.assertEqual([cmd for cmd in port.sent if cmd != b'profile\n'],
                         [b'input 1 1\n', b'snapshot\n', b'input 1 2\n', b'snapshot\n',
                          b'input 1 0\n', b'snapshot\n'])
        with self.assertRaises(kit.CaptureError):
            kit.Session({**job, 'tabs': ['reset']})

    def test_accounting_replays_one_mount_and_preserves_async_boundaries(self):
        job = {'timeoutSec': 45, 'accounting': True, 'final': 'console.info: test-counts done'}
        # run() passes transport metadata to Session alongside the capture options.
        job.update(port=BOARD['port'], identity=BOARD, output='counted-main.bin')
        self.assertEqual(kit.identity(job), kit.identity(BOARD))
        command = b'test-control counts\n'
        port = Port([])
        port.responses[command] = [frame(b'first'), frame(b'second'), job['final'].encode() + b'\r\n']
        raw, _ = capture(port, job)
        self.assertEqual(port.sent, [command])
        self.assertTrue(raw.startswith(frame(b'first') + frame(b'second')))
        with self.assertRaises(kit.CaptureError):
            kit.Session({**job, 'script': []})

    def test_control_trials_wait_for_owner_fault_report_and_new_mount(self):
        job = {'timeoutSec': 120, 'ng3': 'psram',
               'trials': [{'mode': 'timer', 'seed': 12, 'traffic': True}]}
        ready = b'console.log: NG3 ready 16384\r\n'
        command = b'test-control timer 12 traffic serial 1 01\n'
        worker_trigger = b'serial 1 0102\n'
        worker = b'console.error: RuntimeError: primitive integer division by zero (async in spin, pc 9)\n'
        fault = b'console.error: RuntimeError: application execution cancelled (serial in spin, pc 8)\r\n'

        port = Port([ready])
        port.responses[worker_trigger] = [worker[:18], worker[18:]]
        port.responses[b'reset\n'] = [ready]
        port.responses[b'snapshot\n'] = [frame(b'startup')]
        port.responses[command] = [fault[:15], fault[15:], b'console.info: test-control seed=12 ...\r\n']
        capture(port, job)
        commands = [b'reset\n', b'snapshot\n', command, b'reset\n']
        self.assertEqual(port.sent, commands + [worker_trigger])
        internal = Port([ready])
        internal.responses = port.responses
        capture(internal, {**job, 'ng3': 'internal'})
        self.assertEqual(internal.sent, commands)
        with self.assertRaisesRegex(kit.CaptureError, 'console fault'):
            capture(Port([ready, worker]), job)
        for malformed in ({'seed': 0}, {'mode': 'race\nreboot'}, {'traffic': 1}):
            with self.assertRaises(kit.CaptureError):
                kit.Session({**job, 'trials': [{**job['trials'][0], **malformed}]})
        with self.assertRaises(kit.CaptureError):
            kit.Session({**job, 'script': []})
        with self.assertRaises(kit.CaptureError):
            capture(Port([ready, fault]), job)
        with self.assertRaises(kit.CaptureError):
            capture(Port([fault]), JOB)

    def test_ng4_smart_hub_actions_follow_profile_replies(self):
        job = dict(pages=True, durationSec=10, profileIntervalMs=1000, timeoutSec=20)
        for bad in (dict(pages=1), dict(tabs=[1, 2, 0]), dict(profileIntervalMs=0)):
            with self.assertRaises(kit.CaptureError):
                kit.Session({**job, **bad})
        session = kit.Session(job)
        sent = []
        for second in range(1, 5):
            session.tick(second, sent.append)
            session.feed(b'Physical memory bytes: test\n', second)
            session.tick(second, sent.append)
        self.assertEqual(sent, [message for i in (62, 111, 67, 165)
                                for message in ('profile', f'click {i}', 'snapshot')])

    def test_ng4_resets_one_suspended_generation_and_times_only_the_replacement(self):
        job = {'timeoutSec': 660, 'ng4': True, 'port': BOARD['port'], 'identity': BOARD, 'output': 'soak.bin'}
        for bad in ({'timeoutSec': 5}, {'ng4': 1}, {'script': []}, {'profileIntervalMs': 500},
                    {'final': 'OK'}, {'accounting': True}, {'ng3': 'psram'}):
            with self.assertRaises(kit.CaptureError):
                kit.Session({**job, **bad})
        mounted = b'console.log: NG4 mounted\r\n'
        pending = b'console.log: NG4 pending\r\n'
        active = b'console.log: NG4 active\r\n'
        finished = b'console.log: NG4 finished 121 601000000\r\n'

        def begin():
            session = kit.Session(job)
            commands = []
            session.feed(mounted, 1)
            session.feed(pending, 4)
            session.tick(4, commands.append)
            self.assertEqual(commands, ['snapshot'])
            first = frame(b'suspended')
            session.feed(first[:3], 4)
            session.tick(4, commands.append)
            session.feed(first[3:], 4)
            session.tick(4, commands.append)
            session.feed(mounted, 5)
            session.tick(5, commands.append)
            self.assertEqual(commands, ['snapshot', 'reset', 'snapshot'])
            session.feed(frame(b'fresh'), 5)
            session.feed(pending, 8)
            session.feed(active, 11)
            return session, commands

        session, commands = begin()
        for n in range(1, 121):
            now = 11 + 5 * n
            session.tick(now, commands.append)
            session.feed(b'console.log: NG4 progress %d %d\r\n' % (n, 5000000 * n), now)
        session.feed(finished, 612)
        session.tick(612, commands.append)
        self.assertFalse(session.complete)
        session.feed(frame(b'complete'), 612)
        session.validate()
        self.assertEqual(commands, ['snapshot', 'reset', 'snapshot', 'snapshot'])
        for line in (finished, mounted, b'rst:0x8\n', b'task_wdt', frame(b'extra')):
            with self.assertRaises(kit.CaptureError):
                begin()[0].feed(line, 12)
        with self.assertRaisesRegex(kit.CaptureError, 'stalled'):
            begin()[0].tick(24, commands.append)
        with self.assertRaisesRegex(kit.CaptureError, 'timed out'):
            begin()[0].validate()

    def test_script_and_periodic_profile(self):
        job = {'timeoutSec': 3, 'durationSec': .8, 'profileIntervalMs': 400,
               'script': [{'at': 'ready', 'send': 'click 7', 'repeat': 2, 'intervalMs': 150}]}
        port = Port([b'not yet\n', b'rea', b'dy\n'])
        port.responses[b'profile\n'] = [b'console.info: Physical memory bytes: internal_free=5000\n']
        _, log = capture(port, job)
        self.assertEqual(port.sent.count(b'click 7\n'), 2)
        self.assertEqual(port.sent.count(b'profile\n'), 3)
        clicks = [e['ms'] for e in log if e.get('command') == 'click 7']
        self.assertGreaterEqual(clicks[0], 150)
        self.assertGreaterEqual(clicks[1] - clicks[0], 150)
        for bad in (Port(), Port([b'ready\n'])):
            with self.assertRaises(kit.CaptureError):
                capture(bad, job)
        for command in ('reboot', 'profile\nreset', 'serial 1 FF', 'click -1'):
            with self.assertRaises(kit.CaptureError):
                kit.Session({**job, 'script': [{'at': 'ready', 'send': command}]})


if __name__ == '__main__':
    unittest.main()
