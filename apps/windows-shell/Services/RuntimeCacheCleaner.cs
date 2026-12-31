using System.IO;
using System.Text.RegularExpressions;

namespace NikkiSync.WindowsShell.Services;

/// <summary>Only a known payload layout is disposable. A service can also own runtime/data.</summary>
internal sealed class RuntimeCacheCleaner(string cacheRoot, PayloadManifest manifest)
{
    private const string Service = "runtime/NikkiSync-PC-service.exe";
    private static readonly Regex CacheName = new(
        @"\A(?<hash>[a-f0-9]{64})(?:(?:\.recovery)?(?<bad>\.bad-[a-f0-9]{32})?|(?<pending>\.purge-[a-f0-9]{32}))\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private readonly DirectoryInfo root = new(cacheRoot);
    private readonly HashSet<string> files = new(manifest.Files.Select(f => f.Path), StringComparer.OrdinalIgnoreCase);
    private readonly string hash = manifest.ArchiveSha256;

    public void Clean(string active)
    {
        var current = new DirectoryInfo(active);
        if (!files.Contains(Service) || !root.Exists || !current.Exists ||
            !string.Equals(current.Parent?.FullName, root.FullName, StringComparison.OrdinalIgnoreCase) ||
            !(current.Name.Equals(hash, StringComparison.OrdinalIgnoreCase) ||
              current.Name.Equals(hash + ".recovery", StringComparison.OrdinalIgnoreCase))) return;
        try
        {
            // Do not accept a folder build, an alias or a vanished service as proof of a successful boot.
            for (var parent = root; parent != null; parent = parent.Parent) RuntimePayload.RejectLink(parent.FullName);
            RuntimePayload.RejectLink(current.FullName);
            RuntimePayload.RejectLink(Path.Combine(current.FullName, "runtime"));
            var service = Path.Combine(current.FullName, Service);
            if (!File.Exists(service)) return;
            RuntimePayload.RejectLink(service);
            foreach (var folder in root.GetDirectories())
            {
                try { CleanOne(folder); }
                catch (Exception e) when (Unavailable(e)) { /* Retry this version on a later startup. */ }
            }
        }
        catch (Exception e) when (Unavailable(e)) { /* The cache root is unavailable. */ }
    }

    private static bool Unavailable(Exception e) =>
        e is IOException or UnauthorizedAccessException or InvalidDataException or System.Security.SecurityException;

    private void CleanOne(DirectoryInfo folder)
    {
        var match = CacheName.Match(folder.Name);
        if (!match.Success) return;
        var id = match.Groups["hash"].Value;
        bool pending = match.Groups["pending"].Success;
        if (!pending && !match.Groups["bad"].Success && id.Equals(hash, StringComparison.OrdinalIgnoreCase)) return;

        using var gate = RuntimePayload.CacheLock(id);
        try { if (!gate.WaitOne(0)) return; }
        catch (AbandonedMutexException) { /* This thread now owns the mutex. */ }
        try
        {
            // Refresh after acquiring the same lock as Deploy. An old listing might now refer to a new install.
            folder.Refresh();
            if (!folder.Exists || !IsDirectChild(folder)) return;
            if (!pending)
            {
                if (folder.LastWriteTimeUtc > DateTime.UtcNow.AddDays(-1)) return;
                if (!Inspect(folder, "", []) || !File.Exists(Path.Combine(folder.FullName, Service))) return;
                // Atomically detach from Deploy's namespace before deleting the first file.
                // A crash can leave a partial directory without its service; its name lets us resume.
                var retired = Path.Combine(root.FullName, id + ".purge-" + Guid.NewGuid().ToString("N"));
                Directory.Move(folder.FullName, retired);
                folder = new DirectoryInfo(retired);
            }
            var plan = new List<FileSystemInfo>();
            if (!IsDirectChild(folder) || !Inspect(folder, "", plan)) return;
            foreach (var entry in plan)
            {
                // Never recursively delete a tree. Unexpected additions keep their containing directory.
                for (var path = entry.FullName; path != null; path = Path.GetDirectoryName(path))
                {
                    RuntimePayload.RejectLink(path);
                    if (path.Equals(root.FullName, StringComparison.OrdinalIgnoreCase)) break;
                }
                entry.Delete();
            }
        }
        finally { gate.ReleaseMutex(); }
    }

    private bool IsDirectChild(DirectoryInfo folder)
    {
        RuntimePayload.RejectLink(root.FullName);
        RuntimePayload.RejectLink(folder.FullName);
        return string.Equals(folder.Parent?.FullName, root.FullName, StringComparison.OrdinalIgnoreCase);
    }

    // Old versions have different file hashes, but only paths known to this build may be retired.
    // Avoid recursive enumeration options: inspect each child before descending, including hidden files.
    private bool Inspect(DirectoryInfo directory, string prefix, List<FileSystemInfo> plan)
    {
        foreach (var entry in directory.EnumerateFileSystemInfos())
        {
            if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            var path = prefix + entry.Name;
            if (entry is DirectoryInfo child)
            {
                if (!files.Any(f => f.StartsWith(path + "/", StringComparison.OrdinalIgnoreCase)) ||
                    !Inspect(child, path + "/", plan)) return false;
            }
            else
            {
                if (!files.Contains(path)) return false;
                // Probe without writing. A mapped executable, shared reader or read-only file vetoes retirement.
                using var probe = File.OpenHandle(entry.FullName, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
                plan.Add(entry);
            }
        }
        plan.Add(directory);
        return true;
    }
}
