# Windows desktop preview (experimental)

Devices → Desktop shows the current primary Windows monitor and optionally lets
an authenticated Cretli owner control its mouse and keyboard. It shares the
physical desktop; it does not create an RDP session.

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

1. Open Devices → Desktop and choose **Connect to desktop**.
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
6. **Full screen** expands the desktop and its toolbars where supported.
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

## Scope and limitations

Frames are JPEG images or a hardware H.264 stream over a WebSocket (no WebRTC
or audio), fitted within the chosen quality preset. There is no file transfer; clipboard exchange is text
only and on demand. Without the optional secure desktop service (below) higher-privilege windows may reject
input, and desktop access while Windows is locked or shows a UAC prompt returns `desktop-unavailable` rather
than trying to unlock or bypass that desktop.

Only one connection may be active. Connecting starts in view-only mode; input
requires enabling control in that connection. Host access is deliberately
independent of the selected workspace. Only real browser owner sessions are
accepted: widget access tokens (`req.widgetAccess`), MCP tokens, agent sessions
and built-in Browser preview sessions are rejected. The native `desktop` chat
widget uses the signed-in browser owner session. All mutations require the normal session CSRF token.
Session ids are random, owner-bound, and sent in POST bodies, never URLs.
Responses use `Cache-Control: no-store`. Frames remain in memory and are not
written to Cretli history or disk. Anyone with an authorized owner session can
view the host desktop when this feature is enabled.

## Verification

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
works everywhere) and **H.264**. H.264 runs ffmpeg on Windows: Desktop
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
(`alpha: false, desynchronized: true`). JPEG frames are decoded with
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

- **Install** from Devices → Desktop → "UAC prompts and lock screen" (one UAC confirmation on the PC).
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
Karta używa JPEG w jakości high (1920 px), pozwala pokazać cały ekran, zaznaczyć
własny wycinek oraz przywrócić propozycję agenta. Wybór pozostaje w pamięci karty.
Nie obsługuje wpisywania tekstu ani wyboru innego monitora.

Ręczne połączenie przejmuje sesję tego samego właściciela przeglądarki; widget
najpierw pyta o potwierdzenie. Automatyczne wznowienie panelu może zastąpić
wyłącznie sesję tego samego klienta. `client` jest identyfikatorem instancji,
nie uprawnieniem. `resume: true` od innego klienta otrzymuje `session-replaced`,
również podczas uruchamiania helpera. Status podaje tylko `none`, `own` lub `other`.
Widget nigdy sam nie wznawia połączenia. Rozłącza się po ukryciu strony, usunięciu
karty, wyjściu ze stanu `live`, 10 sekundach poza widokiem lub 2 minutach bez
stuknięcia. Obraz nie trafia do historii, propsów, logów ani plików.
