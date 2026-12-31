using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using NikkiSync.WindowsShell.Services;

namespace NikkiSync.WindowsShell.Tests;

public sealed class RuntimeCleanupTests : IDisposable
{
    private const string Service = "runtime/NikkiSync-PC-service.exe";
    private const string Tool = "runtime/tools/xdelta3.exe";
    private readonly string sandbox = Directory.CreateTempSubdirectory("NikkiSync-clean-").FullName;
    private string Root => Path.Combine(sandbox, "portable-runtime");
    private static readonly DateTime Old = DateTime.UtcNow.AddDays(-3);
    private static string Id(char c) => new(c, 64);
    private static string Bad => ".bad-" + Guid.NewGuid().ToString("N");
    private string Active => Path.Combine(Root, Id('A'));
    private static readonly PayloadManifest Manifest = new(Id('A'), [new(Service, 1, Id('1')), new(Tool, 1, Id('2'))]);

    public RuntimeCleanupTests() => Make(Id('A'));

    private string Make(string name)
    {
        var path = Path.Combine(Root, name);
        Directory.CreateDirectory(Path.Combine(path, "runtime", "tools"));
        File.WriteAllText(Path.Combine(path, Service), "s");
        File.WriteAllText(Path.Combine(path, Tool), "t");
        Directory.SetLastWriteTimeUtc(path, Old);
        return path;
    }

    private void Clean(string? active = null) => RuntimePayload.CleanOldVersions(active ?? Active, Root, Manifest);

    [Theory]
    [InlineData("runtime/data/nikkisync.sqlite")]
    [InlineData("runtime/data/game-install-root.txt")]
    [InlineData("runtime/tools/unknown.txt")]
    [InlineData("player.jpg")]
    public void Data_or_unrecognized_files_protect_the_entire_version(string item)
    {
        var old = Make(Id('B'));
        var marker = Path.Combine(old, item);
        Directory.CreateDirectory(Path.GetDirectoryName(marker)!);
        File.WriteAllText(marker, "private fixture");
        Directory.SetLastWriteTimeUtc(old, Old);
        Clean();
        Assert.True(File.Exists(marker));
        Assert.Equal("private fixture", File.ReadAllText(marker));
        Assert.True(File.Exists(Path.Combine(old, Service)));
    }

    [Fact]
    public void Only_recognized_inactive_payloads_past_the_grace_period_are_removed()
    {
        var stale = Make(Id('B'));
        var backup = Make(Id('A') + Bad);
        var recovery = Make(Id('C') + ".recovery");
        var broken = Make(Id('D') + ".recovery" + Bad);
        var fresh = Make(Id('E'));
        Directory.SetLastWriteTimeUtc(fresh, DateTime.UtcNow);
        var unknown = Make(Id('F') + ".bad-abc");
        var temporary = Make(Id('1') + ".tmp-" + Guid.NewGuid().ToString("N"));
        var noService = Make(Id('2'));
        File.Delete(Path.Combine(noService, Service));
        Clean();
        Clean();
        foreach (var path in new[] { Active, fresh, unknown, temporary, noService })
            Assert.True(File.Exists(Path.Combine(path, Tool)), Path.GetFileName(path));
        foreach (var path in new[] { stale, backup, recovery, broken })
            Assert.False(Directory.Exists(path), Path.GetFileName(path));
    }

    [Fact]
    public void Running_from_recovery_preserves_the_matching_primary_and_recovery()
    {
        var recovery = Make(Id('A') + ".recovery");
        var other = Make(Id('B'));
        Clean(recovery);
        Assert.True(Directory.Exists(Active));
        Assert.True(Directory.Exists(recovery));
        Assert.False(Directory.Exists(other));
    }

    [Fact]
    public void Invalid_or_disappeared_active_directory_never_authorizes_cleanup()
    {
        var other = Make(Id('B'));
        Clean(sandbox);
        Clean(Path.Combine(Root, "not-a-payload"));
        Clean(other);
        Directory.Move(Active, Path.Combine(sandbox, "gone"));
        Clean();
        Assert.True(Directory.Exists(other));
    }

