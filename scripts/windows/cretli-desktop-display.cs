using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

// Display modes come from the driver; no persistent registry changes or custom timings are written.
public static class CretliDisplay {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct DEVICE {
        public int size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string description;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string key;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct MODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string name;
        public ushort spec, driver, size, extra;
        public uint fields;
        public int x, y;
        public uint orientation, fixedOutput;
        public short color, duplex, yResolution, ttOption, collate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string form;
        public ushort logPixels;
        public uint bits, width, height, flags, frequency, icmMethod, icmIntent, media, dither, reserved1, reserved2, panWidth, panHeight;
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplayDevices(string device, uint index, ref DEVICE value, uint flags);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int index, ref MODE mode);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string device, ref MODE mode, IntPtr hwnd, uint flags, IntPtr param);
    static MODE Read(string device, int index) {
        MODE mode = new MODE(); mode.size = (ushort)Marshal.SizeOf(typeof(MODE));
        if (!EnumDisplaySettings(device, index, ref mode)) throw new Exception("display-unavailable");
        return mode;
    }
    public sealed class Resolution { public int width, height, frequency; }
    public sealed class Display { public string id; public bool primary, virtualDisplay; public int width, height; public List<Resolution> modes = new List<Resolution>(); }
    public sealed class Selection { public string target, device; public int width, height; }
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static readonly Dictionary<string, MODE> originals = new Dictionary<string, MODE>();
    public static string StatePath;
    public static string SelectedDevice;
    public static bool RestoreFailed;
    public static List<Display> List() {
        List<Display> displays = new List<Display>();
        for (uint i = 0; i < 32; i++) {
            DEVICE d = new DEVICE(); d.size = Marshal.SizeOf(typeof(DEVICE));
            if (!EnumDisplayDevices(null, i, ref d, 0)) break;
            if ((d.flags & 1) == 0 || (d.flags & 8) != 0) continue;
            MODE current; try { current = Read(d.name, -1); } catch { continue; }
            string label = (d.description ?? "").ToLowerInvariant();
            Display display = new Display { id = d.name, primary = (d.flags & 4) != 0,
                virtualDisplay = label.Contains("virtual display") || label.Contains("mttvdd") || label.Contains("iddsample") || label.Contains("vdd by mtt"),
                width = (int)current.width, height = (int)current.height };
            HashSet<string> seen = new HashSet<string>();
            for (int m = 0; m < 4096; m++) {
                MODE mode; try { mode = Read(d.name, m); } catch { break; }
                if (mode.width < 320 || mode.height < 320 || mode.width > 7680 || mode.height > 7680 || (long)mode.width * mode.height > 16777216 || mode.bits != current.bits) continue;
                string key = mode.width + "x" + mode.height;
                if (seen.Add(key)) display.modes.Add(new Resolution { width = (int)mode.width, height = (int)mode.height, frequency = (int)mode.frequency });
            }
            displays.Add(display);
        }
        return displays;
    }
    public static string Catalog() { return json.Serialize(new { displays = List(), selected = SelectedDevice, restoreFailed = RestoreFailed }); }
    public static Rectangle Bounds() {
        string device = SelectedDevice;
        MODE current = Read(device, -1);
        return new Rectangle(current.x, current.y, (int)current.width, (int)current.height);
    }
    static void SaveState() {
        if (String.IsNullOrEmpty(StatePath)) throw new Exception("display-recovery-unavailable");
        string temporary = StatePath + ".tmp";
        using (BinaryWriter writer = new BinaryWriter(File.Open(temporary, FileMode.Create, FileAccess.Write, FileShare.None))) {
            writer.Write(originals.Count);
            foreach (KeyValuePair<string, MODE> entry in originals) {
                writer.Write(entry.Key);
                int size = Marshal.SizeOf(typeof(MODE)); IntPtr memory = Marshal.AllocHGlobal(size);
                try { Marshal.StructureToPtr(entry.Value, memory, false); byte[] bytes = new byte[size]; Marshal.Copy(memory, bytes, 0, size); writer.Write(size); writer.Write(bytes); }
                finally { Marshal.FreeHGlobal(memory); }
            }
        }
        if (File.Exists(StatePath)) File.Replace(temporary, StatePath, null); else File.Move(temporary, StatePath);
    }
    public static void Heartbeat() { if (!String.IsNullOrEmpty(StatePath) && File.Exists(StatePath)) File.SetLastWriteTimeUtc(StatePath, DateTime.UtcNow); }
    public static string Configure(string text) {
        Selection selection = json.Deserialize<Selection>(text);
        if (selection == null || (selection.target != "primary" && selection.target != "virtual")) throw new Exception("invalid-display");
        Display target = null;
        foreach (Display display in List()) {
            if (display.id == selection.device && (selection.target == "virtual" ? display.virtualDisplay : display.primary)) target = display;
        }
        if (target == null) throw new Exception(selection.target == "virtual" ? "virtual-display-required" : "display-unavailable");
        MODE mode = Read(target.id, -1);
        if (selection.width != mode.width || selection.height != mode.height) {
            bool found = false;
            for (int i = 0; i < 4096; i++) {
                MODE candidate; try { candidate = Read(target.id, i); } catch { break; }
                if (candidate.width == selection.width && candidate.height == selection.height && candidate.bits == mode.bits) { mode = candidate; found = true; break; }
            }
            if (!found || selection.width < 320 || selection.height < 320 || selection.width > 7680 || selection.height > 7680 || (long)selection.width * selection.height > 16777216) throw new Exception("unsupported-resolution");
            // Keep the current placement; advertised modes need not carry it.
            MODE current = Read(target.id, -1); mode.x = current.x; mode.y = current.y;
            mode.fields = 0x00000020 | 0x00040000 | 0x00080000 | 0x00100000 | 0x00400000;
            if (ChangeDisplaySettingsEx(target.id, ref mode, IntPtr.Zero, 2, IntPtr.Zero) != 0) throw new Exception("unsupported-resolution");
            if (!originals.ContainsKey(target.id)) { originals.Add(target.id, current); try { SaveState(); } catch { originals.Remove(target.id); throw; } }
            if (ChangeDisplaySettingsEx(target.id, ref mode, IntPtr.Zero, 4, IntPtr.Zero) != 0) throw new Exception("display-change-failed");
        }
        SelectedDevice = target.id;
        return Catalog();
    }
    public static bool RestoreFile(string path) {
        if (!File.Exists(path)) return true;
        bool restored = true;
        using (BinaryReader reader = new BinaryReader(File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))) {
            int count = reader.ReadInt32(); if (count < 0 || count > 32) throw new Exception("invalid-recovery-state");
            for (int i = 0; i < count; i++) {
                string device = reader.ReadString(); int size = reader.ReadInt32();
                if (size != Marshal.SizeOf(typeof(MODE)) || !System.Text.RegularExpressions.Regex.IsMatch(device, @"^\\\\\.\\DISPLAY\d+$")) throw new Exception("invalid-recovery-state");
                byte[] bytes = reader.ReadBytes(size); if (bytes.Length != size) throw new Exception("invalid-recovery-state");
                IntPtr memory = Marshal.AllocHGlobal(size);
                try {
                    Marshal.Copy(bytes, 0, memory, size); MODE mode = (MODE)Marshal.PtrToStructure(memory, typeof(MODE));
                    if (ChangeDisplaySettingsEx(device, ref mode, IntPtr.Zero, 0, IntPtr.Zero) != 0) restored = false;
                } finally { Marshal.FreeHGlobal(memory); }
            }
        }
        if (restored) File.Delete(path);
        return restored;
    }
    public static void Restore() {
        RestoreFailed = !String.IsNullOrEmpty(StatePath) && !RestoreFile(StatePath);
        if (!RestoreFailed) originals.Clear();
        SelectedDevice = null;
    }
}
