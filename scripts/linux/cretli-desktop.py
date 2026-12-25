#!/usr/bin/env python3
"""Private stdio desktop helper for a Wayland portal session (no listener, no saved captures).

Same protocol as ``scripts/windows/cretli-desktop.ps1``: one JSON command per line, replies in
command order, unsolicited messages carry an ``ev`` field. The first line may instead be
``{"portal_token": "..."}`` with the single-use restore token of the previous portal session.

The protocol logic (``Helper``) uses only the standard library. dbus and GStreamer are imported
by ``PortalBackend`` when it is constructed, so ``--self-test`` runs without a portal.
"""
import base64
import glob
import json
import os
import select
import socket
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque

# Browser virtual-key code -> Linux evdev key code. evdev follows the keyboard layout, not the
# alphabet, so every entry is spelled out.
VK_TO_EVDEV = {
    8: 14, 9: 15, 13: 28, 16: 42, 17: 29, 18: 56, 27: 1, 32: 57,
    # Page Up, Page Down, End, Home, arrows, Insert, Delete
    33: 104, 34: 109, 35: 107, 36: 102, 37: 105, 38: 103, 39: 106, 40: 108, 45: 110, 46: 111,
    # Digits 0-9
    48: 11, 49: 2, 50: 3, 51: 4, 52: 5, 53: 6, 54: 7, 55: 8, 56: 9, 57: 10,
    # Letters A-Z
    65: 30, 66: 48, 67: 46, 68: 32, 69: 18, 70: 33, 71: 34, 72: 35, 73: 23, 74: 36, 75: 37, 76: 38,
    77: 50, 78: 49, 79: 24, 80: 25, 81: 16, 82: 19, 83: 31, 84: 20, 85: 22, 86: 47, 87: 17, 88: 45,
    89: 21, 90: 44,
    # Left Meta, menu (Compose)
    91: 125, 93: 127,
    # Numeric keypad 0-9, *, +, separator, -, ., /
    96: 82, 97: 79, 98: 80, 99: 81, 100: 75, 101: 76, 102: 77, 103: 71, 104: 72, 105: 73,
    106: 55, 107: 78, 108: 121, 109: 74, 110: 83, 111: 98,
    # F1-F12
    112: 59, 113: 60, 114: 61, 115: 62, 116: 63, 117: 64, 118: 65, 119: 66, 120: 67, 121: 68,
    122: 87, 123: 88,
    # ; = , - . / ` [ \ ] '
    186: 39, 187: 13, 188: 51, 189: 12, 190: 52, 191: 53, 192: 41, 219: 26, 220: 43, 221: 27, 222: 40,
}
BUTTONS = {0: 0x110, 2: 0x111}  # BTN_LEFT, BTN_RIGHT
KEY_ENTER, KEY_TAB, KEY_CTRL, KEY_V = 28, 15, 29, 47
CONSENT_TIMEOUT_S = 60
WAKE_SETTLE_S = 0.6  # Observed: the brightness is restored about 10 ms after the activity.
IDLE_TIMEOUT_S = 25
MAX_CLIPBOARD = 65536
VIDEO_SEND_POLL_S = 0.2


# Longest edge of a picture: two 1920 px monitors side by side stay sharp.
MAX_EDGE = 3840
# After input: a frame this much newer shows its effect; waiting ends after the second value.
INPUT_FRAME_S = 0.05
INPUT_EFFECT_S = 0.3


