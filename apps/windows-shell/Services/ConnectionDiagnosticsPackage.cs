using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.Json;

namespace NikkiSync.WindowsShell.Services;

public sealed record DiagnosticContext(string Version,long Build,int? LastRepairCode=null,string? LastRepairOperation=null,string? LastRepairState=null,bool? ServiceProcessRunning=null);
public sealed record DiagnosticCollection(string Status,string? Report=null,int? ExitCode=null,int? NativeErrorCode=null);
public interface IConnectionDiagnosticCollector
{
    Task<DiagnosticCollection> CollectAsync(int desktopPort,CancellationToken cancellationToken);
}

/// <summary>Explicit user export; fixed files and parsed allowlisted fields only.</summary>
public static class ConnectionDiagnosticsPackage
{
    private const int MaxLogBytes=65536;
    // DesktopRelease publishes three components. Four arbitrary components could be an IP.
    private static bool IsAppVersion(string? value)=>value is not null &&
        System.Text.RegularExpressions.Regex.IsMatch(value,@"\A[0-9]{1,4}(\.[0-9]{1,4}){2}\z");
    private static readonly string[] Logs=["startup-timings.json","startup-service-timings.json","startup-error.log","startup-diagnostics.log","game-discovery.log","scan-status.json","metadata-status.json"];
    internal static bool IsAllowedEntry(string name)=>name is "ConnectionReport.txt" or "DiagnosticSummary.json" or "反馈说明.txt"
        || Logs.Any(log=>name=="logs/"+log);
    private static readonly string[] Stages=["configuration","database-and-tls","scanner","lan-listen","cached-metadata","dictionary-enrichment","background-services","runtime-ready","desktop-control","dashboard-ready"];
    private static readonly string[] Codes=["GAME_NOT_FOUND","NO_LAN","PORT_IN_USE","FILE_ACCESS","MISSING_FILE","DATABASE_ERROR","CPU_INSTRUCTION","NATIVE_DEPENDENCY","WRONG_ARCHITECTURE","SERVICE_TIMEOUT","WEBVIEW_MISSING","STARTUP_ERROR","SERVICE_EXIT","FILE_BUSY","DISK_FULL","PATH_TOO_LONG","FILE_VALIDATION"];
    public static void RejectLinks(string path)
    {
        for(string? current=Path.GetFullPath(path);current is not null;current=Path.GetDirectoryName(current))
            if((File.Exists(current)||Directory.Exists(current))&&(File.GetAttributes(current)&FileAttributes.ReparsePoint)!=0)throw new InvalidDataException("Linked diagnostic source.");
    }
    public static byte[] SanitizeLog(string name,byte[] bytes)
    {
        if(!Logs.Contains(name)||bytes.Length>MaxLogBytes)throw new InvalidDataException();
        var input=bytes.AsMemory();if(input.Length>=3&&input.Span[0]==0xef&&input.Span[1]==0xbb&&input.Span[2]==0xbf)input=input[3..];
        using var parsed=JsonDocument.Parse(input,new JsonDocumentOptions{MaxDepth=12});
        var source=parsed.RootElement;if(source.ValueKind!=JsonValueKind.Object)throw new InvalidDataException();
        var safe=new Dictionary<string,object?>();
        static void Time(JsonElement from,Dictionary<string,object?> to,string key)
        {if(from.TryGetProperty(key,out var value)&&value.ValueKind==JsonValueKind.String&&value.TryGetDateTimeOffset(out var time))to[key]=time.ToUniversalTime().ToString("O");}
        static void Number(JsonElement from,Dictionary<string,object?> to,string key,bool signed=false)
        {if(from.TryGetProperty(key,out var value)&&value.ValueKind==JsonValueKind.Number&&value.TryGetDouble(out var number)&&double.IsFinite(number)&&number<1e15&&(signed?number>=int.MinValue:number>=0))to[key]=number;}
        static void Flag(JsonElement from,Dictionary<string,object?> to,string key)
        {if(from.TryGetProperty(key,out var value)&&value.ValueKind is JsonValueKind.True or JsonValueKind.False)to[key]=value.GetBoolean();}
        static void Choice(JsonElement from,Dictionary<string,object?> to,string key,params string[] allowed)
        {if(from.TryGetProperty(key,out var value)&&value.ValueKind==JsonValueKind.String)to[key]=allowed.Contains(value.GetString())?value.GetString():"unknown";}
        Time(source,safe,"timestamp");
        if(name=="startup-timings.json")
        {
            Choice(source,safe,"phase","runtime","webview","service","dashboard");Choice(source,safe,"status","starting","ready","failed","cancelled");Number(source,safe,"elapsedMs");
            if(source.TryGetProperty("stages",out var stages)&&stages.ValueKind==JsonValueKind.Object){var values=new Dictionary<string,object?>();foreach(var key in new[]{"runtimeReadyMs","browserReadyMs","serviceReadyMs","dashboardReadyMs"})Number(stages,values,key);safe["stages"]=values;}
        }
        else if(name=="startup-service-timings.json")
        {
            Choice(source,safe,"stage",Stages);
            if(source.TryGetProperty("milestones",out var milestones)&&milestones.ValueKind==JsonValueKind.Object){var values=new Dictionary<string,object?>();foreach(var key in Stages)Number(milestones,values,key);safe["milestones"]=values;}
            if(source.TryGetProperty("scan",out var scan)&&scan.ValueKind==JsonValueKind.Object){var values=new Dictionary<string,object?>();Choice(scan,values,"stage","scan-files","scan-index","scan-watch");foreach(var key in new[]{"filesObserved","filesCompleted","bytesRead","assetsProcessed"})Number(scan,values,key);safe["scan"]=values;}
        }
        else if(name=="scan-status.json")
        {
            Choice(source,safe,"status","stopped","discovering","scanning","reconciling","watching","running","error");Flag(source,safe,"installationFound");
            foreach(var key in new[]{"scanRootCount","automaticRootCount","extraRootCount"})Number(source,safe,key);
            if(source.TryGetProperty("lastScan",out var last)&&last.ValueKind==JsonValueKind.Object){var values=new Dictionary<string,object?>();foreach(var key in new[]{"filesObserved","resourcesAccepted","resourcesIgnored","assetsCreated","assetsUpdated","assetsDeleted","errorCount"})Number(last,values,key);safe["lastScan"]=values;}
        }
        else if(name=="metadata-status.json")
        {
            if(!source.TryGetProperty("schemaVersion",out var schema)||schema.ValueKind!=JsonValueKind.Number||
                !schema.TryGetInt32(out var version)||version!=1)throw new InvalidDataException();
            safe["schemaVersion"]=1;
            Time(source,safe,"generatedAt");Flag(source,safe,"resolverEnabled");
            static void Counter(JsonElement obj,Dictionary<string,object?> output,string key)
            {
                if(obj.TryGetProperty(key,out var value)&&value.ValueKind==JsonValueKind.Number&&
                    value.TryGetInt32(out var count)&&count>=0)output[key]=count;
            }
            foreach(var key in new[]{"ordinaryPhotos","withNativeToken","withCompleteEnvelope","resolved","failed","pending","withOutfit","withCamera","motionPhotos"})
                Counter(source,safe,key);
            if(source.TryGetProperty("failureCategories",out var categories)&&categories.ValueKind==JsonValueKind.Object)
            {
                var counts=new Dictionary<string,object?>();
                foreach(var key in new[]{"rateLimited","attemptLimit","databasePaused","accessOrConfiguration","http","networkOrTimeout","sourceRejected","incompleteEnvelope","invalidResponse","other"})
                    Counter(categories,counts,key);
                safe["failureCategories"]=counts;
            }
        }
        else if(name=="game-discovery.log")
        {
            Choice(source,safe,"source","cached","manual","environment","registry","shortcut","drive","bounded","running-process","not-found","none");
            foreach(var key in new[]{"found","windowsProbeFailed","searchLimited"})Flag(source,safe,key);
            foreach(var key in new[]{"checkedDirectories","registryHints","shortcutHints","driveRoots","elapsedMs"})Number(source,safe,key);
        }
        else
        {
            Choice(source,safe,"phase",["runtime","webview","service","dashboard","configuration","database-and-tls","scanner-and-lan","desktop-control"]);
            Choice(source,safe,"code",Codes);Number(source,safe,"exitCode",true);Number(source,safe,"appBuild");
            if(source.TryGetProperty("database",out var database)&&database.ValueKind==JsonValueKind.Object)
            {
                var values=new Dictionary<string,object?>();
                Choice(database,values,"category","sql","busy","locked","memory","read-only","io","corrupt","full","cannot-open","schema","too-big","constraint","type-mismatch","not-database","unknown");
                Choice(database,values,"constraint","resource-path-unique","resource-id-unique","asset-id-unique","foreign-key","check","not-null","unknown");
                foreach(var key in new[]{"resultCode","extendedCode"})
                    if(database.TryGetProperty(key,out var value)&&value.ValueKind==JsonValueKind.Number&&value.TryGetInt32(out var number)&&number>0&&number<=(key=="resultCode"?255:65535))values[key]=number;
                safe["database"]=values;
            }
            if(source.TryGetProperty("index",out var index)&&index.ValueKind==JsonValueKind.Object)
            {
                var values=new Dictionary<string,object?>();Choice(index,values,"operation","build-snapshots","write-asset","mark-missing");
                Number(index,values,"processedAssets");Number(index,values,"observedResources");safe["index"]=values;
            }
            Choice(source,safe,"exceptionKind","access-denied","path-too-long","file-not-found","directory-not-found","invalid-data","invalid-json","io","win32","security","not-supported","argument","cancelled","unknown");
            if(source.TryGetProperty("nativeErrorCode",out var nativeError)&&nativeError.ValueKind==JsonValueKind.Number&&nativeError.TryGetInt32(out var nativeCode))safe["nativeErrorCode"]=nativeCode;
            foreach(var key in new[]{"hresultHex","exitCodeHex"})
                if(source.TryGetProperty(key,out var value)&&value.ValueKind==JsonValueKind.String&&System.Text.RegularExpressions.Regex.IsMatch(value.GetString()??"",@"\A0x[0-9A-Fa-f]{8}\z"))safe[key]=value.GetString();
            Choice(source,safe,"runtimeStep",Enum.GetNames<PayloadPreparationStep>());
            if(source.TryGetProperty("appVersion",out var version)&&version.ValueKind==JsonValueKind.String&&IsAppVersion(version.GetString()))safe["appVersion"]=version.GetString();
        }
        return JsonSerializer.SerializeToUtf8Bytes(safe,new JsonSerializerOptions{WriteIndented=true});
    }

