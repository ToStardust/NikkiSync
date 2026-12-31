package app.nikkisync.mobile.storage;

import app.nikkisync.mobile.model.Models.*;
import app.nikkisync.mobile.net.LibraryPager;
import app.nikkisync.mobile.protocol.JsonCodec;
import java.util.*;
import org.json.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

/** Host-only comparison of summary decoding, merge and SQLite commit. Never contacts a device. */
@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
public class IncrementalAlbumAuditTest {
    private static AssetSummary photo(int i,long revision,String time,boolean deleted){
        return new AssetSummary("asset_"+(100000+i),"photo",deleted?"deleted":"ready",time,"100",revision,
            1920,1080,false,true,"thumbnail","preview","3.1","explicit").withSource("X:/fixture/"+i+".jpg","X:/fixture",1048576L);
    }
    private static String page(List<AssetSummary> rows,int revision,String next)throws Exception{
        JSONArray items=new JSONArray();
        for(var row:rows)items.put(FavoritePhotoStore.encode(row));
        return new JSONObject().put("items",items).put("nextCursor",next).put("libraryRevision",revision).toString();
    }
    private static void verify(List<AssetSummary> expected,List<AssetSummary> actual){
        assertEquals(expected.size(),actual.size());
        for(int i=0;i<expected.size();i++){
            var a=expected.get(i);var b=actual.get(i);
            assertEquals(a.assetId(),b.assetId());assertEquals(a.revision(),b.revision());
            assertEquals(a.capturedAt(),b.capturedAt());assertEquals(a.sourcePath(),b.sourcePath());
        }
    }
    @Test public void compareSmallChangeAgainstFullRefresh()throws Exception{
        Assume.assumeTrue("1".equals(System.getenv("NIKKI_ALBUM_AUDIT")));
        for(int size:new int[]{500,20000,50000})exercise(size);
    }
    private void exercise(int size)throws Exception{
        List<AssetSummary> before=new ArrayList<>();
        for(int i=0;i<size;i++)before.add(photo(i,i+1,"2026-10-01T00:00:00Z",false));
        var added=photo(size,size+1,"2026-12-01T00:00:00Z",false);
        var moved=photo(size-1,size+2,"2026-11-01T00:00:00Z",false);
        var deleted=photo(size/2,size+3,before.get(size/2).capturedAt(),true);
        var feed=new Changes(List.of(new Change(size+1,"asset.created",added.assetId(),"2026"),
            new Change(size+2,"asset.updated",moved.assetId(),"2026"),
            new Change(size+3,"asset.deleted",deleted.assetId(),"2026")),size+3,false);
        var expected=new ArrayList<>(before);
        expected.remove(size-1);expected.remove(size/2);expected.add(0,moved);expected.add(0,added);
        var local=new LibraryPager.Snapshot(List.copyOf(before),size);
        String partial=page(List.of(added,moved,deleted),size+3,null);
        List<String> pages=new ArrayList<>();
        for(int i=0;i<size;i+=500)pages.add(page(expected.subList(i,i+500),size+3,i+500==size?null:String.valueOf(i/500+1)));
        // The Android compile bootclasspath excludes the host JDK management API.
        var bean=Class.forName("java.lang.management.ManagementFactory").getMethod("getThreadMXBean").invoke(null);
        var allocated=Class.forName("com.sun.management.ThreadMXBean").getMethod("getThreadAllocatedBytes",long.class);
        var cpuTimeNs=Class.forName("java.lang.management.ThreadMXBean").getMethod("getCurrentThreadCpuTime");
        long thread=Thread.currentThread().getId();
        String scope="delta-audit";
        try(var store=new OrganizerStore(RuntimeEnvironment.getApplication())){
            for(int round=0;round<3;round++)for(int mode=0;mode<2;mode++){
                boolean delta=(round+mode)%2==1;
                store.remember(scope,before,size);
                long alloc=(long)allocated.invoke(bean,thread),cpu=(long)cpuTimeNs.invoke(bean),start=System.nanoTime();
                var result=LibraryPager.read((cursor,n)->{
                    if(delta)throw new AssertionError("unexpected full refresh");
                    return JsonCodec.assetPage(pages.get(cursor==null?0:Integer.parseInt(cursor)));
                },()->true,null,delta?local:null,null,(after,n)->JsonCodec.assetPage(partial),delta?feed:null);
                if(delta)assertTrue(store.applyPatch(scope,result.patch()));
                else store.remember(scope,result.items(),result.baselineRevision());
                long elapsed=System.nanoTime()-start,cpuTime=(long)cpuTimeNs.invoke(bean)-cpu,bytes=(long)allocated.invoke(bean,thread)-alloc;
                System.out.printf(Locale.ROOT,"DELTA size=%d mode=%s ms=%.2f cpuMs=%.2f allocated=%d%n",size,delta?"delta":"full",elapsed/1e6,cpuTime/1e6,bytes);
                verify(expected,result.items());
                assertEquals(size+3,result.baselineRevision());
            }
        }
        try(var reopened=new OrganizerStore(RuntimeEnvironment.getApplication())){
            var saved=reopened.snapshot(scope);assertEquals(size+3,saved.revision());verify(expected,saved.items());
        }
    }
}
