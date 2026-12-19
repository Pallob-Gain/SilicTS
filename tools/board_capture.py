"""SilicTS board-kit USB capture. Project license not selected.

Run with the ESP-IDF Python and pyserial. The parent owns the board lock,
checks the image and analyzes the raw captures. Read one job as JSON on
stdin so the USB serial number never appears in command lines or logs.
"""
import json
import math
import re
import sys
import time
import zlib
from pathlib import Path


FAULT = re.compile(rb'Guru Meditation|Backtrace:|task_wdt|abort\(\)|panic(?:ked at)?|'
                   rb'assert failed|ASSERT \d+|Brownout|memory allocation of|console\.error|uncaught', re.I)
RESET = re.compile(rb'rst:0x|cpu_start: Pro cpu start|start in 4|USB console ready', re.I)
COMMAND = re.compile(r'profile|snapshot|click [0-9]{1,5}|touch [0-9]{1,5} [0-9]{1,5}')
SAMPLE = re.compile(rb'\b(BENCH|CYC) ([1-9][0-9]{0,7}) ([\w.+-]+) '
                    rb'(-?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?|n/a)$')
TERMINAL = re.compile(rb'(?:BENCH|CYC) [1-9][0-9]{0,7} [\w.+-]+|ROUNDEND [1-9][0-9]{0,7}')
MAGIC = b'\x00U'


class CaptureError(Exception):
    """Only fixed, non-sensitive messages may reach stderr."""


def require(condition, reason='invalid capture configuration'):
    if not condition:
        raise CaptureError(reason)


def positive(value):
    require(type(value) in (int, float) and math.isfinite(value) and value > 0)
    return value


def marker(value):
    require(isinstance(value, str) and 0 < len(value) <= 512 and value.isprintable())
    return value.encode('utf8')


def usb_id(value):
    if isinstance(value, str) and re.fullmatch(r'0[xX][0-9a-fA-F]{1,4}', value):
        value = int(value, 16)
    require(type(value) is int and 0 <= value <= 65535, 'invalid USB identity')
    return value


def identity(job):
    usb = job.get('identity', job)
    require(isinstance(usb, dict), 'invalid USB identity')
    port = job.get('port')
    require(isinstance(port, str) and re.fullmatch(r'COM[1-9][0-9]{0,3}', port, re.I), 'invalid COM port')
    serial = usb.get('serial')
    require(isinstance(serial, str) and serial.strip() and serial.isprintable(), 'missing USB serial')
    return port.upper(), usb_id(usb.get('vid')), usb_id(usb.get('pid')), serial


def present(expected, ports):
    matches = [p for p in ports() if p.device.upper() == expected[0]]
    if not matches:
        return False
    require(len(matches) == 1, 'ambiguous USB port')
    p = matches[0]
    require((p.vid, p.pid, p.serial_number) == expected[1:], 'USB identity mismatch')
    return True


def connect(expected, serial, ports, clock=time.monotonic, sleep=time.sleep):
    # A flash can briefly detach USB. A different device on the same COM
    # number is a hard failure, never a reason to try opening it.
    deadline = clock() + 30
    while clock() < deadline:
        if present(expected, ports):
            port = serial.Serial(None, baudrate=115200, timeout=0.05, write_timeout=2)
            port.dtr = False
            port.rts = False
            port.port = expected[0]
            try:
                port.open()
                if present(expected, ports):
                    return port
            except serial.SerialException:
                pass
            except Exception:
                port.close()
                raise
            port.close()
        sleep(0.25)
    raise CaptureError('verified USB port unavailable after upload')


def script_item(spec):
    require(isinstance(spec, dict) and set(spec) <= {'at', 'send', 'repeat', 'intervalMs'})
    command = spec.get('send')
    require(isinstance(command, str) and COMMAND.fullmatch(command), 'unsupported capture command')
    repeat = spec.get('repeat', 1)
    require(type(repeat) is int and 1 <= repeat <= 100000)
    return {'at': marker(spec.get('at')), 'command': command, 'left': repeat,
            'interval': positive(spec.get('intervalMs', 250)) / 1000, 'next': None}


