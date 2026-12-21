using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Executed by wsb exec ExistingLogin, exclusively inside the configured sandbox.
// Window observation uses normal Windows APIs. Mouse input uses Microsoft's winapp CLI.
internal static class DoremiGuestWorker
{
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct PointNative { public int X, Y; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PointNative pt);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr vfs);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int n, out IntPtr stmt, IntPtr tail);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_step(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern IntPtr sqlite3_column_text16(IntPtr stmt, int col);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_column_int(IntPtr stmt, int col);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_finalize(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_close(IntPtr db);
    [DllImport("winsqlite3.dll", CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_busy_timeout(IntPtr db, int ms);
    static readonly string appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    static readonly string guestState = Path.Combine(appData, "HuibeiCollector");
    static readonly string output = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyVideos), "4KVD Subscribe");
    static Dictionary<string, string> report = new Dictionary<string, string>();
    static string id, action, marker;
    static bool clickCouldHaveRun;

    static string Result(string state, string detail)
    {
        report["detail"] = detail;
        return state;
    }

    static byte[] Utf8(string s) { return Encoding.UTF8.GetBytes(s + "\0"); }
    static void Query(IntPtr db, string sql, Action<IntPtr> row)
    {
        IntPtr stmt;
        if (sqlite3_prepare_v2(db, Utf8(sql), -1, out stmt, IntPtr.Zero) != 0)
            throw new Exception("Doremitech task schema unavailable");
        try {
            int code;
            while ((code = sqlite3_step(stmt)) == 100) row(stmt);
            if (code != 101) throw new Exception("Doremitech task database busy");
        } finally { sqlite3_finalize(stmt); }
    }

    static string ReadRecords()
    {
        string file = Path.Combine(Path.GetTempPath(), @"Doremitech\4KVD Subscribe\temp\data.db");
        if (!File.Exists(file)) return Result("waiting_client", "Waiting for guest task database");
        string urls = "('https://www.youtube.com/watch?v=" + id + "','https://youtu.be/" + id +
            "','https://www.youtube.com/shorts/" + id + "')";
        IntPtr db;
        int opened = sqlite3_open_v2(Utf8(file), out db, 1, IntPtr.Zero); // SQLITE_OPEN_READONLY
        try {
            if (opened != 0) throw new Exception("Cannot open guest database read-only");
            sqlite3_busy_timeout(db, 2000);
            bool active = false, other = false, finished = false;
            var matches = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Query(db, "SELECT isfinished,finishfilename FROM dldata WHERE url IN " + urls, delegate(IntPtr stmt) {
                if (sqlite3_column_int(stmt, 0) != 1) { active = true; return; }
                finished = true;
                string p = Marshal.PtrToStringUni(sqlite3_column_text16(stmt, 1));
                if (String.IsNullOrEmpty(p) || !Path.IsPathRooted(p)) return;
                p = Path.GetFullPath(p);
                if (String.Equals(Path.GetDirectoryName(p), output, StringComparison.OrdinalIgnoreCase) &&
                    String.Equals(Path.GetExtension(p), ".mp4", StringComparison.OrdinalIgnoreCase) && File.Exists(p))
                    matches.Add(Path.GetFileName(p));
            });
            if (finished) {
                if (matches.Count != 1) return Result("needs_file_check", "Cannot locate a unique completed MP4 in mapped folder");
                string filename = matches.First();
                string candidate = Path.Combine(output, filename);
                bool conflictingSource = false;
                Query(db, "SELECT finishfilename FROM dldata WHERE isfinished=1 AND coalesce(url,'') NOT IN " + urls,
                    delegate(IntPtr stmt) {
                        string p = Marshal.PtrToStringUni(sqlite3_column_text16(stmt, 0));
                        if (!String.IsNullOrEmpty(p) && Path.IsPathRooted(p) &&
                            String.Equals(Path.GetFullPath(p),candidate,StringComparison.OrdinalIgnoreCase)) conflictingSource = true;
                    });
                if (conflictingSource) return Result("needs_file_check", "Doremitech associates this filename with another URL");
                report["filename"] = filename;
                return "complete";
            }
            Query(db, "SELECT 1 FROM dldata WHERE coalesce(isfinished,0)<>1 AND coalesce(url,'') NOT IN " + urls + " LIMIT 1",
                delegate(IntPtr stmt) { other = true; });
            if (other) return Result("waiting_other_job", "A different guest task is unfinished");
            if (active) return "active_record";
            return "no_record";
        } finally { if (db != IntPtr.Zero) sqlite3_close(db); }
    }

    // Binarized white lettering from the verified English 6.8.86 Paste URL(s)
    // and Download buttons. Check nearby blue background as well. Other sizes,
    // themes, languages, dialogs or covered controls are left for inspection.
    const string pasteMask = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADGAAAPwAAAIAhPwYMQAAAjAEAAQCGjBkQAAEEMCYQBgIYMmZgEAwQwPjzeT5gyJiB8TH4AT/YQMyAIT8GxsAAAQx4B/EDhkwYGAcDBDCYYcQAGDJjQGAMAMBgFhEDwMyIARERAACD38d5AB5jfsxnAAAAAAAAAAAAACCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
    const string confirmMask = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/AAAAAAEAAAgAAEAAAAEAAAgAAIAAAAEAAAgAMIhhHoEBw8uACIiRkaECBAxABIkQoJEEJAgABIESIJEEJwgABJECYJEEJ8gABFEIYJEkJAggCGCMIKEiBgxfMCBEIIIBxcuAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    static bool ButtonMatches(int x, int y, bool confirm)
    {
        int w = confirm ? 72 : 98, h = confirm ? 18 : 16, margin = 5;
        byte[] bits = Convert.FromBase64String(confirm ? confirmMask : pasteMask);
        using (var image = new Bitmap(w + 2 * margin, h + 2 * margin))
        using (var graphics = Graphics.FromImage(image)) {
            graphics.CopyFromScreen(x - w/2 - margin, y - h/2 - margin, 0, 0, image.Size);
            for (int dy=0; dy<=2*margin; dy++) for(int dx=0; dx<=2*margin; dx++) {
                int letters=0, disagreement=0, blue=0;
                for (int j=0; j<h; j++) for(int i=0; i<w; i++) {
                    Color p = image.GetPixel(dx+i,dy+j);
                    int n=j*w+i;
                    bool expect = (bits[n/8] & (1 << (n%8))) != 0;
                    bool white = p.R>190 && p.G>190 && p.B>190;
                    if (expect) letters++;
                    if (expect != white) disagreement++;
                    if (p.B>165 && p.B-p.R>90 && p.G<170) blue++;
                }
                if (blue > w*h/2 && disagreement <= letters * 0.18) return true;
            }
        }
        return false;
    }

    static void ReserveClick(string path, string value) {
        using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            var bytes = Encoding.UTF8.GetBytes(value);
            stream.Write(bytes,0,bytes.Length);
            stream.Flush(true);
        }
    }

    static string Work()
    {
        string records = ReadRecords();
        if (action=="health" && records=="complete") records="no_record";
        if (records != "active_record" && records != "no_record") return records;
        IntPtr hwnd = GetForegroundWindow();
        Rect rect;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        var clients = Process.GetProcessesByName("D4KVD");
        if (clients.Length != 1 || clients[0].Id != pid || !GetWindowRect(hwnd, out rect)) {
            if (records == "active_record" && action == "inspect") return "downloading";
            return Result("waiting_focus", "Waiting for the bound guest Doremitech window to be in front");
        }
        using (var app = clients[0]) {
            string executable = app.MainModule.FileName;
            var folders = new[]{Environment.SpecialFolder.ProgramFilesX86,Environment.SpecialFolder.ProgramFiles};
            bool installed = folders.Any(folder => String.Equals(executable,
                Path.Combine(Environment.GetFolderPath(folder), @"Doremitech\Doremitech 4K Video Downloader\D4KVD.exe"),
                StringComparison.OrdinalIgnoreCase));
            if (!installed) return "unexpected_client";
            string receipt = marker + "/" + id + "/" + app.Id + "/" + app.StartTime.ToUniversalTime().Ticks;
            string receiptFile = Path.Combine(guestState, marker + "-" + id + ".paste");
            bool hasReceipt = File.Exists(receiptFile);
            bool owns = hasReceipt && File.ReadAllText(receiptFile) == receipt;
            if (hasReceipt && !owns && action!="reconcile") return Result("needs_reconcile", "Doremitech restarted after this URL was submitted");
            int width=rect.Right-rect.Left, height=rect.Bottom-rect.Top;
            bool modal = width==590 && height==604;
            if (!modal && (width!=1140 || height!=672)) return Result("waiting_window", "Unexpected Doremitech window size");
            if (modal && !owns) return Result("waiting_window", "Choice window does not belong to the submitted task");
            if (action=="health") {
                if (records=="active_record" || (modal && owns && ButtonMatches(rect.Left+295,rect.Top+559,true))) return "downloading";
                return !modal && ButtonMatches(rect.Left+174,rect.Top+33,false) ? "ready" : "waiting_window";
            }
            if (modal && File.Exists(receiptFile + ".confirm")) return Result("awaiting_client", "Download was already requested for this choice");
            if (!modal && records == "active_record") return "downloading";
            if (!modal && owns && action!="reconcile") return "awaiting_client";
            int x=rect.Left+(modal?295:174), y=rect.Top+(modal?559:33);
            uint under;
            GetWindowThreadProcessId(WindowFromPoint(new PointNative {X=x,Y=y}), out under);
            if (under!=pid || !ButtonMatches(x,y,modal)) return Result("waiting_window", "Expected button was not recognized");
            if (action=="reconcile") {
                if (modal || records!="no_record" || hwnd!=GetForegroundWindow()) return "waiting_window";
                // Explicit operator reconciliation of our own click reservations.
                // The app database and all original media are read-only here.
                File.Delete(receiptFile+".confirm");
                File.Delete(receiptFile);
                return "released";
            }
            if (action=="inspect") return modal ? "choice" : "ready";
            if ((action=="confirm") != modal || hwnd != GetForegroundWindow()) return "not_clicked";
            var info=new ProcessStartInfo(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"winapp.exe"),
                "ui click -w " + hwnd.ToInt64() + " --at " + x + "," + y + " --json");
            info.UseShellExecute=false;
            info.CreateNoWindow=true;
            info.EnvironmentVariables["WINAPP_CLI_TELEMETRY_OPTOUT"]="1";
            if (!modal) {
                Clipboard.SetText("https://www.youtube.com/watch?v=" + id);
            }
            if (hwnd != GetForegroundWindow()) return "not_clicked";
            ReserveClick(modal ? receiptFile + ".confirm" : receiptFile, receipt);
            clickCouldHaveRun=true;
            using (var command=Process.Start(info)) {
                if (!command.WaitForExit(18000) || command.ExitCode!=0)
                    return Result("awaiting_client", "Click result uncertain; no automatic repeat");
            }
            return modal ? "download_requested" : "submitted";
        }
    }

    [STAThread] static int Main(string[] args)
    {
        Guid a,b;
        if (args.Length!=4 || !Guid.TryParseExact(args[0],"D",out a) || !Guid.TryParseExact(args[1],"D",out b) ||
            !Regex.IsMatch(args[2], "^[A-Za-z0-9_-]{11}$") || !new[]{"inspect","paste","confirm","reconcile","health"}.Contains(args[3]) ||
            !String.Equals(Environment.UserName,"WDAGUtilityAccount",StringComparison.OrdinalIgnoreCase)) return 2;
        marker=args[0]; id=args[2]; action=args[3];
        string markerPath=Path.Combine(guestState,"binding.txt");
        if (!File.Exists(markerPath) || !String.Equals(File.ReadAllText(markerPath).Trim(),marker,StringComparison.OrdinalIgnoreCase)) return 3;
        SetProcessDPIAware();
        report["request"]=args[1];
        report["id"]=id;
        try {
            using (var guard = new Mutex(false, @"Local\HuibeiDoremiWorker-" + marker)) {
                bool entered;
                try { entered = guard.WaitOne(0); } catch (AbandonedMutexException) { entered = true; }
                if (entered) { try { report["state"]=Work(); } finally { guard.ReleaseMutex(); } }
                else report["state"]="busy";
            }
        }
        catch (Exception error) {
            report["state"]=clickCouldHaveRun ? "awaiting_client" : "guest_not_ready";
            report["detail"]=error.Message;
        }
        if ((action=="paste" || action=="confirm") && !clickCouldHaveRun && report["state"]!="complete") {
            if (!report.ContainsKey("detail")) report["detail"]=report["state"];
            report["state"]="not_clicked";
        }
        string reportPath=Path.Combine(output,".huibei-"+args[1]+".json");
        string tmp=reportPath+".tmp";
        File.WriteAllText(tmp,new JavaScriptSerializer().Serialize(report),new UTF8Encoding(false));
        File.Move(tmp,reportPath);
        return 0;
    }
}
