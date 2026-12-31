using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using NikkiSync.WindowsShell.Services;

namespace NikkiSync.WindowsShell.Tests;

public sealed class ConnectionDiagnosticsTests:IDisposable
{
    [Theory]
    [InlineData("225",true)]
    [InlineData("-1",true)]
    [InlineData("\"private-token\"",false)]
    [InlineData("1.5",false)]
    [InlineData("2147483648",false)]
    public void Native_error_code_export_accepts_only_int32(string value,bool expected)
    {
        using var report=JsonDocument.Parse(ConnectionDiagnosticsPackage.SanitizeLog("startup-diagnostics.log",Encoding.UTF8.GetBytes("{\"nativeErrorCode\":"+value+"}")));
        Assert.Equal(expected,report.RootElement.TryGetProperty("nativeErrorCode",out _));
    }
    [Fact] public void ScanStatusKeepsZeroCountsAndDropsPathsAndErrorText()
    {
        var input=Encoding.UTF8.GetBytes("{\"timestamp\":\"2026-10-24T06:50:30Z\",\"status\":\"running\",\"installationFound\":true,\"scanRootCount\":0,\"automaticRootCount\":0,\"extraRootCount\":0,\"roots\":[\"private-photo-path\"],\"lastScan\":{\"filesObserved\":0,\"resourcesAccepted\":0,\"resourcesIgnored\":0,\"errorCount\":1,\"errors\":[\"private-token\"]}}");
        var output=Encoding.UTF8.GetString(ConnectionDiagnosticsPackage.SanitizeLog("scan-status.json",input));
        Assert.Contains("scanRootCount",output);Assert.Contains("errorCount",output);Assert.DoesNotContain("private-",output);
        using var parsed=JsonDocument.Parse(output);Assert.Equal(0,parsed.RootElement.GetProperty("scanRootCount").GetInt32());
    }
    private readonly string _root=Path.Combine(Path.GetTempPath(),"MomoDiagTests-"+Guid.NewGuid().ToString("N"));
    private sealed class Collector(string status="ok"):IConnectionDiagnosticCollector
    {
        public int Port;
        public Task<DiagnosticCollection> CollectAsync(int port,CancellationToken ct){Port=port;return Task.FromResult(new DiagnosticCollection(status,status=="ok"?"MomoCamera connection diagnostic report v5\nSync TCP listeners: 0.0.0.0:28080":null));}
    }
    private sealed class UnavailableCollector:IConnectionDiagnosticCollector
    {public Task<DiagnosticCollection> CollectAsync(int port,CancellationToken ct)=>Task.FromException<DiagnosticCollection>(new InvalidDataException("private-collector-error"));}
    public ConnectionDiagnosticsTests()=>Directory.CreateDirectory(_root);
    public void Dispose(){var full=Path.GetFullPath(_root);Assert.StartsWith(Path.GetFullPath(Path.GetTempPath()),full);Assert.StartsWith("MomoDiagTests-",Path.GetFileName(full));Directory.Delete(full,true);}
    private string FileAt(string name)=>Path.Combine(_root,name);
    private sealed class TextCollector(string text):IConnectionDiagnosticCollector
    {
        public Task<DiagnosticCollection> CollectAsync(int port,CancellationToken ct)=>Task.FromResult(new DiagnosticCollection("ok",text));
    }
    private static string Contents(ZipArchive zip,string name)
    {
        using var reader=new StreamReader(zip.GetEntry(name)!.Open());
        return reader.ReadToEnd();
    }
    [Fact]
    public async Task EmbeddedCollectorThroughLoopbackKeepsOnlySanitizedConnectionEvidence()
    {
        using var listener=new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback,0);
        listener.Start();
        int port=((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(55));
        async Task ServeStatus()
        {
            using var client=await listener.AcceptTcpClientAsync(deadline.Token);
            var stream=client.GetStream();
            using var reader=new StreamReader(stream,Encoding.ASCII,leaveOpen:true);
            while(await reader.ReadLineAsync(deadline.Token) is { Length: > 0 }) { }
            var body=JsonSerializer.Serialize(new{service="ready",host="192.0.2.67",port,miniProgramPort=port,
                miniProgramState="waiting",miniProgramTcpConnections=0,miniProgramAddressMatch=false,detail="private-key"});
            await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n{body}"),deadline.Token);
        }
        var serving=ServeStatus();
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("export.zip"),_root,port,new("1.0.47",42),
            new ConnectionDiagnosticsCollector(),deadline.Token);
        using var zip=ZipFile.OpenRead(FileAt("export.zip"));
        Assert.NotNull(zip.GetEntry("ConnectionReport.txt"));
        await serving;
        var text=Contents(zip,"ConnectionReport.txt");
        Assert.True(text.Contains("diagnostic report v6") && text.Contains($"Shared App listener: TCP {port}"));
        Assert.True(text.Contains("Mini Program session: waiting") && text.Contains("last QR: 0"));
        Assert.Contains("Current address in Mini Program QR: no",text.Split(Environment.NewLine));
        Assert.False(text.Contains("192.0.2.67") || text.Contains("private-key") || text.Contains("IPv4:"));
        using var summary=JsonDocument.Parse(Contents(zip,"DiagnosticSummary.json"));
        Assert.Equal("included",summary.RootElement.GetProperty("files").GetProperty("connectionCheck").GetString());
    }
    [Theory]
    [InlineData("v5")]
    [InlineData("v6")]
    public async Task ReportRequiresKnownWholeLinesEvenWithAValidHeader(string version)
    {
        var report="MomoCamera connection diagnostic report "+version+"\r\n"+
            "Desktop status: ready\n  Shared App listener: TCP 28080\n  Mini Program connections routed since the last QR: 0\n"+
            "  Mini Program session: waiting\n  Adapter #1: private-user, Up\n"+
            "    IPv4: 10.2.3.4 / mask: 255.255.255.0\n    Gateways: 10.2.3.1\n"+
            "Running assistant versions: 10.2.3.4\nOS version: 10.2.3.4\n"+
            "  Mini Program session: connected private-key\n  Candidate listener: 10.2.3.4:28081\n"+
            "  Local rule modification policy: OK\0private-policy\nDesktop status: ready private-tail\n"+
            "  Mini Program connections routed since the last QR: 123456789012345\n"+
            "  TCP listener executable: C:\\private-user\\file.exe\nprivate-qr 参数";
        File.WriteAllText(FileAt("startup-error.log"),"""{"code":"NO_LAN","appVersion":"10.2.3.4"}""");
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("10.2.3.4",42),new TextCollector(report));
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));
        var text=Contents(zip,"ConnectionReport.txt");
        Assert.Contains("TCP 28080",text);Assert.Contains("last QR: 0",text);Assert.Contains("session: waiting",text);
        var all=text+Contents(zip,"DiagnosticSummary.json")+Contents(zip,"logs/startup-error.log");
        foreach(var marker in new[]{"private-","10.2.","255.255.","123456789012345","参数"})Assert.DoesNotContain(marker,all);
        Assert.Contains("partial",all);
    }
    [Theory]
    [InlineData("MomoCamera connection diagnostic report v6 private-data\nDesktop status: ready")]
    [InlineData("MomoCamera connection diagnostic report v6\nprivate-data")]
    [InlineData("MomoCamera connection diagnostic report v60\nDesktop status: ready")]
    public async Task UnrecognizedReportDoesNotSuppressOtherChecks(string report)
    {
        File.WriteAllText(FileAt("scan-status.json"),"""{"lastScan":{"filesObserved":8}}""");
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("1.0.47",42),new TextCollector(report));
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));
        Assert.Null(zip.GetEntry("ConnectionReport.txt"));Assert.NotNull(zip.GetEntry("logs/scan-status.json"));
        Assert.Contains("unavailable",Contents(zip,"DiagnosticSummary.json"));
    }
    [Fact] public async Task MetadataStatusOnlyExportsBoundedAggregateNumbersAndKnownReasons()
    {
        File.WriteAllText(FileAt("metadata-status.json"),"""
          {"schemaVersion":1,"generatedAt":"2026-12-29T10:00:00Z","resolverEnabled":true,
           "ordinaryPhotos":50000,"withNativeToken":450,"withCompleteEnvelope":420,"resolved":400,"pending":17,
           "failed":33,"motionPhotos":37,"withCamera":-1,"withOutfit":2.5,"uid":"private-user",
           "raw":{"token":"private-key"},"failureCategories":{"networkOrTimeout":8,"rateLimited":6,"other":9,
           "http":"private-message","invalidResponse":99999999999,"private-type":999}}
          """);
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("1.0.47",42),new Collector("timeout"));
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));
        var text=Contents(zip,"logs/metadata-status.json");
        foreach(var key in new[]{"private-","withCamera","withOutfit","invalidResponse","uid","raw"})Assert.DoesNotContain(key,text);
        using var doc=JsonDocument.Parse(text);
        Assert.True(doc.RootElement.GetProperty("resolverEnabled").GetBoolean());
        Assert.Equal(50000,doc.RootElement.GetProperty("ordinaryPhotos").GetInt32());
        Assert.Equal(6,doc.RootElement.GetProperty("failureCategories").GetProperty("rateLimited").GetInt32());
        Assert.Contains("timeout",Contents(zip,"DiagnosticSummary.json"));
        Assert.Empty(ConnectionDiagnosticsPackage.SupportReport(_root,"1.0.47",42,false).Errors);
        Assert.Throws<InvalidDataException>(()=>ConnectionDiagnosticsPackage.SanitizeLog("metadata-status.json","{\"schemaVersion\":2}"u8.ToArray()));
    }
    [Fact] public async Task LinkedDiagnosticDirectoryIsNotRead()
    {
        var real=Directory.CreateDirectory(FileAt("real")).FullName;
        File.WriteAllText(Path.Combine(real,"metadata-status.json"),"""{"schemaVersion":1,"ordinaryPhotos":68}""");
        Directory.CreateSymbolicLink(FileAt("logs"),real);
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),FileAt("logs"),28950,new("1.0.47",42),new Collector("timeout"));
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));
        Assert.Null(zip.GetEntry("logs/metadata-status.json"));Assert.Contains("unavailable",Contents(zip,"DiagnosticSummary.json"));
    }
    [Fact] public void OnlineReportIncludesOnlyKnownCodesAndCounts()
    {
        File.WriteAllText(FileAt("startup-error.log"),"""{"code":"FILE_ACCESS","path":"private-source","stack":"private-message"}""");
        File.WriteAllText(FileAt("startup-diagnostics.log"),"""{"code":"private-token"}""");
        File.WriteAllText(FileAt("scan-status.json"),"""{"lastScan":{"errorCount":3,"errors":["private-path"]}}""");
        var report=ConnectionDiagnosticsPackage.SupportReport(_root,"1.0.33",2026111004,true);
        Assert.Equal(new[]{new SupportError("FILE_ACCESS",1),new SupportError("SCAN_ERROR",3),new SupportError("SERVICE_EXIT",1)},report.Errors);
        var json=JsonSerializer.Serialize(report,SupportGatewayClient.JsonOptions);
        Assert.DoesNotContain("private-",json);
        using var document=JsonDocument.Parse(json);
        Assert.Equal("windows",document.RootElement.GetProperty("platform").GetString());
    }
    [Fact] public void DatabaseDiagnosticsKeepOnlyKnownCategoriesAndSafeCounters()
    {
        var input=Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new{
            code="DATABASE_ERROR",database=new{category="constraint",resultCode=19,extendedCode=2067,constraint="resource-path-unique",message="private-token",path="private-path"},
            index=new{operation="write-asset",processedAssets=12,observedResources=17636,assetId="private-id"}}));
        var safe=ConnectionDiagnosticsPackage.SanitizeLog("startup-error.log",input);
        using var json=JsonDocument.Parse(safe);
        Assert.Equal("constraint",json.RootElement.GetProperty("database").GetProperty("category").GetString());
        Assert.Equal(2067,json.RootElement.GetProperty("database").GetProperty("extendedCode").GetInt32());
        Assert.Equal(12,json.RootElement.GetProperty("index").GetProperty("processedAssets").GetInt32());
        Assert.DoesNotContain("private-",Encoding.UTF8.GetString(safe));
        var malicious=ConnectionDiagnosticsPackage.SanitizeLog("startup-error.log",Encoding.UTF8.GetBytes("{\"database\":{\"category\":\"private-secret\",\"extendedCode\":-99},\"index\":{\"operation\":\"private-file\"}}"));
        var text=Encoding.UTF8.GetString(malicious);Assert.DoesNotContain("private-",text);Assert.DoesNotContain("-99",text);
    }
    [Fact] public async Task ExportIncludesUsefulStagesButNeverRawLogsSecretsOrUnrelatedFiles()
    {
        const string secret="PRIVATE_DIAGNOSTIC_FIXTURE_SECRET_8492";
        File.WriteAllText(FileAt("startup-error.log"),JsonSerializer.Serialize(new{timestamp="2026-10-23T15:34:34.687Z",phase="scanner-and-lan",code="PORT_IN_USE",stack=secret,path=secret,token=secret}));
        File.WriteAllText(FileAt("startup-timings.json"),JsonSerializer.Serialize(new{timestamp="2026-10-23T18:07:42Z",status="ready",phase="dashboard",elapsedMs=36700,token=secret,stages=new{serviceReadyMs=36570,privateStage=secret}}));
        File.WriteAllText(FileAt("startup-service-timings.json"),JsonSerializer.Serialize(new{stage="dashboard-ready",milestones=new{scanner=125,raw=secret},scan=new{stage="scan-watch",filesObserved=2581,assetsProcessed=858,filename=secret}}));
        File.WriteAllText(FileAt("startup-diagnostics.log"),JsonSerializer.Serialize(new{code="SERVICE_EXIT",exceptionKind="io",hresultHex="0x80070020",runtimeStep="Ready",appVersion="1.0.22",hint=secret,windows=secret,appBuild=2026102402}));
        File.WriteAllText(FileAt("game-discovery.log"),JsonSerializer.Serialize(new{found=true,source="cached",checkedDirectories=1,gameRoot=secret}));
        File.WriteAllText(FileAt("nikkisync.sqlite"),secret);File.WriteAllText(FileAt("metadata-online-consent.json"),secret);
        var collector=new Collector();await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28951,new("1.0.22",2026102402,410,"repair"),collector);
        Assert.Equal(28951,collector.Port);
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));Assert.Equal(8,zip.Entries.Count);
        Assert.DoesNotContain(zip.Entries,e=>e.Name.EndsWith(".sqlite")||e.Name.EndsWith(".ps1"));
        var text=string.Join("\n",zip.Entries.Select(e=>{using var reader=new StreamReader(e.Open());return reader.ReadToEnd();}));
        Assert.DoesNotContain(secret,text);Assert.Contains("PORT_IN_USE",text);Assert.Contains("dashboard-ready",text);Assert.Contains("2026-10-23T15:34:34",text);Assert.Contains("2026-10-23T18:07:42",text);
        Assert.Contains("410",text);Assert.Contains("28951",text);Assert.Contains("assetsProcessed",text);
        Assert.Empty(Directory.GetFiles(_root,"*.tmp"));
    }
    [Fact] public async Task FailedCollectionMissingMalformedAndOversizedLogsStillProduceAnHonestPartialPackage()
    {
        File.WriteAllText(FileAt("startup-error.log"),"not-json-private-error");
        File.WriteAllText(FileAt("game-discovery.log"),new string('x',65537));
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("1.0.22",2026102402),new Collector("timeout"));
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));Assert.Equal(2,zip.Entries.Count);
        using var reader=new StreamReader(zip.GetEntry("DiagnosticSummary.json")!.Open());var text=reader.ReadToEnd();
        Assert.Contains("timeout",text);Assert.Contains("invalid-json",text);Assert.Contains("too-large",text);Assert.Contains("missing",text);Assert.DoesNotContain("not-json-private-error",text);
    }
    [Fact] public void UnknownValuesAndJsonPropertiesAreNotCopiedThrough()
    {
        var bytes=Encoding.UTF8.GetBytes("{\"code\":\"private-secret\",\"phase\":\"private-secret\",\"appVersion\":\"private-secret\",\"hresultHex\":\"private-secret\",\"runtimeStep\":\"private-secret\",\"exitCode\":-1073741795}");
        var text=Encoding.UTF8.GetString(ConnectionDiagnosticsPackage.SanitizeLog("startup-diagnostics.log",bytes));
        Assert.DoesNotContain("private-secret",text);Assert.Contains("unknown",text);Assert.Contains("-1073741795",text);
        Assert.Throws<InvalidDataException>(()=>ConnectionDiagnosticsPackage.SanitizeLog("metadata-resolver.json",bytes));
    }
    [Fact] public async Task CollectorLaunchOrTemporaryDirectoryFailureDoesNotDiscardTheOtherDiagnostics()
    {
        File.WriteAllText(FileAt("startup-error.log"),"{\"code\":\"PORT_IN_USE\"}");
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("1.0.22",2026102402),new UnavailableCollector());
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));Assert.NotNull(zip.GetEntry("logs/startup-error.log"));
        using var reader=new StreamReader(zip.GetEntry("DiagnosticSummary.json")!.Open());var text=reader.ReadToEnd();Assert.Contains("unavailable",text);Assert.DoesNotContain("private-collector-error",text);
    }
    [Fact] public void Utf8BomLogsRemainReadableWithoutCopyingUnknownFields()
    {
        var bytes=new byte[]{0xef,0xbb,0xbf}.Concat(Encoding.UTF8.GetBytes("{\"code\":\"PORT_IN_USE\",\"token\":\"private-secret\"}")).ToArray();
        var text=Encoding.UTF8.GetString(ConnectionDiagnosticsPackage.SanitizeLog("startup-error.log",bytes));Assert.Contains("PORT_IN_USE",text);Assert.DoesNotContain("private-secret",text);
    }
    [Fact] public async Task CancelledExportPreservesAnExistingDestination()
    {
        File.WriteAllText(FileAt("result.zip"),"keep previous archive");using var cancelled=new CancellationTokenSource();cancelled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(()=>ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("1.0.22",2026102402),new Collector(),cancelled.Token));
        Assert.Equal("keep previous archive",File.ReadAllText(FileAt("result.zip")));Assert.Empty(Directory.GetFiles(_root,"*.tmp"));
    }
    [Fact] public async Task LinkedLogIsNotFollowed()
    {
        File.WriteAllText(FileAt("private.json"),"{\"code\":\"PORT_IN_USE\"}");File.CreateSymbolicLink(FileAt("startup-error.log"),FileAt("private.json"));
        await ConnectionDiagnosticsPackage.ExportAsync(FileAt("result.zip"),_root,28950,new("1.0.22",2026102402),new Collector());
        using var zip=ZipFile.OpenRead(FileAt("result.zip"));Assert.Null(zip.GetEntry("logs/startup-error.log"));
    }
}
