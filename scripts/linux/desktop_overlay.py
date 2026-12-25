"""What the person at the computer sees while an agent uses the desktop.

A green frame around the shared screens, the agent's pointer gliding to its next target, a ring for a
click, an outline of a named control and a badge with a Stop button. The windows live in the compositor's
overlay layer and take no input except on the badge. KWin leaves them out of screen sharing, so the agent
never works on its own markers; when that cannot be confirmed nothing is shown. An ordinary screenshot
taken by the user does contain them.

Commands are JSON lines on stdin, events are JSON lines on stdout. The process ends with stdin.
"""
import json
import os
import sys

QML = b"""
import QtQuick
import org.kde.layershell as LayerShell

Window {
    id: root
    property bool badge: false
    property var target: null
    property bool shown: false
    property bool paused: false
    property bool still: false
    property bool atLeft: false
    property string title: ""
    property string stopText: ""
    readonly property color tone: paused ? "#e6b422" : "#2ecc71"
    signal stopRequested()
    signal placed()

    color: "transparent"
    flags: badge ? Qt.FramelessWindowHint : Qt.FramelessWindowHint | Qt.WindowTransparentForInput
    width: badge ? pill.width + 24 : 100
    height: badge ? pill.height + 24 : 100
    LayerShell.Window.scope: "cretli-agent"
    LayerShell.Window.layer: LayerShell.Window.LayerOverlay
    LayerShell.Window.keyboardInteractivity: LayerShell.Window.KeyboardInteractivityNone
    LayerShell.Window.activateOnShow: false
    LayerShell.Window.screen: target
    LayerShell.Window.exclusionZone: badge ? 0 : -1
    LayerShell.Window.anchors: badge
        ? LayerShell.Window.AnchorBottom | (atLeft ? LayerShell.Window.AnchorLeft : LayerShell.Window.AnchorRight)
        : LayerShell.Window.AnchorTop | LayerShell.Window.AnchorBottom | LayerShell.Window.AnchorLeft | LayerShell.Window.AnchorRight

    function pulse() { if (!still) beat.restart() }
    function hidePointer() { pointer.visible = false; box.visible = false; ring.visible = false; label.visible = false; trail.visible = false }
    // x and y are pixels of this window; `ms` is the travel time of the pointer.
    function act(x, y, ms, text, area, press) {
        travel.stop(); ringAnim.stop(); ring.visible = false; trail.visible = false; rest.stop()
        const travelMs = still || !pointer.visible ? 0 : ms
        pointer.visible = true
        box.visible = area.length === 4
        if (box.visible) { box.x = area[0] - 3; box.y = area[1] - 3; box.width = area[2] + 6; box.height = area[3] + 6 }
        label.text = text
        label.visible = text !== ""
        const top = box.visible ? box.y : y
        const bottom = box.visible ? box.y + box.height : y + 30
        label.x = Math.max(6, Math.min(root.width - label.width - 6, box.visible ? box.x : x + 22))
        label.y = top - label.height - 8 > 0 ? top - label.height - 8 : Math.min(root.height - label.height - 6, bottom + 8)
        press_ = press
        moveX.to = x; moveY.to = y
        moveX.duration = travelMs; moveY.duration = travelMs
        travel.start()
        pulse()
    }
    function drag(x, y, x2, y2, text) {
        act(x, y, 0, text, [], true)
        trail.x = x; trail.y = y
        trail.width = Math.hypot(x2 - x, y2 - y)
        trail.rotation = Math.atan2(y2 - y, x2 - x) * 180 / Math.PI
        trail.visible = true
        moveX.to = x2; moveY.to = y2; moveX.duration = still ? 0 : 300; moveY.duration = moveX.duration
        travel.restart()
    }
    function note(text) {
        label.text = text; label.visible = true
        label.x = Math.max(6, Math.min(root.width - label.width - 6, pointer.visible ? pointer.x + 22 : (root.width - label.width) / 2))
        label.y = pointer.visible ? Math.min(root.height - label.height - 6, pointer.y + 34) : 14
        rest.restart(); pulse()
    }
    property bool press_: false

    Item {
        id: frame
        anchors.fill: parent
        visible: root.shown && !root.badge
        opacity: 0.75
        Rectangle { anchors.fill: parent; color: "transparent"; border.width: 3; border.color: root.tone }
        Repeater {
            model: 4
            Rectangle {
                readonly property bool side: index > 1
                width: side ? 26 : frame.width
                height: side ? frame.height : 26
                x: index === 3 ? frame.width - width : 0
                y: index === 1 ? frame.height - height : 0
                readonly property color strong: Qt.rgba(root.tone.r, root.tone.g, root.tone.b, 0.42)
                readonly property color none: Qt.rgba(root.tone.r, root.tone.g, root.tone.b, 0)
                gradient: Gradient {
                    orientation: side ? Gradient.Horizontal : Gradient.Vertical
                    GradientStop { position: 0; color: index % 2 ? none : strong }
                    GradientStop { position: 1; color: index % 2 ? strong : none }
                }
            }
        }
        // Only an action animates the frame: a permanent pulse would repaint both screens all the time.
        SequentialAnimation {
            id: beat
            NumberAnimation { target: frame; property: "opacity"; to: 1; duration: 150 }
            NumberAnimation { target: frame; property: "opacity"; to: 0.75; duration: 900 }
        }
    }

    Item {
        anchors.fill: parent
        visible: root.shown && !root.badge
        Rectangle { id: trail; visible: false; height: 5; radius: 3; color: root.tone; opacity: 0.7; transformOrigin: Item.Left }
        Rectangle { id: box; visible: false; color: "transparent"; radius: 5; border.width: 3; border.color: root.tone }
        Rectangle {
            id: ring
            visible: false
            width: 40; height: 40; radius: 20
            x: pointer.x - 20; y: pointer.y - 20
            color: "transparent"; border.width: 4; border.color: root.tone
        }
        Canvas {
            id: pointer
            visible: false
            width: 30; height: 36
            onPaint: {
                const c = getContext("2d")
                c.beginPath()
                c.moveTo(2, 2); c.lineTo(2, 28); c.lineTo(9, 22); c.lineTo(14, 33); c.lineTo(19, 31); c.lineTo(14, 20); c.lineTo(23, 20)
                c.closePath()
                c.fillStyle = "#ffffff"; c.fill()
                c.lineWidth = 2.5; c.lineJoin = "round"; c.strokeStyle = "#0b5d33"; c.stroke()
            }
        }
        Rectangle {
            id: label
            property alias text: words.text
            visible: false
            width: words.width + 18; height: words.height + 8; radius: height / 2
            color: root.paused ? "#8a6a0a" : "#1b7f47"
            Text { id: words; anchors.centerIn: parent; color: "white"; font.pixelSize: 14; font.bold: true; textFormat: Text.PlainText }
        }
        ParallelAnimation {
            id: travel
            NumberAnimation { id: moveX; target: pointer; property: "x"; easing.type: Easing.InOutQuad }
            NumberAnimation { id: moveY; target: pointer; property: "y"; easing.type: Easing.InOutQuad }
            onFinished: {
                if (root.press_) { ring.visible = true; if (root.still) ring.scale = 1; else ringAnim.restart() }
                rest.restart()
            }
        }
        ParallelAnimation {
            id: ringAnim
            NumberAnimation { target: ring; property: "scale"; from: 0.5; to: 1.8; duration: 450; easing.type: Easing.OutQuad }
            NumberAnimation { target: ring; property: "opacity"; from: 1; to: 0; duration: 450 }
            onFinished: { ring.visible = false; ring.opacity = 1; ring.scale = 1 }
        }
        Timer { id: rest; interval: 1800; onTriggered: { box.visible = false; label.visible = false; trail.visible = false; ring.visible = false } }
    }

    Rectangle {
        id: pill
        anchors.centerIn: parent
        visible: root.badge && root.shown
        width: row.width + 22; height: row.height + 12; radius: height / 2
        color: root.paused ? "#8a6a0a" : "#1b7f47"
        Row {
            id: row
            anchors.centerIn: parent
            spacing: 10
            Text { text: root.title; color: "white"; font.pixelSize: 14; font.bold: true; textFormat: Text.PlainText; anchors.verticalCenter: parent.verticalCenter }
            Rectangle {
                width: stop.width + 18; height: stop.height + 8; radius: height / 2
                color: "white"
                Text { id: stop; anchors.centerIn: parent; text: root.stopText; color: "#1b7f47"; font.pixelSize: 14; font.bold: true; textFormat: Text.PlainText }
                MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: root.stopRequested() }
            }
        }
    }
}
"""

