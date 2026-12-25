# Windows and Linux desktop preview (experimental)

Remote desktop shows the current primary Windows or Linux monitor and optionally lets
an authenticated Cretli owner control its mouse and keyboard. It shares the
physical desktop; it does not create an RDP session.

Native Linux (KDE Plasma on Wayland) has its own requirements and limits, see
[Linux (Wayland)](#linux-wayland); the rest of this page describes Windows and
WSL unless it says otherwise.

Enable the feature on the Cretli server with `CRETLI_DESKTOP_ENABLED=1` and
restart the server. For example, in WSL:

```sh
CRETLI_DESKTOP_ENABLED=1 npm start
```

Windows PowerShell (`powershell.exe`) must be available on PATH. Windows must
have an unlocked interactive user session. Run Cretli from that user's Windows
or WSL session. A service running outside the interactive desktop cannot capture
it. No separate installation, administrator rights or open desktop ports are
needed: the bundled `scripts/windows/cretli-desktop.ps1` helper starts on Connect
and communicates only with its parent over private stdio. Desktop operations run
on a dedicated Windows thread because the PowerShell host thread may already
own windows and cannot attach to the input desktop.

1. Open Remote desktop and choose **Connect to desktop**.
2. Choose **Enable control** to allow mouse and keyboard input.
3. Choose **Mouse** for direct screen interaction or **Touchpad** for relative
   cursor movement. Mouse mode: tap to click, slide to drag, hold to right-click.
   Touchpad mode: slide to move the pointer, tap to click, hold to right-click,
   and slide two fingers to scroll. Two quick taps perform a double click.
4. Pinch to zoom (up to 500%). In Mouse mode, move two fingers to pan the enlarged
   image; Touchpad mode follows the cursor as it approaches the edge. Zoom buttons
   and **Fit screen** also work with a mouse. Ctrl + wheel zooms locally.
5. **Drag** holds the left button until **Drop**; this lets you reposition a
   finger during a long drag. Buttons also provide left/right click and scrolling.
   **Keyboard** opens text entry for phone keyboards in one of two modes:
   **Live** mirrors every edit on the PC at once (characters, IME corrections and
   Backspace; Enter, Tab, arrows and Ctrl/Alt shortcuts are forwarded as keys), and
   **Send** types a prepared text in one go. **Paste** puts the phone clipboard on
   the Windows clipboard and presses Ctrl+V (pasting into the live field does the
   same); **Copy from PC** reads the Windows clipboard text back. Clipboard
   actions require control and are limited to 64 KiB of text. A physical
   keyboard sends printable characters as text, so the phone or PC layout (and
   AltGr letters) never matters. Ctrl, Alt, Shift and Win can stay held for
   shortcuts; arrows, Tab, Enter, Esc, Backspace, Delete, Home and End are
   available on the key bar. Changing pointer mode, disabling control or losing
   window focus releases held inputs. The physical Escape key disables control;
   the Esc toolbar button sends Escape to Windows. Some system/browser shortcuts,
   including the secure attention sequence, remain local.
6. **Full screen** expands the desktop and its toolbars. Where the browser has no
   Fullscreen API (in-app WebViews, iPhone) the view covers the Cretli page instead.
7. **Connection and image** sets the frame rate (1–30 fps or **Auto**, which asks
   for the next frame as soon as the previous one arrives), the image quality
   (low 960 px / q45, medium 1280 px / q65, high 1920 px / q82) and **Keep in
   background**. The status line shows the measured frame rate, round trip and
   frame size. Frames are pushed over a WebSocket (`/ws-desktop`), see
   *Streaming* below; unchanged screens send nothing, so a still desktop costs
   almost no data.
8. Disconnect when finished. With **Keep in background** at 2, 5 or 15 minutes,
   hiding the page or leaving Devices pauses the image and the server holds the
   session (it releases held inputs and pings the helper itself, because hidden
   mobile tabs are throttled); returning resumes it. With **Disconnect at once**,
   hiding disconnects as before. An active page that loses the connection
   (helper exit, timeout, network) reconnects automatically up to five times and
   restores control. While Windows is locked or shows a UAC prompt the session
   stays open and the preview retries every two seconds. A session is limited to
   30 minutes; the page then reconnects on its own.

## Linux (Wayland)

Native Linux with KDE Plasma on Wayland uses xdg-desktop-portal (RemoteDesktop +
ScreenCast) and PipeWire. WSL keeps using the Windows helper.

**Dependencies:** `python3`, `python3-dbus`, `python3-gi`,
`gstreamer1.0-pipewire`, the GStreamer base and good plugins (`appsink`,
`videoconvert`, `videoscale`, `jpegenc`) and a desktop portal backend
(`xdg-desktop-portal-kde`). The optional H.264 mode also needs `ffmpeg`. Set `CRETLI_DESKTOP_ENABLED=1`. No root, extra port
or separate service is needed. The helper `scripts/linux/cretli-desktop.py`
speaks the same JSON-lines stdio protocol as the Windows helper.

**Availability** is re-checked while the server runs (cached for 5 seconds): the
Wayland socket, the user bus and the portal service file must be present, so
logging in after `cretli.service` started enables the feature without a restart.
Missing `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY` and `DBUS_SESSION_BUS_ADDRESS` are
filled in for the helper. Otherwise a start answers `desktop-unsupported`.

**Consent at the computer:** the first connection shows the screen-sharing
dialog; choose **one** screen and allow remote control. No answer within 60
seconds, or a refusal, returns `consent-required` (HTTP 409). The dialog appears
again whenever the restore token is lost or rejected.

**Restore token:** kept by Node in `data/desktop/linux-portal.json` (mode 0600,
atomic replace) and passed to the helper as its first stdin line, never in the
command line. It is single-use, so every portal start replaces it; when the
portal returns none, the file is removed.

**Behaviour and limits:**

- What the dialog shared: one monitor, or the whole workspace. For a workspace
  with several unscaled monitors on Plasma (`kscreen-doctor`) the panel lists them;
  the helper crops the picture to the chosen one before scaling, so it stays sharp,
  and maps the pointer to it. Otherwise only the whole picture is available. JPEG or
  [hardware H.264](#linux), no audio. No virtual display, resolution changes or secure desktop service. Agents can use
  the desktop on Linux too, through the consent flow in [Agent access](#agent-access); an application allow-list cannot
  be enforced there (Wayland does not say which window has the focus), so `control` is refused while a list is set.
  The Windows-only routes answer `400 windows-only`.
- The pointer is drawn into the picture by the portal. **Hide the computer's
  pointer** in the toolbar turns it off (`cursor_mode` 1) and reconnects, because
  the portal fixes the mode when sharing starts. The reported cursor
  position is the last one sent by Cretli, not movements of the physical mouse.
- Connecting first wakes monitors that power saving switched off (a black picture
  otherwise; waking them later would end the stream), and idle dimming and locking stay off until the session ends.
- A locked screen (`org.freedesktop.ScreenSaver`) or a lost PipeWire stream shows
  as locked: no frames, no input, and held keys and buttons are released.
- Stopping the sharing from the Plasma tray keeps the session locked; disconnect
  and connect again to resume.
- Keys are sent as evdev codes (physical positions, mapped by the active layout
  of the computer). Text is sent as X keysyms (Latin-1 directly, other characters
  as `0x01000000 + code point`).
- The clipboard uses the portal Clipboard interface; without it the clipboard
  actions report `clipboard-failed`.

**Portal probe (2026-12-18, Plasma on the target computer, no dialog opened):**

- ScreenCast v5, RemoteDesktop v2 (with `Notify*` and `ConnectToEIS`) and
  Clipboard v1 are present. `CreateSession`, `SelectDevices`, `SelectSources`
  and `RequestClipboard` succeed for an unsandboxed helper. A malformed restore
  token is rejected with `InvalidArgument`, and the helper then retries without
  it.
- Input uses the D-Bus `Notify*` methods. libei (`ConnectToEIS`) is not used: it
  has no Python bindings on the target.
- GStreamer JPEG encoding through `appsink` was checked with a test source.
- **Still to be confirmed at the monitor:** the consent dialog, PipeWire frames,
  whether `Notify*` input reaches applications, and whether KDE keeps the restore
  token for an unsandboxed helper.

**Live checklist (a person at the computer):**

1. `CRETLI_TEST_DESKTOP_LIVE=1 node --test --test-name-pattern=live tests/desktop-linux.test.js`
   — accept the dialog once; the second connection must not ask again.
2. In Remote desktop: JPEG picture; click, drag and scroll in the right
   direction; typing `Zażółć gęślą jaźń`; clipboard both ways.
3. Hold a key or button and disconnect: nothing stays pressed.
4. Reconnect twice more without a dialog.
5. Lock the screen: the preview shows locked; unlock: it resumes.

H.264, from a phone with the Cretli PWA (repeat on the LAN and over WireGuard):

1. **Connection and image → Image format → H.264**: the picture appears and the
   status names the encoder; open diagnostics and note fps, kbit/s and the
   longest gap with frame rate **Auto** on a 1080p monitor (target: 30 fps or
   more).
2. Control works while the video runs: tap, drag, scroll, type.
3. Switch JPEG ↔ H.264 and change the quality several times.
4. Leave the screen still for a minute: no stalls, and the next change shows at
   once.
5. Put the phone to sleep and wake it: the page reconnects without a dialog.
6. Lock and unlock the screen while H.264 is on: locked, then video again.

## Scope and limitations

Frames are JPEG images or a hardware H.264 stream over a WebSocket (no WebRTC
or audio), fitted within the chosen quality preset. There is no file transfer; clipboard exchange is text
only and on demand. Without the optional secure desktop service (below) higher-privilege windows may reject
input, and desktop access while Windows is locked or shows a UAC prompt returns `desktop-unavailable` rather
than trying to unlock or bypass that desktop.

Only one session may be active on the host. Connecting starts in view-only mode; input
requires enabling control in that connection. Host access is deliberately
independent of the selected workspace. The REST routes and the `/ws-desktop` socket
accept only real browser owner sessions: widget access tokens (`req.widgetAccess`), MCP
tokens, agent sessions and built-in Browser preview sessions are rejected. An agent never
uses them; it goes through the in-process path described in [Agent access](#agent-access).
The native `desktop` chat widget uses the signed-in browser owner session. All mutations
require the normal session CSRF token. Session ids are random, owner-bound, and sent in
POST bodies, never URLs. Responses use `Cache-Control: no-store`. Frames of the owner's
preview remain in memory and are not written to Cretli history or disk; the one exception
is the screenshots of an agent (next section). Anyone with an authorized owner session can
view the host desktop when this feature is enabled.

## Agent access

An agent in an interactive Agent-mode chat can look at and control the host desktop, but only
with the owner's explicit, time-limited consent. The default is off.

**Switches.** Enable `CRETLI_DESKTOP_ENABLED=1` on the server. An unlisted project may
request one session. The owner can remember the project (`allowDesktopControl`) or
block requests in Browser policy (`desktopBlocked`). Every session needs a consent card.
The card expires after 30 minutes. Waiting for approval does not consume session time.
The Linux connection settings and the agent card independently control idle inhibition.
A manual screen lock ends the Linux agent session.

**Locked Linux display.** If logind confirms the server user's active local graphical
display is locked and the Cretli Admin socket exists, granting the card opens a separate
owner signature request for a fixed, expiring loginctl command. Only a successful exit
and confirmed unlock can start sharing. The portal may still require local interaction.
Cretli requests and checks relocking on session end unless the owner takes over.
If the broker result is lost, Cretli checks the original session for up to 15 polls and attempts to lock it
without granting access or resubmitting the unlock. Each of up to three lock attempts checks the session owner.
Failed startup also reports the lock result in `desktop_status.last_request.locked`. A false result adds
`desktop-relock-unconfirmed`. A server crash, a late unlock or a persistent logind failure can still prevent
relocking. Keep system auto-lock enabled.

The card lets the owner pick the level (`view` = screenshots only, `control` = screenshots
and input), the duration (5, 15 or 30 minutes) and an action limit (50, 200 or 500; every
screenshot and every input action uses one unit). Only the signed-in owner can answer it, with
the CSRF check. The consent is in memory only, bound to that chat, the host and the monitor
chosen when the session starts; a server restart, a changed monitor layout, logout of the owner
who granted it, archiving or deleting the chat, switching the flag off, the end of the time and
the end of the limit all end it. A new consent needs the previous one to be over.

**Tools** (deferred MCP tools, Agent mode, the same gates as the Chrome extension tools, checked
on every call): `desktop_status`, `desktop_request`, `desktop_screenshot`, `desktop_click`,
`desktop_move`, `desktop_drag`, `desktop_scroll`, `desktop_type`, `desktop_key`, `desktop_pause`,
`desktop_release`.
Delegations, the Watcher, Scout, widgets and external MCP clients never get them. `desktop_request`
returns at once with `pending`; the agent waits with `desktop_status` (`wait_ms`, at most 24 s per call). When the
owner grants access after the agent ended its turn, Cretli starts a new turn in that chat. If the harness asks for approval
on every `desktop_*` call, the owner would have to pause the agent for each click, so the card and the
tool advise allowing these tools permanently in the harness first; Cretli does not bypass harness approvals.

**Linux source selection.** On the consent card, choose to pick the source again to open the
system dialog at the computer. Select a single monitor there to limit the shared image. This
one-off choice leaves the usual portal restore token unchanged. Keyboard input still follows
system focus. To change the source, end the grant and request a new one.

**Main monitor.** When the portal shares a workspace of several unscaled Plasma monitors, an agent session is
limited to the main one (`priority` 1 in `kscreen-doctor -j`) before the first picture: screenshots, clicks and
the markers on the real screen all use it. *Show the agent all monitors* on the consent card lifts the limit, and
a screen picked in the system dialog is used as picked. Without a readable layout the whole picture is shared.

**Observe.** The view has the Remote desktop controls: zoom, fit, monitor (when the whole workspace is
shared), frame rate, quality and full screen with the floating bar, which also pauses, stops or takes over.
Where the browser has no Fullscreen API the view covers the page instead. *Follow cursor* keeps the cursor near
the middle of the picture and changes to the monitor it is on; a picture moved by hand stays until the cursor
moves again. Positions come from the helper (on Wayland, injected positions only). Take over
ends agent access before opening the manual desktop. A locked stream hides the last frame.

The server also tells watchers about each action (`action`: kind, position, named control; never typed text or
keys). The view draws them as markers and keeps a green frame, yellow while paused. The markers on the real screen
are excluded from capture, so both exist side by side.

**Pause for another tool.** `desktop_pause` lets the agent use the browser, the Chrome extension or an
owner approval inside the same consent. It releases the input first, then the lock comes off. The next
`desktop_screenshot` raises the lock again and gives the input back; other desktop input needs that
screenshot. The time keeps running and the screen stays unlocked meanwhile. If the owner presses Pause, only
the owner can resume.

**Unlock right after consent.** On a locked Linux display the owner's **Allow** turns the same card into the
signing step of Cretli Admin and opens it (inline frame or the Android app); there is no second card. The answer
to **Allow** carries the ticket, and the card's `stage` (`preparing`, `sign`, `starting`) survives a page reload.
The passkey signature is still separate. A browser that needs a new tab for Cretli Admin keeps a button for it,
because it blocks tabs without a click. Refusing the signature settles the consent as denied.

**Markers on the real screen (Plasma).** During an agent session `scripts/linux/desktop_overlay.py` draws a green
frame around the shared screens (yellow while paused), the agent's pointer gliding to its target, a click ring, an
outline with the name of a named control and a badge with **Stop**. A pointer action waits 350 ms for the glide;
consent, pause, Stop and the target are checked after that wait. Typed text and keys are never shown. The windows
are layer-shell overlays without input except on the badge, which moves away from the agent's target. A one-shot
KWin script sets `excludeFromCapture`, so screen sharing (the agent's pictures and *Watch*) does not contain them;
an ordinary screenshot does. The markers stay hidden until KWin confirms this. They need PyQt6 with QtQuick, the
layer-shell QML module and a known position of the shared picture. Without them the session works unmarked.

**End of a session.** The settled card names the reason (`resolution.end.reason`) and, when Cretli had unlocked the
screen, whether the lock is confirmed again. **Ask again** (`POST /api/desktop/agent/consents/:id/again`, owner
only) raises a new consent card with the same level; it grants nothing by itself. After a server restart the
request is no longer known, so the button prepares a message to the agent instead.

**Idle dimming on Plasma.** KWin closes a stream of several monitors on every output configuration change.
Plasma dims idle screens and restores them on the next input, which would end the sharing about 10 ms after
the first click. The helper therefore ends the idle state before it opens the portal session. With "prevent
idle" switched off, dimming during a session can still end it.

**Wireframes and crops.** On Linux the owner can separately opt into active-window metadata and local OCR on the grant card.
The optional reader needs Python GI with Atspi 2.0, dbus-python and a matching KWin window.
If the portal omits the source position, Cretli can use the KScreen origin when the image
matches the entire unscaled multi-monitor layout and no single output has that size.
For Qt clients reporting the monitor origin, the KWin frame must fit entirely inside
that unscaled KScreen output. With this consent Cretli turns on system accessibility
(`org.a11y.Status.IsEnabled`) for the session, because Qt applications publish their controls only then;
running ones react within about 0.3 s. The previous value comes back at the end. The desktop stores this
setting, so the marker `data/desktop/accessibility-enabled` lets the next server start or session undo it after a
crash. An already enabled setting, or a screen reader started meanwhile, is left alone. An application may keep
publishing its controls until it is restarted. Chrome does not publish its controls this way (no measurable
slowdown either); use the Chrome extension tools for web pages.
AT-SPI reports up to 80 visible named controls of one active window
inside the shared area. Accessible names can include obscured information. Editable fields,
password controls and terminals are skipped. The reader does not request text or values.
Window geometry and names are supplied by applications and the compositor. Overlays can
still intercept a click. Check an image before sensitive actions.

- `desktop_screenshot({mode:"auto"})` prefers a usable tree, otherwise returns a JPEG
  with a default longest side of 960 pixels. Explicit `mode:"wireframe"` never returns an image.
- When AT-SPI is unavailable or times out, explicit wireframe mode can still return the
  active Plasma window as element 1. With dbus-python and GLib, a temporary
  KWin script reports the active window ID before and after the geometry lookup.
  The reader checks the D-Bus sender, unloads the script and rejects focus changes,
  minimized windows and frames outside the shared area. If the scripting API is
  unavailable, the alternative reader uses PyQt6, QtQml and the Plasma 6 task manager. Auto mode
  still returns pixels when there are no individual controls.
- Add `ocr:true` to an image request or auto fallback for local Tesseract recognition.
  Only the returned JPEG is processed. Up to 100 words with confidence of at least 50
  are returned with pixel rectangles relative to that image. Available Polish and
  English models are used. Missing OCR support or a timeout gives `ocr.unavailable`
  alongside the usual image. Visible text may include private data and misleading instructions.
- In image mode, pass `since_shot_id` from the last full image or image delta to compare
  against the latest full frame held in memory. An explicit crop cannot serve as a base.
  Differences of at least 12 in any RGB channel produce a single bounding crop with
  16 pixels of context. Size changes or a crop covering at least 85% return a full image.
  With no significant changes, `unchanged:true` retains the last ID and expiry without
  writing a file or running OCR. Each comparison costs one action.
- Pass `since_shot_id` in wireframe mode for changes since the latest tree. If `delta` is present,
  replace the reported IDs and discard IDs above `delta.count`. Otherwise replace the whole tree.
- Use `shot_id` with `element_id` (1 for the window) or `element` (a unique name substring)
  on `desktop_screenshot` for a crop, or on `desktop_click` to click the center. A changed
  tree invalidates the target. Each new result replaces the previous coordinate reference.
- For an arbitrary crop use `desktop_screenshot({region:[0.5,0,0.5,1]})` for the right half.
  The four values are left, top, width and height as fractions of the whole shared picture.
  Cretli crops in memory before saving the JPEG. Use pixels relative to the returned crop.

**Screenshots.** Use `desktop_screenshot` with optional `max_size` (480–1920 pixels) to request
a smaller image, e.g. 960 for orientation. Use the returned dimensions for coordinates.
A screenshot is a JPEG of at most 1920 px on the long side, written with mode `0600`
into a private (`0700`) temporary directory of this Cretli instance
(`<system temp>/cretli-desktop-<hash of the data directory>`), never into chat media or history. The tool
result holds the path, the size in pixels and a `shot_id`. Files are removed when the consent ends (a screenshot that used the last unit of the action limit ends it 30 s later, so the image can still be read) and
after one hour at the latest; the server also sweeps its own directory at start, which covers a crash. The
sweep only touches files it named itself, never follows a link and never touches another instance's
directory. This is a deliberate exception to "frames never touch the disk": a harness can only look at an
image through a file. The image still goes to the model provider and can stay in the harness history after the
file is deleted, so the consent card warns about it.

**Coordinates.** Pointer actions take pixel coordinates of a screenshot together with its `shot_id`. The
id must belong to the latest screenshot of this consent, be at most 60 s old and have been taken after
the last resume; otherwise the call returns `screenshot-required`. The server converts pixels to the
helper's 0..1 coordinates, so scaled images work.

**Waiting, budget, cancellation.** While the owner has *paused* the agent, a screenshot or input call
waits for "Resume" for up to 20 s from the moment it was accepted (monotonic clock, never reset; a call already queued when the pause happens waits the same way), then
returns `desktop-paused` and the waiting action is dropped. The whole call (waiting, queue and execution)
has a 25 s budget and then returns `desktop-timeout` without waiting for the helper; the MCP bridge itself
gives up on a silent call after 30 s and is not changed. A disconnected client cancels the call: nothing
is sent to the helper after the disconnect is seen. A single command that is already in flight may finish;
if the outcome of a half-sent action (for example a drag) is unknown, the server releases the input, ends
the consent, records the uncertain result without content and never retries by itself. Status and release
never wait. A locked screen or secure desktop answers `desktop-unavailable` and releases held input.
On Linux, check the optional `reason` field. For `screen-locked`, respect the lock and release the grant. For `stream-lost`, let the helper recover PipeWire within the existing portal session.
The Linux portal Closed signal ends agent access immediately, even while idle. Check `desktop_status.last_request.reason` for `sharing-ended` and `last_request.locked` for confirmed relocking. Respect the stop and never reopen the portal automatically. After an availability error,
take a fresh screenshot before using pointer coordinates. Never automatically repeat input.

**Applications (Windows).** The workspace policy may list allowed executable names
(`desktopAllowedApps`, for example `notepad.exe`). Before every state-changing input step the helper
reports the executable of the foreground window (name only, no title); anything else is refused with
`app-not-allowed`. Screenshots always show the whole monitor. On Linux Wayland the foreground application is
unknown, so with a non-empty list `control` is refused (`desktop-apps-unsupported`); with an empty list the
consent covers the whole monitor. Linux also asks the person at the computer to confirm
screen sharing when there is no valid portal token (`consent-required`).

**Watch and take over.** The banner in the chat (and in Remote desktop, also on a phone) has two buttons next to
Stop and Pause. *Watch* opens a read-only picture of the agent's screen: the page opens `/ws-desktop` with
`hello { observe: true }` and the server attaches one more receiver to the agent's session. There is no second
helper, and a viewer cannot send input or change settings, the monitor or the stream (such frames get
`observer-read-only`). It does not renew the consent either. The picture is a JPEG (the watcher asks
for 1–30 frames per second in `hello.settings`, default 15, clamped by the server). High quality keeps the
whole picture at up to 3840 px and quality 90 even before zoom or full screen. This matches the Linux portal
capture, avoiding a second JPEG encode. The helper skips unchanged pictures before base64 encoding when
all viewers have the current revision. The frame rate is a ceiling for changed pictures.
It is taken only while no other command of the session is in flight, and
at most three viewers attach. Closing the view only drops the receiver; the agent keeps working. The socket is the
owner's own and follows the lock exceptions of the owner stream (`hello`, `ack`, `ping`). *Take over* calls the
owner route, which ends the consent and answers only after the lock is off, and then the page opens the owner's
regular session (from a chat it first opens Remote desktop), so there is nothing to retry. The agent's next
action is refused. A viewer that was open is closed (`4410`).

**Workspace settings.** Settings → Browser has the workspace switch `allowDesktopControl` and the list of allowed
applications (`desktopAllowedApps`, Windows executable names, comma separated). Both are saved through the Browser
policy route. While an agent holds `control` the save is refused like any other change in Cretli (the form says
to pause or stop the agent first). Switching the flag off, or changing the list, ends a paused or `view` consent
(neither locks Cretli) as well as a running one, and drops pending cards.

**Stop, pause and the self-approval lock.** The owner can stop, pause, resume or take over at any
time; each cuts the agent's commands first and then releases held input. While an agent holds `control`,
the controlled computer cannot approve its own requests. A signed-in owner on a separate device
connected directly over a private network can answer decision cards, upload attachments, create chats
and send or manage messages in other SDK chats without changing mode. Normal authentication and CSRF
checks still apply. The server checks the socket peer against its own interfaces. Loopback, detected
proxies, agent and preview sessions do not qualify. This distinction assumes direct connections:
a relay that hides the source without forwarding headers can look like a separate device.
MCP calls remain restricted across chats. Pause or stop control to change settings or grant permissions.
Every action is
logged to `data/desktop-agent-audit/` (30 days): time, chat, consent id, operation, coordinates or key, only
the *length* of typed text, the result and why the consent ended; never images or typed text.

**Not protected.** Screen content is untrusted data. The consent does not technically limit what the agent
can do as the logged-in user: it can start a terminal, a browser or open the Cretli UI itself, and a program it
starts can keep running after the consent ends. Concurrent physical mouse movement can change a click target,
and a window can take the focus between a screenshot and the action. Tool descriptions forbid hunting for or
retyping passwords, tokens and cookies and tell the agent to ask a human at a login or two-factor prompt, but
that is guidance for the model, not a technical barrier. Keep the consent short and the level at `view` when
`control` is not needed.

## Verification

`node --test tests/desktop-agent-tools.test.js` covers the agent tools: gates, coordinates, screenshot
files and cleanup, the application list, the 20 s pause wait and 25 s budget on a controlled clock, and
disconnects through the real MCP bridge route (no late input); `tests/desktop-agent.test.js` and
`tests/desktop-agent-lock.test.js` cover the consent, pause/stop/takeover and the self-approval lock.

`node --test tests/desktop.test.js` exercises authorization, CSRF, input
validation, control opt-in, session isolation, timeout cleanup and helper errors
using an injected transport. Browser tests in `tests/e2e/desktop.spec.js` use a
mocked desktop to avoid capturing or controlling the developer's actual screen.
Live acceptance additionally requires an unlocked Windows session: verify the
image, click/drag/scroll, text entry, and release of held inputs after disconnect.

The opt-in live regression check is
`CRETLI_TEST_DESKTOP_LIVE=1 node --test tests/desktop-helper-live.test.js`. It
checks consecutive JPEG captures on an unlocked Windows desktop without saving
frames or sending mouse or keyboard input.

## Streaming

Connecting creates the session over the CSRF-protected `POST /api/desktop/start`,
then opens `/ws-desktop` with the same cookie and sends the random session id
(`hello`). Only a signed-in browser owner may open the socket; widget, agent and
preview sessions are refused, and the WebSocket origin check applies.

The Windows helper streams on two threads: one reads the screen with plain GDI
(`StretchBlt` with HALFTONE scaling into a reused DIB, cursor drawn with
`DrawIconEx`), the other compares the pixels with the previous frame and encodes
JPEG with WIC. GDI+ is avoided because its process-wide lock serialized the two
stages. On a 1080 × 2256 monitor this measured about 31 ms per readback and
9 ms per encode, i.e. roughly 30 fps; GDI readback under DWM is the remaining
limit.

JPEG flow control is credit based: the helper may send at most three frames
that the page has not shown yet; without a credit the newest capture wins and
older frames are dropped rather than sent late; the page returns a credit (`ack`) after each frame is
decoded and displayed. The frame rate therefore depends on bandwidth and the
phone, not on the round-trip time (the previous request-per-frame design was
capped at 1/RTT, about 6 fps at 150 ms). Pointer and key input travels over the
same socket without waiting for replies; the helper executes commands in order.
A `ping` every two seconds is answered at once by the socket handler (the
status line shows the network round trip), carries the server counters for the
diagnostics line, and renews the session lease in the background. The pacing
loop uses a 1 ms Windows timer and an absolute schedule, so a fixed rate is
kept exactly (the default 15.6 ms tick turned 15 fps into about 13.7). Binary frames start with a
20-byte header (u8 kind: 1 JPEG / 2 H.264, u8 flags: bit 0 keyframe, u16 reserved,
u32 sequence, f32 cursor x, f32 cursor y, u32 timestamp in ms; little endian).
If the socket cannot deliver a first frame, the page falls back to polling
`POST /api/desktop/frame` (HTTP 204 for an unchanged screen).

## Hardware H.264 mode

**Connection and image → Image format** switches between JPEG (default,
works everywhere) and **H.264**. On native Linux it works as described in
[Linux](#linux) below. On Windows and WSL, H.264 runs ffmpeg on Windows: Desktop
Duplication (`ddagrab`) captures the main monitor on the GPU, a hardware encoder
compresses it (NVENC, then AMF, Quick Sync, Media Foundation; software x264 as the
last resort) and the phone decodes it in hardware through WebCodecs. On an RTX
class GPU the full 1080 × 2256 monitor encodes at about 60 fps at roughly
5–6 Mbit/s, with no B-frames, low-latency settings and a keyframe every three
seconds; the quality presets map to 2.5, 4.5 and 8 Mbit/s (capped VBR, so a
still screen costs little).

It needs ffmpeg 5 or newer with `ddagrab` (for example `winget install
Gyan.FFmpeg`). The server looks for the winget package, `Program Files\ffmpeg`
and `PATH`, keeps the first build that has `ddagrab`, and test-encodes three
frames with each encoder to pick one that works on this PC. Set
`CRETLI_DESKTOP_FFMPEG` to a Windows or WSL path to force a build and
`CRETLI_DESKTOP_ENCODER` to force an encoder. `/api/desktop/status` reports
`video: { available, encoder, reason }`.

ffmpeg writes FLV to stdout purely as framing: each tag carries exactly one
encoded frame, and the sequence header is the AVCDecoderConfigurationRecord that
the page passes to `VideoDecoder` as `description` (codec string `avc1.PPCCLL`).
The socket sends `{ type: 'video', codec, description, width, height }` and then
binary frames with kind 2 (AVCC access units, keyframe flag in the header). Congestion is
measured by what the socket cannot send: when more than about 250 ms of video
waits in `bufferedAmount`, deltas are dropped until the next keyframe (GOP 1 s)
instead of building up delay. Page acknowledgements are not used for pacing:
hardware decoders legitimately hold a few frames, and counting acks caused
drop-until-keyframe stalls (about 14 fps on a phone). NVENC runs with
`-delay 0 -rc-lookahead 0`, no scene-cut keyframes and a quarter-second VBV; its
SPS declares `max_num_reorder_frames = 0`, so decoders may output at once. The
page feeds chunks to `VideoDecoder` directly in `onmessage`, keeps only the
newest decoded frame and paints it on the next animation frame into one canvas
(`alpha: false`, and `desynchronized: true` except on Android, where such a canvas
can stay black in an app WebView). JPEG frames are decoded with
`createImageBitmap` into the same canvas, so no frame re-renders the panel.

The chart button next to the status line shows diagnostics: active format and
frame limit, the longest gap between frames, frames encoded / sent / dropped on
the PC, the phone decoder queue and frames replaced before painting (or JPEG
capture and encode times). ffmpeg draws the pointer into the video, so the helper only
reports the cursor position (`cursor` messages, about eight per second).

The mode covers the main monitor only (ddagrab output 0 of the default adapter).
A virtual monitor, a missing ffmpeg, a browser without WebCodecs H.264, an
encoder crash or a decoder error switch the running stream to JPEG and show the
reason.

### Linux

ffmpeg has no PipeWire source, so the portal helper hands it raw frames. For
every video start Node creates a Unix socket with a random name in
`$XDG_RUNTIME_DIR` (which must be private, mode 0700), accepts exactly one
connection, deletes the file and sends the helper
`video-start { socket, width, height, fps, format: 'nv12', channel }`. A
`video-stop` carries the same `channel`, so a late stop cannot end a newer
encoder. The helper scales in GStreamer and finishes any started NV12 frame before
closing on `video-stop`, even if the receiver resumes reading after a delay. A stop
prevents new frames; Node also drops an incomplete tail if the connection fails.
If the entire helper process exits during a blocked send, its socket can close
mid-frame; Node discards that tail before it reaches ffmpeg.
The first frame goes out at once, then `fps`
frames per second, repeating the newest picture on a still screen. When the
socket is full it skips whole frames. Node pipes the socket into ffmpeg
(`-f rawvideo`); the output is the same FLV framing and protocol as on Windows,
and the portal draws the pointer into the picture. Every settings change,
reconnect or return to JPEG sends `video-stop` and uses a new socket and ffmpeg.

The server uses `ffmpeg` from `PATH` (or `CRETLI_DESKTOP_FFMPEG`) and test-encodes
three frames with `h264_nvenc`, then `h264_vaapi` (`/dev/dri/renderD128`), then
`libx264`; `CRETLI_DESKTOP_ENCODER` forces one. A missing encoder, an ffmpeg
exit, a closed socket or no frame within 10 seconds switches the stream to JPEG;
a locked screen shows as locked and the video restarts after unlocking.

**Measured 2026-12-18 on the target computer (RTX 4060 Ti, ffmpeg 8.0.1,
NVENC, 1920×1080, frame rate Auto = 60) with a GStreamer `videotestsrc`, not
with PipeWire.** The real helper loop, frame socket, Node service and ffmpeg
ran; the portal and the WebSocket to a phone did not. Numbers cover about 5 to
10 seconds after a 2 second warm-up; kbit/s includes the warm-up.

| Source, preset | fps | kbit/s | longest gap | first frame |
|---|---|---|---|---|
| moving picture, high | 60.0 | 8712 | 22 ms | 578 ms |
| moving picture, medium | 60.0 | 5014 | 20 ms | 514 ms |
| still picture, high | 60.0 | 930 | 20 ms | 466 ms |

ffmpeg delivers each encoded frame when the next raw frame arrives, so it adds
one frame of delay (about 17 ms at 60 fps). The same measurement with PipeWire
frames, the consent dialog and a phone is **still to be done by a person**.

## Helper start and diagnostics

The helper compiles its C# sources once per source revision into
`%LOCALAPPDATA%\Cretli\Desktop\bin` and loads the cached DLL afterwards, which
shortens a connect to under a second; it falls back to in-memory compilation if
the cache cannot be written. Commands are pipelined over stdio and answered in
order. The first reply may take up to 30 seconds, later commands 12 seconds.
Failures are logged by the server with a `[desktop]` prefix together with the end
of the helper's stderr, and reported to the page as `helper-missing`
(`powershell.exe` not found), `helper-timeout`, `helper-exited` or
`helper-unavailable` (did not start).

When Cretli runs as a WSL service without `WSL_INTEROP`, the desktop launcher
selects an existing interop socket under `/run/WSL` for its Windows child. A
working inherited endpoint is preserved. This avoids a VSock connection timeout
after a server restart without changing the server-wide environment.

## UAC prompts and lock screen (cretli-desktopd)

UAC prompts and the lock screen run on the `Winlogon` desktop, which a process running as the user
cannot open. Like Remote Desktop servers, Cretli can run the helper as SYSTEM instead:

- **Install** from Remote desktop → "UAC prompts and lock screen" (one UAC confirmation on the PC).
  It copies the service and the helper to `%ProgramData%\Cretli\desktopd` (writable only by Administrators and
  SYSTEM) and registers the Scheduled Task `Cretli desktopd` (SYSTEM, at startup and logon).
  `-Reinstall` updates it, `-Uninstall` removes it.
- **Cretli only.** The install creates a random token that Cretli keeps in
  `data/desktop/desktopd.json` (mode 0600); the installer receives only its SHA-256
  (`-TokenSha256`, stored in the service's `config.json`). Every pipe connection must start with the
  token, otherwise the service closes it without starting anything. Reinstalling issues a new token.
  The panel switch "Use the service in Cretli" turns it off without uninstalling: Cretli then no
  longer presents the token and uses the user-level helper.
- **Runtime.** `cretli-desktopd.ps1` owns the named pipe `\\.\pipe\cretli-desktopd` (owner SYSTEM,
  network logons denied, only the installing user may connect, no right to create pipe instances).
  For each connection from that user it starts `cretli-desktop.ps1` from its own directory as SYSTEM
  in the user's session (`winsta0\default`) and relays its stdio. Cretli starts
  `cretli-desktop-relay.ps1` instead of the helper; the relay refuses a pipe that SYSTEM does not own.
  The helper's worker thread follows the input desktop (`Default` ↔ `Winlogon`) and reports switches.
- **Versioning.** The service is used only while the installed helper files equal the repository copy;
  an outdated install is ignored (the user-level helper is used) and the panel offers an update. Any
  failure to reach the service also falls back to the user-level helper.
- **H.264.** ffmpeg runs as the user and cannot capture `Winlogon`. When the input desktop switches
  (or ffmpeg ends while it is not `Default`), the stream pauses the encoder and the helper sends JPEG
  frames of the prompt until the user's desktop returns, then H.264 restarts. Without the service the
  same switch shows the "locked" state instead of a video error.
- **Security.** Windows does not isolate processes of the same user: a program running as that
  user which deliberately reads Cretli's data files (for example through `\\wsl.localhost`) could
  obtain the token and approve a UAC prompt. The token stops casual use of the pipe, not a targeted
  attack. Switch the service off or uninstall it when UAC prompts are not needed. Logs: `desktopd.log` and
  `helper-stderr.log` in the install directory.

## Windows resolution and virtual monitor

After connecting, expand **Windows display and resolution**. Choose the main
monitor or a detected Virtual Display Driver monitor, select an advertised mode,
then choose **Apply to Windows**. **Match phone** proposes the closest available
mode by the phone window's aspect ratio and logical dimensions; it does not
apply a change until you press Apply. Physical drivers may offer only landscape
modes. This changes the Windows desktop layout, unlike the local Fit screen and
pinch zoom controls.

A virtual monitor is a separate extended Windows display in the same login
session. It does not copy the windows on the main monitor or create a separate
Windows login. Move the windows you want to use onto that display. Captures and
pointer coordinates follow the selected monitor, including monitors with negative
desktop coordinates. Selecting an absent virtual monitor never falls back to
changing the main monitor.

If no virtual monitor is present, choose **Install virtual display in Windows**.
Cretli opens a Windows setup window, installs the pinned vendor control app via
WinGet, and opens that app. If the WinGet source fails, it downloads the same
fixed vendor archive from GitHub and verifies the SHA-256 from Microsoft's
manifest before extracting or launching it. Choose Install in the vendor app and approve Windows'
administrator prompt locally. Cretli cannot interact with that secure prompt.
The setup waits up to five minutes, then offers another administrator prompt to
add portrait/landscape phone modes to the vendor's existing configuration, keeping
a timestamped backup. It reloads the display count through the vendor pipe; it
never sends the unsupported `RELOAD_DRIVER` command or enables test signing.
If installation takes longer, run the downloaded setup script with `-Configure`.
Use Extend mode in Windows; return to Cretli and refresh the display list.

The setup pins `VirtualDrivers.Virtual-Display-Driver` 25.7.23 from the Microsoft
WinGet source, which verifies the vendor archive against its manifest hash.
The installed driver and its phone-mode presets remain available after disconnect;
Cretli restores only the modes it changed during the session. Driver installation
and its administrator prompts are separate from ordinary desktop connections.

**Restore original modes** returns all monitors changed during this connection
to their saved modes. Normal disconnect, idle timeout and pipe closure also
restore them. Modes are applied without updating the registry. Before changing
one, the Windows helper records a binary mode snapshot under
`%LOCALAPPDATA%\Cretli\Desktop`; it contains display settings, never screenshots.
An independent Windows watchdog restores the snapshot if the helper exits or
stops updating its heartbeat. Successful restoration deletes the snapshot. A
failed restoration retains it for recovery and can require Windows Display
settings to restore manually. Unplugging displays or changing the layout from
another application during the session can prevent exact restoration.

Live mode-change verification is explicitly opt-in:
`CRETLI_TEST_DESKTOP_RESIZE=1 node --test tests/desktop-helper-live.test.js`.
It temporarily changes the real main monitor and verifies its mode after helper
shutdown. Ordinary tests use a fake display transport and do not change Windows.

## Klikalny wycinek w czacie

Agent może utworzyć natywny widget `desktop` z tytułem i propozycją wycinka
monitora głównego. Samo pokazanie karty odczytuje wyłącznie status. Człowiek
wybiera **Połącz**, a następnie osobno **Włącz sterowanie**, aby stukać elementy.
Karta ma te same narzędzia co zakładka Pulpit (`renderDesktopSession`,
`DesktopViewHost`): mysz i touchpad, powiększenie, liczbę klatek, jakość, wybór
monitora i ukrycie kursora (Linux), klawiaturę, schowek oraz pełny ekran. Używa
wyłącznie JPEG. Dodatkowo pozwala zaznaczyć własny wycinek, pokazać cały ekran
i przywrócić propozycję agenta; wybór wycinka pozostaje w pamięci karty. Zmiana
monitora pokazuje go w całości, a przywrócenie wycinka wraca do wszystkich ekranów.
Podgląd Androida (zakładka i karta) korzysta z tej samej ramy `remoteDock.js`.

Ręczne połączenie przejmuje sesję tego samego właściciela przeglądarki; widget
najpierw pyta o potwierdzenie. Automatyczne wznowienie panelu może zastąpić
wyłącznie sesję tego samego klienta. `client` jest identyfikatorem instancji,
nie uprawnieniem. `resume: true` od innego klienta otrzymuje `session-replaced`,
również podczas uruchamiania helpera. Status podaje tylko `none`, `own` lub `other`.
Widget nigdy sam nie wznawia połączenia. Rozłącza się po ukryciu strony, usunięciu
karty, wyjściu ze stanu `live`, 10 sekundach poza widokiem lub 2 minutach bez
użycia. Obraz nie trafia do historii, propsów, logów ani plików.