class ControlTrials:
    """Run only the two NG3 images. Never queue a reset during a trial:
    the console interrupt hook itself sets cancellation on receipt of reset.
    """
    def __init__(self, job):
        self.external = job['ng3'] == 'psram'
        require(job['ng3'] in ('internal', 'psram') and job.get('timeoutSec') == 120)
        require(not any(k in job for k in ('script', 'profileIntervalMs', 'rounds', 'triggers')))
        trials = job.get('trials')
        require(isinstance(trials, list) and 1 <= len(trials) <= 256)
        self.commands = []
        for item in trials:
            require(isinstance(item, dict) and set(item) == {'seed', 'traffic', 'mode'})
            mode, seed, traffic = item['mode'], item['seed'], item['traffic']
            require(mode in ('cancel', 'expire', 'race', 'timer') and type(traffic) is bool)
            require(type(seed) is int and 0 < seed <= 0xffffffff)
            suffix = ' traffic' if traffic else ''
            self.commands.append(f'test-control {mode} {seed}{suffix} serial 1 01')
        self.state = 'boot'
        self.index = 0

    def tick(self, now, send):
        if self.state == 'boot' and now >= 1:
            self.state = 'reset'
        if self.state == 'reset':
            send('reset')
            self.state = 'mount'
        elif self.state == 'snapshot':
            send('snapshot')
            self.state = 'frame'
        elif self.state == 'start':
            send(self.commands[self.index])
            self.state = 'trial'
        elif self.state == 'start-worker':
            send('serial 1 0102')
            self.state = 'worker'

    def line(self, line):
        if self.state == 'boot' and line == b'console.log: NG3 ready 16384':
            self.state = 'reset'
        elif self.state == 'mount' and line == b'console.log: NG3 ready 16384':
            if not self.index:
                self.state = 'snapshot'
            elif self.index < len(self.commands):
                self.state = 'start'
            else:
                self.state = 'start-worker' if self.external else 'done'
        elif self.state == 'trial' and re.fullmatch(
                rb'console\.error: RuntimeError: application (execution cancelled|watchdog timeout) '
                rb'\(serial in spin, pc [0-9]+\)', line):
            self.state = 'report'
            return True
        elif self.state == 'report' and line.startswith(b'console.info: test-control seed='):
            self.index += 1
            self.state = 'reset'
        elif self.state == 'worker' and re.fullmatch(
                rb'console\.error: RuntimeError: primitive integer division by zero \(async in spin, pc [0-9]+\)', line):
            self.state = 'done'
            return True
        return False


class AsyncSoak:
    """Reset only while the NG4 stream is suspended on its first timer."""
    def __init__(self, job):
        require(job['ng4'] is True and job.get('timeoutSec') == 660 and
                set(job) <= {'timeoutSec', 'ng4', 'port', 'identity', 'output', 'events'})
        self.state = 'boot'
        self.last = 0
        self.start = None

    def tick(self, now, send):
        require(now - self.last <= 12, 'NG4 stream stalled')
        if self.state == 'reset':
            send('reset')
            self.state = 'remount'
        elif self.state in ('before', 'after', 'end'):
            send('snapshot')
            self.state += '-frame'

    def frame(self):
        next_state = {'before-frame': 'reset', 'after-frame': 'pending', 'end-frame': 'done'}
        require(self.state in next_state, 'unexpected NG4 snapshot')
        self.state = next_state[self.state]

    def line(self, line, now):
        if b'NG4 ' not in line:
            return
        if self.state == 'boot' and line == b'console.log: NG4 mounted':
            self.state = 'initial'
        elif self.state in ('boot', 'initial') and line == b'console.log: NG4 pending':
            self.state = 'before'
        elif self.state == 'remount' and line == b'console.log: NG4 mounted':
            self.state = 'after'
        elif self.state == 'pending' and line == b'console.log: NG4 pending':
            self.state = 'begin'
        elif self.state == 'begin' and line == b'console.log: NG4 active':
            self.state = 'running'
            self.start = now
        else:
            row = re.fullmatch(rb'console\.log: NG4 (progress|finished) [1-9]\d* [1-9]\d*', line)
            require(self.state == 'running' and row, 'unexpected NG4 marker')
            if row[1] == b'finished':
                require(now - self.start >= 600, 'short NG4 soak')
                self.state = 'end'
        self.last = now


