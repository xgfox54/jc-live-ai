// Runs scripts/backup-db.mjs without a console window for the daily task 'JC-LIVE Daily Backup' (docs/OPERATIONS-ALERTS.md).
// The first argument is the copy folder on a second disk. The result is in data/backup-status.json; a failure of this
// launcher or a non-zero exit is appended to data/autostart.log.
using System;
using System.Diagnostics;
using System.IO;

internal static class BackupLauncher
{
    private static int Main(string[] args)
    {
        string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."));
        string node = Path.Combine(root, "bin", "node", "node.exe");
        string copy = args.Length > 0 ? args[0] : "";
        string arguments = "scripts\\backup-db.mjs config.local.json 14";
        if (copy.Length > 0) arguments += " --copy-to \"" + copy + "\" --recordings-to \"" + Path.Combine(copy, "recordings") + "\"";
        var start = new ProcessStartInfo
        {
            FileName = node,
            Arguments = arguments,
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden
        };
        try
        {
            using (var child = Process.Start(start))
            {
                child.WaitForExit();
                if (child.ExitCode != 0) Append(root, "backup exit " + child.ExitCode);
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            Append(root, "backup launcher error: " + error.Message);
            return 1;
        }
    }

    private static void Append(string root, string text)
    {
        try { File.AppendAllText(Path.Combine(root, "data", "autostart.log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + text + Environment.NewLine); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
