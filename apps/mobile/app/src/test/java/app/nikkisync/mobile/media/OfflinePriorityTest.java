package app.nikkisync.mobile.media;

import app.nikkisync.mobile.model.Models.*;
import app.nikkisync.mobile.net.NikkiSyncClient;
import java.util.*;
import java.util.concurrent.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.*;
import static app.nikkisync.mobile.media.PhotoCacheTest.*;
import static app.nikkisync.mobile.media.PhotoSchedulingTest.worker;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class OfflinePriorityTest {
    private List<AssetSummary> album(int n,String sha)throws Exception{
        var rows=new ArrayList<AssetSummary>();
        for(int i=0;i<n;i++)rows.add(asset("row"+i,i+1,sha));
        return rows;
    }
    @Test public void aNewViewportOvertakesPendingRowsWithoutRestartOrDuplicates()throws Exception{
        byte[] bytes=jpeg(120,80);var rows=album(32,hash(bytes));
        var started=new CountDownLatch(1);var resume=new CountDownLatch(1);
        var log=new CopyOnWriteArrayList<String>();
        var loader=new ImageLoader(RuntimeEnvironment.getApplication(),(c,a,id)->{
            log.add(a.assetId());if(log.size()==1){started.countDown();resume.await(6,TimeUnit.SECONDS);}
            return connection(bytes);
        });
        try{
            var client=new NikkiSyncClient(PC,null);
            loader.visiblePhotos(PC,rows.subList(6,9));
            loader.warmThumbnails(client,rows,null);
            assertTrue(started.await(4,TimeUnit.SECONDS));
            loader.visiblePhotos(PC,rows.subList(9,12));
            loader.viewedPhoto(PC,rows.get(3));
            loader.viewedPhoto(PC,rows.get(3));
            resume.countDown();
            worker(loader,"offlineExecutor").submit(()->{}).get(10,TimeUnit.SECONDS);
            assertEquals(List.of("row6","row9","row10","row11","row3"),log.subList(0,5));
            assertEquals(rows.size(),log.size());assertEquals(rows.size(),new HashSet<>(log).size());
            assertEquals(rows.size(),loader.offlineProgress().cached());
            loader.setNetworkAvailable(false);loader.setNetworkAvailable(true);
            loader.warmThumbnails(client,rows,null);
            worker(loader,"offlineExecutor").submit(()->{}).get(10,TimeUnit.SECONDS);
            assertEquals(rows.size(),log.size());
            assertFalse(loader.offlineProgress().running());
        }finally{resume.countDown();loader.shutdown();}
    }
    @Test public void retryUsesOnlyCurrentAuthorizedRowsAndIgnoresStaleIdsAndVideos()throws Exception{
        byte[] bytes=jpeg(100,80);var rows=album(8,hash(bytes));
        var log=new CopyOnWriteArrayList<String>();
        var loader=new ImageLoader(RuntimeEnvironment.getApplication(),(c,a,id)->{
            log.add(a.assetId()+"/"+a.revision());return connection(bytes);
        });
        try{
            var client=new NikkiSyncClient(PC,null);
            loader.setNetworkAvailable(false);
            loader.viewedPhoto(PC,asset("row7",1,"f".repeat(64)));
            loader.visiblePhotos(PC,List.of(rows.get(3),rows.get(4),rows.get(6)));
            loader.reconcileLibraryIds(PC,List.of("row3"),List.of(rows.get(0),rows.get(6),rows.get(7)));
            loader.setNetworkAvailable(true);
            var video=new AssetSummary("row4","video","ready",null,null,3,null,null,false,false,null,null,null,null);
            loader.warmThumbnails(client,List.of(rows.get(0),rows.get(3),video,rows.get(6),rows.get(7)),null);
            worker(loader,"offlineExecutor").submit(()->{}).get(8,TimeUnit.SECONDS);
            assertEquals(List.of("row6/7","row7/8","row0/1"),log);
            assertFalse(loader.hasCached(PC,rows.get(3)));
        }finally{loader.shutdown();}
    }
    @Test public void historyIsBoundedAndOtherCertificatesNeverInheritIt()throws Exception{
        var rows=album(150,"a".repeat(64));
        var hints=new OfflinePriority();
        for(var row:rows)hints.open(PC,row);
        var pass=hints.pass(PC,rows);
        assertEquals("row149",pass.next().assetId());
        var seen=new HashSet<String>();seen.add("row149");
        for(int i=1;i<16;i++)assertTrue(seen.add(pass.next().assetId()));
        assertEquals("row0",pass.next().assetId()); // progress outside the priority window
        seen.add("row0");
        while(pass.hasNext()){
            String next=pass.next().assetId();
            // Four bursts of 16 and four ordinary rows exhaust the retained history.
            if(seen.size()==68)assertEquals("row4",next);
            assertTrue(seen.add(next));
        }
        assertEquals(rows.size(),seen.size());
        var other=new PairedServer(PC.serverId(),"Other","invalid.local",28080,"new-cert","","",0);
        assertEquals("row0",hints.pass(other,rows).next().assetId());
        assertEquals("row0",hints.pass(PC,rows).next().assetId());
        assertFalse(hints.pass(PC,rows).prioritized());
    }
    @Test public void disabledAndFullCacheNeverEvictForPriority()throws Exception{
        byte[] bytes=jpeg(80,80);var rows=album(4,hash(bytes));var log=new CopyOnWriteArrayList<String>();
        var loader=new ImageLoader(RuntimeEnvironment.getApplication(),(c,a,id)->{log.add(a.assetId());return connection(bytes);});
        try{
            var client=new NikkiSyncClient(PC,null);
            loader.preferences().setAutomaticOffline(false);
            loader.visiblePhotos(PC,List.of(rows.get(3)));
            loader.warmThumbnails(client,rows,null);
            var pool=worker(loader,"offlineExecutor");pool.submit(()->{}).get(5,TimeUnit.SECONDS);
            assertTrue(log.isEmpty());
            loader.preferences().setAutomaticOffline(true);
            var grid=(ThreadPoolExecutor)worker(loader,"executor");
            await(()->grid.getCompletedTaskCount()>0);
            loader.photos.trim(1,0);
            loader.warmThumbnails(client,rows,null);pool.submit(()->{}).get(5,TimeUnit.SECONDS);
            assertTrue(loader.offlineProgress().full());
            assertEquals(List.of("row3"),log);
            loader.visiblePhotos(PC,rows.subList(0,2));loader.warmThumbnails(client,rows,null);
            pool.submit(()->{}).get(5,TimeUnit.SECONDS);
            assertEquals(1,log.size());
        }finally{loader.shutdown();}
    }
}
