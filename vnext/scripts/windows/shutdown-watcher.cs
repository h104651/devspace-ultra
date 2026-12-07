using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace DevSpaceUltra.WindowsAgent
{
    internal static class NativeMethods
    {
        public const int WM_QUERYENDSESSION = 0x0011;
        public const int WM_ENDSESSION = 0x0016;
        public const uint SHUTDOWN_NORETRY = 0x00000001;

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetProcessShutdownParameters(uint dwLevel, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ShutdownBlockReasonCreate(IntPtr hWnd, string pwszReason);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool ShutdownBlockReasonDestroy(IntPtr hWnd);
    }

    internal sealed class ShutdownListenerWindow : NativeWindow
    {
        private readonly string _nonce;
        private readonly int _drainTimeoutMs;
        private readonly ManualResetEventSlim _drainCompleteEvent;
        private readonly object _ioLock;
        private bool _shutdownTriggered;

        public ShutdownListenerWindow(string nonce, int drainTimeoutMs, ManualResetEventSlim drainCompleteEvent, object ioLock)
        {
            _nonce = nonce;
            _drainTimeoutMs = drainTimeoutMs;
            _drainCompleteEvent = drainCompleteEvent;
            _ioLock = ioLock;
            CreateParams cp = new CreateParams();
            cp.Caption = "DevSpaceUltraShutdownWatcher";
            CreateHandle(cp);
        }

        private void EmitJsonLine(string json)
        {
            lock (_ioLock)
            {
                Console.Out.WriteLine(json);
                Console.Out.Flush();
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_QUERYENDSESSION)
            {
                // Respond TRUE immediately per Microsoft WM_QUERYENDSESSION guidance;
                // actual drain only begins when WM_ENDSESSION(TRUE) confirms shutdown.
                m.Result = new IntPtr(1);
                EmitJsonLine(string.Format(
                    "{{\"type\":\"OS_QUERY_ENDSESSION\",\"nonce\":\"{0}\",\"lParam\":\"{1}\"}}",
                    _nonce,
                    m.LParam.ToInt64()));
                return;
            }

            if (m.Msg == NativeMethods.WM_ENDSESSION)
            {
                bool ending = m.WParam != IntPtr.Zero;
                if (!ending)
                {
                    EmitJsonLine(string.Format(
                        "{{\"type\":\"OS_ENDSESSION_CANCELLED\",\"nonce\":\"{0}\",\"lParam\":\"{1}\"}}",
                        _nonce,
                        m.LParam.ToInt64()));
                    m.Result = IntPtr.Zero;
                    return;
                }

                if (!_shutdownTriggered)
                {
                    _shutdownTriggered = true;
                    try { NativeMethods.ShutdownBlockReasonCreate(this.Handle, "Draining DevSpace Ultra local agent"); } catch { }
                    EmitJsonLine(string.Format(
                        "{{\"type\":\"OS_ENDSESSION_CONFIRMED\",\"nonce\":\"{0}\",\"lParam\":\"{1}\",\"timeoutMs\":{2}}}",
                        _nonce,
                        m.LParam.ToInt64(),
                        _drainTimeoutMs));

                    // Stay strictly bounded inside Windows HungAppTimeout (~5s)
                    int waitMs = Math.Min(4800, Math.Max(500, _drainTimeoutMs + 750));
                    _drainCompleteEvent.Wait(waitMs);

                    try { NativeMethods.ShutdownBlockReasonDestroy(this.Handle); } catch { }
                }

                m.Result = IntPtr.Zero;
                try { Application.ExitThread(); } catch { }
                return;
            }

            base.WndProc(ref m);
        }
    }

    internal static class Program
    {
        private static string UnescapeJsonString(string raw)
        {
            if (string.IsNullOrEmpty(raw) || raw.IndexOf('\\') < 0) return raw;
            System.Text.StringBuilder sb = new System.Text.StringBuilder(raw.Length);
            for (int i = 0; i < raw.Length; i++)
            {
                char c = raw[i];
                if (c == '\\' && i + 1 < raw.Length)
                {
                    char next = raw[++i];
                    switch (next)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (i + 4 < raw.Length)
                            {
                                ushort code;
                                if (ushort.TryParse(raw.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                                {
                                    sb.Append((char)code);
                                    i += 4;
                                    break;
                                }
                            }
                            sb.Append("\\u");
                            break;
                        default:
                            sb.Append(next);
                            break;
                    }
                }
                else
                {
                    sb.Append(c);
                }
            }
            return sb.ToString();
        }

        private static string ExtractJsonString(string json, string key)
        {
            Match m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
            if (!m.Success) return null;
            return UnescapeJsonString(m.Groups[1].Value);
        }

        private static int RunLifecycleGuard()
        {
            string initLine = Console.In.ReadLine();
            if (string.IsNullOrEmpty(initLine)) return 2;

            int parentPid = ExtractJsonInt(initLine, "parentPid", -1);
            string parentCreationFileTime = ExtractJsonString(initLine, "parentCreationFileTime");
            string mutexName = ExtractJsonString(initLine, "mutexName");
            string guardFilePath = ExtractJsonString(initLine, "guardFilePath");
            string nonce = ExtractJsonString(initLine, "nonce");

            if (parentPid <= 0 ||
                string.IsNullOrEmpty(parentCreationFileTime) ||
                string.IsNullOrEmpty(mutexName) || !Regex.IsMatch(mutexName, "^Local\\\\DevSpaceUltra-Lifecycle-[a-f0-9]{32}$") ||
                string.IsNullOrEmpty(guardFilePath) || !Path.IsPathRooted(guardFilePath) ||
                string.IsNullOrEmpty(nonce) || !Regex.IsMatch(nonce, "^[a-f0-9]{32,64}$"))
            {
                return 3;
            }

            Process parentProc;
            try
            {
                parentProc = Process.GetProcessById(parentPid);
                string actualFt = parentProc.StartTime.ToFileTimeUtc().ToString(CultureInfo.InvariantCulture);
                if (!string.Equals(actualFt, parentCreationFileTime, StringComparison.Ordinal))
                {
                    return 4;
                }
            }
            catch
            {
                return 4;
            }

            bool createdNew;
            Mutex mutex = new Mutex(false, mutexName, out createdNew);
            bool mutexOwned = false;
            bool abandoned = false;
            FileStream guardStream = null;
            try
            {
                try
                {
                    mutexOwned = mutex.WaitOne(0, false);
                }
                catch (AbandonedMutexException)
                {
                    mutexOwned = true;
                    abandoned = true;
                }

                if (!mutexOwned)
                {
                    Console.Out.WriteLine(string.Format(
                        "{{\"type\":\"GUARD_BUSY\",\"nonce\":\"{0}\"}}",
                        nonce));
                    Console.Out.Flush();
                    return 10;
                }

                try
                {
                    guardStream = new FileStream(guardFilePath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                }
                catch (IOException)
                {
                    Console.Out.WriteLine(string.Format(
                        "{{\"type\":\"GUARD_BUSY\",\"nonce\":\"{0}\"}}",
                        nonce));
                    Console.Out.Flush();
                    return 10;
                }

                ManualResetEventSlim releaseEvent = new ManualResetEventSlim(false);

                Thread stdinThread = new Thread(delegate ()
                {
                    try
                    {
                        string line;
                        while ((line = Console.In.ReadLine()) != null)
                        {
                            string msgType = ExtractJsonString(line, "type");
                            string msgNonce = ExtractJsonString(line, "nonce");
                            if (msgType == "RELEASE" && string.Equals(msgNonce, nonce, StringComparison.Ordinal))
                            {
                                break;
                            }
                        }
                    }
                    catch { }
                    finally
                    {
                        releaseEvent.Set();
                    }
                });
                stdinThread.IsBackground = true;
                stdinThread.Start();

                Thread parentWatchThread = new Thread(delegate ()
                {
                    try { parentProc.WaitForExit(); } catch { }
                    releaseEvent.Set();
                });
                parentWatchThread.IsBackground = true;
                parentWatchThread.Start();

                Console.Out.WriteLine(string.Format(
                    "{{\"type\":\"GUARD_ACQUIRED\",\"pid\":{0},\"abandoned\":{1},\"nonce\":\"{2}\"}}",
                    Process.GetCurrentProcess().Id,
                    abandoned ? "true" : "false",
                    nonce));
                Console.Out.Flush();

                releaseEvent.Wait();
                return 0;
            }
            finally
            {
                if (guardStream != null)
                {
                    try { guardStream.Dispose(); } catch { }
                }
                if (mutexOwned)
                {
                    try { mutex.ReleaseMutex(); } catch { }
                }
                try { mutex.Dispose(); } catch { }
                try { parentProc.Dispose(); } catch { }
            }
        }

        private static int ExtractJsonInt(string json, string key, int fallback)
        {
            Match m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(\\d+)");
            int val;
            return (m.Success && int.TryParse(m.Groups[1].Value, out val)) ? val : fallback;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                // Bounded helper modes separate from the shutdown window message loop.
                // No input script, network, or process mutation.
                if (args.Length != 0)
                {
                    if (args.Length == 1 && args[0] == "--lifecycle-guard")
                    {
                        return RunLifecycleGuard();
                    }
                    int pid;
                    if (args.Length != 2 || args[0] != "--probe-creation-filetime" ||
                        !int.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out pid) || pid <= 0)
                        return 2;
                    using (Process target = Process.GetProcessById(pid))
                    {
                        Console.Out.WriteLine(target.StartTime.ToFileTimeUtc().ToString(CultureInfo.InvariantCulture));
                        Console.Out.Flush();
                    }
                    return 0;
                }
                string initLine = Console.In.ReadLine();
                if (string.IsNullOrEmpty(initLine)) return 2;

                int parentPid = ExtractJsonInt(initLine, "parentPid", -1);
                string parentCreationFileTime = ExtractJsonString(initLine, "parentCreationFileTime");
                string nonce = ExtractJsonString(initLine, "nonce");
                int drainTimeoutMs = Math.Min(4000, Math.Max(500, ExtractJsonInt(initLine, "drainTimeoutMs", 3500)));

                if (parentPid <= 0 || string.IsNullOrEmpty(parentCreationFileTime) ||
                    string.IsNullOrEmpty(nonce) || !Regex.IsMatch(nonce, "^[a-f0-9]{32,64}$"))
                {
                    return 3;
                }

                Process parentProc;
                try
                {
                    parentProc = Process.GetProcessById(parentPid);
                    string actualFt = parentProc.StartTime.ToFileTimeUtc().ToString();
                    if (!string.Equals(actualFt, parentCreationFileTime, StringComparison.Ordinal))
                    {
                        return 4;
                    }
                }
                catch
                {
                    return 4;
                }

                NativeMethods.SetProcessShutdownParameters(0x3FF, NativeMethods.SHUTDOWN_NORETRY);

                ManualResetEventSlim drainEvent = new ManualResetEventSlim(false);
                object ioLock = new object();
                ShutdownListenerWindow window = new ShutdownListenerWindow(nonce, drainTimeoutMs, drainEvent, ioLock);

                Thread stdinThread = new Thread(delegate ()
                {
                    try
                    {
                        string line;
                        while ((line = Console.In.ReadLine()) != null)
                        {
                            string msgType = ExtractJsonString(line, "type");
                            string msgNonce = ExtractJsonString(line, "nonce");
                            if (msgType == "DRAIN_COMPLETE" && string.Equals(msgNonce, nonce, StringComparison.Ordinal))
                            {
                                drainEvent.Set();
                                break;
                            }
                        }
                    }
                    catch { }
                    finally
                    {
                        drainEvent.Set();
                        try { Application.Exit(); } catch { }
                    }
                });
                stdinThread.IsBackground = true;
                stdinThread.Start();

                Thread parentWatchThread = new Thread(delegate ()
                {
                    try { parentProc.WaitForExit(); } catch { }
                    drainEvent.Set();
                    try { Application.Exit(); } catch { }
                });
                parentWatchThread.IsBackground = true;
                parentWatchThread.Start();

                lock (ioLock)
                {
                    Console.Out.WriteLine(string.Format(
                        "{{\"type\":\"WATCHER_READY\",\"pid\":{0},\"hwnd\":\"{1}\",\"nonce\":\"{2}\"}}",
                        Process.GetCurrentProcess().Id,
                        window.Handle.ToInt64(),
                        nonce));
                    Console.Out.Flush();
                }

                Application.Run();
                window.DestroyHandle();
                return 0;
            }
            catch
            {
                return 1;
            }
        }
    }
}
