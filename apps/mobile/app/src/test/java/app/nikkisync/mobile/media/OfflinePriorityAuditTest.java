package app.nikkisync.mobile.media;

import android.widget.ImageView;
import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.net.NikkiSyncClient;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.*;
import static app.nikkisync.mobile.media.PhotoCacheTest.*;
import static app.nikkisync.mobile.media.PhotoSchedulingTest.worker;
import static org.junit.Assert.*;

/** Equal network budget, deep viewport and a separate foreground preview during reconnect. */
@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class OfflinePriorityAuditTest {
    @Test public void compareDeepViewportAndRecentHistory()throws Exception{
        Assume.assumeTrue("1".equals(System.getenv("NIKKI_ALBUM_AUDIT")));
        byte[] small=jpeg(320,200),big=jpeg(1280,800);
        String low=hash(small),high=hash(big);
        for(int size:new int[]{500,20000,50000}){
            List<AssetSummary> rows=new ArrayList<>();
            for(int i=0;i<size;i++)rows.add(new AssetSummary("pic"+i,"photo","ready","2026","100",1,
                    1280,800,false,false,null,"preview","3.1","explicit",null,low,"original",high));
            for(int round=0;round<3;round++)reconnect(rows,small,big);
        }
    }
    private int readable(PhotoDiskCache disk,List<AssetSummary> rows){
        int n=0;
        for(var row:rows){
            var bitmap=disk.readThumbnail(PC,row);
            if(bitmap!=null){assertEquals(320,bitmap.getWidth());bitmap.recycle();n++;}
        }
        return n;
    }
    private void reconnect(List<AssetSummary> rows,byte[] small,byte[] big)throws Exception{
        var context=RuntimeEnvironment.getApplication();var client=new NikkiSyncClient(PC,null);
        int size=rows.size();
        var visible=rows.subList(size-12,size-6);
        var recent=rows.subList(size/2,size/2+6);
        var focus=rows.get(size-1);
        var gate=new CountDownLatch(1);var started=new CountDownLatch(1);
        var requests=new AtomicInteger();var bytes=new AtomicLong();var downloaded=new ArrayList<String>();
        var first=new AtomicLong();var half=new AtomicLong();var stop=new AtomicLong();
        var loaderRef=new ImageLoader[1];
        var loader=loaderRef[0]=new ImageLoader(context,(c,row,id)->{
            boolean preview=row==focus;
            if(!preview&&downloaded.size()==8){
                stop.set(System.nanoTime());loaderRef[0].setNetworkAvailable(false);
                throw new IOException("end of link budget");
            }
            int call=requests.incrementAndGet();
            if(preview){started.countDown();gate.await(10,TimeUnit.SECONDS);}
            else{
                if(downloaded.isEmpty())first.compareAndSet(0,System.nanoTime());
                if(downloaded.size()==4)half.compareAndSet(0,System.nanoTime());
            }
            Thread.sleep(4);
            if(call==4)return connection(new ByteArrayInputStream(new byte[0]),0,503);
            if(!preview)downloaded.add(row.assetId());
            byte[] payload=preview?big:small;
            return connection(new ByteArrayInputStream(payload){
                @Override public synchronized int read(byte[] buf,int offset,int count){
                    int n=super.read(buf,offset,count);if(n>0)bytes.addAndGet(n);return n;
                }
            },payload.length,200);
        });
        try{
            var meter=new PhotoScheduleAuditTest.Meter();
            var offline=worker(loader,"offlineExecutor");
            meter.include(offline);meter.include(worker(loader,"previewExecutor"));
            loader.photos.trim(0,0);loader.photos.trim(128L<<20,128L<<20);
            loader.reconcileLibraryIds(PC,List.of(),rows);loader.setNetworkAvailable(false);
            File seed=source(small);
            for(var group:List.of(visible,recent))for(var row:group.subList(0,2))
                assertTrue(loader.photos.storeThumbnail(PC,row,seed,false));
            var full=new ImageView(context);
            long alloc=meter.total(meter.allocated),cpu=meter.total(meter.cpu),start=System.nanoTime();
            var plan=new ImageLoader.ThumbnailPlan(rows);
            for(var row:recent)loader.viewedPhoto(PC,row);
            loader.visiblePhotos(PC,visible);
            loader.setNetworkAvailable(true);
            long tap=System.nanoTime();loader.loadPreview(client,focus,full);
            assertTrue(started.await(5,TimeUnit.SECONDS));
            loader.warmAlbum(client,plan,null);gate.countDown();
            await(()->full.getDrawable()!=null&&full.getDrawable().getIntrinsicWidth()==1280);
            long ready=System.nanoTime();
            offline.submit(()->{}).get(20,TimeUnit.SECONDS);
            long end=System.nanoTime(),cpuNs=meter.total(meter.cpu)-cpu,allocated=meter.total(meter.allocated)-alloc;
            assertEquals(8,downloaded.size());assertEquals(10,requests.get());assertTrue(stop.get()>0);
            assertEquals(8L*small.length+big.length,bytes.get());
            loader.trimMemory();
            var reopened=new PhotoDiskCache(context,new PhotoCachePreferences(context));
            int now=readable(reopened,visible),past=readable(reopened,recent);
            int four=2;
            for(var row:visible)if(downloaded.subList(0,4).contains(row.assetId()))four++;
            assertEquals(13,reopened.thumbnailNames().size());
            System.out.printf(Locale.ROOT,"PRIORITY size=%d visible=%d recent=%d four=%d ms=%.3f first=%.3f half=%.3f tap=%.3f cpu=%.3f alloc=%d requests=%d bytes=%d duplicates=%d%n",
                    size,now,past,four,(end-start)/1e6,(first.get()-start)/1e6,(half.get()-start)/1e6,
                    (ready-tap)/1e6,cpuNs/1e6,allocated,requests.get(),bytes.get(),8-new HashSet<>(downloaded).size());
            assertEquals(8,new HashSet<>(downloaded).size());
            assertEquals(6,four);assertEquals(6,now);assertEquals(6,past);
        }finally{gate.countDown();loader.shutdown();}
    }
}
