// Starts the desktop engine, viewer listener and tunnel at sign-in without a console window (docs/CLOUDFLARE.md).
// The scheduled task runs this once per sign-in; start-cloudflare.ps1 refuses when the engine is already running.
// With the argument "watchdog" (task 'JC-LIVE Desktop Watchdog', every 2 minutes) it runs start-cloudflare.ps1 -Watchdog, which
// starts the engine again only after an error or a lost process, never after an administrator stop.
using System;
using System.Diagnostics;
using System.IO;

internal static class AutostartLauncher
{
    private static int Main(string[] args)
    {
        bool watchdog = args.Length > 0 && args[0] == "watchdog";
        string scripts = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        string root = Path.GetFullPath(Path.Combine(scripts, ".."));
        string log = Path.Combine(root, "data", "autostart.log");
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
            Arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"" + Path.Combine(scripts, "start-cloudflare.ps1") + "\" -Mode Engine" + (watchdog ? " -Watchdog" : ""),
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden
        };
        int code;
        try
        {
            using (var child = Process.Start(start))
            {
                child.WaitForExit();
                code = child.ExitCode;
            }
        }
        catch (Exception error)
        {
            Append(log, "launcher error: " + error.Message);
            return 1;
        }
        if (!watchdog || code != 0) Append(log, (watchdog ? "watchdog " : "") + "start-cloudflare.ps1 exit " + code);
        return code;
    }

    private static void Append(string path, string text)
    {
        try { File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + text + Environment.NewLine); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