    private static (byte[]? Bytes,string Status) ReadLog(string logDirectory,string name)
    {
        var path=Path.Combine(logDirectory,name);
        try
        {
            RejectLinks(path);
            if(!File.Exists(path))return (null,"missing");
            using var input=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);
            if(input.Length>MaxLogBytes)return (null,"too-large");
            using var buffer=new MemoryStream();
            var chunk=new byte[4096];
            for(int count;(count=input.Read(chunk))>0;)
            {
                if(buffer.Length+count>MaxLogBytes)return (null,"unavailable");
                buffer.Write(chunk,0,count);
            }
            return (SanitizeLog(name,buffer.ToArray()),"included");
        }
        catch(JsonException){return (null,"invalid-json");}
        catch(Exception error) when(error is IOException or InvalidDataException or UnauthorizedAccessException or System.Security.SecurityException)
        {return (null,"unavailable");}
    }

    public static SupportDiagnosticReport SupportReport(string logDirectory,string version,long build,bool serviceStopped)
    {
        var counts=new Dictionary<string,int>();
        void Add(string code,int count)=>counts[code]=Math.Min(9999,counts.GetValueOrDefault(code)+count);
        foreach(var name in new[]{"startup-error.log","startup-diagnostics.log","scan-status.json"})
        {
            var (bytes,_)=ReadLog(logDirectory,name);
            if(bytes is null)continue;
            using var parsed=JsonDocument.Parse(bytes);
            var log=parsed.RootElement;
            if(log.TryGetProperty("code",out var value)&&value.GetString() is { } code&&Codes.Contains(code))Add(code,1);
            if(log.TryGetProperty("lastScan",out var scan)&&scan.TryGetProperty("errorCount",out var errors)
                &&errors.TryGetDouble(out var count)&&count>=1)Add("SCAN_ERROR",(int)Math.Min(9999,count));
        }
        if(serviceStopped&&!counts.ContainsKey("SERVICE_EXIT"))Add("SERVICE_EXIT",1);
        return new SupportDiagnosticReport(1,"windows",version,build,Environment.OSVersion.Version.Build,
            counts.OrderBy(entry=>entry.Key,StringComparer.Ordinal).Select(entry=>new SupportError(entry.Key,entry.Value)).ToArray());
    }

    public static async Task ExportAsync(string destination,string logDirectory,int desktopPort,DiagnosticContext context,IConnectionDiagnosticCollector collector,CancellationToken cancellationToken=default)
    {
        if(desktopPort is <1 or >65535)throw new ArgumentOutOfRangeException(nameof(desktopPort));
        destination=Path.GetFullPath(destination);RejectLinks(destination);
        var temporary=destination+"."+Guid.NewGuid().ToString("N")+".tmp";
        DiagnosticCollection collected;
        try{collected=await collector.CollectAsync(desktopPort,cancellationToken);}
        catch(System.ComponentModel.Win32Exception error){collected=new("unavailable",NativeErrorCode:error.NativeErrorCode);}
        catch(Exception error) when(error is IOException or InvalidDataException or UnauthorizedAccessException or System.Security.SecurityException){collected=new("unavailable");}
        cancellationToken.ThrowIfCancellationRequested();
        var statuses=new Dictionary<string,string>();
        try
        {
            await using(var output=new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using(var zip=new ZipArchive(output,ZipArchiveMode.Create,true,Encoding.UTF8))
            {
                void Add(string name,byte[] bytes){using var entry=zip.CreateEntry(name,CompressionLevel.Optimal).Open();entry.Write(bytes);}
                void Text(string name,string value)=>Add(name,Encoding.UTF8.GetBytes(value));
                var report=ConnectionReportSanitizer.Filter(collected.Status=="ok"?collected.Report:null);
                if(report.Text is not null)Text("ConnectionReport.txt",report.Text);
                statuses["connectionCheck"]=collected.Status is "timeout" or "failed"?collected.Status:report.Status;
                var safeVersion=IsAppVersion(context.Version)?context.Version:"unknown";
                foreach(var name in Logs)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    var (bytes,status)=ReadLog(logDirectory,name);
                    if(bytes is not null)Add("logs/"+name,bytes);
                    statuses[name]=status;
                }
                Add("DiagnosticSummary.json",JsonSerializer.SerializeToUtf8Bytes(new{schema=1,serviceProcessRunning=context.ServiceProcessRunning,exportedAt=DateTimeOffset.UtcNow,appVersion=safeVersion,appBuild=context.Build,windows=Environment.OSVersion.Version.ToString(),architecture=System.Runtime.InteropServices.RuntimeInformation.OSArchitecture.ToString(),desktopControlPort=desktopPort,collectorExitCode=collected.ExitCode,collectorNativeErrorCode=collected.NativeErrorCode,lastRepairCode=context.LastRepairCode,lastRepairOperation=context.LastRepairOperation is "repair" or "restore"?context.LastRepairOperation:null,lastRepairState=context.LastRepairState is "running" or "completed" or "cancelled" or "launch-failed"?context.LastRepairState:null,files=statuses},new JsonSerializerOptions{WriteIndented=true}));
                Text("反馈说明.txt","本包仅保存在本机。分享前请自行检查，反馈时说明手机端错误码和连接方式即可。请勿附上连接码、IP 或未遮挡的截图。\n包含连接状态、端口、规则计数、版本及启动、扫描、参数解析汇总。未收录照片、配对凭证、设备名称、原始参数或个人路径。\nC02 表示微信未连上电脑。请核对微信本地网络权限、同一局域网和连接码状态。电脑本机测试不代表手机能访问，端口计数也不能证明会话已建立。\nDiagnosticSummary.json 记录缺失项。partial 表示仅保留部分可识别字段。日志可能来自不同时间，旧错误不一定发生在本次启动。\n");
            }
            cancellationToken.ThrowIfCancellationRequested();RejectLinks(destination);File.Move(temporary,destination,true);
        }
        finally{if(File.Exists(temporary))File.Delete(temporary);}
    }
}
