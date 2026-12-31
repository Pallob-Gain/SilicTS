"""SilicTS output-only serial monitor. Project license not selected."""

from contextlib import closing
import sys
import time


def monitor(serial, name, baud, duration_ms, output):
    # Opening serial with asserted RTS/DTR can reboot an ESP board.
    timeout = min(0.1, duration_ms / 1000) if duration_ms else 0.1
    with closing(serial.Serial(port=None, baudrate=baud, timeout=timeout, exclusive=True)) as port:
        port.dtr = False
        port.rts = False
        port.port = name
        port.open()
        deadline = time.monotonic() + duration_ms / 1000 if duration_ms else None
        while deadline is None or time.monotonic() < deadline:
            data = port.read(min(port.in_waiting or 1, 4096))
            if data:
                output.write(data)
                output.flush()


if __name__ == "__main__":
    try:
        import serial

        monitor(serial, sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.stdout.buffer)
    except KeyboardInterrupt:
        sys.exit(130)
    except (ImportError, OSError, ValueError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
