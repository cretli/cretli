using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Threading;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Globalization;
using System.Web.Script.Serialization;
public static class CretliDesktop {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    // Capture, cursor reads and SetCursorPos must all use physical pixels, like the DEVMODE bounds.
    // System DPI awareness is not enough: on a monitor whose scaling differs from the primary
    // (a phone-sized virtual display usually runs at 150%+), Windows virtualizes coordinates and
    // the pointer lands off target or is clamped before the bottom edge. The thread context also
    // works when powershell.exe already fixed the process awareness through its manifest.
    static void UsePhysicalPixels() {
        try {
            if (SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; // PER_MONITOR_AWARE_V2
            if (SetThreadDpiAwarenessContext(new IntPtr(-3)) != IntPtr.Zero) return; // PER_MONITOR_AWARE
        } catch (EntryPointNotFoundException) { /* Older than Windows 10 1607. */ }
        SetProcessDPIAware();
    }
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, uint length, out uint needed);
    static IntPtr desktop = IntPtr.Zero;
    /// Name of the input desktop the worker is attached to: "Default" for the user's desktop,
    /// "Winlogon" for UAC prompts and the lock screen. Only a helper started by the cretli-desktopd
    /// service (SYSTEM in the user's session) may open Winlogon; for a normal user the open fails and
    /// the caller reports the screen as locked.
    public static volatile string DesktopName = "";
    /// Follows the input desktop on every call. Only the dedicated worker thread attaches: it owns no
    /// windows or hooks, so SetThreadDesktop may move it between desktops (PowerShell's host thread could not).
    public static void Attach() {
        IntPtr next = OpenInputDesktop(0, false, 0x02000000);
        if (next == IntPtr.Zero) throw new Exception("desktop-unavailable");
        StringBuilder name = new StringBuilder(256); uint needed;
        if (!GetUserObjectInformation(next, 2, name, 512, out needed)) { CloseDesktop(next); throw new Exception("desktop-unavailable"); }
        string current = name.ToString();
        if (desktop != IntPtr.Zero && current == DesktopName) { CloseDesktop(next); return; }
        if (!SetThreadDesktop(next)) { CloseDesktop(next); throw new Exception("desktop-unavailable"); }
        if (desktop != IntPtr.Zero) CloseDesktop(desktop);
        desktop = next;
        bool switched = DesktopName.Length > 0;
        DesktopName = current;
        if (switched && output != null) Emit("{\"ev\":\"desktop\",\"name\":" + json.Serialize(current) + "}");
    }
    static readonly bool RunningAsSystem = WindowsIdentityIsSystem();
    static bool WindowsIdentityIsSystem() {
        try { return System.Security.Principal.WindowsIdentity.GetCurrent().IsSystem; } catch { return false; }
    }
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION data; }
    [StructLayout(LayoutKind.Explicit)] struct UNION {
        [FieldOffset(0)] public MOUSE mouse;
        [FieldOffset(0)] public KEY key;
    }
    [StructLayout(LayoutKind.Sequential)] struct MOUSE { public int x, y; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KEY { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    static HashSet<byte> keys = new HashSet<byte>();
    static bool left, right;
    static readonly BlockingCollection<Action> commands = new BlockingCollection<Action>();
    static readonly Thread worker;
    static readonly System.Threading.Timer lease;
    static long lastRequest = DateTime.UtcNow.Ticks;
    static int stopped;
    static CretliDesktop() {
        SetProcessDPIAware();
        worker = new Thread(() => {
            UsePhysicalPixels();
            try { foreach (Action command in commands.GetConsumingEnumerable()) command(); }
            finally { Release(); CretliDisplay.Restore(); }
        });
        worker.IsBackground = true;
        worker.SetApartmentState(ApartmentState.MTA);
        worker.Start();
        lease = new System.Threading.Timer(_ => {
            if (TimeSpan.FromTicks(DateTime.UtcNow.Ticks - Interlocked.Read(ref lastRequest)).TotalSeconds > 25) {
                Stop(); Environment.Exit(0);
            }
        }, null, 3000, 3000);
    }
    public static string Execute(string type, double x, double y, string action, int button, int delta, byte key, bool down, string text, int quality, int maxSize, bool force) {
        Interlocked.Exchange(ref lastRequest, DateTime.UtcNow.Ticks);
        CretliDisplay.Heartbeat();
        // A keepalive only renews the idle lease; it must not fail while Windows is locked.
        if (type == "keepalive") return null;
        string result = null;
        Exception failure = null;
        using (ManualResetEventSlim done = new ManualResetEventSlim(false)) {
            commands.Add(() => {
                try {
                    if (type != "release" && type != "clipboard-get") Attach();
                    switch (type) {
                        case "ping": Release(); break;
                        case "frame": result = Frame(quality, maxSize, force); break;
                        case "cursor": ReadCursor(); break;
                        case "desktop": break;
                        case "foreground": result = Foreground(); break;
                        case "display-list": result = CretliDisplay.Catalog(); break;
                        case "display-set": Release(); result = CretliDisplay.Configure(text); break;
                        case "display-restore": Release(); CretliDisplay.Restore(); result = CretliDisplay.Catalog(); break;
                        case "pointer": Pointer(x, y, action, button, delta); break;
                        case "key": Key(key, down); break;
                        case "text": Text(text); break;
                        case "clipboard-set": SetClipboard(text); if (down) Paste(); break;
                        case "clipboard-get": result = GetClipboard(); break;
                        case "release": Release(); break;
                        default: throw new Exception("invalid-command");
                    }
                } catch (Exception error) { failure = error; }
                finally { done.Set(); }
            });
            done.Wait();
        }
        if (failure != null) throw failure;
        return result;
    }
    public static void Stop() {
        if (Interlocked.Exchange(ref stopped, 1) != 0) return;
        lease.Dispose();
        commands.CompleteAdding();
        worker.Join();
        ReleaseSurface();
        if (desktop != IntPtr.Zero) { CloseDesktop(desktop); desktop = IntPtr.Zero; }
    }
    public static double CursorX, CursorY;
    // True when the last frame request matched the previous image and no JPEG was encoded.
    public static bool Unchanged;
    static byte[] previous;
    static int previousWidth, previousHeight, previousQuality;
    [DllImport("msvcrt.dll", CallingConvention=CallingConvention.Cdecl)] static extern int memcmp(byte[] a, byte[] b, UIntPtr count);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFOHEADER info, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr dest, int x, int y, int w, int h, IntPtr src, int sx, int sy, int sw, int sh, uint rop);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
    [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32.dll")] static extern bool SetBrushOrgEx(IntPtr dc, int x, int y, IntPtr previousPoint);
    [DllImport("gdi32.dll")] static extern bool GdiFlush();
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
    [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon, out ICONINFO info);
    [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int w, int h, uint step, IntPtr brush, uint flags);
    [StructLayout(LayoutKind.Sequential)] struct BITMAPINFOHEADER { public uint biSize; public int biWidth, biHeight; public ushort biPlanes, biBitCount; public uint biCompression, biSizeImage; public int biXPelsPerMeter, biYPelsPerMeter; public uint biClrUsed, biClrImportant; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int cbSize, flags; public IntPtr hCursor; public POINT pt; }
    [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool fIcon; public int xHotspot, yHotspot; public IntPtr hbmMask, hbmColor; }
    /// A captured frame as top-down BGRX pixels.
    class Raw { public byte[] Pixels; public int Width, Height; public double X, Y; }
    // One reusable DIB per output size; only the worker thread touches it.
    static IntPtr captureDc = IntPtr.Zero, captureBitmap = IntPtr.Zero, captureOld = IntPtr.Zero, captureBits = IntPtr.Zero;
    static int captureWidth, captureHeight;
    static void EnsureSurface(int width, int height) {
        if (captureDc != IntPtr.Zero && captureWidth == width && captureHeight == height) return;
        ReleaseSurface();
        BITMAPINFOHEADER info = new BITMAPINFOHEADER();
        info.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER)); info.biWidth = width; info.biHeight = -height;
        info.biPlanes = 1; info.biBitCount = 32;
        captureDc = CreateCompatibleDC(IntPtr.Zero);
        captureBitmap = CreateDIBSection(captureDc, ref info, 0, out captureBits, IntPtr.Zero, 0);
        if (captureBitmap == IntPtr.Zero) { DeleteDC(captureDc); captureDc = IntPtr.Zero; throw new Exception("capture-failed"); }
        captureOld = SelectObject(captureDc, captureBitmap);
        captureWidth = width; captureHeight = height;
    }
    static void ReleaseSurface() {
        if (captureDc == IntPtr.Zero) return;
        SelectObject(captureDc, captureOld); DeleteObject(captureBitmap); DeleteDC(captureDc);
        captureDc = captureBitmap = captureBits = IntPtr.Zero;
    }
    static double Normalize(int value, int origin, int size) { return Math.Max(0, Math.Min(1, (double)(value - origin) / Math.Max(1, size - 1))); }
    /// Screen readback, scaling (GDI HALFTONE) and cursor in plain GDI on the worker thread. GDI+ is
    /// avoided on purpose: its process-wide lock would serialize capture with encoding.
    static Raw Grab(int maxSize) {
        maxSize = maxSize <= 0 ? 1280 : Math.Max(480, Math.Min(3840, maxSize));
        Rectangle r = CretliDisplay.Bounds();
        double scale = Math.Min(1.0, Math.Min((double)maxSize / r.Width, (double)maxSize / r.Height));
        int width = Math.Max(1, (int)(r.Width * scale)), height = Math.Max(1, (int)(r.Height * scale));
        EnsureSurface(width, height);
        IntPtr screen = GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) throw new Exception("desktop-unavailable");
        bool copied;
        try {
            if (width == r.Width && height == r.Height) copied = BitBlt(captureDc, 0, 0, width, height, screen, r.Left, r.Top, 0x00CC0020);
            else {
                SetStretchBltMode(captureDc, 4); SetBrushOrgEx(captureDc, 0, 0, IntPtr.Zero);
                copied = StretchBlt(captureDc, 0, 0, width, height, screen, r.Left, r.Top, r.Width, r.Height, 0x00CC0020);
            }
        } finally { ReleaseDC(IntPtr.Zero, screen); }
        if (!copied) throw new Exception("desktop-unavailable");
        Raw raw = new Raw { Width = width, Height = height };
        CURSORINFO cursor = new CURSORINFO(); cursor.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        if (GetCursorInfo(ref cursor)) {
            raw.X = Normalize(cursor.pt.X, r.Left, r.Width); raw.Y = Normalize(cursor.pt.Y, r.Top, r.Height);
            if ((cursor.flags & 1) != 0 && cursor.hCursor != IntPtr.Zero) {
                ICONINFO icon; int hx = 0, hy = 0;
                if (GetIconInfo(cursor.hCursor, out icon)) {
                    hx = icon.xHotspot; hy = icon.yHotspot;
                    if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
                    if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
                }
                // Default cursor size: after downscaling it stays easy to spot on a phone.
                DrawIconEx(captureDc, (int)((cursor.pt.X - r.Left) * scale) - hx, (int)((cursor.pt.Y - r.Top) * scale) - hy, cursor.hCursor, 0, 0, 0, IntPtr.Zero, 3);
            }
        } else { Point p = Cursor.Position; raw.X = Normalize(p.X, r.Left, r.Width); raw.Y = Normalize(p.Y, r.Top, r.Height); }
        GdiFlush();
        raw.Pixels = new byte[width * height * 4];
        Marshal.Copy(captureBits, raw.Pixels, 0, raw.Pixels.Length);
        return raw;
    }
    static readonly object compareLock = new object();
    /// True when the pixels differ from the previous frame (or force); remembers them either way.
    static bool Changed(Raw raw, int quality, bool force) {
        lock (compareLock) {
            bool same = previous != null && previousWidth == raw.Width && previousHeight == raw.Height && previousQuality == quality
                && previous.Length == raw.Pixels.Length && memcmp(previous, raw.Pixels, new UIntPtr((uint)raw.Pixels.Length)) == 0;
            previous = raw.Pixels; previousWidth = raw.Width; previousHeight = raw.Height; previousQuality = quality;
            return force || !same;
        }
    }
    /// WIC JPEG encoder: thread-safe and outside GDI+, so it overlaps with the next capture.
    static byte[] Encode(Raw raw, int quality) {
        System.Windows.Media.Imaging.BitmapSource source = System.Windows.Media.Imaging.BitmapSource.Create(raw.Width, raw.Height, 96, 96,
            System.Windows.Media.PixelFormats.Bgr32, null, raw.Pixels, raw.Width * 4);
        System.Windows.Media.Imaging.JpegBitmapEncoder encoder = new System.Windows.Media.Imaging.JpegBitmapEncoder();
        encoder.QualityLevel = quality;
        encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(source));
        using (MemoryStream bytes = new MemoryStream()) { encoder.Save(bytes); return bytes.ToArray(); }
    }
    /// Cursor position only, for the H.264 mode where ffmpeg draws the pointer into the video.
    static void ReadCursor() {
        Rectangle r = CretliDisplay.Bounds();
        CURSORINFO cursor = new CURSORINFO(); cursor.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        Point p = GetCursorInfo(ref cursor) ? new Point(cursor.pt.X, cursor.pt.Y) : Cursor.Position;
        CursorX = Normalize(p.X, r.Left, r.Width); CursorY = Normalize(p.Y, r.Top, r.Height);
    }
    static int ClampQuality(int quality) { return quality <= 0 ? 70 : Math.Max(20, Math.Min(95, quality)); }
    public static string Frame(int quality, int maxSize, bool force) {
        quality = ClampQuality(quality);
        Raw raw = Grab(maxSize);
        CursorX = raw.X; CursorY = raw.Y;
        Unchanged = !Changed(raw, quality, force);
        return Unchanged ? null : Convert.ToBase64String(Encode(raw, quality));
    }
    public static void Pointer(double x, double y, string action, int button, int delta) {
        Rectangle r = CretliDisplay.Bounds();
        SetCursorPos(r.Left + (int)(x * (r.Width - 1)), r.Top + (int)(y * (r.Height - 1)));
        if (action == "down" || action == "up") {
            bool down = action == "down";
            if (button == 2) { right = down; mouse_event(down ? 8u : 16u, 0, 0, 0, UIntPtr.Zero); }
            else { left = down; mouse_event(down ? 2u : 4u, 0, 0, 0, UIntPtr.Zero); }
        }
        if (action == "wheel") mouse_event(2048, 0, 0, unchecked((uint)delta), UIntPtr.Zero);
    }
    static uint Extended(byte key) { return ((key >= 33 && key <= 40) || key == 45 || key == 46 || key == 91 || key == 92 || key == 93 || key == 111) ? 1u : 0u; }
    public static void Key(byte key, bool down) {
        if (down) keys.Add(key); else keys.Remove(key);
        keybd_event(key, 0, Extended(key) | (down ? 0u : 2u), UIntPtr.Zero);
    }
    public static void Text(string text) {
        foreach (char c in text) {
            // Unicode packets do not trigger Enter or Tab in most applications; send real keys.
            if (c == '\r') continue;
            if (c == '\n' || c == '\t') { Tap(c == '\n' ? (byte)13 : (byte)9); continue; }
            INPUT a = new INPUT(); a.type = 1; a.data.key.scan = c; a.data.key.flags = 4;
            INPUT b = a; b.data.key.flags = 6;
            if (SendInput(2, new INPUT[] { a, b }, Marshal.SizeOf(typeof(INPUT))) != 2) throw new Exception("input-failed");
        }
    }
    static void Tap(byte key) {
        keybd_event(key, 0, Extended(key), UIntPtr.Zero);
        keybd_event(key, 0, Extended(key) | 2, UIntPtr.Zero);
    }
    static void Paste() {
        // Release held modifiers first so Ctrl+V is not turned into Ctrl+Shift+V or Alt shortcuts.
        Release();
        keybd_event(17, 0, 0, UIntPtr.Zero);
        Tap(86);
        keybd_event(17, 0, 2, UIntPtr.Zero);
    }
    // The clipboard requires an STA thread; the input worker is MTA, so use a short-lived one.
    static void OnSta(ThreadStart body) {
        Exception failure = null;
        Thread thread = new Thread(() => { try { body(); } catch (Exception error) { failure = error; } });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        if (!thread.Join(5000)) throw new Exception("clipboard-failed");
        if (failure != null) throw new Exception("clipboard-failed");
    }
    public static void SetClipboard(string text) {
        if (String.IsNullOrEmpty(text)) throw new Exception("clipboard-failed");
        OnSta(() => Clipboard.SetDataObject(text.Replace("\r\n", "\n").Replace("\n", "\r\n"), true, 5, 100));
    }
    public static string GetClipboard() {
        string text = "";
        OnSta(() => { if (Clipboard.ContainsText()) text = Clipboard.GetText(); });
        return text.Length > 65536 ? text.Substring(0, 65536) : text;
    }
    /// Executable name (no path, no window title) of the process that owns the foreground window. An empty
    /// answer (lock screen, secure desktop, protected process) is reported as desktop-unavailable so the
    /// agent's app allow-list fails closed.
    public static string Foreground() {
        IntPtr window = GetForegroundWindow();
        uint pid;
        if (window == IntPtr.Zero || GetWindowThreadProcessId(window, out pid) == 0 || pid == 0) throw new Exception("desktop-unavailable");
        IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) throw new Exception("desktop-unavailable");
        try {
            StringBuilder name = new StringBuilder(1024);
            uint size = (uint)name.Capacity;
            if (!QueryFullProcessImageName(process, 0, name, ref size) || size == 0) throw new Exception("desktop-unavailable");
            string path = name.ToString();
            int cut = Math.Max(path.LastIndexOf('\\'), path.LastIndexOf('/'));
            return (cut >= 0 ? path.Substring(cut + 1) : path).ToLowerInvariant();
        } finally { CloseHandle(process); }
    }
    public static void Release() {
        foreach (byte key in keys) keybd_event(key, 0, Extended(key) | 2, UIntPtr.Zero);
        keys.Clear();
        if (left) mouse_event(4, 0, 0, 0, UIntPtr.Zero);
        if (right) mouse_event(16, 0, 0, 0, UIntPtr.Zero);
        left = right = false;
    }

    /* ---------- stdio protocol: one JSON command per line, replies in order, stream events ---------- */

    static StreamWriter output;
    static readonly object outputLock = new object();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    static readonly HashSet<string> knownCodes = new HashSet<string> { "unsupported-resolution", "display-change-failed", "invalid-display", "display-unavailable",
        "virtual-display-required", "display-recovery-unavailable", "clipboard-failed", "input-failed" };
    static string Number(double value) { return value.ToString("0.#####", CultureInfo.InvariantCulture); }
    static void Emit(string line) {
        lock (outputLock) { output.Write(line); output.Write('\n'); output.Flush(); }
    }
    static string Str(Dictionary<string, object> request, string key) { object v; return request.TryGetValue(key, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : null; }
    static double Double(Dictionary<string, object> request, string key) { object v; return request.TryGetValue(key, out v) && v != null ? Convert.ToDouble(v, CultureInfo.InvariantCulture) : 0; }
    static int Int(Dictionary<string, object> request, string key) { object v; return request.TryGetValue(key, out v) && v != null ? Convert.ToInt32(v, CultureInfo.InvariantCulture) : 0; }
    static bool Bool(Dictionary<string, object> request, string key) { object v; return request.TryGetValue(key, out v) && v is bool && (bool)v; }

    /// The whole command loop lives in C#: PowerShell only loads the types, so a frame costs no
    /// PowerShell pipeline or ConvertTo-Json work and stream events can share stdout safely.
    public static void Run() {
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        try {
            string line;
            while ((line = input.ReadLine()) != null) {
                if (line.Length == 0) continue;
                string reply;
                try { reply = Handle(json.Deserialize<Dictionary<string, object>>(line)); }
                catch (Exception error) {
                    string code = error.GetBaseException().Message;
                    if (!knownCodes.Contains(code)) code = "desktop-unavailable";
                    reply = "{\"ok\":false,\"code\":\"" + code + "\"}";
                }
                Emit(reply);
            }
        } finally { StopStream(); Stop(); }
    }
    static string Handle(Dictionary<string, object> request) {
        string type = Str(request, "type") ?? "";
        Interlocked.Exchange(ref lastRequest, DateTime.UtcNow.Ticks);
        switch (type) {
            case "stream-start":
                StartStream(Int(request, "fps"), Int(request, "quality"), Int(request, "maxSize"), Int(request, "credits"), Bool(request, "force"));
                return "{\"ok\":true}";
            case "stream-config":
                ConfigureStream(Int(request, "fps"), Int(request, "quality"), Int(request, "maxSize"));
                return "{\"ok\":true}";
            case "stream-credit":
                Credit(Int(request, "count"));
                return "{\"ok\":true}";
            case "stream-stop":
                StopStream();
                return "{\"ok\":true}";
        }
        string result = Execute(type, Double(request, "x"), Double(request, "y"), Str(request, "action"), Int(request, "button"), Int(request, "delta"),
            (byte)Math.Max(0, Math.Min(255, Int(request, "key"))), Bool(request, "down"), Str(request, "text"), Int(request, "quality"), Int(request, "maxSize"), Bool(request, "force"));
        switch (type) {
            case "ping": return "{\"ok\":true,\"pid\":" + System.Diagnostics.Process.GetCurrentProcess().Id + ",\"system\":" + (RunningAsSystem ? "true" : "false") + ",\"desktop\":" + json.Serialize(DesktopName) + "}";
            case "desktop": return "{\"ok\":true,\"desktop\":" + json.Serialize(DesktopName) + "}";
            case "foreground": return "{\"ok\":true,\"process\":" + json.Serialize(result ?? "") + "}";
            case "frame":
                return Unchanged
                    ? "{\"ok\":true,\"same\":true,\"cursorX\":" + Number(CursorX) + ",\"cursorY\":" + Number(CursorY) + "}"
                    : "{\"ok\":true,\"jpeg\":\"" + result + "\",\"cursorX\":" + Number(CursorX) + ",\"cursorY\":" + Number(CursorY) + "}";
            case "cursor": return "{\"ok\":true,\"cursorX\":" + Number(CursorX) + ",\"cursorY\":" + Number(CursorY) + ",\"desktop\":" + json.Serialize(DesktopName) + "}";
            case "display-list": case "display-set": case "display-restore":
                return "{\"ok\":true,\"display\":" + result + "}";
            case "clipboard-get": return "{\"ok\":true,\"text\":" + json.Serialize(result ?? "") + "}";
            default: return "{\"ok\":true}";
        }
    }

    /* ---------- Push stream: capture and encode overlap on two threads, paced by client credits ---------- */

    static readonly object streamLock = new object();
    static Thread captureThread, encodeThread;
    static BlockingCollection<Shot> encodeQueue;
    class Shot { public Raw Frame; public int Quality; public bool Force; public long GrabMs; }
    static volatile bool streaming;
    static int streamFps, streamQuality, streamMaxSize, credits;
    static long streamSeq;
    static bool streamForce;
    // Diagnostics only: send every capture even when unchanged (throughput measurements).
    static bool streamEveryFrame;
    static void StartStream(int fps, int quality, int maxSize, int initialCredits, bool everyFrame) {
        StopStream();
        lock (streamLock) {
            ConfigureLocked(fps, quality, maxSize);
            credits = Math.Max(1, Math.Min(8, initialCredits));
            streamForce = true;
            streamEveryFrame = everyFrame;
            streaming = true;
        }
        encodeQueue = new BlockingCollection<Shot>(1);
        BlockingCollection<Shot> queue = encodeQueue;
        encodeThread = new Thread(() => EncodeLoop(queue)) { IsBackground = true, Name = "cretli-encode" };
        captureThread = new Thread(() => CaptureLoop(queue)) { IsBackground = true, Name = "cretli-capture" };
        encodeThread.Start(); captureThread.Start();
    }
    static void ConfigureLocked(int fps, int quality, int maxSize) {
        streamFps = Math.Max(0, Math.Min(60, fps));
        streamQuality = ClampQuality(quality);
        streamMaxSize = maxSize;
    }
    static void ConfigureStream(int fps, int quality, int maxSize) {
        lock (streamLock) { ConfigureLocked(fps, quality, maxSize); streamForce = true; Monitor.PulseAll(streamLock); }
    }
    static void Credit(int count) {
        lock (streamLock) { credits = Math.Min(8, credits + Math.Max(1, count)); Monitor.PulseAll(streamLock); }
    }
    static void StopStream() {
        Thread capture = captureThread, encode = encodeThread;
        lock (streamLock) { streaming = false; Monitor.PulseAll(streamLock); }
        if (capture != null) capture.Join(3000);
        if (encodeQueue != null) encodeQueue.CompleteAdding();
        if (encode != null) encode.Join(3000);
        captureThread = encodeThread = null; encodeQueue = null;
    }
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint period);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint period);
    static void CaptureLoop(BlockingCollection<Shot> queue) {
        // The default 15.6 ms timer tick turns a 33 ms wait into 47 ms; ask for 1 ms while streaming.
        timeBeginPeriod(1);
        try { CaptureFrames(queue); } finally { timeEndPeriod(1); }
    }
    static void CaptureFrames(BlockingCollection<Shot> queue) {
        System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
        long last = -100000;
        bool locked = false;
        while (true) {
            int fps, quality, maxSize; bool force;
            lock (streamLock) {
                while (streaming && credits <= 0) Monitor.Wait(streamLock, 1000);
                if (!streaming) return;
                fps = streamFps; quality = streamQuality; maxSize = streamMaxSize; force = streamForce;
            }
            // Auto (0) still waits a little between unchanged polls so a still screen costs no CPU.
            long interval = fps > 0 ? 1000 / fps : 15;
            long wait = interval - (clock.ElapsedMilliseconds - last);
            if (wait > 0) { lock (streamLock) { if (streaming) Monitor.Wait(streamLock, (int)wait); } continue; }
            // Absolute schedule: lateness of one frame does not delay all the following ones.
            long elapsed = clock.ElapsedMilliseconds;
            last = elapsed - last > 2 * interval ? elapsed : last + interval;
            System.Diagnostics.Stopwatch grabClock = System.Diagnostics.Stopwatch.StartNew();
            Raw image = null; Exception failure = null;
            using (ManualResetEventSlim done = new ManualResetEventSlim(false)) {
                try {
                    commands.Add(() => {
                        try { Attach(); image = Grab(maxSize); }
                        catch (Exception error) { failure = error; }
                        finally { done.Set(); }
                    });
                } catch (InvalidOperationException) { return; }
                done.Wait();
            }
            Interlocked.Exchange(ref lastRequest, DateTime.UtcNow.Ticks);
            CretliDisplay.Heartbeat();
            if (failure != null) {
                // Locked screen or UAC prompt: report once, then keep looking slowly.
                if (!locked) { locked = true; Emit("{\"ev\":\"state\",\"state\":\"locked\"}"); }
                lock (streamLock) { if (streaming) Monitor.Wait(streamLock, 1000); }
                continue;
            }
            if (locked) { locked = false; force = true; Emit("{\"ev\":\"state\",\"state\":\"live\",\"desktop\":" + json.Serialize(DesktopName) + "}"); }
            if (force) lock (streamLock) { streamForce = streamEveryFrame; }
            // The encode thread scales, compares and encodes while the next readback runs here.
            try { queue.Add(new Shot { Frame = image, Quality = quality, Force = force, GrabMs = grabClock.ElapsedMilliseconds }); }
            catch (InvalidOperationException) { return; }
        }
    }
    static void EncodeLoop(BlockingCollection<Shot> queue) {
        try {
            foreach (Shot item in queue.GetConsumingEnumerable()) {
                System.Diagnostics.Stopwatch work = System.Diagnostics.Stopwatch.StartNew();
                Raw image = item.Frame;
                if (!Changed(image, item.Quality, item.Force)) continue;
                long processMs = work.ElapsedMilliseconds;
                // Newest frame wins: without a credit this one is dropped (never sent late), and the
                // next capture is forced so the change it carried is not lost.
                lock (streamLock) {
                    if (!streaming) return;
                    if (credits <= 0) { streamForce = true; continue; }
                    credits--;
                }
                byte[] jpeg = Encode(image, item.Quality);
                long encodeMs = work.ElapsedMilliseconds - processMs;
                long seq = Interlocked.Increment(ref streamSeq);
                Emit("{\"ev\":\"frame\",\"seq\":" + seq + ",\"cursorX\":" + Number(image.X) + ",\"cursorY\":" + Number(image.Y)
                    + ",\"width\":" + image.Width + ",\"height\":" + image.Height
                    + ",\"grabMs\":" + item.GrabMs + ",\"processMs\":" + processMs + ",\"encodeMs\":" + encodeMs + ",\"jpeg\":\"" + Convert.ToBase64String(jpeg) + "\"}");
            }
        } catch (Exception) { }
    }
}
