using NikkiSync.WindowsShell.Services;
using System.IO;
using System.Runtime.InteropServices;

namespace NikkiSync.WindowsShell.Tests;

public class NetworkConflictRepairTests
{
    private static readonly NetworkAuthorizationPlan Plan=NetworkAuthorizationPlan.Create(@"C:\momo\runtime\NikkiSync-PC-service.exe",28080);
    private static ConflictRule Block(string name="block",int profiles=4)=>new(name,Plan.Program,6,"*","*","*","*","All",false,"",1,0,profiles,true,"","",false);
    private sealed class Rules(params ConflictRule[] initial):IConflictRules
    {
        public List<ConflictRule> Values=initial.ToList();public int Writes;public int? FailAt;
        public IReadOnlyList<ConflictRule> Read()=>Values.ToArray();
        public void Change(ConflictRule expected,bool enabled,int profiles){if(++Writes==FailAt)throw new IOException();var index=Values.FindIndex(rule=>rule==expected);if(index<0)throw new IOException();Values[index]=expected with{Enabled=enabled,Profiles=profiles};}
    }
    private sealed class Journal:IConflictJournal
    {
        public List<ConflictChange> Value=[];public bool FailSave;
        public IReadOnlyList<ConflictChange> Load()=>Value.ToArray();
        public void Save(IReadOnlyList<ConflictChange> value){if(FailSave)throw new IOException();Value=value.ToList();}
    }
    [Fact] public void OnlyThisBackendTcpPortAndSelectedProfileAreRepairedAndRestored()
    {
        var target=Block(profiles:7);
        var untouched=new[]{Block("other") with{Program=@"C:\other\NikkiSync-PC-service.exe"},Block("udp") with{Protocol=17},Block("other-port") with{LocalPorts="443"},Block("private",2),Block("out") with{Direction=2},Block("off") with{Enabled=false},Block("allow") with{Action=1},Block("domain",1)};
        var rules=new Rules([target,..untouched]);var journal=new Journal();
        Assert.Equal(1,NetworkConflictRepair.Repair(rules,journal,Plan,4));
        Assert.Equal(target with{Profiles=3},rules.Values[0]);Assert.Equal(untouched,rules.Values.Skip(1));
        Assert.Single(journal.Value);Assert.Equal(0,NetworkConflictRepair.Repair(rules,journal,Plan,4));
        Assert.Equal(1,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.Equal(target,rules.Values[0]);Assert.Empty(journal.Value);
    }
    [Fact] public void ALastProfileIsDisabledNotDeletedAndTheOriginalRuleReturns()
    {
        var original=Block();var rules=new Rules(original);var journal=new Journal();
        Assert.Equal(1,NetworkConflictRepair.Repair(rules,journal,Plan,4));Assert.Equal(original with{Enabled=false},rules.Values.Single());
        Assert.Equal(1,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.Equal(original,rules.Values.Single());
    }

    [Fact]
    public void CombinedRepairKeepsLegacyUndoAndSkipsMiniBlocksThatAlsoCoverOtherPorts()
    {
        var app = Block("app") with { LocalPorts = "28080" };
        var mini = Block("mini") with { LocalPorts = "28081" };
        var shared = Block("shared", 7);
        var broadMini = Block("broad") with { LocalPorts = "28081,443" };
        var unrelated = Block("other service") with { Program = @"C:\other\service.exe", LocalPorts = "28081" };
        var original = new[] { app, mini, shared, broadMini, unrelated };
        var rules = new Rules(original);
        var journal = new Journal();

        Assert.Equal(new ConflictSummary(4, 3), NetworkConflictRepair.Inspect(rules.Read(), Plan, 4, true));
        Assert.Equal(2, NetworkConflictRepair.Repair(rules, journal, Plan, 4)); // Existing App-only journal.
        Assert.Equal(1, NetworkConflictRepair.Repair(rules, journal, Plan, 4, true));
        Assert.Equal(3, journal.Value.Count);
        Assert.Equal(new ConflictSummary(1, 0), NetworkConflictRepair.Inspect(rules.Read(), Plan, 4, true));
        Assert.Equal(broadMini, rules.Values[3]);
        Assert.Equal(unrelated, rules.Values[4]);
        Assert.Equal(0, NetworkConflictRepair.Repair(rules, journal, Plan, 4, true));
        Assert.Equal(3, NetworkConflictRepair.Restore(rules, journal, Plan, true));
        Assert.Equal(original, rules.Values);
        Assert.Empty(journal.Value);
    }

    [Fact]
    public void CombinedRepairRollsBackBothTargetsWhenTheSecondWriteFails()
    {
        var app = Block("app") with { LocalPorts = "28080" };
        var mini = Block("mini") with { LocalPorts = "28081" };
        var rules = new Rules(app, mini) { FailAt = 2 };
        var journal = new Journal();

        Assert.Throws<IOException>(() => NetworkConflictRepair.Repair(rules, journal, Plan, 4, true));
        Assert.Equal(new[] { app, mini }, rules.Values);
        Assert.Empty(journal.Value);
    }
    [Fact] public void WindowsAllProfilesSentinelPreservesDomainAndCanBeRestoredExactly()
    {
        var original=Block(profiles:int.MaxValue);var rules=new Rules(original);var journal=new Journal();
        Assert.Equal(1,NetworkConflictRepair.Repair(rules,journal,Plan,4));
        Assert.Equal(original with{Profiles=3},rules.Values.Single());
        Assert.Equal(1,NetworkConflictRepair.Repair(rules,journal,Plan,2));
        Assert.Equal(original with{Profiles=1},rules.Values.Single());
        Assert.Equal(1,NetworkConflictRepair.Restore(rules,journal,Plan));
        Assert.Equal(original,rules.Values.Single());Assert.Empty(journal.Value);
    }
    [Fact] public void RestrictedAndAmbiguousRulesAreReportedButNotChanged()
    {
        var restricted=new[]{Block("range") with{RemoteAddresses="10.0.0.0/8"},Block("service") with{Service="ManagedService"},Block("interfaces") with{RestrictedInterfaces=true},Block("any-protocol") with{Protocol=256},Block("group") with{Grouping="Organization policy"},Block("unknown-ports") with{LocalPorts="RPC"},Block("same"),Block("same")};
        var rules=new Rules(restricted);var summary=NetworkConflictRepair.Inspect(rules.Read(),Plan,4);
        Assert.Equal(7,summary.Conflicts);Assert.Equal(0,summary.Repairable);
        Assert.Equal(0,NetworkConflictRepair.Repair(rules,new Journal(),Plan,4));Assert.Equal(0,rules.Writes);
    }
    [Fact] public void BackupMustPersistBeforeAnyRuleChanges()
    {
        var rules=new Rules(Block());Assert.Throws<IOException>(()=>NetworkConflictRepair.Repair(rules,new Journal{FailSave=true},Plan,4));Assert.Equal(0,rules.Writes);
    }
    [Fact] public void SameFriendlyNameTcpUdpAndOtherProgramDoNotMakeTheTargetAmbiguous()
    {
        var tcp=Block("shared",7);var udp=tcp with{Protocol=17};var other=tcp with{Program=@"C:\other\tool.exe"};
        var rules=new Rules(tcp,udp,other);var journal=new Journal();
        Assert.Equal(1,NetworkConflictRepair.Inspect(rules.Read(),Plan,4).Repairable);
        Assert.Equal(1,NetworkConflictRepair.Repair(rules,journal,Plan,4));
        Assert.Equal(tcp with{Profiles=3},rules.Values[0]);Assert.Equal(udp,rules.Values[1]);Assert.Equal(other,rules.Values[2]);
        Assert.Equal(1,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.Equal(new[]{tcp,udp,other},rules.Values);Assert.Empty(journal.Value);
    }
    [Fact] public void SameFriendlyNameDistinctTcpScopesHaveIndependentBackupsAndUndo()
    {
        var wildcard=Block("shared",6);var port=wildcard with{LocalPorts="28080"};var otherPort=wildcard with{LocalPorts="443"};
        var rules=new Rules(wildcard,port,otherPort);var journal=new Journal();
        Assert.Equal(2,NetworkConflictRepair.Repair(rules,journal,Plan,4));Assert.Equal(2,journal.Value.Count);
        Assert.Equal(otherPort,rules.Values[2]);
        Assert.Equal(2,NetworkConflictRepair.Repair(rules,journal,Plan,2));Assert.Equal(2,journal.Value.Count);
        Assert.Equal(2,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.Equal(new[]{wildcard,port,otherPort},rules.Values);
    }
    [Fact] public void SameIdentityWithDifferentProfilesOrEnabledStateStillCannotBeSelectedSafely()
    {
        var target=Block("shared",4);
        foreach(var ambiguous in new[]{target,target with{Profiles=2},target with{Enabled=false}})
        {
            var rules=new Rules(target,ambiguous);var journal=new Journal();
            Assert.Equal(0,NetworkConflictRepair.Inspect(rules.Read(),Plan,4).Repairable);
            Assert.Equal(0,NetworkConflictRepair.Repair(rules,journal,Plan,4));Assert.Equal(0,rules.Writes);Assert.Empty(journal.Value);
        }
    }
    [Fact] public void SameFriendlyNameRepairFailureRollsBackEachExactRule()
    {
        var first=Block("shared",7);var second=first with{LocalPorts="28080"};var udp=first with{Protocol=17};
        var rules=new Rules(first,second,udp){FailAt=2};var journal=new Journal();
        Assert.Throws<IOException>(()=>NetworkConflictRepair.Repair(rules,journal,Plan,4));
        Assert.Equal(new[]{first,second,udp},rules.Values);Assert.Empty(journal.Value);
    }
    [Fact] public void APartialFailureRollsBackChangesAndDoesNotTouchOthers()
    {
        var first=Block("first");var second=Block("second");var rules=new Rules(first,second){FailAt=2};var journal=new Journal();
        Assert.Throws<IOException>(()=>NetworkConflictRepair.Repair(rules,journal,Plan,4));Assert.Equal(new[]{first,second},rules.Values);Assert.Empty(journal.Value);
    }
    [Fact] public void RestoreNeverOverwritesAnAdministratorsLaterEditOrAnotherProgram()
    {
        var original=Block();var rules=new Rules(original);var journal=new Journal();NetworkConflictRepair.Repair(rules,journal,Plan,4);
        rules.Values[0]=rules.Values[0] with{RemoteAddresses="10.0.0.0/8"};Assert.Equal(0,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.False(rules.Values[0].Enabled);Assert.Single(journal.Value);
        rules.Values[0]=original with{Enabled=false,Program=@"C:\other\other.exe"};Assert.Equal(0,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.Single(journal.Value);
    }
    [Theory] [InlineData(0)] [InlineData(1)] [InlineData(3)] [InlineData(7)]
    public void UnknownOrDomainNetworkIsNeverModified(int profiles)=>Assert.Throws<InvalidDataException>(()=>NetworkConflictRepair.Repair(new Rules(Block()),new Journal(),Plan,profiles));
    [Theory] [InlineData("28000-28100",true)] [InlineData("443,28080",true)] [InlineData("443",false)] [InlineData("RPC",false)]
    public void PortMatchingIsExplicit(string ports,bool expected)=>Assert.Equal(expected,NetworkConflictRepair.MatchesPort(ports,28080));
    [Fact] public void RepairsOnTwoNetworksKeepOneOriginalBackup()
    {
        var original=Block(profiles:6);var rules=new Rules(original);var journal=new Journal();
        NetworkConflictRepair.Repair(rules,journal,Plan,4);NetworkConflictRepair.Repair(rules,journal,Plan,2);
        Assert.Single(journal.Value);Assert.False(rules.Values.Single().Enabled);
        Assert.Equal(1,NetworkConflictRepair.Restore(rules,journal,Plan));Assert.Equal(original,rules.Values.Single());
    }
    [Fact] public void ActualWindowsProfileLookupIsBoundToALocalAddress()
    {
        Assert.Equal(0,WindowsNetworkConflict.ProfileForHost("203.0.113.77"));Assert.Equal(0,WindowsNetworkConflict.ProfileForHost("127.0.0.1"));
        foreach(var nic in System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces().Where(n=>n.OperationalStatus==System.Net.NetworkInformation.OperationalStatus.Up))
            foreach(var ip in nic.GetIPProperties().UnicastAddresses.Where(ip=>ip.Address.AddressFamily==System.Net.Sockets.AddressFamily.InterNetwork))
                Assert.Contains(WindowsNetworkConflict.ProfileForHost(ip.Address.ToString()),new[]{0,1,2,4});
        if(Environment.GetEnvironmentVariable("MOMO_NETWORK_PROFILE_HOST") is {Length:>0} host)
        {
            var expected=int.Parse(Environment.GetEnvironmentVariable("MOMO_NETWORK_PROFILE_FLAG")!);
            Assert.Equal(expected,WindowsNetworkConflict.ProfileForHost(host));
            var inspected=WindowsNetworkConflict.Inspect(Plan,host);Assert.Equal(expected,inspected.Profile);
        }
    }
    [Theory]
    [InlineData(new int[] { 0 }, 4)]
    [InlineData(new int[] { 1, 1 }, 2)]
    [InlineData(new int[] { 2 }, 1)]
    [InlineData(new int[] { 0, 2 }, 0)]
    [InlineData(new int[] { 0, 1 }, 0)]
    [InlineData(new int[] { }, 0)]
    [InlineData(new int[] { 0, 99 }, 0)]
    [InlineData(new int[] { -1 }, 0)]
    public void OnlyUnambiguousPublicAndPrivateNlmCategoriesCanBeRepaired(int[] categories, int expected)
    {
        var adapter = Guid.NewGuid();
        Guid? queried = null;
        var profile = WindowsNetworkConflict.ProfileForAdapters([adapter.ToString("B")], id =>
        {
            queried = id;
            return categories;
        });
        Assert.Equal(adapter, queried);
        Assert.Equal(expected, profile);
        if (profile is 2 or 4) return;
        var rules = new Rules(Block());
        Assert.Throws<InvalidDataException>(() => NetworkConflictRepair.Repair(rules, new Journal(), Plan, profile));
        Assert.Equal(0, rules.Writes);
    }
    [Fact] public void MissingInvalidOrMultipleAddressOwnersNeverQueryAnUnrelatedNetwork()
    {
        var calls = 0;
        foreach (var owners in new string[][] { [], ["invalid"], [Guid.NewGuid().ToString(), Guid.NewGuid().ToString()] })
            Assert.Equal(0, WindowsNetworkConflict.ProfileForAdapters(owners, _ => { calls++; return [0]; }));
        Assert.Equal(0, calls);
        Assert.Equal(0, WindowsNetworkConflict.ProfileForAdapters([Guid.NewGuid().ToString()], _ => throw new COMException()));
    }
    [Fact] public void ActualWindowsLookupMatchesSelectedInterfaceWhenRequested()
    {
        if(Environment.GetEnvironmentVariable("MOMO_NETWORK_PROFILE_INDEX") is not {Length:>0} index)return;
        var expected = int.Parse(Environment.GetEnvironmentVariable("MOMO_NETWORK_PROFILE_EXPECTED")!);
        var nic = System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces()
            .Single(n => n.Supports(System.Net.NetworkInformation.NetworkInterfaceComponent.IPv4)
                && n.GetIPProperties().GetIPv4Properties().Index == int.Parse(index));
        var ips = nic.GetIPProperties().UnicastAddresses.Select(ip => ip.Address)
            .Where(ip => ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork && !System.Net.IPAddress.IsLoopback(ip)).ToArray();
        Assert.NotEmpty(ips);
        Assert.All(ips, ip => Assert.Equal(expected, WindowsNetworkConflict.ProfileForHost(ip.ToString())));
    }
    [Fact] public void OptInRealConflictRuleRoundTripOnlyChangesItsOwnFixtureAndEncryptedJournal()
    {
        if(Environment.GetEnvironmentVariable("MOMO_NETWORK_RULE_WRITE_TEST")!="1")return;
        var plan=NetworkAuthorizationPlan.Create(Path.Combine(Path.GetTempPath(),"MomoConflict-"+Guid.NewGuid().ToString("N"),"NikkiSync-PC-service.exe"),28080);
        var name="MomoConflictFixture-"+Guid.NewGuid().ToString("N");var other=name+"-other";
        var policy=Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2")!)!;
        var journalPath=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"MomoCamera-NetworkRepair-v1",plan.RuleName+".bin");
        Assert.False(File.Exists(journalPath));
        void Add(string id,string program)
        {
            var raw=Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FWRule")!)!;
            try{dynamic rule=raw;rule.Name=id;rule.ApplicationName=program;rule.Direction=1;rule.Action=0;rule.Protocol=6;rule.LocalPorts="*";rule.RemotePorts="*";rule.LocalAddresses="*";rule.RemoteAddresses="*";rule.InterfaceTypes="All";rule.Profiles=7;rule.Enabled=true;rule.EdgeTraversal=false;((dynamic)policy).Rules.Add(rule);}
            finally{Marshal.FinalReleaseComObject(raw);}
        }
        try
        {
            Add(name,plan.Program);Add(other,plan.Program+".other");
            var rules=new WindowsConflictRules(policy);var original=rules.Read().Single(rule=>rule.Name==name);var sentinel=rules.Read().Single(rule=>rule.Name==other);
            Assert.False(original.RestrictedInterfaces);
            var journal=new ProtectedConflictJournal(plan);
            Assert.Equal(1,NetworkConflictRepair.Repair(rules,journal,plan,4));Assert.Equal(original with{Profiles=3},rules.Read().Single(rule=>rule.Name==name));
            Assert.Equal(sentinel,rules.Read().Single(rule=>rule.Name==other));
            Assert.DoesNotContain(plan.Program,System.Text.Encoding.UTF8.GetString(File.ReadAllBytes(journalPath)));
            Assert.Equal(1,NetworkConflictRepair.Restore(rules,journal,plan));Assert.Equal(original,rules.Read().Single(rule=>rule.Name==name));Assert.Empty(journal.Load());
        }
        finally
        {
            ((dynamic)policy).Rules.Remove(name);((dynamic)policy).Rules.Remove(other);Marshal.FinalReleaseComObject(policy);
            if(File.Exists(journalPath))File.Delete(journalPath);
        }
    }
}