class Session:
    def __init__(self, job):
        self.timeout = positive(job.get('timeoutSec'))
        require(sum(key in job for key in ('final', 'confirm', 'durationSec', 'ng3', 'ng4')) == 1)
        self.ng4 = AsyncSoak(job) if 'ng4' in job else None
        self.ng3 = ControlTrials(job) if 'ng3' in job else None
        self.final = marker(job['final']) if 'final' in job else None
        self.accounting = job.get('accounting', False)
        if self.accounting:
            require(self.accounting is True and self.final == b'console.info: test-counts done' and
                    set(job) <= {'final', 'timeoutSec', 'accounting', 'port', 'identity', 'output', 'events'})
        self.duration = positive(job['durationSec']) if 'durationSec' in job else None
        self.period = positive(job['profileIntervalMs']) / 1000 if 'profileIntervalMs' in job else None
        confirm = job.get('confirm', [])
        require(isinstance(confirm, list) and ('confirm' not in job or confirm))
        self.confirm = [marker(text) for text in confirm]
        script = job.get('script', [])
        require(isinstance(script, list) and (not self.confirm or not (script or self.period)))
        self.script = [script_item(item) for item in script]
        self.waiting_for_profile = bool(self.period and self.duration and not self.script)
        self.tabs = list(job.get('tabs', []))
        if self.tabs:
            require(self.tabs == [1, 2, 0] and all(type(i) is int for i in self.tabs)
                    and self.waiting_for_profile, 'invalid tab sequence')
        self.navigation = [f'input 1 {tab}' for tab in self.tabs]
        if 'pages' in job:
            require(job['pages'] is True and self.waiting_for_profile and not self.tabs, 'invalid page sequence')
            # Narrow layout: charging, overview, devices, overview.
            self.navigation = ['click 62', 'click 111', 'click 67', 'click 165']
        self.next_command = False
        self.start = None if self.script or self.waiting_for_profile else 0
        # USB can enumerate while the ROM is still printing boot messages.
        # Arm the reset guard only when requesting a fresh snapshot.
        self.snapshot_at = min(2.0, self.timeout / 2)
        self.profile_at = 1.0 if self.waiting_for_profile else 0
        self.profile_pending = False
        self.ending = False
        self.complete = False
        self.active = False
        self.pending = bytearray()
        self.rows = {}
        self.rounds = job.get('rounds')
        if 'rounds' in job:
            require(isinstance(self.rounds, list) and len(self.rounds) == 2 and
                    all(type(n) is int for n in self.rounds) and 1 <= self.rounds[0] <= self.rounds[1] <= 100000)
        prefix = job.get('prefix', 'CYC' if (self.final or b'').startswith(b'ROUNDEND ') else 'BENCH')
        require(prefix in ('BENCH', 'CYC'))
        self.prefix = prefix.encode()
        require(isinstance(job.get('cases', []), list))
        self.cases = {marker(case) for case in job.get('cases', [])}
        require(len(self.cases) == len(job.get('cases', [])))

    def line(self, line, now):
        if self.ng3:
            expected = self.ng3.line(line.rstrip(b'\r'))
            self.complete = self.ng3.state == 'done'
            if expected:
                return
        require(not FAULT.search(line), 'console fault')
        require(not self.active or not RESET.search(line), 'unexpected board reset')
        line = line.rstrip()
        if self.ng4:
            self.ng4.line(line, now)
            self.active = self.ng4.state != 'boot'
            return
        match = SAMPLE.search(line)
        if self.rounds and re.search(rb'\b(?:BENCH|CYC)\s', line):
            require(match, 'malformed benchmark sample')
        if match:
            self.active = True
            prefix, number, name, value = match.groups()
            # Only Node decides which suite-specific cases may be n/a.
            if value != b'n/a':
                require(math.isfinite(float(value)), 'nonfinite benchmark sample')
            if prefix == self.prefix:
                row = self.rows.setdefault(int(number), set())
                require(name not in row, 'duplicate benchmark sample')
                row.add(name)
        if self.confirm and b'USB console ready' in line:
            self.snapshot_at = now
        if self.waiting_for_profile and b'USB console ready' in line:
            self.profile_at = now
        if self.profile_pending and b'Physical memory bytes:' in line:
            self.next_command = bool(self.navigation)
            self.profile_pending = False
            if self.waiting_for_profile:
                self.waiting_for_profile = False
                self.start = now
                self.profile_at = now + self.period
                self.active = True
        for item in self.script:
            if item['next'] is None and item['at'] in line:
                self.active = True
                if self.start is None:
                    self.start = now
                item['next'] = now
        if self.final:
            if TERMINAL.fullmatch(self.final):
                tag = b' '.join(match.groups()[:3]) if match else line.removeprefix(b'console.log: ')
                self.complete |= tag == self.final
            else:
                self.complete |= self.final in line

    def feed(self, data, now):
        # Host protocol v1 permits binary snapshots between console lines.
        # Never search payloads for fault banners or accept a stale text echo
        # as proof that the Display firmware answered the snapshot command.
        self.pending.extend(data)
        while self.pending:
            if self.pending.startswith(MAGIC):
                if len(self.pending) < 7:
                    return
                size = int.from_bytes(self.pending[3:7], 'little')
                require(size <= 64 * 1024 * 1024, 'oversized console frame')
                end = 7 + size
                if len(self.pending) < end + 4:
                    return
                require(zlib.crc32(self.pending[2:end]) == int.from_bytes(self.pending[end:end+4], 'little'),
                        'bad console frame CRC')
                require(self.pending[2] == 1, 'command failed or unexpected console frame')
                if self.ng3:
                    require(self.ng3.state == 'frame', 'unexpected NG3 snapshot')
                    self.ng3.state = 'start'
                if self.ng4:
                    self.ng4.frame()
                    self.complete = self.ng4.state == 'done'
                if self.confirm and self.active and all(self.pending.find(text, 7, end) >= 0 for text in self.confirm):
                    self.complete = True
                del self.pending[:end+4]
                continue
            newline = self.pending.find(b'\n')
            frame = self.pending.find(MAGIC)
            if frame >= 0 and (newline < 0 or frame < newline):
                self.line(bytes(self.pending[:frame]).rstrip(b'\r'), now)
                del self.pending[:frame]
            elif newline >= 0:
                self.line(bytes(self.pending[:newline]).rstrip(b'\r'), now)
                del self.pending[:newline+1]
            else:
                require(len(self.pending) < 65536, 'oversized console line')
                # An expected fault may be split across USB reads. Check the
                # complete line above, and reject trailing fragments below.
                if not self.ng3:
                    require(not FAULT.search(self.pending), 'console fault')
                require(not self.active or not RESET.search(self.pending), 'unexpected board reset')
                return

    def tick(self, now, send):
        if self.complete:
            return
        if self.ng4:
            self.ng4.tick(now, send)
            return
        if self.ng3:
            self.ng3.tick(now, send)
            self.active = self.ng3.state != 'boot'
            return
        if self.accounting and not self.active and now >= self.snapshot_at:
            send('test-control counts')
            self.active = True
        if self.confirm and now >= self.snapshot_at:
            send('snapshot')
            self.snapshot_at = now + 1
            self.active = True
        # USB can accept writes before startup. Probe after the banner or
        # one second if already booted. Only the initial read is retryable.
        if self.waiting_for_profile and now >= self.profile_at:
            send('profile')
            self.profile_pending = True
            self.profile_at = now + max(1.0, self.period)
        if self.start is None:
            return
        if self.next_command:
            self.next_command = False
            send(self.navigation.pop(0))
            send('snapshot')
        for item in self.script:
            if item['next'] is not None and item['left'] and now >= item['next']:
                if item['command'] == 'profile':
                    if self.profile_pending:
                        continue
                    self.profile_pending = True
                send(item['command'])
                item['next'] = now + item['interval']
                item['left'] -= 1
        if self.duration and now - self.start >= self.duration:
            if self.period and not self.ending:
                if self.profile_pending:
                    return
                send('profile')
                self.ending = self.profile_pending = True
            self.complete = not self.profile_pending
        elif self.period and now >= self.profile_at and not self.profile_pending:
            send('profile')
            self.profile_at = now + self.period
            self.profile_pending = True

    def validate(self):
        require(self.complete, 'capture timed out')
        require(not self.navigation, 'missing navigation command')
        if self.ng3:
            require(not self.pending, 'truncated NG3 capture')
        if self.ng4:
            require(not self.pending, 'truncated NG4 capture')
        require(not self.pending.startswith(MAGIC), 'truncated console frame')
        require(not any(item['left'] for item in self.script), 'incomplete command script')
        require(not self.profile_pending, 'missing profile reply')
        if self.rounds:
            first, last = self.rounds
            cases = self.rows.get(first)
            require(cases and self.cases <= cases and all(self.rows.get(i) == cases for i in range(first, last + 1)),
                    'missing or inconsistent benchmark round')


