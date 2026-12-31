package app.nikkisync.mobile.media;

import android.widget.ImageView;
import app.nikkisync.mobile.net.NikkiSyncClient;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.io.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.*;
import static app.nikkisync.mobile.media.PhotoCacheTest.*;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class PhotoSchedulingTest {
    @Test public void losingWifiDisconnectsWarmTransferOffTheUiThread()throws Exception{
        var context=RuntimeEnvironment.getApplication();var open=new CountDownLatch(1);var release=new CountDownLatch(1);
        var first=new java.util.concurrent.atomic.AtomicReference<Thread>();
        var loader=new ImageLoader(context,(c,row,id)->new javax.net.ssl.HttpsURLConnection(new java.net.URL("https://invalid.local/warm")){
            public int getResponseCode()throws IOException{
                open.countDown();
                try{release.await(5,TimeUnit.SECONDS);}catch(InterruptedException e){Thread.currentThread().interrupt();}
                throw new java.net.SocketException("closed");
            }
            public void disconnect(){first.compareAndSet(null,Thread.currentThread());release.countDown();}
            public void connect(){}public boolean usingProxy(){return false;}
            public String getCipherSuite(){return "test";}
            public java.security.cert.Certificate[] getLocalCertificates(){return null;}
            public java.security.cert.Certificate[] getServerCertificates(){return null;}
        });
        try{
            loader.warmThumbnails(new NikkiSyncClient(PC,null),List.of(asset("warm-cancel",1,"a".repeat(64))),null);
            assertTrue(open.await(3,TimeUnit.SECONDS));
            loader.setNetworkAvailable(false);
            assertTrue(release.await(2,TimeUnit.SECONDS));
            assertNotSame(Thread.currentThread(),first.get());
            assertFalse(loader.offlineProgress().running());
        }finally{release.countDown();loader.shutdown();}
    }
    @Test public void leavingBlockedPreviewReleasesItsConnectionForTheNextPhoto()throws Exception{
        var context=RuntimeEnvironment.getApplication();var open=new CountDownLatch(1);var cancelled=new CountDownLatch(1);
        byte[] bytes=jpeg(128,64);
        var client=new NikkiSyncClient(PC,null);
        var loader=new ImageLoader(context,(c,row,id)->{
            if(row.assetId().equals("next"))return connection(bytes);
            return new javax.net.ssl.HttpsURLConnection(new java.net.URL("https://invalid.local/blocked")){
                public int getResponseCode()throws IOException{
                    open.countDown();
                    try{cancelled.await(8,TimeUnit.SECONDS);}catch(InterruptedException e){Thread.currentThread().interrupt();}
                    throw new java.net.SocketException("closed");
                }
                public void disconnect(){cancelled.countDown();}
                public void connect(){}public boolean usingProxy(){return false;}
                public String getCipherSuite(){return "test";}
                public java.security.cert.Certificate[] getLocalCertificates(){return null;}
                public java.security.cert.Certificate[] getServerCertificates(){return null;}
            };
        });
        try{
            var image=new ImageView(context);
            loader.loadPreview(client,asset("old",1,hash(bytes)),image);
            assertTrue(open.await(3,TimeUnit.SECONDS));
            loader.loadPreview(client,asset("next",1,hash(bytes)),image);
            await(()->image.getDrawable()!=null);
            assertEquals(0,cancelled.getCount());
        }finally{cancelled.countDown();loader.shutdown();}
    }
    @Test public void recycledGridTileDoesNotRetryOrFetchTheOriginal()throws Exception{
        var context=RuntimeEnvironment.getApplication();var gate=new CountDownLatch(1);var opened=new CountDownLatch(1);
        var hits=new AtomicInteger();
        var loader=new ImageLoader(context,(c,a,id)->{
            hits.incrementAndGet();opened.countDown();gate.await(5,TimeUnit.SECONDS);
            return connection(new ByteArrayInputStream(new byte[0]),0,503);
        });
        try{
            var view=new ImageView(context);
            loader.load(new NikkiSyncClient(PC,null),asset("gone",1,"b".repeat(64)),view);
            assertTrue(opened.await(3,TimeUnit.SECONDS));
            loader.cancelPhoto(view);gate.countDown();
            var pool=(ThreadPoolExecutor)worker(loader,"executor");
            await(()->pool.getActiveCount()==0);
            assertEquals(1,hits.get());assertNull(view.getDrawable());
        }finally{gate.countDown();loader.shutdown();}
    }
    @Test public void adjacentTilesOnlyFetchSmallImagesUntilOpened()throws Exception{
        var context=RuntimeEnvironment.getApplication();var client=new NikkiSyncClient(PC,null);
        byte[] small=jpeg(256,128),large=jpeg(1024,512);
        var order=new CopyOnWriteArrayList<String>();
        var loader=new ImageLoader(context,(c,a,id)->{
            order.add(id);return connection(id.equals("original")?large:small);
        });
        try{
            var row=asset("adjacent",1,hash(small),hash(large));var view=new ImageView(context);
            loader.loadAdjacent(client,row,view);
            await(()->view.getDrawable()!=null);
            assertEquals(List.of("preview"),order);
            loader.loadPreview(client,row,view);await(()->view.getDrawable().getIntrinsicWidth()==1024);
            loader.loadAdjacent(client,row,new ImageView(context));
            assertEquals(List.of("preview","original"),order);
        }finally{loader.shutdown();}
    }
    @Test public void permissionShrinkWhileDownloadingDoesNotPublishOrDeliverPixels()throws Exception{
        var context=RuntimeEnvironment.getApplication();var gate=new CountDownLatch(1);var opened=new CountDownLatch(1);
        byte[] bytes=jpeg(160,120);var hits=new AtomicInteger();
        var loader=new ImageLoader(context,(c,a,id)->{
            hits.incrementAndGet();opened.countDown();gate.await(5,TimeUnit.SECONDS);return connection(bytes);
        });
        try{
            var row=asset("revoked",1,hash(bytes));var view=new ImageView(context);
            loader.reconcileLibraryIds(PC,List.of(),List.of(row));
            loader.loadPreview(new NikkiSyncClient(PC,null),row,view);
            assertTrue(opened.await(3,TimeUnit.SECONDS));
            loader.reconcileLibraryIds(PC,List.of(row.assetId()),List.of());
            gate.countDown();
            worker(loader,"previewExecutor").submit(()->{}).get(5,TimeUnit.SECONDS);
            Shadows.shadowOf(android.os.Looper.getMainLooper()).idle();
            assertEquals(1,hits.get());assertNull(view.getDrawable());assertFalse(loader.hasCached(PC,row));
        }finally{gate.countDown();loader.shutdown();}
    }
    @Test public void recycledTargetCannotRestartAfterATemporaryFailure()throws Exception{
        var context=RuntimeEnvironment.getApplication();var gate=new CountDownLatch(1);var opened=new CountDownLatch(1);
        var hits=new AtomicInteger();
        var loader=new ImageLoader(context,(c,a,id)->{
            hits.incrementAndGet();opened.countDown();gate.await(5,TimeUnit.SECONDS);
            return connection(new ByteArrayInputStream(new byte[0]),0,503);
        });
        try{
            var view=new ImageView(context);
            loader.loadPreview(new NikkiSyncClient(PC,null),asset("old",1,"a".repeat(64)),view);
            assertTrue(opened.await(3,TimeUnit.SECONDS));
            loader.cancelPhoto(view);gate.countDown();
            worker(loader,"previewExecutor").submit(()->{}).get(5,TimeUnit.SECONDS);
            assertEquals(1,hits.get());assertNull(view.getDrawable());
        }finally{gate.countDown();loader.shutdown();}
    }
    static ExecutorService worker(ImageLoader loader,String name)throws Exception{
        var f=ImageLoader.class.getDeclaredField(name);f.setAccessible(true);return (ExecutorService)f.get(loader);
    }
    static void block(ExecutorService pool,CountDownLatch release,Set<Long> ids)throws Exception{
        var entered=new CountDownLatch(4);
        for(int i=0;i<4;i++)pool.execute(()->{
            ids.add(Thread.currentThread().getId());entered.countDown();
            try{release.await(15,TimeUnit.SECONDS);}catch(InterruptedException ex){Thread.currentThread().interrupt();}
        });
        assertTrue(entered.await(8,TimeUnit.SECONDS));
    }
    @Test public void rebindingSkipsQueuedTilesAndPreviewHasAnIndependentSlot()throws Exception{
        var context=RuntimeEnvironment.getApplication();var gate=new CountDownLatch(1);
        var client=new NikkiSyncClient(PC,null);byte[] bytes=jpeg(128,80);
        List<String> ids=new CopyOnWriteArrayList<>();
        var loader=new ImageLoader(context,(c,a,id)->{ids.add(a.assetId());return connection(bytes);});
        try{
            block(worker(loader,"executor"),gate,ConcurrentHashMap.newKeySet());
            var grid=new ImageView(context);var preview=new ImageView(context);
            for(int i=0;i<24;i++)loader.load(client,asset("tile-"+i,1,hash(bytes)),grid);
            loader.loadPreview(client,asset("current",1,hash(bytes)),preview);
            await(()->preview.getDrawable()!=null);
            gate.countDown();await(()->grid.getDrawable()!=null);
            assertEquals(List.of("current","tile-23"),ids);
        }finally{gate.countDown();loader.shutdown();}
    }
    @Test public void fallbackOriginalIsNotDownloadedAgainWhenOpeningPreview()throws Exception{
        var context=RuntimeEnvironment.getApplication();byte[] bytes=jpeg(1024,680);
        var client=new NikkiSyncClient(PC,null);var count=new AtomicInteger();
        var loader=new ImageLoader(context,(c,a,id)->{
            if(!"original".equals(id))return connection(InputStream.nullInputStream(),0,404);
            count.incrementAndGet();return connection(bytes);
        });
        try{
            var row=asset("fallback",1,"a".repeat(64),hash(bytes));
            var image=new ImageView(context);loader.load(client,row,image);await(()->image.getDrawable()!=null);
            loader.trimMemory();loader.loadPreview(client,row,image);
            await(()->image.getDrawable().getIntrinsicWidth()==1024);
            assertEquals(1,count.get());
        }finally{loader.shutdown();}
    }
    @Test public void newWarmDownloadsWaitForForegroundAndResumeAfterItFinishes()throws Exception{
        var context=RuntimeEnvironment.getApplication();var release=new CountDownLatch(1);
        var began=new CountDownLatch(1);var background=new CountDownLatch(1);
        byte[] bytes=jpeg(64,40);var client=new NikkiSyncClient(PC,null);
        var loader=new ImageLoader(context,(c,a,id)->{
            if(id.equals("original")){began.countDown();release.await(5,TimeUnit.SECONDS);}else background.countDown();
            return connection(bytes);
        });
        try{
            var view=new ImageView(context);loader.loadPreview(client,asset("busy",1,hash(bytes)),view);
            assertTrue(began.await(3,TimeUnit.SECONDS));
            loader.warmThumbnails(client,List.of(asset("other",1,hash(bytes))),null);
            await(()->loader.offlineProgress().total()==1);
            assertFalse(background.await(150,TimeUnit.MILLISECONDS));
            release.countDown();
            await(()->view.getDrawable()!=null&&loader.offlineProgress().cached()==1);
        }finally{release.countDown();loader.shutdown();}
    }
}
