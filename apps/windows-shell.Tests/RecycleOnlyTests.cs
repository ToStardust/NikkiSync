using System.IO;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using NikkiSync.WindowsShell.Services;
using Xunit;

public class RecycleOnlyTests
{
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool CreateHardLink(string newName,string existingName,IntPtr securityAttributes);

    [Fact]public void ExtraLinkAfterLeaseInvalidatesTheFinalPreflight()
    {
        string dir=Path.Combine(Path.GetTempPath(),"momo-links-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(dir);
        try
        {
            string path=Path.Combine(dir,"photo.jpeg");
            File.WriteAllText(path,"original");
            var hash=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
            using var lease=RecycleOnly.OpenVerified(path,hash,8);
            Assert.NotNull(lease);Assert.True(lease.IsCurrent());
            Assert.True(CreateHardLink(Path.Combine(dir,"extra.jpeg"),path,IntPtr.Zero));
            Assert.False(lease.IsCurrent());Assert.Equal("original",File.ReadAllText(path));
        }
        finally{Directory.Delete(dir,true);}
    }
    [Fact]public void EnumerateHardLinksAndGuardEachSelectedPath()
    {
        string dir=Path.Combine(Path.GetTempPath(),"momo-hardlinks-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(dir);
        try
        {
            string source=Path.Combine(dir,"photo.jpeg"),alias=Path.Combine(dir,"alias.jpeg"),other=Path.Combine(dir,"other.jpeg");
            File.WriteAllText(source,"original");File.WriteAllText(other,"unrelated");
            Assert.True(CreateHardLink(alias,source,IntPtr.Zero));
            string hash=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(source))).ToLowerInvariant();
            var links=RecycleOnly.FindHardLinks(source);
            Assert.Equal(new[]{alias,source}.OrderBy(x=>x,StringComparer.OrdinalIgnoreCase),links.OrderBy(x=>x,StringComparer.OrdinalIgnoreCase));
            using var lease=RecycleOnly.OpenVerified(source,hash,8);
            Assert.NotNull(lease);Assert.True(lease.IsCurrent());
            File.Move(source,source+".moved");File.WriteAllText(source,"different");
            Assert.False(lease.IsCurrent());Assert.Equal("original",File.ReadAllText(alias));
        }
        finally{Directory.Delete(dir,true);}
    }
    [Fact]public void PermanentDeleteOrChangedFileIsVetoedBeforeOperation()
    {
        var safe=new RecycleOnly.RecycleSink(()=>true);
        Assert.True(safe.PreDeleteItem(0,null!)<0);
        Assert.Equal(0,safe.PreDeleteItem(0x80,null!));
        Assert.True(new RecycleOnly.RecycleSink(()=>false).PreDeleteItem(0x80,null!)<0);
        Assert.True(new RecycleOnly.RecycleSink(()=>throw new IOException()).PreDeleteItem(0x80,null!)<0);
        safe.PostDeleteItem(0x80,null!,0,null);Assert.False(safe.Recycled);
    }
    [Fact]public void FingerprintGuardsPreserveReplacementAndRejectNonMedia()
    {
        string dir=Path.Combine(Path.GetTempPath(),"momo-recycle-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(dir);
        try{string file=Path.Combine(dir,"sample.jpeg");File.WriteAllText(file,"original");string hash=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file))).ToLowerInvariant();
            Assert.True(RecycleOnly.Validate(file,hash,8));File.WriteAllText(file,"replaced");Assert.False(RecycleOnly.Validate(file,hash,8));Assert.NotEqual(0,RecycleOnly.Run(file,hash,"8"));Assert.Equal("replaced",File.ReadAllText(file));
            Assert.False(RecycleOnly.Validate("relative.jpeg",hash,8));Assert.False(RecycleOnly.Validate(Path.Combine(dir,"settings.json"),hash,8));
        }finally{Directory.Delete(dir,true);}
    }
    [Fact]public async Task StopDoesNotDisableAnExistingSystemHotspot()
    {
        var hotspot=new TemporaryHotspot();Assert.False(hotspot.StartedHere);
        var result=await hotspot.ChangeAsync(true);Assert.Contains("已有系统热点保持不变",result.Message);
    }
}
