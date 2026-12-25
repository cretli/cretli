"""One bounded AT-SPI or Plasma read. No text/value interfaces or accessibility actions."""
import json
import sys


def inside(rect, outer):
    x, y, w, h = rect
    left, top, width, height = outer
    return w > 0 and h > 0 and left <= x and top <= y and x + w <= left + width and y + h <= top + height


def monitor_origin(client, outer):
    """Some Qt Wayland clients report SCREEN relative to the output origin."""
    import subprocess
    data = subprocess.run(['kscreen-doctor', '-j'], capture_output=True, timeout=0.5, check=True)
    for output in json.loads(data.stdout)['outputs']:
        if not output.get('enabled') or not output.get('connected', True) or output.get('scale') != 1:
            continue
        pos, size = output['pos'], output['size']
        origin = pos['x'], pos['y']
        if origin == client[:2] and inside(outer, (*origin, size['width'], size['height'])):
            return True
    return False


def kwin_frame(title, client):
    """Qt on Wayland can report window-local coordinates even for SCREEN."""
    import dbus
    if not title or len(title) > 512:
        return None
    bus = dbus.SessionBus()
    runner = bus.get_object('org.kde.KWin', '/WindowsRunner')
    matches = runner.Match(title, dbus_interface='org.kde.krunner1')
    ids = {item[0][2:] for item in matches if item[0].startswith('0_') and item[1] == title}
    if len(ids) != 1:
        return None
    info = bus.get_object('org.kde.KWin', '/KWin').getWindowInfo(ids.pop())
    if not info or info.get('minimized') or info.get('caption') != title:
        return None
    rect = tuple(float(info[key]) for key in ('x', 'y', 'width', 'height'))
    if not all(value.is_integer() for value in rect):
        return None
    x, y, w, h = map(int, rect)
    cx, cy, cw, ch = client
    # Accept a title bar only with matching widths. Never guess side borders.
    if w != cw or not 0 <= h - ch <= 96:
        return None
    if (cx, cy) not in ((0, 0), (x, y + h - ch)) and not monitor_origin(client, (x, y, w, h)):
        return None
    return (x, y, w, h), str(info['uuid'])


def snapshot(api, area):
    state = api.StateType
    desktop = api.get_desktop(0)
    if desktop is None:
        return None
    active = []
    # AT-SPI indexes can go stale between counting children and fetching them.
    for i in range(min(64, desktop.get_child_count())):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        for j in range(min(24, app.get_child_count())):
            win = app.get_child_at_index(j)
            flags = win.get_state_set() if win is not None else None
            if flags is not None and flags.contains(state.ACTIVE):
                active.append(win)
    if len(active) != 1:
        return None
    window = active[0]
    nodes = []
    budget = 300

    def bounds(obj):
        r = obj.get_extents(api.CoordType.SCREEN)
        return r.x, r.y, r.width, r.height

    frame = bounds(window)
    title = window.get_name()
    match = kwin_frame(title, frame)
    if not match or not inside(match[0], area):
        return None
    outer, identity = match
    dx = outer[0] - frame[0]
    dy = outer[1] + outer[3] - frame[3] - frame[1]
    if not inside((frame[0] + dx, frame[1] + dy, *frame[2:]), area):
        return None

    def visit(obj, depth):
        nonlocal budget
        budget -= 1
        flags = obj.get_state_set() if obj is not None else None
        if flags is None or not flags.contains(state.SHOWING) or not flags.contains(state.VISIBLE):
            return
        role = obj.get_role_name()
        if role in ('password text', 'password', 'terminal') or flags.contains(state.EDITABLE):
            return
        if depth == 0 or role not in ('panel', 'filler', 'section', 'scroll pane', 'viewport', 'text', 'paragraph'):
            rect = bounds(obj)
            if inside(rect, frame):
                name = ' '.join((obj.get_name() or '')[:128].split())[:80]
                if not depth or name:
                    x, y, w, h = rect
                    nodes.append(dict(role=role[:36], name=name, depth=depth,
                                      rect=[x + dx - area[0], y + dy - area[1], w, h],
                                      states=[key for key in ('FOCUSED', 'SELECTED', 'CHECKED')
                                              if flags.contains(getattr(state, key))]))
        if depth < 14:
            for index in range(min(100, obj.get_child_count())):
                if budget <= 0 or len(nodes) >= 80:
                    break
                visit(obj.get_child_at_index(index), depth + 1)

    visit(window, 0)
    flags = window.get_state_set()
    if not nodes or nodes[0]['depth'] or flags is None or not flags.contains(state.ACTIVE) or bounds(window) != frame:
        return None
    if window.get_name() != title or kwin_frame(title, frame) != match:
        return None
    nodes[0]['rect'] = [outer[0] - area[0], outer[1] - area[1], *outer[2:]]
    return dict(identity=identity, width=area[2], height=area[3], nodes=nodes, pid=window.get_process_id())


