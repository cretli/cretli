using System;
using System.IO;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Security.Principal;

/// cretli-desktopd: starts the Cretli desktop helper as SYSTEM inside the signed-in user's session,
/// so the helper can capture and control the secure desktop (UAC prompts, lock screen) like a remote
/// desktop server does. One pipe connection = one helper process; the pipe carries the helper's
/// stdin/stdout unchanged (JSON lines). Only the configured user may connect, from the same machine,
/// and the first line must be Cretli's token (config.json keeps only its SHA-256).
public static class CretliDesktopd
{
    const string PipeName = "cretli-desktopd";
    const int MaxInstances = 4;
    const int MaxClients = 2;
    // Read/write data, read attributes, read control, synchronize. No FILE_CREATE_PIPE_INSTANCE, so
    // the user cannot add a pipe instance of their own next to the service's.
    const string UserAccess = "0x00120083";

    static string userSid, tokenHash, dir, logPath;
    const int TokenTimeoutMs = 5000;
    static int clients;
    static readonly object launchLock = new object();
    static readonly object logLock = new object();

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES sa, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadFile(IntPtr handle, byte[] buffer, int count, out int read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr handle, byte[] buffer, int count, out int written, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CancelIoEx(IntPtr handle, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr handle, uint code);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr attributes, int level, int type, out IntPtr duplicate);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int infoClass, ref uint value, int length);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUser(IntPtr token, string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQueryUserToken(uint session, out IntPtr token);
    [DllImport("userenv.dll", SetLastError = true)] static extern bool CreateEnvironmentBlock(out IntPtr env, IntPtr token, bool inherit);
    [DllImport("userenv.dll", SetLastError = true)] static extern bool DestroyEnvironmentBlock(IntPtr env);

    static readonly IntPtr Invalid = new IntPtr(-1);

    public static void Run(string sid, string tokenSha256, string directory)
    {
        userSid = sid;
        tokenHash = tokenSha256.ToLowerInvariant();
        dir = directory;
        logPath = Path.Combine(dir, "desktopd.log");
        // Owner SYSTEM, protected DACL: network logons denied, SYSTEM full control, the configured
        // user the minimal mask above. The relay checks the owner before it sends anything.
        string sddl = "O:SYD:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;" + UserAccess + ";;;" + sid + ")";
        Log("started for " + sid);
        while (true)
        {
            NamedPipeServerStream pipe;
            try
            {
                PipeSecurity security = new PipeSecurity();
                security.SetSecurityDescriptorSddlForm(sddl);
                // Asynchronous (overlapped) handle: the relay reads and writes it from two threads at once.
                pipe = new NamedPipeServerStream(PipeName, PipeDirection.InOut, MaxInstances, PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous, 65536, 65536, security);
            }
            catch (Exception error) { Log("pipe create failed: " + error.Message); Thread.Sleep(2000); continue; }
            try { pipe.WaitForConnection(); }
            catch (Exception error) { Log("connect failed: " + error.Message); pipe.Dispose(); continue; }
            NamedPipeServerStream client = pipe;
            Thread thread = new Thread(() => Serve(client));
            thread.IsBackground = true;
            thread.Start();
        }
    }

    static void Serve(NamedPipeServerStream pipe)
    {
        try
        {
            if (Interlocked.Increment(ref clients) > MaxClients) { Log("rejected: too many clients"); return; }
            IntPtr handle = pipe.SafePipeHandle.DangerousGetHandle();
            uint pid, session;
            if (!GetNamedPipeClientProcessId(handle, out pid)) { Log("rejected: no client pid"); return; }
            string sid = ProcessSid(pid);
            if (sid != userSid) { Log("rejected client " + (sid ?? "unknown") + " (pid " + pid + ")"); return; }
            if (!ProcessIdToSessionId(pid, out session) || !SessionBelongsToUser(session)) { Log("rejected: session " + session + " is not the user's"); return; }
            byte[] rest;
            if (!ReadToken(pipe, out rest)) { Log("rejected: missing or wrong token (pid " + pid + ")"); return; }
            Relay(pipe, session, rest);
        }
        catch (Exception error) { Log("client failed: " + error.Message); }
        finally
        {
            Interlocked.Decrement(ref clients);
            try { if (pipe.IsConnected) pipe.Disconnect(); } catch { }
            pipe.Dispose();
        }
    }

    /// First line of the connection: Cretli's token. Bytes after it already belong to the helper.
    static bool ReadToken(NamedPipeServerStream pipe, out byte[] rest)
    {
        rest = new byte[0];
        MemoryStream data = new MemoryStream();
        byte[] buffer = new byte[512];
        System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
        while (data.Length < 256)
        {
            int left = TokenTimeoutMs - (int)clock.ElapsedMilliseconds;
            if (left <= 0) return false;
            System.Threading.Tasks.Task<int> read = pipe.ReadAsync(buffer, 0, buffer.Length);
            if (!read.Wait(left) || read.Result <= 0) return false;
            data.Write(buffer, 0, read.Result);
            byte[] all = data.ToArray();
            int end = Array.IndexOf(all, (byte)10);
            if (end < 0) continue;
            rest = new byte[all.Length - end - 1];
            Array.Copy(all, end + 1, rest, 0, rest.Length);
            string token = Encoding.ASCII.GetString(all, 0, end).Trim();
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.ASCII.GetBytes(token));
                StringBuilder hex = new StringBuilder(64);
                foreach (byte b in hash) hex.Append(b.ToString("x2"));
                return FixedTimeEquals(hex.ToString(), tokenHash);
            }
        }
        return false;
    }

    static bool FixedTimeEquals(string a, string b)
    {
        if (a.Length != b.Length) return false;
        int diff = 0;
        for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
        return diff == 0;
    }

    static string ProcessSid(uint pid)
    {
        IntPtr process = OpenProcess(0x1000, false, pid);   // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) return null;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, 0x0008, out token)) return null;   // TOKEN_QUERY
            try { using (WindowsIdentity identity = new WindowsIdentity(token)) return identity.User.Value; }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(process); }
    }

    /// The helper only ever runs in a session signed in by the configured user (locked or not).
    static bool SessionBelongsToUser(uint session)
    {
        IntPtr token;
        if (!WTSQueryUserToken(session, out token)) return false;
        try { using (WindowsIdentity identity = new WindowsIdentity(token)) return identity.User.Value == userSid; }
        finally { CloseHandle(token); }
    }

    static void Relay(NamedPipeServerStream pipe, uint session, byte[] pending)
    {
        IntPtr token = IntPtr.Zero, self = IntPtr.Zero, env = IntPtr.Zero;
        IntPtr childIn = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, childOut = IntPtr.Zero, childErr = Invalid;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try
        {
            // A copy of the service's SYSTEM token, moved into the user's session.
            if (!OpenProcessToken(GetCurrentProcess(), 0x000F01FF, out self)) throw new Exception("OpenProcessToken " + Marshal.GetLastWin32Error());
            if (!DuplicateTokenEx(self, 0x02000000, IntPtr.Zero, 2, 1, out token)) throw new Exception("DuplicateTokenEx " + Marshal.GetLastWin32Error());
            if (!SetTokenInformation(token, 12 /* TokenSessionId */, ref session, 4)) throw new Exception("SetTokenInformation " + Marshal.GetLastWin32Error());
            if (!CreateEnvironmentBlock(out env, token, false)) env = IntPtr.Zero;

            string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe");
            string script = Path.Combine(dir, "cretli-desktop.ps1");
            string cmd = "\"" + powershell + "\" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\"";
            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = 0x101;                                  // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
            si.lpDesktop = "winsta0\\default";
            // Inheritable handles are created and handed over under one lock, so a helper started for
            // another connection at the same moment never inherits this helper's pipe ends.
            lock (launchLock)
            {
                SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
                sa.bInheritHandle = 1;
                if (!CreatePipe(out childIn, out inWrite, ref sa, 65536)) throw new Exception("CreatePipe " + Marshal.GetLastWin32Error());
                SetHandleInformation(inWrite, 1, 0);
                if (!CreatePipe(out outRead, out childOut, ref sa, 1 << 20)) throw new Exception("CreatePipe " + Marshal.GetLastWin32Error());
                SetHandleInformation(outRead, 1, 0);
                // stderr goes to a log next to the service, readable for diagnostics.
                childErr = CreateFile(Path.Combine(dir, "helper-stderr.log"), 0x40000000, 3, ref sa, 2 /* CREATE_ALWAYS */, 0x80, IntPtr.Zero);
                si.hStdInput = childIn; si.hStdOutput = childOut; si.hStdError = childErr == Invalid ? childOut : childErr;
                si.wShowWindow = 0;
                // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
                if (!CreateProcessAsUser(token, null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x08000400, env, dir, ref si, out pi))
                    throw new Exception("CreateProcessAsUser " + Marshal.GetLastWin32Error());
                CloseHandle(childIn); childIn = IntPtr.Zero;
                CloseHandle(childOut); childOut = IntPtr.Zero;
                if (childErr != Invalid) { CloseHandle(childErr); childErr = Invalid; }
            }
            Log("helper " + pi.dwProcessId + " started in session " + session);

            IntPtr toHelper = inWrite, fromHelper = outRead;
            ManualResetEvent clientGone = new ManualResetEvent(false);
            // Client -> helper stdin. When the client disconnects, closing stdin ends the helper's
            // command loop, so it releases keys and restores the display before exiting.
            Thread up = new Thread(() =>
            {
                byte[] buffer = new byte[65536];
                try
                {
                    int n, written;
                    if (pending.Length > 0 && !WriteFile(toHelper, pending, pending.Length, out written, IntPtr.Zero)) return;
                    while ((n = pipe.Read(buffer, 0, buffer.Length)) > 0)
                        if (!WriteFile(toHelper, buffer, n, out written, IntPtr.Zero)) break;
                }
                catch { }
                finally { clientGone.Set(); }
            });
            // Helper stdout -> client.
            Thread down = new Thread(() =>
            {
                byte[] buffer = new byte[65536];
                try
                {
                    int n;
                    while (ReadFile(fromHelper, buffer, buffer.Length, out n, IntPtr.Zero) && n > 0) { pipe.Write(buffer, 0, n); pipe.Flush(); }
                }
                catch { }
            });
            up.IsBackground = down.IsBackground = true;
            up.Start(); down.Start();

            while (WaitForSingleObject(pi.hProcess, 250) != 0)
            {
                if (!clientGone.WaitOne(0)) continue;
                CloseHandle(inWrite); inWrite = IntPtr.Zero;
                if (WaitForSingleObject(pi.hProcess, 8000) != 0) { TerminateProcess(pi.hProcess, 1); Log("helper " + pi.dwProcessId + " terminated"); }
                break;
            }
            // Let the last replies reach the client; a grandchild (the display watchdog) may hold the
            // stdout pipe open, so the read is cancelled instead of waiting for end of file.
            if (!down.Join(1000)) CancelIoEx(outRead, IntPtr.Zero);
            down.Join(1000);
            Log("helper " + pi.dwProcessId + " ended");
        }
        finally
        {
            if (pi.hProcess != IntPtr.Zero && WaitForSingleObject(pi.hProcess, 0) != 0) TerminateProcess(pi.hProcess, 1);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (childIn != IntPtr.Zero) CloseHandle(childIn);
            if (childOut != IntPtr.Zero) CloseHandle(childOut);
            if (childErr != Invalid) CloseHandle(childErr);
            if (inWrite != IntPtr.Zero) CloseHandle(inWrite);
            if (outRead != IntPtr.Zero) CloseHandle(outRead);
            if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
            if (token != IntPtr.Zero) CloseHandle(token);
            if (self != IntPtr.Zero) CloseHandle(self);
        }
    }

    static void Log(string message)
    {
        lock (logLock)
        {
            try
            {
                if (File.Exists(logPath) && new FileInfo(logPath).Length > 262144) { File.Copy(logPath, logPath + ".1", true); File.Delete(logPath); }
                File.AppendAllText(logPath, DateTime.UtcNow.ToString("o") + " " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }
    }
}