    [Theory]
    [InlineData(Service)]
    [InlineData(Tool)]
    public void Any_in_use_file_defers_the_whole_version_until_next_launch(string file)
    {
        var busy = Make(Id('B'));
        var other = Make(Id('C'));
        using (File.Open(Path.Combine(busy, file), FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            Clean();
            Assert.True(File.Exists(Path.Combine(busy, Service)));
            Assert.True(File.Exists(Path.Combine(busy, Tool)));
            Assert.False(Directory.Exists(other));
        }
        Clean();
        Assert.False(Directory.Exists(busy));
    }

    [Fact]
    public void A_different_thread_preparing_the_same_archive_protects_all_its_caches()
    {
        var hash = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");
        var old = Make(hash);
        var backup = Make(hash + Bad);
        using var acquired = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        var owner = new Thread(() =>
        {
            using var gate = new Mutex(true, "Local\\NikkiSync-payload-" + hash.ToUpperInvariant());
            acquired.Set();
            release.Wait(TimeSpan.FromSeconds(30));
            gate.ReleaseMutex();
        });
        owner.Start();
        try
        {
            Assert.True(acquired.Wait(TimeSpan.FromSeconds(10)));
            Clean();
            Assert.True(Directory.Exists(old));
            Assert.True(Directory.Exists(backup));
        }
        finally { release.Set(); owner.Join(); }
        Clean();
        Assert.False(Directory.Exists(old));
        Assert.False(Directory.Exists(backup));
    }

    [Fact]
    public void Interruption_after_service_removal_is_resumable_but_unknown_data_is_preserved()
    {
        string Pending(char hash) => Make(Id(hash) + ".purge-" + Guid.NewGuid().ToString("N"));
        var partial = Pending('C');
        File.Delete(Path.Combine(partial, Service));
        var protectedPath = Pending('D');
        File.WriteAllText(Path.Combine(protectedPath, "note.txt"), "keep");
        Clean();
        Assert.False(Directory.Exists(partial));
        Assert.Equal("keep", File.ReadAllText(Path.Combine(protectedPath, "note.txt")));
    }

    [Fact]
    public void Links_at_root_version_runtime_and_leaf_never_reach_the_target()
    {
        var outside = Path.Combine(sandbox, "sentinel");
        Directory.CreateDirectory(outside);
        var file = Path.Combine(outside, "NikkiSync-PC-service.exe");
        File.WriteAllText(file, "untouched");
        var old = Make(Id('B'));
        var link = Path.Combine(Root, Id('C'));
        Directory.CreateSymbolicLink(link, old);
        var inner = Make(Id('D'));
        Directory.Move(Path.Combine(inner, "runtime"), Path.Combine(sandbox, "retained"));
        Directory.CreateSymbolicLink(Path.Combine(inner, "runtime"), outside);
        var leaf = Make(Id('E'));
        File.Delete(Path.Combine(leaf, Service));
        File.CreateSymbolicLink(Path.Combine(leaf, Service), file);
        var alias = Path.Combine(sandbox, "alias");
        Directory.CreateSymbolicLink(alias, Root);
        Directory.SetLastWriteTimeUtc(inner, Old);
        RuntimePayload.CleanOldVersions(Path.Combine(alias, Id('A')), alias, Manifest);
        Assert.True(Directory.Exists(old));
        Clean();
        Assert.False(Directory.Exists(old));
        Assert.NotNull(new DirectoryInfo(link).LinkTarget);
        Assert.True(Directory.Exists(inner));
        Assert.True(File.Exists(Path.Combine(leaf, Tool)));
        Assert.Equal("untouched", File.ReadAllText(file));
    }

    [Fact]
    public void Rollback_redeploys_verified_bytes_without_changing_sibling_state()
    {
        using var stream = new MemoryStream();
        byte[] content = [9, 4, 7];
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Create, true))
        using (var entry = archive.CreateEntry(Service).Open()) entry.Write(content);
        var hash = Convert.ToHexString(SHA256.HashData(stream.ToArray()));
        PayloadFile[] files = [new(Service, content.Length, Convert.ToHexString(SHA256.HashData(content)))];
        var old = RuntimePayload.Deploy(stream, hash, Root, files);
        string[] siblings = ["nikkisync.sqlite", "settings.json", "webview2", "updates", "pairing", "pending", "saved", "inspiration"];
        foreach (var name in siblings) File.WriteAllText(Path.Combine(sandbox, name), name);
        Directory.SetLastWriteTimeUtc(old, Old);
        Clean();
        Assert.False(Directory.Exists(old));
        Assert.Equal(old, RuntimePayload.Deploy(stream, hash, Root, files));
        Assert.Equal(content, File.ReadAllBytes(Path.Combine(old, Service)));
        foreach (var name in siblings) Assert.Equal(name, File.ReadAllText(Path.Combine(sandbox, name)));
    }

    // Optional real artifact pair from two separate build outputs. Only extract into this fixture.
    [Fact]
    public void Local_portable_archives_can_upgrade_and_roll_back_when_supplied()
    {
        var a = Environment.GetEnvironmentVariable("NIKKI_AUDIT_PAYLOAD_A");
        var b = Environment.GetEnvironmentVariable("NIKKI_AUDIT_PAYLOAD_B");
        if (a is null && b is null) return;
        (string Path, PayloadManifest Manifest) Deploy(string directory)
        {
            var manifest = JsonSerializer.Deserialize<PayloadManifest>(File.ReadAllBytes(Path.Combine(directory, "runtime.json")))!;
            using var zip = File.OpenRead(Path.Combine(directory, "runtime.zip"));
            return (RuntimePayload.Deploy(zip, manifest.ArchiveSha256, Root, manifest.Files), manifest);
        }
        var before = Deploy(a!);
        var next = Deploy(b!);
        Assert.NotEqual(before.Path, next.Path);
        Directory.SetLastWriteTimeUtc(before.Path, Old);
        RuntimePayload.CleanOldVersions(next.Path, Root, next.Manifest);
        Assert.False(Directory.Exists(before.Path));
        Assert.Equal(next.Path, Deploy(b!).Path);
        Assert.Equal(before.Path, Deploy(a!).Path);
    }

    public void Dispose()
    {
        Assert.Equal(Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())), Path.GetDirectoryName(sandbox), ignoreCase:true);
        Assert.StartsWith("NikkiSync-clean-", Path.GetFileName(sandbox));
        Directory.Delete(sandbox, recursive:true);
    }
}