def plasma_window(area, identity, info):
    if not identity or not info or info.get('minimized') or str(info.get('uuid')) != identity:
        return None
    values = [float(info[key]) for key in ('x', 'y', 'width', 'height')]
    if not all(value.is_integer() for value in values):
        return None
    x, y, w, h = map(int, values)
    if not inside((x, y, w, h), area):
        return None
    name = ' '.join(str(info.get('caption', ''))[:128].split())[:80]
    node = dict(role='window', name=name, depth=0, states=[], rect=[x-area[0], y-area[1], w, h])
    return dict(identity=identity, width=area[2], height=area[3], nodes=[node], source='plasma')


def plasma_model(engine):
    from PyQt6.QtCore import QUrl
    from PyQt6.QtQml import QQmlComponent
    component = QQmlComponent(engine)
    component.setData(b"""
        import org.kde.taskmanager as Tasks
        Tasks.TasksModel {
            groupMode: Tasks.TasksModel.GroupDisabled
            readonly property int windowRole: Tasks.AbstractTasksModel.IsWindow
            readonly property int activeRole: Tasks.AbstractTasksModel.IsActive
            readonly property int idsRole: Tasks.AbstractTasksModel.WinIdList
        }
    """, QUrl())
    if not component.isReady():
        raise RuntimeError(component.errorString())
    return component.create()


def active_id(model):
    index = model.property('activeTask')
    if not index.isValid():
        return None
    if not index.data(model.property('windowRole')) or not index.data(model.property('activeRole')):
        return None
    ids = index.data(model.property('idsRole'))
    if not ids or len(ids) != 1:
        return None
    return ids[0].toString() if hasattr(ids[0], 'toString') else str(ids[0])


def task_snapshot(area):
    import dbus
    from PyQt6.QtCore import QEventLoop, QTimer
    from PyQt6.QtGui import QGuiApplication
    from PyQt6.QtQml import QQmlEngine
    app = QGuiApplication(['cretli-desktop', '-platform', 'wayland'])
    engine = QQmlEngine()
    model = plasma_model(engine)
    # Plasma populates its task list asynchronously. Reject focus changes during lookup.
    loop = QEventLoop()
    QTimer.singleShot(200, loop.quit)
    loop.exec()
    identity = active_id(model)
    if not identity:
        return None
    info = dbus.SessionBus().get_object('org.kde.KWin', '/KWin').getWindowInfo(identity)
    app.processEvents()
    if active_id(model) == identity:
        return plasma_window(area, identity, info)
    return None


def kwin_snapshot(area):
    """Ask KWin for the active ID only. No shortcuts, persistent settings or window list."""
    import tempfile
    import dbus
    import dbus.service
    from dbus.mainloop.glib import DBusGMainLoop
    from gi.repository import GLib

    bus = dbus.SessionBus(private=True, mainloop=DBusGMainLoop())
    owner = bus.get_name_owner('org.kde.KWin')
    scripting = dbus.Interface(bus.get_object(owner, '/Scripting', introspect=False), 'org.kde.kwin.Scripting')
    loop = GLib.MainLoop()
    ids = []
    kwin = bus.get_object(owner, '/KWin', introspect=False)

    class Receiver(dbus.service.Object):
        info = None

        @dbus.service.method('org.cretli.ActiveWindow', in_signature='s', out_signature='', sender_keyword='sender')
        def Report(self, identity, sender=None):
            if sender == owner:
                ids.append(str(identity))
                if len(ids) == 1 and identity:
                    self.info = kwin.getWindowInfo(identity, dbus_interface='org.kde.KWin', timeout=0.2)
                else:
                    loop.quit()

    receiver = Receiver(bus, '/ActiveWindow')
    # Only the bus-assigned unique name is interpolated into this one-shot script.
    script = """
        function report(done) {
            const active = workspace.activeWindow;
            callDBus(%s, "/ActiveWindow", "org.cretli.ActiveWindow", "Report",
                     active ? active.internalId.toString() : "", done);
        }
        report(() => report(() => {}));
    """ % json.dumps(bus.get_unique_name())
    with tempfile.NamedTemporaryFile(mode='w', suffix='.js', prefix='cretli-window-') as file:
        file.write(script)
        file.flush()
        number = scripting.loadScript(file.name, file.name, timeout=0.25)
        if number < 0:
            raise dbus.DBusException("KWin script unavailable")
        try:
            runner = bus.get_object(owner, f'/Scripting/Script{number}', introspect=False)
            runner.run(dbus_interface='org.kde.kwin.Script', timeout=0.3)
            if len(ids) < 2:
                GLib.timeout_add(450, loop.quit)
                loop.run()
        finally:
            scripting.unloadScript(file.name, timeout=0.2)
            receiver.remove_from_connection()
    if len(ids) != 2 or not ids[0] or ids[0] != ids[1]:
        return None
    return plasma_window(area, ids[0], receiver.info)


def plasma_snapshot(area):
    try:
        import dbus
    except ImportError:
        return None
    try:
        return kwin_snapshot(area)
    except (ImportError, dbus.DBusException):
        # Older compositors may expose the task model but lack the scripting API.
        return task_snapshot(area)


def accessible_snapshot(area):
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
    Atspi.set_timeout(100, 200)
    return snapshot(Atspi, area)


if __name__ == '__main__':
    reader = {'atspi': accessible_snapshot, 'plasma': plasma_snapshot}[sys.argv[1]]
    print(json.dumps(reader(tuple(map(int, sys.argv[2:])))))
