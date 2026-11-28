"""uVM native POSIX pseudo-terminal transport. Project license not yet selected.

The simulator owns the master; a serial monitor opens ``monitor_endpoint``.
The held raw slave preserves startup output before a monitor opens the device.
Neither endpoint interprets application instructions or transforms bytes.
"""

import os
import threading


class PosixPtyStream:
    """A nonblocking, binary-safe PTY stream with explicit descriptor ownership."""

    def __init__(self):
        if os.name != "posix" or not hasattr(os, "openpty"):
            raise ValueError("Automatic PTY devices require a POSIX host such as Linux")
        import termios
        import tty

        self.lock = threading.Lock()
        self.master_fd = None
        self.slave_fd = None
        self.monitor_endpoint = None
        try:
            self.master_fd, self.slave_fd = os.openpty()
            os.set_inheritable(self.master_fd, False)
            os.set_inheritable(self.slave_fd, False)
            tty.setraw(self.slave_fd, when=termios.TCSANOW)
            os.set_blocking(self.master_fd, False)
            self.monitor_endpoint = os.ttyname(self.slave_fd)
        except BaseException:
            try:
                self.close()
            except OSError:
                pass
            raise

    def read(self, size):
        with self.lock:
            if self.master_fd is None:
                raise ValueError("PTY endpoint is closed")
            return os.read(self.master_fd, size)

    def write(self, data):
        with self.lock:
            if self.master_fd is None:
                raise ValueError("PTY endpoint is closed")
            return os.write(self.master_fd, data)

    def close(self):
        with self.lock:
            descriptors = (self.master_fd, self.slave_fd)
            self.master_fd = None
            self.slave_fd = None
            first_error = None
            for descriptor in descriptors:
                if descriptor is not None:
                    try:
                        os.close(descriptor)
                    except OSError as error:
                        first_error = first_error or error
            if first_error is not None:
                raise first_error