def capture(session, port, raw, events, clock=time.monotonic):
    start = clock()
    done = None
    size = 0

    def event(name, **fields):
        json.dump(dict(ms=round((clock() - start) * 1000, 3), event=name, **fields), events)
        events.write('\n')
        events.flush()

    def send(command):
        data = (command + '\n').encode('ascii')
        require(port.write(data) == len(data), 'short console write')
        event('send', command=command)

    event('open')
    while True:
        elapsed = clock() - start
        if done is not None and elapsed >= done:
            break
        if elapsed >= session.timeout:
            break
        session.tick(elapsed, send)
        data = port.read(max(1, min(port.in_waiting, 16384)))
        elapsed = clock() - start
        if data:
            size += raw.write(data)
            session.feed(data, elapsed)
        if session.complete and done is None:
            # Keep the end of the line and catch a fault immediately after
            # the terminal marker without waiting for another round.
            require(elapsed <= session.timeout, 'capture timed out')
            event('terminal', offset=size)
            done = elapsed + 0.2
    session.validate()
    require(size > 0, 'empty capture')
    event('complete', bytes=size)
    return {'ok': True, 'bytes': size}


def run(action, job, serial, ports):
    require(isinstance(job, dict))
    expected = identity(job)
    if action == 'check':
        # A failed upload can detach the native USB port briefly. Wait only
        # for absence. present() rejects a replacement device immediately.
        wait = job.get('waitSec', 0)
        require(type(wait) is int and 0 <= wait <= 30)
        deadline = time.monotonic() + wait
        while not present(expected, ports):
            require(time.monotonic() < deadline, 'verified USB port absent')
            time.sleep(0.1)
        return {'ok': True}
    require(action == 'capture')
    session = Session(job)
    output = Path(job['output'])
    events = Path(job.get('events', output.with_suffix('.events.jsonl')))
    for path in (output, events):
        require(not re.search(r'voice[-_]assistant|echo[-_]bot', str(path.resolve()), re.I), 'forbidden capture path')
    # Preserve partial raw bytes on failure. Never replace an earlier run.
    with output.open('xb') as raw, events.open('x', encoding='utf8') as log:
        port = connect(expected, serial, ports)
        try:
            return capture(session, port, raw, log)
        finally:
            port.close()


def main():
    try:
        require(len(sys.argv) == 2 and sys.argv[1] in ('check', 'capture'), 'expected check or capture')
        job = json.load(sys.stdin.buffer)
        import serial
        from serial.tools import list_ports
        print(json.dumps(run(sys.argv[1], job, serial, list_ports.comports)))
        return 0
    except CaptureError as error:
        print(error, file=sys.stderr)
    except ImportError:
        print('ESP-IDF Python with pyserial required', file=sys.stderr)
    except Exception:
        # The exception can contain a raw console line, path or USB ID.
        print('invalid job or board capture I/O failure', file=sys.stderr)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
