package app.nikkisync.mobile.media;

import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import app.nikkisync.mobile.model.Models.*;
import app.nikkisync.mobile.net.LibraryPager;
import app.nikkisync.mobile.net.NikkiSyncClient;
import app.nikkisync.mobile.storage.OrganizerStore;
import app.nikkisync.mobile.ui.GalleryAdapter;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.*;
import static app.nikkisync.mobile.media.PhotoCacheTest.*;
import static org.junit.Assert.*;

/** Opt-in host benchmark. No device, game files or network. No timing threshold in CI. */
@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class AlbumAuditTest {
    private static long ms(long start) { return (System.nanoTime()-start)/1_000_000; }

    @Test public void exerciseGeneratedAlbum() throws Exception {
        Assume.assumeTrue("1".equals(System.getenv("NIKKI_ALBUM_AUDIT")));
        for(int size:new int[]{500,20000,50000}) exercise(size);
    }

    private void exercise(int size) throws Exception {
        var context=RuntimeEnvironment.getApplication();
        var data=new ArrayList<AssetSummary>();
        for(int i=0;i<size;i++) data.add(new AssetSummary("audit_"+size+"_"+i,"photo","ready",null,
            "100",1,1920,1080,false,false,"thumbnail","preview","3."+(i%5),"explicit"));
        AtomicInteger calls=new AtomicInteger();
        LibraryPager.Source source=(cursor,limit)->{
            calls.incrementAndGet();
            int start=cursor==null?0:Integer.parseInt(cursor),end=Math.min(size,start+limit);
            return new AssetPage(data.subList(start,end),end<size?String.valueOf(end):null,1);
        };
        final String scope=OrganizerStore.scope(PC);
        long start=System.nanoTime();
        try(var store=new OrganizerStore(context)) {
            var first=LibraryPager.read(source,()->true,null);
            assertEquals(size/500,calls.get());
            store.remember(scope,first.items(),first.baselineRevision());
        }
        long write=ms(start);
        start=System.nanoTime();
        try(var store=new OrganizerStore(context)) {
            var snap=store.snapshot(scope);
            assertNotNull(snap);
            assertTrue(LibraryPager.read(source,()->true,null,snap).fromSnapshot());
            assertEquals(size/500+1,calls.get());
            long reopen=ms(start);
            start=System.nanoTime();
            var offline=store.library(scope);
            assertEquals(size,offline.size());
            long read=ms(start);
            var adapter=new GalleryAdapter(context,null,()->null,new GalleryAdapter.Listener(){
                public void onPhotoClick(AssetSummary a) {}
                public boolean onPhotoLongClick(AssetSummary a) {return false;}
            });
            adapter.enableGroupSelection();
            start=System.nanoTime();
            adapter.setItems(offline);
            long group=ms(start);
            adapter.toggle(offline.get(0));
            start=System.nanoTime();
            assertTrue(adapter.beginRangeSelection(2));
            for(int i=3;i<=500;i++) if(adapter.isPhoto(i)) adapter.extendRangeSelection(i);
            adapter.endRangeSelection();
            assertTrue(adapter.selectedCount()>=495);
            long drag=ms(start);
            adapter.clearSelection();
            var header=adapter.onCreateViewHolder(new FrameLayout(context),adapter.getItemViewType(0));
            adapter.onBindViewHolder(header,0);
            start=System.nanoTime();
            assertTrue(((ViewGroup)header.itemView).getChildAt(2).performClick());
            assertEquals(size/5,adapter.selectedItems().size());
            long all=ms(start);
            var heap=Runtime.getRuntime();
            System.out.printf(Locale.ROOT,"ALBUM size=%d write=%d reopen=%d offline=%d group=%d drag=%d all=%d db=%d heap=%d%n",
                size,write,reopen,read,group,drag,all,store.getReadableDatabase().getPageSize()*pageCount(store),heap.totalMemory()-heap.freeMemory());
        }
        byte[] jpeg=jpeg(1600,900);
        String hash=hash(jpeg);
        var requests=new AtomicInteger();
        ImageLoader.PhotoSource transport=(c,a,id)->{requests.incrementAndGet();return connection(jpeg);};
        var client=new NikkiSyncClient(PC,null);
        for(int pass=0;pass<2;pass++) {
            var loader=new ImageLoader(context,transport);
            try {
                for(int i=0;i<4;i++) {
                    var asset=asset("sample-"+size+"-"+i,pass+1,hash);
                    var tile=new ImageView(context);
                    loader.load(client,asset,tile);
                    await(()->tile.getDrawable()!=null && loader.photos.thumbnail(PC,asset).isFile());
                    var photo=new ImageView(context);
                    loader.loadPreview(client,asset,photo);
                    await(()->photo.getDrawable()!=null && loader.photos.preview(PC,asset).isFile());
                }
                assertEquals(8,requests.get());
                loader.setNetworkAvailable(false);
                var view=new ImageView(context);
                loader.loadOfflinePreview(PC,asset("sample-"+size+"-0",3,hash),view);
                await(()->view.getDrawable()!=null);
                System.out.println("CACHE size="+size+" pass="+pass+" cumulativeRequests="+requests+" bodyBytes="+jpeg.length+" cumulativeDisk="+loader.photos.usage());
            } finally { loader.shutdown(); }
        }
    }
    private static long pageCount(OrganizerStore store) {
        try(var c=store.getReadableDatabase().rawQuery("PRAGMA page_count",null)){
            assertTrue(c.moveToFirst());
            return c.getLong(0);
        }
    }
}
