# SilicTS host build and board locks. Project license not selected.
"""Hold a kernel lock until the parent closes its pipe. Never break a legacy lock."""
import contextlib
import json
import os
import sys
import time


@contextlib.contextmanager
def exclusive(path):
    if os.name == "nt":
        import ctypes
        import msvcrt
        from ctypes import wintypes as w

        create = ctypes.WinDLL("kernel32", use_last_error=True).CreateFileW
        create.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
        create.restype = w.HANDLE
        # GENERIC_WRITE | DELETE, no sharing, CREATE_NEW, DELETE_ON_CLOSE.
        handle = create(path, 0x40010000, 0, None, 1, 0x04000000, None)
        if handle == w.HANDLE(-1).value:
            error = ctypes.get_last_error()
            if error in (32, 80, 183) or (error == 5 and os.path.lexists(path)):
                raise BlockingIOError
            raise ctypes.WinError(error)
        with os.fdopen(msvcrt.open_osfhandle(handle, os.O_WRONLY | os.O_BINARY), "wb") as stream:
            yield stream
        return

    import fcntl

    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        fd = os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
        new = True
    except FileExistsError:
        fd = os.open(path, flags)
        new = False
    with os.fdopen(fd, "r+b") as stream:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # An earlier holder might have unlinked this inode before our flock.
        if not os.path.samestat(os.fstat(fd), os.stat(path, follow_symlinks=False)):
            raise BlockingIOError
        if not new and not stream.read(64).startswith(b'{"silictsLock":1,'):
            raise BlockingIOError
        try:
            stream.seek(0)
            stream.truncate()
            yield stream
        finally:
            if os.path.samestat(os.fstat(fd), os.stat(path, follow_symlinks=False)):
                os.unlink(path)


def main(path, seconds, label, pid):
    deadline = time.monotonic() + float(seconds)
    while True:
        try:
            with exclusive(path) as stream:
                stream.write(json.dumps(dict(silictsLock=1, label=label, pid=int(pid), start=time.time()),
                                        separators=(",", ":")).encode())
                stream.flush()
                print("locked", flush=True)
                sys.stdin.buffer.read(1)
                return 0
        except BlockingIOError:
            if time.monotonic() >= deadline:
                return 2
            time.sleep(0.25)


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
