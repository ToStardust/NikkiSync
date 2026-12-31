package app.nikkisync.mobile.media;

import android.widget.ImageView;
import app.nikkisync.mobile.net.NikkiSyncClient;
import app.nikkisync.mobile.model.Models.AssetSummary;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.*;
import static app.nikkisync.mobile.media.PhotoCacheTest.*;
import static app.nikkisync.mobile.media.PhotoSchedulingTest.*;
import static org.junit.Assert.*;

/** Host-only replay. Generated JPEGs and in-process test connections, no actual host. */
@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class PhotoScheduleAuditTest {
    static final class Meter {
        final Set<Long> ids=ConcurrentHashMap.newKeySet();
        final Object bean;
        final java.lang.reflect.Method cpu,allocated;
        Meter()throws Exception{
            bean=Class.forName("java.lang.management.ManagementFactory").getMethod("getThreadMXBean").invoke(null);
            cpu=Class.forName("java.lang.management.ThreadMXBean").getMethod("getThreadCpuTime",long.class);
            allocated=Class.forName("com.sun.management.ThreadMXBean").getMethod("getThreadAllocatedBytes",long.class);
            ids.add(Thread.currentThread().getId());
        }
        long total(java.lang.reflect.Method metric)throws Exception{
            long n=0;
            for(long id:ids){long value=(long)metric.invoke(bean,id);assertTrue(value>=0);n+=value;}
            return n;
        }
        void include(ExecutorService pool)throws Exception{pool.submit(()->ids.add(Thread.currentThread().getId())).get();}
    }
    @Test public void scrollResumeAndReopen()throws Exception{
        Assume.assumeTrue("1".equals(System.getenv("NIKKI_ALBUM_AUDIT")));
        byte[] small=jpeg(320,200),big=jpeg(1280,800);
        String low=hash(small),high=hash(big);
        for(int size:new int[]{500,20000,50000}){
            List<AssetSummary> rows=new ArrayList<>();
            for(int i=0;i<size;i++)rows.add(new AssetSummary("pic"+i,"photo","ready","2026","100",1,
                    1280,800,false,false,null,"preview","3.1","explicit",null,low,"original",high));
            for(int round=0;round<3;round++)run(rows,small,big,high);
        }
    }
    private void run(List<AssetSummary> rows,byte[] small,byte[] big,String high)throws Exception{
        var context=RuntimeEnvironment.getApplication();
        var gate=new CountDownLatch(1);var warming=new CountDownLatch(1);
        var ids=new ConcurrentHashMap<String,AtomicInteger>();
        var requests=new AtomicInteger();var bytes=new AtomicLong();
        var ranges=new CopyOnWriteArrayList<String>();
        int size=rows.size(),cut=big.length/2;
        var focus=rows.get(size-1);var fallback=rows.get(size-2);
        var client=new NikkiSyncClient(PC,null);
        var meter=new Meter();
        var ref=new ImageLoader[1];
        ImageLoader loader=ref[0]=new ImageLoader(context,(c,row,id)->{
            // End the replay after six background tiles, without enumerating a whole network album.
            if(row==rows.get(6)){ref[0].pauseOfflineCaching();throw new IOException("end of replay");}
            if(row==rows.get(0)){warming.countDown();gate.await(10,TimeUnit.SECONDS);}
            requests.incrementAndGet();
            Thread.sleep(3);
            if(row==fallback&&id.equals("preview"))return connection(new ByteArrayInputStream(new byte[0]),0,404);
            int pass=ids.computeIfAbsent(row.assetId()+"/"+id,k->new AtomicInteger()).incrementAndGet();
            byte[] data=id.equals("original")?big:small;
            boolean split=row==focus&&id.equals("original");
            int from=split&&pass==2?cut:0;
            int length=split&&pass==1?cut:data.length-from;
            var input=new ByteArrayInputStream(data,from,length){
                @Override public synchronized int read(byte[] buffer,int offset,int count){
                    int n=super.read(buffer,offset,count);if(n>0)bytes.addAndGet(n);return n;
                }
            };
            if(!split)return connection(input,data.length,200);
            return connection(input,data.length-from,from==0?200:206,Map.of("Accept-Ranges","bytes",
                    "X-NikkiSync-SHA256",high,"Content-Range","bytes "+from+"-"+(big.length-1)+"/"+big.length),ranges);
        });
        try{
            var pool=worker(loader,"executor");var offline=worker(loader,"offlineExecutor");
            meter.include(offline);
            try{meter.include(worker(loader,"previewExecutor"));}catch(NoSuchFieldException oldLoader){/* shared pool baseline */}
            block(pool,gate,meter.ids);
            loader.photos.trim(0,0);loader.photos.trim(128L<<20,128L<<20);
            loader.reconcileLibraryIds(PC,List.of(),rows);
            var tiles=new ImageView[6];for(int i=0;i<6;i++)tiles[i]=new ImageView(context);
            var full=new ImageView(context);
            long alloc=meter.total(meter.allocated),cpu=meter.total(meter.cpu),start=System.nanoTime();
            loader.warmThumbnails(client,rows,null);
            assertTrue(warming.await(8,TimeUnit.SECONDS));
            for(int i=0;i<72;i++)loader.load(client,rows.get(12+i),tiles[i%6]);
            long tap=System.nanoTime();
            loader.loadPreview(client,focus,full);
            gate.countDown();
            await(()->full.getDrawable()!=null&&full.getDrawable().getIntrinsicWidth()==1280);
            long ready=System.nanoTime();
            await(()->Arrays.stream(tiles).allMatch(v->v.getDrawable()!=null));
            offline.submit(()->{}).get(10,TimeUnit.SECONDS);
            var thumb=new ImageView(context);
            loader.load(client,fallback,thumb);await(()->thumb.getDrawable()!=null);
            loader.loadPreview(client,fallback,thumb);
            await(()->thumb.getDrawable().getIntrinsicWidth()==1280);
            int online=requests.get();
            loader.setNetworkAvailable(false);loader.trimMemory();
            var reopened=new ImageView(context);loader.loadOfflinePreview(PC,focus,reopened);
            await(()->reopened.getDrawable()!=null);
            var available=loader.cachedAssets(PC,rows);
            long end=System.nanoTime(),cpuUsed=meter.total(meter.cpu)-cpu,allocated=meter.total(meter.allocated)-alloc;
            assertEquals(online,requests.get());assertEquals(List.of("bytes="+cut+"-"),ranges);
            assertTrue(available.containsAll(rows.subList(0,6)));assertTrue(available.containsAll(rows.subList(78,84)));
            assertTrue(available.contains(fallback));assertTrue(available.contains(focus));
            int repeats=ids.values().stream().mapToInt(x->x.get()-1).sum()-1; // exclude the single validated Range continuation
            System.out.printf(Locale.ROOT,"SCHEDULE size=%d ms=%.3f tap=%.3f cpu=%.3f alloc=%d requests=%d bytes=%d repeats=%d offline=%d%n",
                    size,(end-start)/1e6,(ready-tap)/1e6,cpuUsed/1e6,allocated,online,bytes.get(),repeats,available.size());
            assertEquals(0,repeats);assertEquals(16,online);
            // Complete exactly the old 80-photo working set after reconnect. Do not count
            // deferred downloads as permanent savings when automatic offline fill is enabled.
            var wanted=new ArrayList<>(rows.subList(0,6));
            wanted.addAll(rows.subList(12,84));wanted.add(focus);wanted.add(fallback);
            loader.setNetworkAvailable(true);
            loader.warmThumbnails(client,wanted,null);
            offline.submit(()->{}).get(30,TimeUnit.SECONDS);
            assertEquals(80,loader.offlineProgress().cached());assertEquals(0,loader.offlineProgress().failed());
            assertEquals(66,requests.get()-online);
            loader.setNetworkAvailable(false);
            assertTrue(loader.cachedAssets(PC,rows).containsAll(wanted));
            System.out.printf(Locale.ROOT,"CATCHUP size=%d requests=%d bytes=%d%n",size,requests.get(),bytes.get());
        }finally{gate.countDown();loader.shutdown();}
    }
}