# Runs once in KWin: marks the windows of this process and reports how many screen sharing really leaves out.
HIDE = """
const mine = workspace.windowList().filter((w) => w.pid === %d);
for (const w of mine) w.excludeFromCapture = true;
callDBus(%s, "/Overlay", "org.cretli.Overlay", "Hidden", mine.filter((w) => w.excludeFromCapture === true).length);
"""

HIDE_TRIES = 8


def emit(value):
    sys.stdout.write(json.dumps(value) + '\n')
    sys.stdout.flush()


class Overlay:
    def __init__(self, app, options):
        from PyQt6.QtCore import QUrl
        from PyQt6.QtQml import QQmlComponent, QQmlEngine
        self.app = app
        self.engine = QQmlEngine()
        self.component = QQmlComponent(self.engine)
        self.component.setData(QML, QUrl())
        if not self.component.isReady():
            raise RuntimeError(self.component.errorString())
        self.area = options['area']
        self.windows = []
        left, top, width, height = self.area
        for screen in app.screens():
            g = screen.geometry()
            if g.x() < left + width and g.x() + g.width() > left and g.y() < top + height and g.y() + g.height() > top:
                self.windows.append((g, self.window(screen, options, False)))
        if not self.windows:
            raise RuntimeError('the shared area is on no screen')
        primary = app.primaryScreen()
        screen = primary if any(g == primary.geometry() for g, _w in self.windows) else \
            next(s for s in app.screens() if s.geometry() == self.windows[0][0])
        self.badge = self.window(screen, options, True)
        self.badge_screen = screen.geometry()
        self.badge.stopRequested.connect(lambda: emit({'ev': 'stop'}))
        self.all = [w for _g, w in self.windows] + [self.badge]
        self.last = self.windows[0][1]
        self.tries = 0
        self.watch_bus()

    def window(self, screen, options, badge):
        window = self.component.createWithInitialProperties({
            'target': screen, 'badge': badge, 'title': options.get('title', 'Cretli'), 'stopText': options.get('stop', 'Stop'),
            'still': bool(options.get('still'))})
        if window is None:
            raise RuntimeError(self.component.errorString())
        window.setScreen(screen)
        window.setVisible(True)
        return window

    def watch_bus(self):
        import dbus
        import dbus.service
        from dbus.mainloop.glib import DBusGMainLoop
        self.bus = dbus.SessionBus(private=True, mainloop=DBusGMainLoop())
        self.kwin = self.bus.get_name_owner('org.kde.KWin')
        overlay = self

        class Receiver(dbus.service.Object):
            @dbus.service.method('org.cretli.Overlay', in_signature='i', out_signature='', sender_keyword='sender')
            def Hidden(self, count, sender=None):
                if sender == overlay.kwin:
                    overlay.hidden(int(count))

        self.receiver = Receiver(self.bus, '/Overlay')

    def hide_from_capture(self):
        """The windows stay fully transparent until KWin confirms that captures skip them."""
        import tempfile
        import dbus
        self.tries += 1
        scripting = dbus.Interface(self.bus.get_object(self.kwin, '/Scripting', introspect=False), 'org.kde.kwin.Scripting')
        with tempfile.NamedTemporaryFile(mode='w', suffix='.js', prefix='cretli-overlay-') as file:
            file.write(HIDE % (os.getpid(), json.dumps(self.bus.get_unique_name())))
            file.flush()
            number = scripting.loadScript(file.name, file.name, timeout=1)
            try:
                if number >= 0:
                    self.bus.get_object(self.kwin, f'/Scripting/Script{number}', introspect=False).run(
                        dbus_interface='org.kde.kwin.Script', timeout=1)
            finally:
                scripting.unloadScript(file.name, timeout=1)

    def hidden(self, count):
        from PyQt6.QtCore import QTimer
        if self.badge.property('shown'):
            return
        if count >= len(self.all):
            for window in self.all:
                window.setProperty('shown', True)
            emit({'ev': 'ready'})
        elif self.tries < HIDE_TRIES:
            QTimer.singleShot(100, self.hide_from_capture)
        else:
            emit({'ev': 'failed', 'error': 'capture exclusion not confirmed'})
            self.app.quit()

    def locate(self, x, y):
        """Fractions of the shared picture -> (geometry, window, local x, local y)."""
        left, top, width, height = self.area
        gx, gy = left + x * width, top + y * height
        for g, window in self.windows:
            if g.x() <= gx < g.x() + g.width() and g.y() <= gy < g.y() + g.height():
                return g, window, gx - g.x(), gy - g.y()
        return None

    def clear_badge(self, x, y):
        """The agent does not see the badge, so it must never cover the agent's target."""
        g = self.badge_screen
        left, top, width, height = self.area
        gx, gy = left + x * width - g.x(), top + y * height - g.y()
        margin = 12
        near = self.badge.width() + margin
        if gy < g.height() - 220 or not 0 <= gx < g.width():
            return
        left_side = self.badge.property('atLeft')
        if gx <= near if left_side else gx >= g.width() - near:
            self.badge.setProperty('atLeft', not left_side)
            self.badge.update()  # The new place takes effect with the next frame of the badge, which is otherwise idle.

    def call(self, window, name, *args):
        from PyQt6.QtCore import QMetaObject, Q_ARG, Q_RETURN_ARG, Qt, QVariant
        QMetaObject.invokeMethod(window, name, Qt.ConnectionType.DirectConnection,
                                 Q_RETURN_ARG(QVariant), *[Q_ARG(QVariant, value) for value in args])

    def handle(self, command):
        kind = command.get('t')
        if kind == 'state':
            for window in self.all:
                window.setProperty('paused', command.get('paused') is True)
                if command.get('title'):
                    window.setProperty('title', command['title'])
            return
        text = str(command.get('label') or '')[:80]
        if kind == 'note':
            for _g, window in self.windows:
                if window is self.last:
                    self.call(window, 'note', text)
            return
        if kind != 'act':
            return
        place = self.locate(command['x'], command['y'])
        if not place:
            return
        g, window, x, y = place
        self.clear_badge(command['x'], command['y'])
        for _g, other in self.windows:
            if other is not window:
                self.call(other, 'hidePointer')
        self.last = window
        if 'x2' in command:
            self.clear_badge(command['x2'], command['y2'])
            left, top, width, height = self.area
            x2, y2 = left + command['x2'] * width - g.x(), top + command['y2'] * height - g.y()
            self.call(window, 'drag', x, y, x2, y2, text)
            return
        box = command.get('box')
        area = []
        if box:
            left, top, width, height = self.area
            area = [left + box[0] * width - g.x(), top + box[1] * height - g.y(), box[2] * width, box[3] * height]
        self.call(window, 'act', x, y, int(command.get('ms', 300)), text, area, command.get('press') is True)


def main():
    from PyQt6.QtCore import QSocketNotifier, QTimer
    from PyQt6.QtGui import QGuiApplication
    options = json.loads(sys.stdin.buffer.raw.readline())
    app = QGuiApplication(['cretli-agent-overlay', '-platform', 'wayland'])
    app.setQuitOnLastWindowClosed(False)
    overlay = Overlay(app, options)
    pending = bytearray()

    def readable():
        chunk = os.read(0, 65536)
        if not chunk:
            app.quit()
            return
        pending.extend(chunk)
        while (end := pending.find(b'\n')) >= 0:
            line = bytes(pending[:end])
            del pending[:end + 1]
            try:
                overlay.handle(json.loads(line))
            except Exception as error:  # A marker must never end the overlay, let alone the session.
                print(f'overlay command failed: {error}', file=sys.stderr)

    notifier = QSocketNotifier(0, QSocketNotifier.Type.Read)
    notifier.activated.connect(readable)
    QTimer.singleShot(150, overlay.hide_from_capture)
    code = app.exec()
    # Skip interpreter teardown: Qt objects owned by QML and Python would be destroyed in random order.
    sys.stdout.flush()
    os._exit(code)


if __name__ == '__main__':
    main()
