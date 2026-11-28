using System.Net.Http;
using System.Text.RegularExpressions;

namespace NikkiSync.WindowsShell.Services;

internal static class UpdateMirrors
{
    private const string GitHubReleases = "https://github.com/ToStardust/NikkiSync/releases/download/";
    private const string CnbReleases = "https://cnb.cool/nikkisync/icon-packs/-/releases/download/";
    private const string CnbWindowsManifest = CnbReleases + "windows-update/" + DesktopRelease.ManifestName;
    internal static readonly TimeSpan NetworkTimeout = TimeSpan.FromSeconds(10);

    internal static string WindowsManifestFor(string? configured)
    {
        var source = configured?.Trim();
        return string.IsNullOrEmpty(source) || source == CnbWindowsManifest ? DesktopRelease.DefaultManifestUrl : source;
    }

    internal static string? ArtifactMirror(string url)
    {
        if (!url.StartsWith(GitHubReleases, StringComparison.Ordinal))
            return null;
        string path = url[GitHubReleases.Length..];
        // Only direct release files from the project's own repository have a known peer.
        return Regex.IsMatch(path, @"\A[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*\z", RegexOptions.CultureInvariant)
            ? CnbReleases + path
            : null;
    }

    internal static Task<(byte[] Body, byte[] Signature)> ReadSignedAsync(string url, int limit,
        Func<string, int, CancellationToken, Task<byte[]>> download, CancellationToken token)
    {
        string? mirror = url switch
        {
            DesktopRelease.DefaultManifestUrl => CnbWindowsManifest,
            DesktopRelease.DefaultIconCatalogUrl => CnbReleases + "icons-update/MomoCamera-Icons-catalog.json",
            _ => null
        };
        return DownloadAsync(url, mirror, async (address, ct) =>
        {
            var feed = new Uri(address);
            UpdateHttp.RequireHttps(feed);
            var signature = new Uri(feed.GetLeftPart(UriPartial.Path) + ".sig" + feed.Query);
            using var attempt = CancellationTokenSource.CreateLinkedTokenSource(ct);
            attempt.CancelAfter(NetworkTimeout);
            byte[] bytes = await download(address, limit, attempt.Token);
            byte[] signed = await download(signature.AbsoluteUri, 1024, attempt.Token);
            return (bytes, signed);
        }, token);
    }

    internal static async Task<T> DownloadAsync<T>(string url, string? mirror,
        Func<string, CancellationToken, Task<T>> download, CancellationToken token)
    {
        try
        {
            return await download(url, token);
        }
        catch (Exception error) when (mirror is not null && !token.IsCancellationRequested
            && (error is HttpRequestException or HttpIOException or OperationCanceledException))
        {
            token.ThrowIfCancellationRequested();
            return await download(mirror, token);
        }
    }
}
