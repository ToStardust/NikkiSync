using System.Text.RegularExpressions;

namespace NikkiSync.WindowsShell.Services;

/// <summary>Accept complete, bounded diagnostic fields. Never forward a collector's free text.</summary>
internal static class ConnectionReportSanitizer
{
    private const string Header = "MomoCamera connection diagnostic report v";
    private const string Profile = "(?:Public|Private|Domain|NotConnected|Unknown)";
    private const string Count = "[0-9]{1,6}";
    private const string Scope = "(?:Any|LocalSubnet|Restricted|Unknown)";
    private static readonly HashSet<string> Reasons = ["ProtocolNotTcp","RestrictedLocalAddresses","RestrictedRemoteAddresses",
        "RestrictedRemotePorts","RestrictedInterfaces","BoundService","GroupedRule","SecurityRestriction",
        "EdgeTraversal","AmbiguousRuleIdentity","UnreadableRepairFields"];
    private static readonly Regex Repair = new(@"\ARepair check: protocol=(?:TCP|Any|Other|Unknown); grouping=(?:None|Present|Unknown); eligibility=(?:Candidate|Skipped); reasons=\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static bool KnownRepair(string field)
    {
        const string suffix="; reasons=";
        var index=field.IndexOf(suffix,StringComparison.Ordinal);
        if(index<0)return false;
        var end=index+suffix.Length;
        return Repair.IsMatch(field[..end])&&(end==field.Length||field[end..].Split(',').All(Reasons.Contains));
    }
    private static readonly string[] Fields =
    [
        @"Time: [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} [-+][0-9]{2}:[0-9]{2}",
        @"OS version: [0-9]{1,6}(?:\.[0-9]{1,6}){2}",
        @"Running assistant versions: [0-9]{1,4}(?:\.[0-9]{1,4}){2}(?:, [0-9]{1,4}(?:\.[0-9]{1,4}){2}){0,7}",
        @"Desktop status: (?:ready|unavailable \(open the desktop assistant first\))",
        @"(?:App port|Mini Program port|Shared App listener|Candidate listener): TCP [0-9]{1,5}",
        @"Mini Program session: (?:idle|starting|waiting|connected|disconnected|closed|expired|error)",
        @"LAN address: unavailable",
        @"Current address in Mini Program QR: (?:yes|no)",
        "Mini Program connections routed since the last QR: "+Count,
        @"Adapter #[0-9]{1,2}: (?:Wi-Fi|Ethernet|virtual/tunnel-like|other), (?:Up|Down|NotConnected)",
        "Windows network profile: "+Profile,
        "Advertised address on adapter: (?:yes|no)",
        "Sync TCP listener count: (?:"+Count+"|unknown)",
        "Local TCP checks: OK="+Count+", failed="+Count,
        @"Windows firewall: unavailable \(not evidence that the firewall is disabled\)",
        @"Windows firewall active profiles \(read-only\):",
        @"TCP listener executable: (?:identified locally; path omitted|unavailable)",
        @"Local rule modification policy: (?:OK|GroupPolicyOverride|InboundBlocked|Unknown)",
        Profile+@": enabled=(?:yes|no); block-all=(?:yes|no); default-inbound=(?:Block|Allow|Unknown)",
        "Related enabled inbound TCP rules: application allow="+Count+"; block="+Count+"; port-specific allow="+Count+"; block="+Count+"; other backend paths allow="+Count,
        @"Current application rule #[0-9]{1,2}: action=(?:Allow|Block|Unknown); remote-scope="+Scope+"; local-scope="+Scope+
            @"; interface-scope=(?:All|Restricted|Unknown); service=(?:Any|Bound|Unknown); remote-port-scope="+Scope,
        @"Related rules: unavailable",
        Profile+@": related rules unavailable",
        Profile+@": enabled=(?:True|False); block-all=(?:True|False); default-inbound=(?:Block|Allow|Unknown); app allow="+Count+
            "; app block="+Count+"; port allow="+Count+"; port block="+Count,
        @"Firewall or listener program unavailable\.",
        @"Backend could not be identified\. Open the PC assistant and keep the Mini Program connection QR visible, then run this check\.",
        @"No separate LAN listener found\. When troubleshooting the Mini Program, keep its PC connection QR open while collecting\."
    ];
    // Anchored patterns over bounded lines. Some of the real firewall fields exceed the
    // non-backtracking engine's state budget during construction on .NET 8.
    private static readonly Regex[] Allowed = Fields.Select(field => new Regex(@"\A"+field+@"\z",
        RegexOptions.CultureInvariant,TimeSpan.FromMilliseconds(100))).ToArray();

    public static (string? Text,string Status) Filter(string? input)
    {
        if (input is not { Length: > 0 and <= 131072 }) return (null,"unavailable");
        var lines=input.Replace("\r\n","\n").Split('\n');
        if (lines[0]!=Header+"5" && lines[0]!=Header+"6") return (null,"unavailable");
        bool partial=lines[0]!=Header+"6";
        var result=new List<string> { Header+"6" };
        foreach (var raw in lines.Skip(1))
        {
            if (raw.Length>512) { partial=true;continue; }
            var field=raw.TrimStart(' ');
            if (field.Length==0) continue;
            bool recognized;
            try { recognized=Allowed.Any(pattern=>pattern.IsMatch(field)) || KnownRepair(field); }
            catch(RegexMatchTimeoutException) { partial=true;continue; }
            if (recognized) result.Add(field);
            else if (Regex.IsMatch(field,@"\ASync TCP listeners: 0\.0\.0\.0:[0-9]{1,5}\z"))
                result.Add("Sync TCP listener count: 1");
            else if (field.Contains(':') && !field.StartsWith("Computer IPv4 adapters ",StringComparison.Ordinal)
                && !field.StartsWith("WeChat Mini Program TCP check ",StringComparison.Ordinal)
                && !field.StartsWith("Rule counts are clues,",StringComparison.Ordinal)) partial=true;
        }
        if (result.Count==1) return (null,"unavailable");
        result.Add("Local checks and route counts do not prove phone access or a verified session.");
        return (string.Join(Environment.NewLine,result),partial?"partial":"included");
    }
}
