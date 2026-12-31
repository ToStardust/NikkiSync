package app.nikkisync.mobile;

import app.nikkisync.mobile.model.Models.*;
import app.nikkisync.mobile.media.ImageLoader;
import app.nikkisync.mobile.net.LibraryPager;
import app.nikkisync.mobile.storage.*;
import app.nikkisync.mobile.ui.*;
import java.util.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
public class LocalAlbumAuditTest {
    static final PairedServer PC=new PairedServer("local-audit","PC","invalid.local",28080,"cert","","",0);
    static AssetSummary photo(int i,long revision,String time){
        return new AssetSummary("audit_"+(100000+i),"photo",time==null?"deleted":"ready",time,
                "100",revision,1920,1080,false,false,"thumb","preview","3."+(i%5),"explicit");
    }
    @Test public void smallEditAndCacheLookup()throws Exception{
        Assume.assumeTrue("1".equals(System.getenv("NIKKI_ALBUM_AUDIT")));
        for(int size:new int[]{500,20000,50000})compare(size,false);
    }
    @Test public void partialCache()throws Exception{
        Assume.assumeTrue("1".equals(System.getenv("NIKKI_ALBUM_AUDIT")));
        for(int size:new int[]{500,20000,50000})compare(size,true);
    }
    private void compare(int size,boolean partial)throws Exception{
        var context=RuntimeEnvironment.getApplication();
        List<AssetSummary> rows=new ArrayList<>();
        for(int i=0;i<size;i++)rows.add(photo(i,i+1,"2026-01-01"));
        var base=new LibraryPager.Snapshot(List.copyOf(rows),size);
        var add=photo(size,size+1,"2026-03-01");
        var move=photo(size-1,size+2,"2026-02-01");
        var remove=photo(size/2,size+3,null);
        var feed=new Changes(List.of(new Change(size+1,"asset.created",add.assetId(),""),
            new Change(size+2,"asset.updated",move.assetId(),""),new Change(size+3,"asset.deleted",remove.assetId(),"")),size+3,false);
        var page=new AssetPage(List.of(add,move,remove),null,size+3);
        var bean=Class.forName("java.lang.management.ManagementFactory").getMethod("getThreadMXBean").invoke(null);
        var allocation=Class.forName("com.sun.management.ThreadMXBean").getMethod("getThreadAllocatedBytes",long.class);
        var cpu=Class.forName("java.lang.management.ThreadMXBean").getMethod("getCurrentThreadCpuTime");
        long thread=Thread.currentThread().getId();
        String scope=OrganizerStore.scope(PC);
        // Seed real cache filenames with synthetic bytes. Only the name lookup is measured.
        if(partial){
            var disk=new app.nikkisync.mobile.media.PhotoDiskCache(context,new app.nikkisync.mobile.media.PhotoCachePreferences(context));
            for(int i=1;i<size;i+=10){
                var file=disk.thumbnail(PC,rows.get(i));
                file.getParentFile().mkdirs();
                java.nio.file.Files.write(file.toPath(),new byte[]{1});
            }
        }
        var images=new ImageLoader(context);
        var recent=new RecentPhotoBatchStore(context);
        try(var store=new OrganizerStore(context)){
            for(int round=0;round<3;round++){
                store.remember(scope,rows,size);
                recent.reconcile(scope,List.of(),false,rows);
                images.reconcileLibraryIds(PC,List.of(),base.items());
                var adapter=new GalleryAdapter(context,null,()->null,null);
                var model=GalleryProjection.build(rows,new GalleryProjection.Filter(0,0,null,null,null));
                adapter.setItems(model.sorted());adapter.toggle(rows.get(1));adapter.toggle(rows.get(size/2));
                long alloc=(long)allocation.invoke(bean,thread),startCpu=(long)cpu.invoke(bean),start=System.nanoTime();
                var result=LibraryPager.read((c,n)->{throw new AssertionError();},()->true,null,base,null,(r,n)->page,feed);
                assertTrue(store.applyPatch(scope,result.patch()));
                var next=result.items();
                images.reconcilePatch(PC,base.items(),result.patch());
                var batch=recent.reconcilePatch(scope,result.patch());
                long cacheStart=System.nanoTime();
                var offline=images.cachedAssets(PC,next);
                long displayStart=System.nanoTime();
                var updated=model.apply(result.patch());
                var visibility=store.visibility(scope);
                adapter.show(GalleryAdapter.prepare(updated.visible(visibility),batch),null);
                var plan=new ImageLoader.ThumbnailPlan(next);
                long end=System.nanoTime();
                long cpuNs=(long)cpu.invoke(bean)-startCpu,bytes=(long)allocation.invoke(bean,thread)-alloc;
                System.out.printf(Locale.ROOT,"LOCAL size=%d ms=%.3f cpu=%.3f bytes=%d merge=%.3f cache=%.3f display=%.3f%n",
                    size,(end-start)/1e6,cpuNs/1e6,bytes,(cacheStart-start)/1e6,(displayStart-cacheStart)/1e6,(end-displayStart)/1e6);
                assertEquals(partial?size/10:0,offline.size());assertEquals(Set.of(add.assetId()),batch);
                assertEquals(size,plan.size());
                assertEquals(sorted(next),updated.sorted());
                if(partial)for(int i=0;i<offline.size();i++)assertEquals(rows.get(i*10+1),offline.get(i));
                assertEquals(List.of(rows.get(1)),adapter.selectedItems());
                assertEquals(size,adapter.visiblePhotos().size());
                assertEquals(add,adapter.visiblePhotos().get(0));
                assertEquals(move,adapter.visiblePhotos().get(1));
                assertEquals(size+3,store.snapshot(scope).revision());
            }
        }finally{images.shutdown();}
    }
    private static List<AssetSummary> sorted(List<AssetSummary> rows){
        var out=new ArrayList<AssetSummary>();
        for(var row:rows)if(PhotoScopeFilter.matches(row,0,null,null))out.add(row);
        out.sort(Comparator.comparing(AssetSummary::capturedAt).thenComparing(AssetSummary::assetId));
        Collections.reverse(out);return out;
    }
}