class HelperError(Exception):
    """A failure reported to Node with one of its known reply codes."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def keysym_text(value):
    """X keysyms for text: Latin-1 keysyms equal the code point, the rest use the Unicode range."""
    result = []
    for char in value:
        point = ord(char)
        latin1 = 0x20 <= point <= 0x7E or 0xA0 <= point <= 0xFF
        result.append(point if latin1 else 0x01000000 + point)
    return result


def scaled_size(size, max_size):
    """Output size for the longest edge `max_size`, never upscaled."""
    width, height = size
    limit = max(480, min(MAX_EDGE, int(max_size or 1280)))
    scale = min(1.0, limit / max(width, height, 1))
    return max(1, int(width * scale)), max(1, int(height * scale))


def monitor_layout(config, full_size):
    """Monitors of a whole-workspace picture from `kscreen-doctor -j`, in picture pixels.

    Empty unless the enabled outputs cover exactly the shared picture: a single shared monitor or
    a scaled layout cannot be mapped to pixels reliably, so the person then sees the whole picture.
    """
    outputs = [item for item in config.get('outputs', []) if item.get('enabled') and item.get('connected', True)]
    if len(outputs) < 2 or any(float(item.get('scale') or 1) != 1 for item in outputs):
        return []
    left = min(item['pos']['x'] for item in outputs)
    top = min(item['pos']['y'] for item in outputs)
    monitors = [{'id': str(item['name']), 'x': int(item['pos']['x'] - left), 'y': int(item['pos']['y'] - top),
                 'width': int(item['size']['width']), 'height': int(item['size']['height']),
                 **({'primary': True} if item.get('priority') == 1 else {})} for item in outputs]
    covered = (max(m['x'] + m['width'] for m in monitors), max(m['y'] + m['height'] for m in monitors))
    return sorted(monitors, key=lambda m: (m['x'], m['y'])) if covered == tuple(full_size) else []


def workspace_origin(config, full_size):
    """Only infer the origin when the stream spans multiple unscaled outputs."""
    outputs = [o for o in config.get('outputs', []) if o.get('enabled') and o.get('connected', True)]
    if not monitor_layout(config, full_size):
        return None
    for output in outputs:
        if any(type(v) is not int for v in (output['pos']['x'], output['pos']['y'],
                                            output['size']['width'], output['size']['height'])):
            return None
        w, h = output['size']['width'], output['size']['height']
        if w <= 0 or h <= 0 or (w, h) == full_size:
            return None
    return min(o['pos']['x'] for o in outputs), min(o['pos']['y'] for o in outputs)


def monitors_off(root='/sys/class/drm'):
    """True while a connected monitor is still switched off."""
    for connector in glob.glob(os.path.join(root, 'card*-*')):
        try:
            with open(os.path.join(connector, 'status')) as status, open(os.path.join(connector, 'dpms')) as dpms:
                if status.read().strip() == 'connected' and dpms.read().strip() != 'On':
                    return True
        except OSError:  # Unplugged meanwhile, or a connector without power state.
            continue
    return False


def clamp(value, low, high, default):
    try:
        number = int(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return default if number <= 0 else max(low, min(high, number))


def pack_nv12(data, width, height):
    """Tightly packed NV12 as ffmpeg reads it; GStreamer pads every row to a multiple of 4."""
    size = width * height * 3 // 2
    if len(data) == size:
        return data
    stride = (width + 3) & ~3
    if len(data) != stride * height * 3 // 2:
        return None
    view = memoryview(data)
    return b''.join(view[row * stride:row * stride + width] for row in range(height * 3 // 2))


class VideoFeed:
    """Writes whole NV12 frames to one connected socket at a fixed rate on its own thread.

    The first frame goes out at once; later slots repeat the newest picture, so a still screen
    keeps the frame rate. While the receiver blocks, newer pictures replace older ones.
    A stop takes effect between frames, so a receiver that still reads never gets a torn one.
    Only this thread writes to and closes the connection.
    """

    def __init__(self, connection, width, height, fps, on_closed, clock=time.monotonic):
        self.connection = connection
        self.width, self.height = width, height
        self.interval = 1 / fps
        self.on_closed = on_closed
        self.clock = clock
        self.condition = threading.Condition()
        self.frame = None
        self.paused = False
        self.stopped = False
        connection.settimeout(VIDEO_SEND_POLL_S)
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def push(self, data):
        frame = pack_nv12(data, self.width, self.height)
        if frame is None:
            print(f'unexpected NV12 frame of {len(data)} bytes', file=sys.stderr)
            return
        with self.condition:
            if not self.paused:
                self.frame = frame
                self.condition.notify_all()

    def pause(self, paused):
        """A locked screen sends nothing, not even the last picture."""
        with self.condition:
            self.paused = paused
            if paused:
                self.frame = None
            self.condition.notify_all()

    def next_frame(self, due):
        """Wait for the next slot; returns (picture, slot) or (None, None) once stopped."""
        with self.condition:
            while not self.stopped:
                if self.frame is None:
                    due = None
                    self.condition.wait()
                    continue
                now = self.clock()
                if due is None:
                    return self.frame, now
                if due <= now:
                    return self.frame, due
                self.condition.wait(due - now)
        return None, None

    def send_frame(self, frame):
        """Finish a started frame unless the receiver closes the socket."""
        view = memoryview(frame)
        while view:
            try:
                view = view[self.connection.send(view):]
            except socket.timeout:
                continue
        return True

    def run(self):
        due = None
        try:
            while True:
                frame, slot = self.next_frame(due)
                if frame is None:
                    break
                self.send_frame(frame)
                # A blocked receiver costs slots; it never causes a burst of catch-up frames.
                due = max(slot + self.interval, self.clock())
        except OSError as error:
            if not self.stopped:
                print(f'video socket closed: {error}', file=sys.stderr)
        finally:
            self.connection.close()
            if not self.stopped:
                self.on_closed()

    def stop(self):
        """Never blocks the main loop: the writer finishes its frame and closes on its own."""
        with self.condition:
            self.stopped = True
            self.condition.notify_all()


class Helper:
    """Command parser, FIFO replies, held-input tracking and the credit-paced JPEG stream."""

    def __init__(self, emit, backend, clock=time.monotonic):
        self.emit = emit
        self.backend = backend
        self.clock = clock
        self.token = None
        self.queue = deque()
        self.busy = False
        self.started = False
        self.main_only = False
        self.finished = False
        self.locked = False
        self.cursor = None
        self.keys = set()
        self.keysyms = set()
        self.buttons = set()
        self.stream = None
        self.video = None
        self.video_channel = None
        self.last_frame = None
        self.observed_frame = None
        self.observe_revision = 0
        self.seq = 0
        self.last_request = clock()

    # ---------- input lines ----------

    def feed(self, line):
        line = line.strip()
        if not line:
            return
        try:
            command = json.loads(line)
        except ValueError:
            command = None
        if isinstance(command, dict) and 'portal_token' in command and not self.started:
            token = command.get('portal_token')
            self.token = token if isinstance(token, str) and token else None
            return
        self.queue.append(command)
        self.drain()

    def drain(self):
        while self.queue and not self.busy and not self.finished:
            command = self.queue.popleft()
            self.last_request = self.clock()
            reply = self.execute(command)
            if reply is not None:
                self.emit(reply)

    def execute(self, command):
        """The reply of one command, or None when it is sent later (portal start)."""
        if not isinstance(command, dict) or not isinstance(command.get('type'), str):
            return {'ok': False, 'code': 'invalid-input'}
        kind = command['type']
        try:
            if kind == 'ping' and not self.started:
                self.busy = True
                if command.get('keepAwake') is False:
                    self.backend.prevent_idle = False
                self.main_only = command.get('mainMonitor') is True
                self.backend.start(self.token, self.finish_start, command.get('hideCursor') is True)
                return None
            return self.dispatch(kind, command)
        except HelperError as error:
            reply = {'ok': False, 'code': error.code}
            if error.code == 'desktop-unavailable' and isinstance(self.backend, PortalBackend):
                reason = self.backend.unavailable_reason()
                if reason:
                    reply['reason'] = reason
            return reply
        except Exception as error:  # A failed command must not end the helper.
            print(f'{kind} failed: {type(error).__name__}: {error}', file=sys.stderr)
            fallback = 'clipboard-failed' if kind.startswith('clipboard') else (
                'input-failed' if kind in ('pointer', 'key', 'text', 'release') else 'capture-failed')
            return {'ok': False, 'code': fallback}

    def finish_start(self, code, token=None):
        """Called once by the backend: `code` is None on success."""
        if not self.busy or self.finished:
            return
        self.busy = False
        if code:
            self.emit({'ok': False, 'code': code})
            self.finished = True
            self.backend.quit()
            return
        if self.main_only:
            # Before the first picture, so the capture never has to be reopened for it.
            main = next((item['id'] for item in self.backend.monitors if item.get('primary')), '')
            if main:
                self.backend.select_monitor(main)
        self.started = True
        self.last_request = self.clock()
        # Sent before the ping reply: the previous token is spent, the new one (if any) replaces it.
        self.emit({'ev': 'portal-token', 'token': token or None})
        self.emit({'ok': True, 'desktop': 'Default', 'system': False})
        self.drain()

    def dispatch(self, kind, command):
        if kind in ('keepalive', 'control'):
            return {'ok': True}
        if not self.started:
            raise HelperError('desktop-unavailable')
        if kind == 'ping':
            self.release()
            return {'ok': True, 'desktop': 'Default', 'system': False}
        if kind == 'release':
            self.release()
            return {'ok': True}
        if kind == 'display-list':
            width, height = self.backend.size
            monitor = {'id': 'Default', 'primary': True, 'virtualDisplay': False,
                       'width': width, 'height': height, 'modes': [{'width': width, 'height': height}]}
            return {'ok': True, 'display': {'displays': [monitor], 'monitors': self.backend.monitors,
                                            'monitor': self.backend.monitor}}
        if kind == 'display-view':
            return self.select_monitor(command)
        if kind in ('display-set', 'display-restore'):
            raise HelperError('display-unavailable')
        if kind in ('stream-start', 'stream-config'):
            return self.configure_stream(kind, command)
        if kind == 'stream-credit':
            if self.stream:
                self.stream['credits'] = min(8, self.stream['credits'] + clamp(command.get('count'), 1, 8, 1))
                self.backend.schedule_pump()
            return {'ok': True}
        if kind == 'stream-stop':
            self.stream = None
            self.backend.stop_stream()
            # Nothing is watching: do not keep encoding every change of the screen.
            self.backend.close_pipeline()
            return {'ok': True}
        if kind == 'video-stop':
            # A late stop of a replaced encoder must not end its successor.
            if command.get('channel') in (None, self.video_channel):
                self.video_stop()
            return {'ok': True}
        if kind == 'clipboard-get':
            return {'ok': True, 'text': self.backend.clipboard_get()[:MAX_CLIPBOARD]}
        if self.locked:
            raise HelperError('desktop-unavailable')
        if kind == 'video-start':
            self.video_start(command)
            return {'ok': True}
        if kind == 'desktop':
            return {'ok': True, 'desktop': 'Default'}
        if kind == 'wireframe-area':
            pos = getattr(self.backend, 'position', None)
            if not pos:
                return {'ok': True, 'area': None}
            left, top = getattr(self.backend, 'offset', (0, 0))
            return {'ok': True, 'area': [pos[0] + left, pos[1] + top, *self.backend.size]}
        if kind == 'cursor':
            return {'ok': True, 'desktop': 'Default', **self.cursor_fields()}
        if kind == 'frame':
            return self.frame(command)
        if kind == 'pointer':
            self.pointer(command)
        elif kind == 'key':
            self.key(command)
        elif kind == 'text':
            self.text(command)
        elif kind == 'clipboard-set':
            self.clipboard_set(command)
        else:
            raise HelperError('invalid-input')
        return {'ok': True}

    # ---------- capture ----------

    def select_monitor(self, command):
        """Show one monitor of a shared workspace; an empty id shows all of them."""
        wanted = command.get('text') or ''
        if wanted and wanted not in [item['id'] for item in self.backend.monitors]:
            raise HelperError('display-unavailable')
        self.release()
        self.backend.select_monitor(wanted)
        # Positions and pictures of the previous view mean nothing in the new one.
        self.cursor = None
        self.last_frame = None
        if self.stream:
            self.stream['sent'] = None
            self.backend.schedule_pump()
        return self.dispatch('display-list', {})

    def cursor_fields(self):
        """The portal draws the cursor into the picture; only injected positions are known."""
        return {'cursorX': self.cursor[0], 'cursorY': self.cursor[1]} if self.cursor else {}

    def frame(self, command):
        quality = clamp(command.get('quality'), 20, 95, 70)
        jpeg = self.backend.capture(quality, clamp(command.get('maxSize'), 480, MAX_EDGE, 1280))
        key = (quality, jpeg)
        if 'observeRevision' in command:
            # Observer polling must not disturb the agent's own screenshot cache.
            observed = (key, self.cursor)
            if observed != self.observed_frame:
                self.observed_frame = observed
                self.observe_revision += 1
            if command['observeRevision'] == self.observe_revision:
                return {'ok': True, 'same': True}
            return {'ok': True, 'observeRevision': self.observe_revision,
                    'jpeg': base64.b64encode(jpeg).decode('ascii'), **self.cursor_fields()}
        same = not command.get('force') and key == self.last_frame
        self.last_frame = key
        if same:
            return {'ok': True, 'same': True, **self.cursor_fields()}
        return {'ok': True, 'jpeg': base64.b64encode(jpeg).decode('ascii'), **self.cursor_fields()}

    def configure_stream(self, kind, command):
        if kind == 'stream-config' and not self.stream:
            return {'ok': True}
        previous = self.stream or {'credits': clamp(command.get('credits'), 1, 8, 2), 'sent': None, 'at': float('-inf')}
        fps = clamp(command.get('fps'), 1, 60, 0)
        self.stream = {**previous, 'fps': fps, 'quality': clamp(command.get('quality'), 20, 95, 70),
                       'maxSize': clamp(command.get('maxSize'), 480, MAX_EDGE, 1280), 'sent': None}
        self.backend.start_stream(1 / fps if fps else 0.015)
        if self.locked:
            self.emit({'ev': 'state', 'state': 'locked'})
        self.backend.schedule_pump()
        return {'ok': True}

    def pump(self):
        """Send the newest picture when it changed, a credit is free and the frame is due."""
        stream = self.stream
        if not stream or self.locked or stream['credits'] <= 0:
            return
        interval = 1 / stream['fps'] if stream['fps'] else 0.015
        started = self.clock()
        if started - stream['at'] < interval * 0.9:
            return
        jpeg = self.backend.latest(stream['quality'], stream['maxSize'])
        if jpeg is None or jpeg == stream['sent']:
            return
        stream['sent'] = jpeg
        stream['at'] = started
        stream['credits'] -= 1
        self.seq += 1
        self.emit({'ev': 'frame', 'seq': self.seq, **self.cursor_fields(),
                   'grabMs': 0, 'processMs': 0, 'encodeMs': 0, 'jpeg': base64.b64encode(jpeg).decode('ascii')})

    # ---------- raw video for the hardware encoder ----------

    def video_start(self, command):
        path = command.get('socket')
        width, height, fps = command.get('width'), command.get('height'), command.get('fps')
        sizes = all(type(value) is int and 2 <= value <= 4096 and value % 2 == 0 for value in (width, height))
        if not (isinstance(path, str) and path.startswith('/') and sizes and type(fps) is int and 1 <= fps <= 60
                and command.get('format') == 'nv12'):
            raise HelperError('invalid-input')
        self.video_stop()
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.settimeout(2)
            connection.connect(path)
            connection.settimeout(None)
        except OSError as error:
            connection.close()
            print(f'video socket unavailable: {error}', file=sys.stderr)
            raise HelperError('capture-failed') from None
        feed = VideoFeed(connection, width, height, fps,
                         lambda: self.backend.call_soon(lambda: self.video_ended(feed)))
        self.video = feed
        channel = command.get('channel')
        self.video_channel = channel if isinstance(channel, str) else None
        try:
            self.backend.open_video(width, height, feed.push)
        except Exception:
            self.video_stop()
            raise

    def video_stop(self):
        feed, self.video = self.video, None
        self.video_channel = None
        if feed is None:
            return
        self.backend.close_video()
        feed.stop()

    def video_ended(self, feed=None):
        """The receiver went away, or the capture of `feed` failed: Node sees the closed socket."""
        if feed is None or self.video is feed:
            self.video_stop()

    def set_locked(self, locked):
        """Screen lock or a lost PipeWire stream; input is released and refused while locked."""
        if locked == self.locked:
            return
        if locked:
            try:
                self.release()
            except Exception as error:
                print(f'release on lock failed: {error}', file=sys.stderr)
        self.locked = locked
        if self.video:
            self.video.pause(locked)
        if not self.started:
            return
        if locked:
            self.emit({'ev': 'state', 'state': 'locked'})
            return
        if self.stream:
            self.stream['sent'] = None
        self.emit({'ev': 'state', 'state': 'live', 'desktop': 'Default'})
        self.backend.schedule_pump()

    # ---------- input ----------

    def pointer(self, command):
        try:
            x, y = float(command['x']), float(command['y'])
        except (KeyError, TypeError, ValueError):
            raise HelperError('invalid-input') from None
        action = command.get('action')
        button = BUTTONS.get(command.get('button', 0))
        if not (0 <= x <= 1 and 0 <= y <= 1) or action not in ('move', 'down', 'up', 'wheel') or button is None:
            raise HelperError('invalid-input')
        width, height = self.backend.size
        self.backend.pointer_move(x * max(0, width - 1), y * max(0, height - 1))
        self.cursor = (x, y)
        if action == 'down':
            self.buttons.add(button)
            self.backend.button(button, True)
        elif action == 'up':
            self.backend.button(button, False)
            self.buttons.discard(button)
        elif action == 'wheel':
            delta = command.get('delta') or 0
            if delta:
                # Windows convention: positive scrolls up. The portal axis grows downwards.
                self.backend.axis(-1 if delta > 0 else 1)

    def key(self, command):
        code = VK_TO_EVDEV.get(command.get('key'))
        down = command.get('down')
        if code is None or not isinstance(down, bool):
            raise HelperError('invalid-input')
        if down:
            self.keys.add(code)
        self.backend.keycode(code, down)
        if not down:
            self.keys.discard(code)

    def tap_key(self, code):
        self.keys.add(code)
        self.backend.keycode(code, True)
        self.backend.keycode(code, False)
        self.keys.discard(code)

    def text(self, command):
        value = command.get('text')
        if not isinstance(value, str) or not value:
            raise HelperError('invalid-input')
        for char in value:
            if char == '\r':
                continue
            if char in '\n\t':
                self.tap_key(KEY_ENTER if char == '\n' else KEY_TAB)
                continue
            keysym = keysym_text(char)[0]
            self.keysyms.add(keysym)
            self.backend.keysym(keysym, True)
            self.backend.keysym(keysym, False)
            self.keysyms.discard(keysym)

    def clipboard_set(self, command):
        value = command.get('text')
        if not isinstance(value, str) or not value:
            raise HelperError('clipboard-failed')
        self.backend.clipboard_set(value)
        if command.get('down') is True:
            # Release held modifiers first so Ctrl+V is not turned into another shortcut.
            self.release()
            self.keys.add(KEY_CTRL)
            self.backend.keycode(KEY_CTRL, True)
            self.tap_key(KEY_V)
            self.backend.keycode(KEY_CTRL, False)
            self.keys.discard(KEY_CTRL)

    def release(self):
        for code in list(self.keys):
            self.backend.keycode(code, False)
            self.keys.discard(code)
        for keysym in list(self.keysyms):
            self.backend.keysym(keysym, False)
            self.keysyms.discard(keysym)
        for button in list(self.buttons):
            self.backend.button(button, False)
            self.buttons.discard(button)

    def idle(self):
        """True when Node stopped asking; the portal dialog does not count as idle time."""
        return not self.busy and self.clock() - self.last_request > IDLE_TIMEOUT_S


# ---------- xdg-desktop-portal + PipeWire ----------

PORTAL_NAME = 'org.freedesktop.portal.Desktop'
PORTAL_PATH = '/org/freedesktop/portal/desktop'
REMOTE_DESKTOP = 'org.freedesktop.portal.RemoteDesktop'
SCREEN_CAST = 'org.freedesktop.portal.ScreenCast'
CLIPBOARD = 'org.freedesktop.portal.Clipboard'
TEXT_MIMES = ('text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain')


class PortalBackend:
    """RemoteDesktop + ScreenCast portal session, JPEG frames through GStreamer `pipewiresrc`."""

    def __init__(self):
        import dbus
        from dbus.mainloop.glib import DBusGMainLoop
        import gi
        gi.require_version('Gst', '1.0')
        from gi.repository import GLib, Gst
        Gst.init(None)
        self.dbus, self.GLib, self.Gst = dbus, GLib, Gst
        DBusGMainLoop(set_as_default=True)
        self.bus = dbus.SessionBus()
        self.portal = self.bus.get_object(PORTAL_NAME, PORTAL_PATH)
        self.remote = dbus.Interface(self.portal, REMOTE_DESKTOP)
        self.screencast = dbus.Interface(self.portal, SCREEN_CAST)
        self.clipboard = dbus.Interface(self.portal, CLIPBOARD)
        self.loop = GLib.MainLoop()
        self.helper = None
        self.session = None
        self.node = None
        self.full_size = (0, 0)  # The shared picture; `size` is the part that is shown.
        self.size = (0, 0)
        self.offset = (0, 0)
        self.monitors = []
        self.monitor = ''
        self.done = None
        self.consent_timer = None
        self.pipeline = None
        self.pipeline_key = None
        self.pipeline_fd = None
        self.wanted = (70, 1280)  # JPEG quality, longest edge
        self.sample = None
        self.sample_at = 0.0
        self.sample_ready = threading.Event()
        self.video_pipeline = None
        self.video_fd = None
        self.pump_timer = None
        self.cursor_mode = 2
        self.awake_cookie = None
        self.screen_locked = False
        self.stream_lost = False
        self.session_closed = False
        self.clipboard_enabled = False
        self.clipboard_mimes = None
        self.clipboard_owner = False
        self.clipboard_text = ''

    def options(self, values=None):
        return self.dbus.Dictionary(values or {}, signature='sv')

    # ---------- session start ----------

    def request(self, call, values, then):
        """One portal request: subscribe to its Response, then call; `then(results)` on success."""
        token = f'cretli_{os.urandom(8).hex()}'
        sender = self.bus.get_unique_name()[1:].replace('.', '_')
        path = f'{PORTAL_PATH}/request/{sender}/{token}'
        match = []

        def response(code, results):
            match[0].remove()
            if int(code) != 0:
                # 1 = the person refused or closed the dialog.
                self.finish('consent-required' if int(code) == 1 else 'capture-failed')
                return
            try:
                then(results)
            except Exception as error:
                print(f'portal setup failed: {error}', file=sys.stderr)
                self.finish('capture-failed')

        match.append(self.bus.add_signal_receiver(
            response, signal_name='Response', dbus_interface='org.freedesktop.portal.Request',
            bus_name=PORTAL_NAME, path=path))
        try:
            call(self.options({**values, 'handle_token': token}))
        except Exception:
            match[0].remove()
            raise

    def start(self, token, done, hide_cursor=False):
        self.done = done
        self.cursor_mode = 1 if hide_cursor else 2  # Portal: 1 hidden, 2 drawn into the picture.
        self.wake_screens()  # First: waking or undimming the monitors later would end the stream.
        if getattr(self, 'prevent_idle', True):
            self.keep_awake()
        try:
            self.create_session(token)
        except Exception as error:
            print(f'portal unavailable: {error}', file=sys.stderr)
            self.GLib.idle_add(lambda: self.finish('capture-failed') and False)

    def create_session(self, token):
        def created(results):
            self.session = self.dbus.ObjectPath(str(results['session_handle']))
            self.bus.add_signal_receiver(
                self.on_session_closed, signal_name='Closed', dbus_interface='org.freedesktop.portal.Session',
                bus_name=PORTAL_NAME, path=self.session)
            self.select_devices(token)

        self.request(self.remote.CreateSession, {'session_handle_token': f'cretli_{os.urandom(8).hex()}'}, created)

    def select_devices(self, token):
        values = {'types': self.dbus.UInt32(3), 'persist_mode': self.dbus.UInt32(2)}
        if token:
            values['restore_token'] = token
        try:
            self.request(lambda options: self.remote.SelectDevices(self.session, options), values,
                         lambda _results: self.select_sources())
        except self.dbus.DBusException as error:
            if not token:
                raise
            # A malformed stored token must not block sharing for good: ask the person again.
            print(f'restore token rejected: {error.get_dbus_name()}', file=sys.stderr)
            self.select_devices(None)

    def select_sources(self):
        values = {'types': self.dbus.UInt32(1), 'multiple': False, 'cursor_mode': self.dbus.UInt32(self.cursor_mode)}
        self.request(lambda options: self.screencast.SelectSources(self.session, options), values,
                     lambda _results: self.start_session())

    def start_session(self):
        try:
            self.clipboard.RequestClipboard(self.session, self.options())
            self.watch_clipboard()
        except Exception as error:
            print(f'clipboard portal unavailable: {error}', file=sys.stderr)
        self.consent_timer = self.GLib.timeout_add_seconds(CONSENT_TIMEOUT_S, self.consent_expired)
        self.request(lambda options: self.remote.Start(self.session, '', options), {}, self.session_started)

    def session_started(self, results):
        streams = results.get('streams') or []
        if not streams:
            self.finish('capture-failed')
            return
        node, properties = streams[0]
        self.node = int(node)
        position = properties.get('position')
        self.position = tuple(map(int, position)) if position and len(position) == 2 else None
        width, height = properties.get('size', (0, 0))
        if int(width) <= 0 or int(height) <= 0:
            self.finish('capture-failed')
            return
        self.full_size = self.size = (int(width), int(height))
        self.monitors = self.read_monitors()
        self.clipboard_enabled = bool(results.get('clipboard_enabled', False))
        self.watch_screen_lock()
        token = results.get('restore_token')
        # finish_start drains queued commands immediately.
        self.update_lock()
        self.finish(None, str(token) if token else None)

    def keep_awake(self):
        """Keep the monitors on while connected."""
        try:
            saver = self.bus.get_object('org.freedesktop.ScreenSaver', '/ScreenSaver')
            self.awake_cookie = saver.Inhibit('Cretli', 'Remote desktop is connected',
                                              dbus_interface='org.freedesktop.ScreenSaver')
        except Exception as error:
            print(f'idle inhibition unavailable: {error}', file=sys.stderr)

    def wake_screens(self):
        """End idle dimming and monitor sleep before the stream exists.

        KWin closes a stream of several monitors on every output configuration change. After idle time
        Plasma dims the screens and restores them on the next input, so without this step the first click
        or key of a session would undim them and end the sharing.
        """
        woken = False
        try:
            saver = self.bus.get_object('org.freedesktop.ScreenSaver', '/ScreenSaver')
            saver.SimulateUserActivity(dbus_interface='org.freedesktop.ScreenSaver')
            woken = True
        except Exception as error:
            print(f'idle wake-up unavailable: {error}', file=sys.stderr)
        try:
            subprocess.run(['kscreen-doctor', '--dpms', 'on'], capture_output=True, timeout=3, check=True)
            deadline = time.monotonic() + 3
            while monitors_off() and time.monotonic() < deadline:
                time.sleep(0.05)
        except Exception as error:  # Not Plasma: the picture still works when the monitors are on.
            print(f'monitor wake-up unavailable: {error}', file=sys.stderr)
        if woken:
            time.sleep(WAKE_SETTLE_S)  # Plasma restores the brightness asynchronously and does not report it.

    def allow_sleep(self):
        cookie, self.awake_cookie = self.awake_cookie, None
        if cookie is None:
            return
        try:
            saver = self.bus.get_object('org.freedesktop.ScreenSaver', '/ScreenSaver')
            saver.UnInhibit(cookie, dbus_interface='org.freedesktop.ScreenSaver')
        except Exception as error:  # Leaving the bus ends the inhibition anyway.
            print(f'idle inhibition release failed: {error}', file=sys.stderr)

    def read_monitors(self):
        try:
            result = subprocess.run(['kscreen-doctor', '-j'], capture_output=True, timeout=3, check=True)
            config = json.loads(result.stdout)
            if self.position is None:
                self.position = workspace_origin(config, self.full_size)
            return monitor_layout(config, self.full_size)
        except Exception as error:  # Not Plasma, or an unknown format: only the whole picture.
            print(f'monitor layout unavailable: {error}', file=sys.stderr)
            return []

    def select_monitor(self, wanted):
        area = next((item for item in self.monitors if item['id'] == wanted), None)
        self.monitor = wanted if area else ''
        self.offset = (area['x'], area['y']) if area else (0, 0)
        self.size = (area['width'], area['height']) if area else self.full_size
        self.close_pipeline()  # The next capture opens it with the new crop.

    def crop(self):
        if not self.monitor:
            return ''
        (left, top), (width, height) = self.offset, self.size
        right, bottom = self.full_size[0] - left - width, self.full_size[1] - top - height
        return f'! videocrop left={left} top={top} right={right} bottom={bottom} '

    def consent_expired(self):
        self.consent_timer = None
        self.finish('consent-required')
        return False

    def finish(self, code, token=None):
        if self.consent_timer is not None:
            self.GLib.source_remove(self.consent_timer)
            self.consent_timer = None
        done, self.done = self.done, None
        if done:
            done(code, token)
        return False

    # ---------- lock and stream state ----------

    def watch_screen_lock(self):
        try:
            self.bus.add_signal_receiver(self.on_screen_saver, signal_name='ActiveChanged',
                                         bus_name='org.freedesktop.ScreenSaver',
                                         dbus_interface='org.freedesktop.ScreenSaver')
        except Exception as error:
            print(f'screen lock signal unavailable: {error}', file=sys.stderr)
        self.refresh_screen_lock()
        self.GLib.timeout_add_seconds(3, self.refresh_screen_lock)

    def refresh_screen_lock(self):
        # Recover missed signals, keeping the previous state on a D-Bus timeout.
        if self.session_closed:
            return False
        try:
            saver = self.bus.get_object('org.freedesktop.ScreenSaver', '/ScreenSaver', introspect=False)
            active = saver.GetActive(dbus_interface='org.freedesktop.ScreenSaver', timeout=0.3)
        except self.dbus.DBusException:
            return True
        self.on_screen_saver(active)
        return True

    def on_screen_saver(self, active):
        if self.screen_locked == bool(active):
            return
        self.screen_locked = bool(active)
        self.update_lock()
        if self.screen_locked:
            if self.helper.started:
                self.helper.emit({'ev': 'screen-locked'})
            # Discard the cached JPEG so the first frame after unlock is fresh.
            self.close_pipeline()

    def unavailable_reason(self):
        if self.session_closed:
            return 'sharing-ended'
        if self.screen_locked:
            return 'screen-locked'
        if self.stream_lost:
            return 'stream-lost'
        return None

    def update_lock(self):
        self.helper.set_locked(self.unavailable_reason() is not None)

    def closed_info(self, details):
        """Why the portal may have closed the session; never contains input or screen content."""
        last = getattr(self, 'last_input', None)
        return {
            'msSinceInput': None if last is None else int((time.monotonic() - last) * 1000),
            'screenLocked': bool(self.screen_locked),
            'monitorsOff': monitors_off(),
            'details': str(details)[:300],
        }

    def on_session_closed(self, *args):
        # Sharing was stopped at the computer. Stay locked: reconnecting would override that choice.
        if self.session_closed:
            return
        self.session_closed = True
        if self.helper.started:
            self.helper.emit({'ev': 'sharing-ended', 'info': self.closed_info(args[0] if args else {})})
        self.allow_sleep()
        self.close_video()
        self.close_pipeline()
        self.update_lock()

    def on_stream_lost(self, *_args):
        if self.stream_lost or self.session_closed:
            return
        self.stream_lost = True
        self.close_pipeline()
        self.update_lock()
        self.GLib.timeout_add_seconds(2, self.retry_stream)

    def retry_stream(self):
        if self.session_closed or not self.stream_lost:
            return False
        if self.screen_locked:
            return True
        try:
            self.open_pipeline(self.wanted)
        except Exception:
            self.close_pipeline()
            return True
        # Keep the GLib loop responsive to lock, revocation and release commands.
        self.retry_deadline = time.monotonic() + 2
        self.GLib.timeout_add(50, self.check_recovery)
        return False

    def check_recovery(self):
        if self.session_closed or not self.stream_lost:
            return False
        if self.screen_locked or not self.sample_ready.is_set():
            if not self.screen_locked and time.monotonic() < self.retry_deadline:
                return True
            self.close_pipeline()
            self.GLib.timeout_add_seconds(2, self.retry_stream)
            return False
        self.stream_lost = False
        self.update_lock()
        return False

    # ---------- capture ----------

    def build_pipeline(self, source, quality, width, height):
        pipeline = self.Gst.parse_launch(
            f'{source} ! queue leaky=downstream max-size-buffers=1 {self.crop()}! videoconvert ! videoscale '
            f'! video/x-raw,width={width},height={height},pixel-aspect-ratio=1/1 '
            f'! jpegenc quality={quality} ! appsink name=sink emit-signals=true sync=false max-buffers=1 drop=true')
        pipeline.get_by_name('sink').connect('new-sample', self.on_sample)
        return pipeline

    def on_sample(self, sink):
        """Runs on a GStreamer thread: keep the newest JPEG and wake the main loop."""
        sample = sink.emit('pull-sample')
        buffer = sample.get_buffer() if sample else None
        if buffer is not None:
            mapped, info = buffer.map(self.Gst.MapFlags.READ)
            if mapped:
                self.sample = bytes(info.data)
                self.sample_at = time.monotonic()
                buffer.unmap(info)
                self.sample_ready.set()
                self.schedule_pump()
        return self.Gst.FlowReturn.OK

    def pipeline_source(self):
        remote = self.screencast.OpenPipeWireRemote(self.session, self.options())
        fd = remote.take()
        return f'pipewiresrc fd={fd} path={self.node} always-copy=true', fd

    def open_pipeline(self, key):
        self.close_pipeline()
        quality, max_size = key
        source, fd = self.pipeline_source()
        self.pipeline_fd = fd
        self.pipeline = self.build_pipeline(source, quality, *scaled_size(self.size, max_size))
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect('message::error', self.on_stream_lost)
        bus.connect('message::eos', self.on_stream_lost)
        self.pipeline_key = key
        if self.pipeline.set_state(self.Gst.State.PLAYING) == self.Gst.StateChangeReturn.FAILURE:
            raise HelperError('capture-failed')

    def close_pipeline(self):
        pipeline, self.pipeline, self.pipeline_key = self.pipeline, None, None
        fd, self.pipeline_fd = self.pipeline_fd, None
        self.release_pipeline(pipeline, fd)
        self.sample = None
        self.sample_ready.clear()

    def release_pipeline(self, pipeline, fd):
        if pipeline is not None:
            pipeline.get_bus().remove_signal_watch()
            pipeline.set_state(self.Gst.State.NULL)
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass

    def ensure_pipeline(self, quality, max_size):
        self.wanted = (quality, max_size)
        if self.stream_lost or self.session_closed:
            raise HelperError('desktop-unavailable')
        if self.pipeline_key != self.wanted:
            self.open_pipeline(self.wanted)

    def capture(self, quality, max_size):
        self.ensure_pipeline(quality, max_size)
        if not self.sample_ready.wait(5):
            raise HelperError('capture-failed')
        self.await_effect()
        return self.sample

    def await_effect(self):
        """A picture taken right after input must not be the one from before it.

        An input that changes nothing draws no new frame, so the wait is short and bounded.
        """
        last = getattr(self, 'last_input', None)
        if last is None:
            return
        while time.monotonic() < last + INPUT_EFFECT_S and self.sample_at < last + INPUT_FRAME_S:
            time.sleep(0.01)

    def latest(self, quality, max_size):
        try:
            self.ensure_pipeline(quality, max_size)
        except Exception as error:
            print(f'stream capture failed: {error}', file=sys.stderr)
            self.on_stream_lost()
            return None
        return self.sample

    # ---------- raw NV12 for the hardware encoder ----------

    def build_video_pipeline(self, source, width, height, push):
        pipeline = self.Gst.parse_launch(
            f'{source} ! queue leaky=downstream max-size-buffers=1 {self.crop()}! videoconvert n-threads=4 ! videoscale '
            f'! video/x-raw,format=NV12,width={width},height={height},pixel-aspect-ratio=1/1,colorimetry=bt709 '
            f'! appsink name=sink emit-signals=true sync=false max-buffers=1 drop=true')

        def sample_ready(sink):
            sample = sink.emit('pull-sample')
            buffer = sample.get_buffer() if sample else None
            if buffer is not None:
                mapped, info = buffer.map(self.Gst.MapFlags.READ)
                if mapped:
                    data = bytes(info.data)
                    buffer.unmap(info)
                    push(data)
            return self.Gst.FlowReturn.OK

        pipeline.get_by_name('sink').connect('new-sample', sample_ready)
        return pipeline

    def open_video(self, width, height, push):
        self.close_video()
        source, fd = self.pipeline_source()
        self.video_fd = fd
        self.video_pipeline = self.build_video_pipeline(source, width, height, push)
        bus = self.video_pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect('message::error', self.on_video_lost)
        bus.connect('message::eos', self.on_video_lost)
        if self.video_pipeline.set_state(self.Gst.State.PLAYING) == self.Gst.StateChangeReturn.FAILURE:
            raise HelperError('capture-failed')

    def on_video_lost(self, *_args):
        # Closing the socket sends Node back to JPEG, which finds out whether the screen is gone.
        print('video capture failed', file=sys.stderr)
        self.helper.video_ended()

    def close_video(self):
        pipeline, self.video_pipeline = self.video_pipeline, None
        fd, self.video_fd = self.video_fd, None
        self.release_pipeline(pipeline, fd)

    def call_soon(self, callback):
        self.GLib.idle_add(lambda: callback() and False)

    def schedule_pump(self):
        self.GLib.idle_add(self.pump_once)

    def pump_once(self):
        self.helper.pump()
        return False

    def start_stream(self, interval):
        self.stop_stream()

        def tick():
            self.helper.pump()
            return True

        # Covers frames that arrived before they were due; damage events drive the rest.
        self.pump_timer = self.GLib.timeout_add(max(15, int(interval * 1000)), tick)

    def stop_stream(self):
        if self.pump_timer is not None:
            self.GLib.source_remove(self.pump_timer)
            self.pump_timer = None

    # ---------- input ----------

    def notify(self, method, *args):
        if self.session_closed:
            raise HelperError('desktop-unavailable')
        self.last_input = time.monotonic()
        try:
            method(self.session, self.options(), *args)
        except self.dbus.DBusException as error:
            print(f'portal input failed: {error.get_dbus_name()}', file=sys.stderr)
            raise HelperError('input-failed') from None

    def pointer_move(self, x, y):
        self.notify(self.remote.NotifyPointerMotionAbsolute, self.dbus.UInt32(self.node),
                    self.dbus.Double(self.offset[0] + x), self.dbus.Double(self.offset[1] + y))

    def button(self, code, pressed):
        self.notify(self.remote.NotifyPointerButton, self.dbus.Int32(code), self.dbus.UInt32(pressed))

    def axis(self, steps):
        self.notify(self.remote.NotifyPointerAxisDiscrete, self.dbus.UInt32(0), self.dbus.Int32(steps))

    def keycode(self, code, pressed):
        self.notify(self.remote.NotifyKeyboardKeycode, self.dbus.Int32(code), self.dbus.UInt32(pressed))

    def keysym(self, code, pressed):
        self.notify(self.remote.NotifyKeyboardKeysym, self.dbus.Int32(code), self.dbus.UInt32(pressed))

    # ---------- clipboard ----------

    def watch_clipboard(self):
        for signal, handler in (('SelectionOwnerChanged', self.on_selection_owner),
                                ('SelectionTransfer', self.on_selection_transfer)):
            self.bus.add_signal_receiver(handler, signal_name=signal, dbus_interface=CLIPBOARD,
                                         bus_name=PORTAL_NAME, path=PORTAL_PATH)

    def on_selection_owner(self, session, options):
        if session != self.session:
            return
        mimes = []
        pending = list(options.get('mime_types', []))
        while pending:  # Some portal backends wrap the list in a struct.
            item = pending.pop(0)
            if isinstance(item, str):
                mimes.append(str(item))
            else:
                pending = list(item) + pending
        self.clipboard_mimes = mimes
        self.clipboard_owner = bool(options.get('session_is_owner', False))

    def on_selection_transfer(self, session, _mime, serial):
        if session != self.session:
            return
        data = self.clipboard_text.encode('utf-8')
        fd = self.clipboard.SelectionWrite(self.session, serial).take()

        def write():
            ok = True
            try:
                with os.fdopen(fd, 'wb') as pipe:
                    pipe.write(data)
            except OSError:
                ok = False
            self.GLib.idle_add(lambda: self.clipboard.SelectionWriteDone(self.session, serial, ok) and False)

        threading.Thread(target=write, daemon=True).start()

    def clipboard_set(self, text):
        if not self.clipboard_enabled:
            raise HelperError('clipboard-failed')
        self.clipboard_text = text
        try:
            mimes = self.dbus.Array(TEXT_MIMES, signature='s')
            self.clipboard.SetSelection(self.session, self.options({'mime_types': mimes}))
        except self.dbus.DBusException:
            raise HelperError('clipboard-failed') from None
        self.clipboard_owner = True

    def clipboard_get(self):
        if not self.clipboard_enabled:
            raise HelperError('clipboard-failed')
        if self.clipboard_owner:
            return self.clipboard_text
        mime = TEXT_MIMES[0]
        if self.clipboard_mimes is not None:
            mime = next((item for item in TEXT_MIMES if item in self.clipboard_mimes), None)
            if mime is None:
                return ''
        try:
            fd = self.clipboard.SelectionRead(self.session, mime).take()
        except self.dbus.DBusException:
            raise HelperError('clipboard-failed') from None
        data, deadline = b'', time.monotonic() + 3
        try:
            while len(data) < MAX_CLIPBOARD * 4:
                ready, _, _ = select.select([fd], [], [], max(0, deadline - time.monotonic()))
                if not ready:
                    raise HelperError('clipboard-failed')
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                data += chunk
        finally:
            os.close(fd)
        return data.decode('utf-8', 'replace')

    # ---------- shutdown ----------

    def quit(self):
        self.loop.quit()

    def close(self):
        self.allow_sleep()
        self.stop_stream()
        self.close_video()
        self.close_pipeline()
        if self.session and not self.session_closed:
            try:
                session = self.bus.get_object(PORTAL_NAME, self.session)
                session.Close(dbus_interface='org.freedesktop.portal.Session')
            except Exception as error:  # Leaving the bus closes the session anyway.
                print(f'portal session close failed: {error}', file=sys.stderr)


def run():
    backend = PortalBackend()
    pending = bytearray()

    def emit(value):
        try:
            sys.stdout.write(json.dumps(value, separators=(',', ':')) + '\n')
            sys.stdout.flush()
        except OSError:
            backend.quit()

    helper = Helper(emit, backend)
    backend.helper = helper

    def readable(_fd, _condition):
        chunk = os.read(sys.stdin.fileno(), 65536)
        if not chunk:
            backend.quit()
            return False
        pending.extend(chunk)
        while True:
            end = pending.find(b'\n')
            if end < 0:
                break
            line = bytes(pending[:end]).decode('utf-8', 'replace')
            del pending[:end + 1]
            helper.feed(line)
        return True

    def watchdog():
        if helper.idle():
            backend.quit()
            return False
        return True

    GLib = backend.GLib
    GLib.io_add_watch(sys.stdin.fileno(), GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP, readable)
    GLib.timeout_add_seconds(3, watchdog)
    try:
        backend.loop.run()
    finally:
        feed = helper.video
        helper.video_stop()
        if feed:
            feed.thread.join(1)
        try:
            helper.release()
        except Exception as error:
            print(f'release on exit failed: {error}', file=sys.stderr)
        backend.close()


# ---------- self-test (no portal, no display) ----------

class FakeBackend:
    size = (1920, 1080)
    monitors = [{'id': 'DP-1', 'x': 0, 'y': 0, 'width': 1920, 'height': 1080}]
    monitor = ''

    def __init__(self):
        self.calls = []
        self.picture = b'jpeg-1'
        self.done = None

    def start(self, token, done, hide_cursor=False):
        self.calls.append(('start', token, hide_cursor))
        self.done = done

    def __getattr__(self, name):
        def record(*args):
            self.calls.append((name, *args))
        return record

    def capture(self, _quality, _max_size):
        return self.picture

    def latest(self, _quality, _max_size):
        return self.picture

    def clipboard_get(self):
        return 'from pc'

    def open_video(self, width, height, push):
        self.calls.append(('open_video', width, height))
        self.push = push


def self_test_video():
    """The frame channel against a real Unix socket: cadence, whole frames, lock and stop."""
    assert pack_nv12(bytes(range(6 * 2 * 3 // 2)), 6, 2) == bytes(range(18))
    padded = b'abcdef..ghijkl..mnopqr..'
    assert pack_nv12(padded, 6, 2) == b'abcdefghijklmnopqr'
    assert pack_nv12(b'short', 6, 2) is None

    with tempfile.TemporaryDirectory() as directory:
        path = os.path.join(directory, 'video.sock')
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        server.listen(2)
        server.settimeout(5)
        sent, backend = [], FakeBackend()
        helper = Helper(sent.append, backend)
        helper.started = True

        def ask(command):
            sent.clear()
            helper.feed(json.dumps(command))
            return sent[-1]

        def start(width, height, fps):
            reply = ask({'type': 'video-start', 'socket': path, 'width': width, 'height': height, 'fps': fps,
                         'format': 'nv12'})
            assert reply == {'ok': True}, reply
            peer = server.accept()[0]
            peer.settimeout(5)
            return peer

        def read(peer, size):
            data = bytearray()
            while len(data) < size:
                chunk = peer.recv(size - len(data))
                assert chunk, 'the socket closed inside a frame'
                data.extend(chunk)
            return bytes(data)

        # One picture from the source, then a still screen.
        size, fps = 16 * 16 * 3 // 2, 30
        began = time.monotonic()
        peer = start(16, 16, fps)
        backend.push(b'\x07' * size)
        assert read(peer, size) == b'\x07' * size
        assert time.monotonic() - began < 0.1, 'first frame too late'
        frames = 1
        while time.monotonic() - began < 1:
            assert read(peer, size) == b'\x07' * size
            frames += 1
        assert fps - 2 <= frames <= fps + 2, f'{frames} frames in one second'

        # A lock stops the picture; unlocking waits for a new one.
        helper.set_locked(True)
        time.sleep(0.1)
        peer.setblocking(False)
        try:
            while peer.recv(65536):
                pass
        except BlockingIOError:
            pass
        time.sleep(0.15)
        try:
            raise AssertionError(f'frames while locked: {len(peer.recv(65536))}')
        except BlockingIOError:
            pass
        assert ask({'type': 'video-start'}) == {'ok': False, 'code': 'desktop-unavailable'}
        helper.set_locked(False)
        peer.settimeout(5)
        backend.push(b'\x08' * size)
        assert read(peer, size) == b'\x08' * size
        assert ask({'type': 'video-stop'}) == {'ok': True}
        assert helper.video is None and ('close_video',) in backend.calls
        while peer.recv(65536):
            pass
        peer.close()

        # A receiver that stops reading: whole frames only, and the newest picture wins.
        size = 640 * 480 * 3 // 2
        peer = start(640, 480, 60)
        for value in range(1, 21):
            backend.push(bytes([value]) * size)
            time.sleep(0.02)
        received = bytearray()

        def drain():
            while True:
                chunk = peer.recv(65536)
                if not chunk:
                    return
                received.extend(chunk)

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        time.sleep(0.2)
        helper.video_stop()
        reader.join(5)
        peer.close()
        assert received and len(received) % size == 0, f'partial frame: {len(received)} bytes'
        values = []
        for offset in range(0, len(received), size):
            frame = received[offset:offset + size]
            assert frame.count(frame[0]) == size, 'mixed frame'
            values.append(frame[0])
        assert values == sorted(values) and values[-1] == 20 and len(set(values)) < 20, values

        def read_all(peer):
            data = bytearray()
            while True:
                chunk = peer.recv(65536)
                if not chunk:
                    return data
                data.extend(chunk)

        # Stop after a partial send, keep the receiver blocked past the old drain deadline.
        peer = start(640, 480, 60)
        feed = helper.video
        feed.connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        backend.push(bytes([3]) * size)
        time.sleep(0.2)
        prefix = peer.recv(size, socket.MSG_PEEK)
        assert 0 < len(prefix) < size, f'expected a partial frame, got {len(prefix)} bytes'
        stopped_at = time.monotonic()
        assert ask({'type': 'video-stop'}) == {'ok': True}
        assert time.monotonic() - stopped_at < 0.1, 'stop blocked the command loop'
        assert ask({'type': 'ping'})['ok'] is True
        time.sleep(5.2)
        assert feed.thread.is_alive(), 'writer abandoned a started frame'
        data = read_all(peer)
        peer.close()
        assert data and len(data) % size == 0, f'partial frame: {len(data)} bytes'
        assert data[-size:] == bytes([3]) * size, 'last frame was incomplete'
        feed.thread.join(1)
        assert not feed.thread.is_alive()

        # A receiver closing during a partial send ends the writer cleanly.
        peer = start(640, 480, 60)
        feed = helper.video
        feed.connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        backend.push(bytes(size))
        time.sleep(0.2)
        assert 0 < len(peer.recv(size, socket.MSG_PEEK)) < size
        helper.video_stop()
        peer.close()
        feed.thread.join(2)
        assert not feed.thread.is_alive()

        # A stop names its channel: a late one leaves the successor running.
        def named(channel):
            assert ask({'type': 'video-start', 'socket': path, 'width': 16, 'height': 16, 'fps': 30,
                        'format': 'nv12', 'channel': channel}) == {'ok': True}
            return server.accept()[0]

        first = named('one')
        second = named('two')
        assert ask({'type': 'video-stop', 'channel': 'one'}) == {'ok': True}
        assert helper.video is not None
        assert ask({'type': 'video-stop', 'channel': 'two'}) == {'ok': True}
        assert helper.video is None
        first.close()
        second.close()

        # The receiver going away ends the feed on the main loop.
        peer = start(16, 16, 30)
        peer.close()
        backend.calls.clear()
        backend.push(bytes(16 * 16 * 3 // 2))
        helper.video.thread.join(2)
        callbacks = [call[1] for call in backend.calls if call[0] == 'call_soon']
        assert len(callbacks) == 1
        callbacks[0]()
        assert helper.video is None

        for bad in ({'socket': 'relative'}, {'width': 15}, {'height': 0}, {'fps': 0}, {'format': 'bgra'}):
            command = {'type': 'video-start', 'socket': path, 'width': 16, 'height': 16, 'fps': 30, 'format': 'nv12'}
            assert ask({**command, **bad}) == {'ok': False, 'code': 'invalid-input'}, bad
        assert ask({'type': 'video-start', 'socket': path + '.missing', 'width': 16, 'height': 16, 'fps': 30,
                    'format': 'nv12'}) == {'ok': False, 'code': 'capture-failed'}
        server.close()


def self_test_recovery():
    from types import SimpleNamespace
    portal = PortalBackend.__new__(PortalBackend)
    portal.session_closed = portal.screen_locked = portal.stream_lost = False
    portal.sample_ready = threading.Event()
    portal.wanted = (90, 2560)
    events = []
    portal.helper = Helper(events.append, portal)
    portal.helper.started = True
    portal.schedule_pump = lambda: None
    portal.close_pipeline = portal.sample_ready.clear
    portal.open_pipeline = lambda key: events.append(key)
    portal.GLib = SimpleNamespace(timeout_add=lambda ms, fn: events.append(fn),
                                  timeout_add_seconds=lambda sec, fn: events.append(fn))
    portal.sample_ready.set()
    portal.on_screen_saver(True)
    assert not portal.sample_ready.is_set()
    assert portal.helper.execute({'type': 'frame'})['reason'] == 'screen-locked'
    portal.on_stream_lost()
    assert portal.retry_stream() and portal.wanted not in events
    portal.bus = SimpleNamespace(get_object=lambda *a, **k: SimpleNamespace(GetActive=lambda **kwargs: False))
    assert portal.refresh_screen_lock()
    assert portal.helper.execute({'type': 'wireframe-area'})['reason'] == 'stream-lost'
    assert not portal.retry_stream() and events[-1] == portal.check_recovery
    assert portal.check_recovery() and portal.helper.locked
    portal.sample_ready.set()
    assert not portal.check_recovery() and not portal.helper.locked
    portal.on_stream_lost()
    portal.retry_stream()
    portal.allow_sleep = portal.close_video = lambda: None
    portal.on_session_closed()
    portal.on_session_closed()
    ended = [event for event in events if isinstance(event, dict) and event.get('ev') == 'sharing-ended']
    assert len(ended) == 1
    assert set(ended[0]['info']) == {'msSinceInput', 'screenLocked', 'monitorsOff', 'details'}
    portal.sample_ready.set()
    assert not portal.check_recovery() and not portal.retry_stream()
    assert portal.helper.execute({'type': 'frame'})['reason'] == 'sharing-ended'


def self_test():
    self_test_recovery()
    keys = [8, 9, 13, 16, 17, 18, 27, 32, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 93, *range(48, 58),
            *range(65, 91), *range(96, 112), *range(112, 124), 186, 187, 188, 189, 190, 191, 192, 219, 220, 221, 222]
    assert all(key in VK_TO_EVDEV for key in keys), 'unmapped virtual key'
    expected = {65: 30, 66: 48, 67: 46, 90: 44, 48: 11, 49: 2, 57: 10, 37: 105, 46: 111, 91: 125, 112: 59, 123: 88}
    assert all(VK_TO_EVDEV[key] == code for key, code in expected.items())
    assert keysym_text('Aó') == [0x41, 0xF3]
    assert keysym_text('ż€') == [0x0100017C, 0x010020AC]
    assert scaled_size((3840, 2160), 1280) == (1280, 720)

    now = [0.0]
    sent, backend = [], FakeBackend()
    helper = Helper(sent.append, backend, clock=lambda: now[0])
    helper.feed('{"portal_token":"old"}')
    helper.feed('{"type":"ping"}')
    helper.feed('{"type":"keepalive"}')
    assert backend.calls == [('start', 'old', False)] and sent == [], 'replies wait for the dialog'
    now[0] = 55.0
    assert not helper.idle()
    backend.done(None, 'new')
    assert sent == [{'ev': 'portal-token', 'token': 'new'}, {'ok': True, 'desktop': 'Default', 'system': False},
                    {'ok': True}]

    def ask(command):
        sent.clear()
        helper.feed(json.dumps(command))
        return sent[-1]

    assert ask({'type': 'frame'})['jpeg'] == base64.b64encode(b'jpeg-1').decode()
    assert ask({'type': 'frame'}) == {'ok': True, 'same': True}
    assert 'jpeg' in ask({'type': 'frame', 'force': True})
    observe = {'type': 'frame', 'force': True, 'observeRevision': 0}
    revision = ask(observe)['observeRevision']
    assert ask({**observe, 'observeRevision': revision})['same']
    assert 'jpeg' in ask(observe), 'a new viewer needs the unchanged picture'
    assert ask({'type': 'frame'})['same']
    ask({'type': 'pointer', 'x': 1, 'y': 0.5, 'action': 'down', 'button': 2, 'delta': 0})
    ask({'type': 'key', 'key': 17, 'down': True})
    assert ('pointer_move', 1919.0, 539.5) in backend.calls and ('button', 0x111, True) in backend.calls
    assert ask({'type': 'cursor'}) == {'ok': True, 'desktop': 'Default', 'cursorX': 1.0, 'cursorY': 0.5}
    backend.calls.clear()
    ask({'type': 'release'})
    assert backend.calls == [('keycode', 29, False), ('button', 0x111, False)]
    backend.calls.clear()
    ask({'type': 'pointer', 'x': 0, 'y': 0, 'action': 'wheel', 'button': 0, 'delta': 120})
    ask({'type': 'text', 'text': 'ż\n'})
    assert ('axis', -1) in backend.calls and ('keysym', 0x0100017C, True) in backend.calls
    assert ('keycode', KEY_ENTER, True) in backend.calls
    backend.calls.clear()
    ask({'type': 'clipboard-set', 'text': 'x', 'down': True})
    assert backend.calls == [('clipboard_set', 'x'), ('keycode', 29, True), ('keycode', 47, True),
                             ('keycode', 47, False), ('keycode', 29, False)]
    assert ask({'type': 'clipboard-get'}) == {'ok': True, 'text': 'from pc'}
    for bad in ('not json', '[]', '{}', '{"type":"exec"}', '{"type":"key","key":255,"down":true}',
                '{"type":"pointer","x":2,"y":0,"action":"move"}'):
        sent.clear()
        helper.feed(bad)
        assert sent == [{'ok': False, 'code': 'invalid-input'}], bad
    assert ask({'type': 'display-set'}) == {'ok': False, 'code': 'display-unavailable'}
    assert ask({'type': 'display-list'})['display']['displays'][0]['width'] == 1920
    backend.calls.clear()
    assert ask({'type': 'display-view', 'text': 'DP-9'}) == {'ok': False, 'code': 'display-unavailable'}
    assert backend.calls == []
    assert ask({'type': 'display-view', 'text': 'DP-1'})['display']['monitors'][0]['id'] == 'DP-1'
    assert ('select_monitor', 'DP-1') in backend.calls
    assert ask({'type': 'cursor'}) == {'ok': True, 'desktop': 'Default'}, 'the old position is dropped'

    def output(name, x, y=0, **extra):
        return {'name': name, 'enabled': True, 'connected': True, 'scale': 1, 'pos': {'x': x, 'y': y},
                'size': {'width': 1920, 'height': 1200}, **extra}

    pair = {'outputs': [output('DP-3', 1920), output('DP-2', 0), output('HDMI-1', 9000, enabled=False)]}
    assert [(m['id'], m['x']) for m in monitor_layout(pair, (3840, 1200))] == [('DP-2', 0), ('DP-3', 1920)]
    assert monitor_layout(pair, (1920, 1200)) == [], 'one shared monitor has nothing to choose'
    ranked = {'outputs': [output('DP-3', 1920, priority=1), output('DP-2', 0, priority=2)]}
    assert [m['id'] for m in monitor_layout(ranked, (3840, 1200)) if m.get('primary')] == ['DP-3']
    for main_only, layout, chosen in ((True, ranked, ['DP-3']), (False, ranked, []), (True, pair, [])):
        single = FakeBackend()
        single.monitors = monitor_layout(layout, (3840, 1200))
        starter = Helper(sent.append, single)
        starter.feed(json.dumps({'type': 'ping', **({'mainMonitor': True} if main_only else {})}))
        single.done(None, None)
        assert [call[1] for call in single.calls if call[0] == 'select_monitor'] == chosen
    single.position, single.offset, single.size = (-1920, 0), (1920, 0), (1920, 1200)
    sent.clear()
    starter.feed('{"type":"wireframe-area"}')
    assert sent == [{'ok': True, 'area': [0, 0, 1920, 1200]}], 'one monitor keeps its place on the desktop'
    sent.clear()
    assert workspace_origin(pair, (3840, 1200)) == (0, 0)
    assert workspace_origin(pair, (1920, 1200)) is None
    assert workspace_origin({'outputs': [output('A', -1920), output('B', 0)]}, (3840, 1200)) == (-1920, 0)
    assert workspace_origin({'outputs': [output('A', 0), output('B', 0)]}, (1920, 1200)) is None
    assert workspace_origin({'outputs': [output('A', 0, scale=2), output('B', 1920)]}, (3840, 1200)) is None
    assert monitor_layout({'outputs': [output('A', 0, scale=2), output('B', 1920)]}, (3840, 1200)) == []
    assert [m['x'] for m in monitor_layout({'outputs': [output('A', -1920), output('B', 0)]}, (3840, 1200))] == [0, 1920]

    view = PortalBackend.__new__(PortalBackend)
    view.full_size, view.monitors, view.close_pipeline = (3840, 1200), monitor_layout(pair, (3840, 1200)), lambda: None
    view.select_monitor('DP-3')
    assert view.size == (1920, 1200) and view.offset == (1920, 0)
    assert view.crop() == '! videocrop left=1920 top=0 right=0 bottom=0 '
    view.last_input = time.monotonic()
    view.sample_at = view.last_input - 1
    view.await_effect()
    assert INPUT_EFFECT_S <= time.monotonic() - view.last_input < INPUT_EFFECT_S + 0.2, 'an old picture is waited out'
    view.last_input = time.monotonic()
    view.sample_at = view.last_input + INPUT_FRAME_S
    view.await_effect()
    assert time.monotonic() - view.last_input < INPUT_FRAME_S, 'a newer picture is used at once'
    view.select_monitor('')
    assert view.size == (3840, 1200) and view.offset == (0, 0) and view.crop() == ''

    class Saver:
        def __init__(self):
            self.calls = []

        def get_object(self, *_args):
            return self

        def SimulateUserActivity(self, **_kwargs):
            self.calls.append('activity')

        def Inhibit(self, *_args, **_kwargs):
            self.calls.append('inhibit')
            return 0  # A valid cookie.

        def UnInhibit(self, cookie, **_kwargs):
            self.calls.append(('release', cookie))

    with tempfile.TemporaryDirectory() as directory:
        for name, status, dpms in (('card1-DP-1', 'disconnected', 'Off'), ('card1-DP-2', 'connected', 'On')):
            os.mkdir(os.path.join(directory, name))
            for key, value in (('status', status), ('dpms', dpms)):
                with open(os.path.join(directory, name, key), 'w') as file:
                    file.write(value + '\n')
        assert not monitors_off(directory), 'an unplugged connector does not count'
        with open(os.path.join(directory, 'card1-DP-2', 'dpms'), 'w') as file:
            file.write('Off\n')
        assert monitors_off(directory)

    runs, real_run = [], subprocess.run
    view.bus = Saver()
    view.create_session = lambda token: runs.append(token)
    subprocess.run = lambda args, **_kwargs: runs.append(args)
    real_off, globals()['monitors_off'] = monitors_off, lambda: False
    real_settle, globals()['WAKE_SETTLE_S'] = WAKE_SETTLE_S, 0
    try:
        view.start('token', None)
        assert view.cursor_mode == 2
        view.start('token', None, True)
        assert view.cursor_mode == 1
        view.prevent_idle = False
        view.start('token', None)
    finally:
        subprocess.run, globals()['monitors_off'] = real_run, real_off
        globals()['WAKE_SETTLE_S'] = real_settle
    assert runs == [['kscreen-doctor', '--dpms', 'on'], 'token'] * 3, 'monitors wake before the stream starts'
    view.allow_sleep()
    view.allow_sleep()
    assert view.bus.calls == ['activity', 'inhibit', 'activity', 'inhibit', 'activity', ('release', 0)], \
        'idle dimming ends before every stream, inhibition is optional and released once'

    sent.clear()
    helper.feed('{"type":"stream-start","fps":0,"quality":70,"maxSize":1280,"credits":1}')
    helper.pump()
    assert sent[-1]['ev'] == 'frame' and sent[-1]['seq'] == 1
    backend.picture, now[0] = b'jpeg-2', 56.0
    sent.clear()
    helper.pump()
    assert sent == [], 'no credit, no frame'
    ask({'type': 'stream-credit', 'count': 1})
    helper.pump()
    assert sent[-1]['jpeg'] == base64.b64encode(b'jpeg-2').decode()

    sent.clear()
    helper.set_locked(True)
    assert sent == [{'ev': 'state', 'state': 'locked'}]
    assert ask({'type': 'desktop'}) == {'ok': False, 'code': 'desktop-unavailable'}
    assert ask({'type': 'frame'}) == {'ok': False, 'code': 'desktop-unavailable'}
    assert ask({'type': 'release'}) == {'ok': True}
    sent.clear()
    helper.set_locked(False)
    assert sent == [{'ev': 'state', 'state': 'live', 'desktop': 'Default'}]
    now[0] = 90.0
    assert helper.idle()

    denied, refused = FakeBackend(), []
    other = Helper(refused.append, denied, clock=lambda: 0.0)
    other.feed('{"type":"ping","hideCursor":true}')
    assert denied.calls == [('start', None, True)]
    denied.done('consent-required')
    assert refused == [{'ok': False, 'code': 'consent-required'}] and ('quit',) in denied.calls

    self_test_video()


if __name__ == '__main__':
    if '--self-test' in sys.argv:
        self_test()
        print('self-test ok')
    elif '--dump-keymap' in sys.argv:
        print(json.dumps(VK_TO_EVDEV))
    else:
        run()
