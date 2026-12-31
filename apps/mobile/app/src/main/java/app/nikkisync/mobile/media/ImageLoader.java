package app.nikkisync.mobile.media;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;
import android.widget.ImageView;
import app.nikkisync.mobile.R;

import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.net.NikkiSyncClient;
import app.nikkisync.mobile.util.TaskProgress;

import java.io.InputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.ArrayList;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;

import javax.net.ssl.HttpsURLConnection;

public final class ImageLoader {
    private record LibraryScope(String owner,Set<String> ids,java.lang.ref.WeakReference<List<AssetSummary>> snapshot){}
    private volatile LibraryScope sharedLibrary;
    private boolean shared(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset){LibraryScope scope=sharedLibrary;return scope==null||!scope.owner().equals(server.serverId()+"\n"+server.tlsFingerprintSha256())||scope.ids().contains(asset.assetId());}
    public void reconcileLibraryIds(app.nikkisync.mobile.model.Models.PairedServer server,List<String> previous,List<AssetSummary> next){
        reconcileLibraryIds(server,previous,next,false);
    }
    public void reconcileLibraryIds(app.nikkisync.mobile.model.Models.PairedServer server,List<String> previous,List<AssetSummary> next,boolean incremental){
        Set<String> ids=new java.util.HashSet<>();for(AssetSummary asset:next)ids.add(asset.assetId());
        sharedLibrary=new LibraryScope(server.serverId()+"\n"+server.tlsFingerprintSha256(),java.util.Collections.synchronizedSet(ids),new java.lang.ref.WeakReference<>(next));
        List<String> removed=previous.stream().filter(id->!ids.contains(id)).toList();if(removed.isEmpty())return;
        removeCached(server,removed,incremental);
    }
    public void reconcilePatch(app.nikkisync.mobile.model.Models.PairedServer server,List<AssetSummary> base,
                               app.nikkisync.mobile.net.LibraryDelta.Patch patch){
        String owner=server.serverId()+"\n"+server.tlsFingerprintSha256();
        LibraryScope known=sharedLibrary;
        if(known==null||!known.owner().equals(owner)||known.snapshot().get()!=base){
            // A cold reconnect does not have a membership index for this exact base.
            reconcileLibraryIds(server,base.stream().map(AssetSummary::assetId).toList(),patch.items(),true);
            return;
        }
        synchronized(known.ids()){
            for(String id:patch.removed())known.ids().remove(id);
            for(var row:patch.added())known.ids().add(row.assetId());
            sharedLibrary=new LibraryScope(owner,known.ids(),new java.lang.ref.WeakReference<>(patch.items()));
        }
        if(!patch.removed().isEmpty())removeCached(server,List.copyOf(patch.removed()),true);
    }
    private void removeCached(app.nikkisync.mobile.model.Models.PairedServer server,List<String> removed,boolean incremental){
        offlinePriority.forget(server,removed);
        pauseOfflineCaching();evictRemoved(server,removed,incremental);
        for(String id:removed)photos.removeOrdinary(server,id);
        evictRemoved(server,removed,incremental);
    }
    private void evictRemoved(app.nikkisync.mobile.model.Models.PairedServer server,List<String> removed,boolean incremental){
        if(!incremental){cache.evictAll();return;}
        // A verified small deletion needs only the two pixel variants for the removed IDs.
        var keys=cache.snapshot().keySet();
        for(String id:removed){
            String prefix=server.serverId()+"\n"+server.tlsFingerprintSha256()+"\n"+id+"\n";
            String small="thumbnail:"+prefix,large="preview:"+prefix;
            for(String key:keys)if(key.startsWith(small)||key.startsWith(large))cache.remove(key);
        }
    }
    private volatile boolean networkAvailable=true;
    public void setNetworkAvailable(boolean available){networkAvailable=available;if(!available)pauseOfflineCaching();}
    private static String assetKey(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset){
        return PhotoCacheKey.legacy(server,asset);
    }
    public boolean hasCached(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset){try{String key=assetKey(server,asset);return photos.thumbnail(server,asset).isFile()||photos.preview(server,asset).isFile()||photos.pinned(server,asset).isFile()||diskFile(key).isFile()||pinnedFile(key).isFile();}catch(Exception error){return false;}}
    public List<AssetSummary> cachedAssets(app.nikkisync.mobile.model.Models.PairedServer server,List<AssetSummary> assets){
        return cachedAssets(server,assets,()->true);
    }
    private List<AssetSummary> cachedAssets(app.nikkisync.mobile.model.Models.PairedServer server,List<AssetSummary> assets,BooleanSupplier current){
        Set<String> small=photos.thumbnailNames(),large=photos.previewNames(),pins=photos.pinnedNames(),legacy=PhotoDiskCache.names(diskDir,".img"),oldPins=PhotoDiskCache.names(new File(diskDir.getParentFile(),"organizer-thumbnails"),".img");
        int modern=small.size()+large.size()+pins.size();
        boolean hasLegacy=!legacy.isEmpty()||!oldPins.isEmpty();
        if(modern==0&&!hasLegacy)return List.of();
        // A prefix is only a negative filter. Always verify the resource and content key on a hit.
        Set<String> prefixes=null;
        if(modern>0&&modern<assets.size()/2){
            prefixes=new java.util.HashSet<>();
            for(var bucket:List.of(small,large,pins))for(String file:bucket)
                if(file.length()>64&&file.charAt(64)=='-')prefixes.add(file.substring(0,64));
        }
        List<AssetSummary> out=new ArrayList<>();for(AssetSummary asset:assets){
            if(!current.getAsBoolean())return List.of();
            if(modern>0){
                String prefix=PhotoCacheKey.assetPrefix(server,asset.assetId());
                if(prefixes==null||prefixes.contains(prefix)){
                    if(!small.isEmpty()||!pins.isEmpty()){
                        String name=PhotoCacheKey.fileName(server,asset,false,prefix);
                        if(small.contains(name)||pins.contains(name)){out.add(asset);continue;}
                    }
                    if(!large.isEmpty()&&large.contains(PhotoCacheKey.fileName(server,asset,true,prefix))){out.add(asset);continue;}
                }
            }
            if(hasLegacy){
                String oldName=PhotoCacheKey.hash(assetKey(server,asset))+".img";
                if(legacy.contains(oldName)||oldPins.contains(oldName))out.add(asset);
            }
        }return List.copyOf(out);
    }
    private File pinnedFile(String key)throws Exception{return diskFile(new File(diskDir.getParentFile(),"organizer-thumbnails"),key);}
    public void pinForOrganizerAsync(app.nikkisync.mobile.model.Models.PairedServer server,java.util.List<AssetSummary> photos){
        executor.execute(()->{for(AssetSummary asset:photos)try{pinForOrganizer(server,asset);}catch(Exception ignored){/* Existing cache still remains available. */}});
    }
    public void pinForOrganizer(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset)throws Exception{
        if(photos.thumbnail(server,asset).isFile()){photos.pin(server,asset);return;}
        File preview=photos.preview(server,asset);if(preview.isFile()){photos.storeThumbnail(server,asset,preview,true);photos.pin(server,asset);return;}
        String key=assetKey(server,asset);File pin=pinnedFile(key);if(pin.isFile())return;File source=diskFile(key);if(!source.isFile())return;
        Bitmap bitmap=decodeDisplayFile(source);if(bitmap==null)return;
        pin.getParentFile().mkdirs();try(FileOutputStream out=new FileOutputStream(pin)){if(!bitmap.compress(Bitmap.CompressFormat.JPEG,85,out))throw new java.io.IOException("thumbnail");}finally{bitmap.recycle();}
    }
    public void loadOffline(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset,ImageView target){
        if(asset.isVideo()){cancelPhoto(target);showVideoPlaceholder(asset,target);return;}
        loadPhoto(null,server,asset,target,false,false);
    }
    /** Display previews only. Original and share-card exports retain their separate full-quality paths. */
    static Bitmap decodeDisplayFile(File file){
        BitmapFactory.Options options=new BitmapFactory.Options();options.inJustDecodeBounds=true;
        BitmapFactory.decodeFile(file.getAbsolutePath(),options);
        if(options.outWidth<=0||options.outHeight<=0)return null;
        options.inSampleSize=1;
        while(Math.max(options.outWidth,options.outHeight)/(options.inSampleSize*2)>=1280)options.inSampleSize*=2;
        options.inJustDecodeBounds=false;Bitmap decoded=BitmapFactory.decodeFile(file.getAbsolutePath(),options);
        if(decoded==null)return null;
        int longest=Math.max(decoded.getWidth(),decoded.getHeight());if(longest<=1280)return decoded;
        float scale=1280f/longest;Bitmap display=Bitmap.createScaledBitmap(decoded,Math.max(1,Math.round(decoded.getWidth()*scale)),Math.max(1,Math.round(decoded.getHeight()*scale)),true);
        if(display!=decoded)decoded.recycle();return display;
    }
    public static final long MAX_DISK_CACHE_BYTES = 512L * 1024L * 1024L;
    private final ThreadPoolExecutor executor = (ThreadPoolExecutor)Executors.newFixedThreadPool(4);
    // Reserve one transfer/decode slot for the open photo. Never queue grid workers on a preview semaphore.
    private final ThreadPoolExecutor previewExecutor=(ThreadPoolExecutor)Executors.newFixedThreadPool(1);
    private final PhotoRequests requests=new PhotoRequests();
    private final OfflinePriority offlinePriority=new OfflinePriority();
    public void visiblePhotos(app.nikkisync.mobile.model.Models.PairedServer server,List<AssetSummary> visible){
        offlinePriority.viewport(server,visible);
    }
    public void viewedPhoto(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary photo){
        offlinePriority.open(server,photo);
    }
    public void cancelPhoto(ImageView target){if(target!=null)requests.cancel(target);}
    private final Handler main = new Handler(Looper.getMainLooper());
    private final LruCache<String, Bitmap> cache;
    private final File diskDir;
    final PhotoDiskCache photos;
    private final PhotoCachePreferences preferences;
    @FunctionalInterface interface PhotoSource {HttpsURLConnection open(NikkiSyncClient client,AssetSummary asset,String resourceId)throws Exception;}
    private final PhotoSource photoSource;
    private final ExecutorService offlineExecutor=Executors.newSingleThreadExecutor();
    private final AtomicLong warmGeneration=new AtomicLong();
    private volatile boolean closed;
    private volatile HttpsURLConnection warmConnection;
    private String warmSignature="";
    private String signatureOwner="";
    private long signatureVersion;
    private List<AssetSummary> signatureAssets=List.of();
    private volatile long warmRetryAt;
    private volatile long warmScheduled;
    private int warmRetries;
    private volatile OfflineProgress offlineProgress=new OfflineProgress(0,0,false,false,0);
    public record OfflineProgress(int cached,int total,boolean running,boolean full,int failed){
        public String description(){return "离线缩略图 "+cached+" / "+total+" 张"+(running?" · 正在缓存":full?" · 空间已满，可提高上限":failed>0?" · 部分未缓存，可点击重试":cached>=total&&total>0?" · 已就绪":" · 连接电脑后可继续");}
    }
    private final Object[] downloadLocks = new Object[32];
    private long diskBytes=-1;

    @FunctionalInterface
    private interface ConnectionFactory {
        HttpsURLConnection open() throws Exception;
    }

    public ImageLoader(Context context) {
        this(context,(client,asset,id)->client.resource(asset.assetId(),id));
    }
    ImageLoader(Context context,PhotoSource source) {
        photoSource=source;preferences=new PhotoCachePreferences(context);photos=new PhotoDiskCache(context,preferences);
        for(int i=0;i<downloadLocks.length;i++)downloadLocks[i]=new Object();
        int maxKb = (int)Math.max(1,preferences.effectiveMemoryBytes(Runtime.getRuntime().maxMemory())/1024);
        cache = new LruCache<>(maxKb) {
            @Override protected int sizeOf(String key, Bitmap bitmap) { return Math.max(1,bitmap.getByteCount() / 1024); }
        };
        diskDir = new File(context.getFilesDir(), "thumbnail-cache-v1");
        if (!diskDir.exists()) diskDir.mkdirs();
        File[] unfinished=diskDir.listFiles((dir,name)->name.endsWith(".part")&&System.currentTimeMillis()-new File(dir,name).lastModified()>86400000L);
        if(unfinished!=null)for(File file:unfinished)file.delete();
        executor.execute(()->{pruneDiskCache();photos.trim(preferences.thumbnailBytes(),preferences.previewBytes());});
    }

    public void load(NikkiSyncClient client, AssetSummary asset, ImageView target) {
        if(asset.isVideo()){cancelPhoto(target);showVideoPlaceholder(asset,target);return;}
        if(client==null)cancelPhoto(target);
        if(client!=null)loadPhoto(client,client.server(),asset,target,false,true);
        else{target.setTag(R.id.photo_source_asset_id,asset.assetId());target.setTag(R.id.photo_source_identity,"unpaired:"+asset.assetId());target.setTag("unpaired:"+asset.assetId());target.setImageDrawable(null);}
    }
    /** Adjacent pages need swipe pixels, not two speculative full downloads. */
    public void loadAdjacent(NikkiSyncClient client,AssetSummary asset,ImageView target){
        if(client==null||asset.isVideo()){load(client,asset,target);return;}
        if(cache.get("preview:"+PhotoCacheKey.preview(client.server(),asset))!=null
                ||PhotoCacheKey.resource(asset,false)==null)loadPreview(client,asset,target);
        else load(client,asset,target);
    }
    public void loadPreview(NikkiSyncClient client,AssetSummary asset,ImageView target){
        if(asset.isVideo()){cancelPhoto(target);showVideoPlaceholder(asset,target);return;}
        if(client==null)return;
        if(asset.fullPreviewResourceId()!=null){loadPhoto(client,client.server(),asset,target,true,true);return;}
        loadPhoto(null,client.server(),asset,target,true,false);
        Object expected=target.getTag();
        var binding=requests.current(target);
        if(binding==null)return;
        executor.execute(()->{
            BooleanSupplier active=()->binding.active()&&!closed&&networkAvailable&&shared(client.server(),asset);
            AssetSummary upgraded;
            try{
                upgraded=PhotoTransfer.withRetry(active,()->{},retry->
                    withFullPreview(asset,PhotoTransfer.network(()->client.asset(asset.assetId()))));
            }catch(Exception unavailable){
                upgraded=asset;
            }
            AssetSummary display=upgraded;
            main.post(()->{
                if(active.getAsBoolean()&&java.util.Objects.equals(expected,target.getTag()))
                    loadPhoto(client,client.server(),display,target,true,true);
            });
        });
    }
    static AssetSummary withFullPreview(AssetSummary asset,app.nikkisync.mobile.model.Models.AssetDetail detail){
        if(!asset.assetId().equals(detail.assetId()))return asset;
        var original=detail.originalStill();if(original==null||!original.mimeType().startsWith("image/"))return asset;
        return new AssetSummary(asset.assetId(),asset.type(),asset.state(),asset.capturedAt(),asset.uid(),asset.revision(),asset.width(),asset.height(),asset.hasMotion(),asset.hasMetadata(),
            asset.thumbnailResourceId(),asset.previewResourceId(),asset.gameVersion(),asset.gameVersionSource(),asset.thumbnailSha256(),asset.previewSha256(),original.resourceId(),original.sha256(),asset.mediaFingerprint());
    }
    public void loadOfflinePreview(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset,ImageView target){if(asset.isVideo()){cancelPhoto(target);showVideoPlaceholder(asset,target);return;}loadPhoto(null,server,asset,target,true,false);}
    public static void showVideoPlaceholder(AssetSummary asset,ImageView target){
        target.setTag("video:"+asset.assetId());target.setTag(R.id.photo_source_asset_id,asset.assetId());target.setTag(R.id.photo_source_identity,"video:"+asset.assetId());
        target.setScaleType(ImageView.ScaleType.CENTER_INSIDE);target.setImageResource(android.R.drawable.ic_media_play);
    }
    public PhotoCachePreferences preferences(){return preferences;}
    public OfflineProgress offlineProgress(){return offlineProgress;}
    public void offlineSnapshot(int cached,int total){if(!networkAvailable)offlineProgress=new OfflineProgress(cached,total,false,false,0);}
    public long effectiveMemoryMiB(){return cache.maxSize()/1024;}
    public void trimMemory(){cache.evictAll();}
    public void applyCacheLimits(Runnable complete){
        pauseOfflineCaching();cache.resize((int)Math.max(1,preferences.effectiveMemoryBytes(Runtime.getRuntime().maxMemory())/1024));
        executor.execute(()->{photos.trim(preferences.thumbnailBytes(),preferences.previewBytes());if(complete!=null&&!closed)main.post(complete);});
    }
    public synchronized void pauseOfflineCaching(){
        warmGeneration.incrementAndGet();
        requests.wake();
        warmSignature="";warmRetries=0;warmRetryAt=0;warmScheduled=0;
        HttpsURLConnection connection=warmConnection;
        if(connection!=null)requests.disconnect(connection,()->warmConnection==connection);
        OfflineProgress old=offlineProgress;offlineProgress=new OfflineProgress(old.cached,old.total,false,old.full,old.failed);
    }
    public synchronized void retryOfflineCaching(){pauseOfflineCaching();}
    /** Built once per published library. Mutable callers still get an isolated copy. */
    public static final class ThumbnailPlan {
        private final List<AssetSummary> photos;
        public ThumbnailPlan(List<AssetSummary> assets){
            var rows=new ArrayList<AssetSummary>(assets.size());
            for(var asset:assets)if(!asset.isVideo())rows.add(asset);
            photos=java.util.Collections.unmodifiableList(rows);
        }
        public int size(){return photos.size();}
    }
    public void warmThumbnails(NikkiSyncClient client,List<AssetSummary> assets,Consumer<OfflineProgress> listener){
        warmAlbum(client,new ThumbnailPlan(assets),listener);
    }
    private boolean sameThumbnails(NikkiSyncClient client,List<AssetSummary> assets){
        if(signatureAssets==assets)return true;
        if(signatureAssets.size()!=assets.size())return false;
        for(int i=0;i<assets.size();i++){
            var a=signatureAssets.get(i);var b=assets.get(i);
            if(a==b)continue;
            if(!a.assetId().equals(b.assetId()))return false;
            if(a.revision()==b.revision()
                    &&java.util.Objects.equals(a.thumbnailResourceId(),b.thumbnailResourceId())
                    &&java.util.Objects.equals(a.previewResourceId(),b.previewResourceId())
                    &&java.util.Objects.equals(a.thumbnailSha256(),b.thumbnailSha256())
                    &&java.util.Objects.equals(a.previewSha256(),b.previewSha256()))continue;
            if(!PhotoCacheKey.thumbnail(client.server(),a).equals(PhotoCacheKey.thumbnail(client.server(),b)))return false;
        }
        return true;
    }
    public synchronized void warmAlbum(NikkiSyncClient client,ThumbnailPlan plan,Consumer<OfflineProgress> listener){
        if(closed||client==null)return;
        List<AssetSummary> assets=plan.photos;
        String owner=client.server().serverId()+"\n"+client.server().tlsFingerprintSha256();
        if(!owner.equals(signatureOwner)||!sameThumbnails(client,assets))signatureVersion++;
        signatureAssets=assets;signatureOwner=owner;
        String signature=signatureVersion+":"+preferences.thumbnailMiB()+":"+preferences.automaticOffline();
        if(signature.equals(warmSignature)){
            if(warmScheduled==warmGeneration.get()||offlineProgress.running()||offlineProgress.full()||offlineProgress.failed()==0||warmRetries>=2||System.currentTimeMillis()<warmRetryAt)return;
            warmRetries++;
        }else warmRetries=0;
        warmSignature=signature;long ticket=warmGeneration.incrementAndGet();warmScheduled=ticket;
        requests.wake();
        List<AssetSummary> snapshot=assets;
        var pass=offlinePriority.pass(client.server(),snapshot);
        offlineExecutor.execute(()->{
            try{
            BooleanSupplier current=()->!closed&&ticket==warmGeneration.get();
            if(!current.getAsBoolean())return;
            boolean enabled=preferences.automaticOffline()&&networkAvailable;
            Set<String> counted=new java.util.HashSet<>();
            // With a settled viewport, serve a short burst before the first library-wide disk inventory.
            int inventoryAfter=enabled&&pass.prioritized()?OfflinePriority.BURST:0;
            int visited=0;boolean inventoried=false;
            long started=System.nanoTime();
            int count=0,failed=0;boolean full=false;
            long last=0;
            while(pass.hasNext()||!inventoried){
                if(!current.getAsBoolean())return;
                if(!inventoried&&(visited>=inventoryAfter||!pass.hasNext()||System.nanoTime()-started>=500_000_000L)){
                    inventoried=true;
                    counted.clear();
                    for(var item:cachedAssets(client.server(),snapshot,current))counted.add(item.assetId());
                    if(!current.getAsBoolean())return;
                    count=counted.size();
                    publishWarm(ticket,new OfflineProgress(count,snapshot.size(),enabled&&pass.hasNext(),false,failed),listener);
                    if(!enabled||!pass.hasNext())return;
                }
                try{if(!requests.awaitBackgroundTurn(current)||!networkAvailable)return;}
                catch(InterruptedException stopped){Thread.currentThread().interrupt();return;}
                AssetSummary asset=pass.next();visited++;
                if(!shared(client.server(),asset))continue;
                if(photos.thumbnail(client.server(),asset).isFile()||photos.pinned(client.server(),asset).isFile()){if(counted.add(asset.assetId()))count++;continue;}
                try{
                    if(!photos.thumbnailRoom()){full=true;break;}
                    if(!ensureThumbnail(client,client.server(),asset,false,ticket,true,null)){full=true;break;}
                    if(counted.add(asset.assetId()))count++;
                }catch(Exception|OutOfMemoryError error){if(error instanceof OutOfMemoryError)cache.evictAll();if(ticket!=warmGeneration.get()||!networkAvailable)break;failed++;}
                long now=System.currentTimeMillis();if(inventoried&&now-last>=500){last=now;publishWarm(ticket,new OfflineProgress(count,snapshot.size(),true,false,failed),listener);}
            }
            if(current.getAsBoolean())count=cachedAssets(client.server(),snapshot,current).size();
            publishWarm(ticket,new OfflineProgress(count,snapshot.size(),false,full,failed),listener);
            }catch(OutOfMemoryError pressure){
                cache.evictAll();OfflineProgress last=offlineProgress;
                publishWarm(ticket,new OfflineProgress(Math.min(last.cached(),snapshot.size()),snapshot.size(),false,false,Math.max(1,last.failed())),listener);
            }finally{if(warmScheduled==ticket)warmScheduled=0;}
        });
    }
    private void publishWarm(long ticket,OfflineProgress progress,Consumer<OfflineProgress> listener){
        if(closed||ticket!=warmGeneration.get())return;if(!progress.running()&&progress.failed()>0)warmRetryAt=System.currentTimeMillis()+30000;offlineProgress=progress;
        if(listener!=null)main.post(()->{if(!closed&&ticket==warmGeneration.get())listener.accept(progress);});
    }
    private void loadPhoto(NikkiSyncClient client,app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset,ImageView target,boolean preview,boolean allowNetwork){
        if(allowNetwork&&!shared(server,asset)){loadPhoto(null,server,asset,target,preview,false);return;}
        if(closed)return;
        String identity=server.serverId()+":"+server.tlsFingerprintSha256()+":"+asset.assetId();
        String thumbnailKey="thumbnail:"+PhotoCacheKey.thumbnail(server,asset);
        String key=preview?"preview:"+PhotoCacheKey.preview(server,asset):thumbnailKey;
        boolean same=identity.equals(target.getTag(R.id.photo_source_identity));boolean bound=key.equals(target.getTag())&&target.getDrawable()!=null;
        var existing=requests.current(target);
        if(key.equals(target.getTag())&&existing!=null&&existing.runningFor(client))return;
        var binding=requests.bind(target,client);
        target.setTag(R.id.photo_source_asset_id,asset.assetId());target.setTag(R.id.photo_source_identity,identity);target.setTag(key);
        Bitmap memory=cache.get(key);if(memory!=null){target.setImageBitmap(memory);return;}
        if(bound&&!preview)return;
        if(!same)target.setImageDrawable(null);
        if(preview&&target.getDrawable()==null){
            Bitmap thumbnail=cache.get(thumbnailKey);
            if(thumbnail!=null)target.setImageBitmap(thumbnail);
        }
        requests.submit(binding,preview?previewExecutor:executor,preview,()->{
            try{
                if(!binding.active()||closed)return;
                if(allowNetwork&&!shared(server,asset))return;
                if(!shared(server,asset)){
                    Bitmap pin=photos.pinned(server,asset).isFile()?photos.readThumbnail(server,asset):null;
                    if(pin==null){File old=pinnedFile(assetKey(server,asset));if(old.isFile())pin=decodeDisplayFile(old);}
                    if(pin!=null)show(target,key,pin,binding::active);return;
                }
                BooleanSupplier active=()->binding.active()&&!closed&&shared(server,asset);
                try(var slot=requests.retain(thumbnailKey)){synchronized(slot){
                    if(!active.getAsBoolean())return;
                    Bitmap bitmap=cache.get(key);if(bitmap!=null){show(target,key,bitmap,active);return;}
                    bitmap=preview?photos.readPreview(server,asset):photos.readThumbnail(server,asset);
                    if(bitmap==null){
                        ensureLocalThumbnail(server,asset,true);
                        if(preview){
                            Bitmap small=cache.get(thumbnailKey);
                            if(small==null)small=photos.readThumbnail(server,asset);
                            if(small!=null&&!bound)show(target,key,small,active);
                            bitmap=photos.readPreview(server,asset);
                            if(bitmap==null&&allowNetwork&&networkAvailable&&client!=null){
                                try {
                                    File temp=downloadPhoto(client,asset,true,0,binding);
                                    try {
                                        if(!shared(server,asset))return;
                                        photos.storePreview(server,asset,temp,()->shared(server,asset));
                                         if(!photos.thumbnail(server,asset).isFile())
                                             try{photos.storeThumbnail(server,asset,temp,true,()->shared(server,asset));}
                                             catch(IOException unavailable){/* The full preview has already been cached. */}
                                        bitmap=photos.readPreview(server,asset);
                                    }finally{temp.delete();}
                                }catch(IOException unavailable){
                                    if(!bound&&small==null&&!java.util.Objects.equals(PhotoCacheKey.resource(asset,false),PhotoCacheKey.resource(asset,true))
                                            &&networkAvailable&&active.getAsBoolean()&&ensureThumbnail(client,server,asset,true,0,false,binding)){
                                        Bitmap fallback=photos.readThumbnail(server,asset);
                                        if(fallback!=null)show(target,key,fallback,active);
                                    }
                                    return;
                                }
                            }
                        }else{
                            bitmap=photos.readThumbnail(server,asset);
                            if(bitmap==null&&allowNetwork&&networkAvailable&&client!=null&&active.getAsBoolean()){ensureThumbnail(client,server,asset,true,0,true,binding);bitmap=photos.readThumbnail(server,asset);}
                        }
                    }
                    if(bitmap!=null){if(!active.getAsBoolean())return;cache.put(key,bitmap);show(target,key,bitmap,active);}
                }}
            }catch(OutOfMemoryError pressure){cache.evictAll();}
            catch(Exception ignored){/* The cached small still stays visible if a preview cannot be reached. */}
        });
    }
    private void show(ImageView target,String key,Bitmap bitmap,BooleanSupplier active){
        main.post(()->{if(!closed&&active.getAsBoolean()&&key.equals(target.getTag()))target.setImageBitmap(bitmap);});
    }
    private boolean ensureThumbnail(NikkiSyncClient client,app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset,boolean evict,long ticket,boolean allowOriginal,PhotoRequests.Binding binding)throws Exception{
        if(!shared(server,asset))throw new java.io.IOException("Photo outside shared library");
        try(var slot=requests.retain("thumbnail:"+PhotoCacheKey.thumbnail(server,asset))){synchronized(slot){
            if(!shared(server,asset)||closed||(ticket!=0&&ticket!=warmGeneration.get()))return false;
            if(photos.thumbnail(server,asset).isFile()||photos.pinned(server,asset).isFile())return true;
            if(ensureLocalThumbnail(server,asset,evict))return true;
            try {
                return downloadThumbnail(client,server,asset,evict,ticket,false,binding);
            } catch (IOException unavailable) {
                // The original has its own resource ID and verified content hash.
                // Resize it into the small cache so future visits stay offline.
                if(!allowOriginal||asset.fullPreviewResourceId()==null
                        ||java.util.Objects.equals(PhotoCacheKey.resource(asset,false),PhotoCacheKey.resource(asset,true))
                        ||closed||!networkAvailable||!shared(server,asset)||Thread.currentThread().isInterrupted()
                        ||(binding!=null&&!binding.active())||(ticket!=0&&ticket!=warmGeneration.get()))throw unavailable;
                return downloadThumbnail(client,server,asset,evict,ticket,true,binding);
            }
        }}
    }
    private boolean downloadThumbnail(NikkiSyncClient client,app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset,boolean evict,long ticket,boolean original,PhotoRequests.Binding binding)throws Exception{
        File temp=downloadPhoto(client,asset,original,ticket,binding);
        try {
            if(!shared(server,asset))throw new IOException("Photo outside shared library");
            BooleanSupplier current=()->!closed&&shared(server,asset)&&(ticket==0||ticket==warmGeneration.get());
            boolean stored=photos.storeThumbnail(server,asset,temp,evict,current);
            // If a grid miss forced a verified original transfer, keep its display-size derivative too.
            if(stored&&original&&ticket==0&&PhotoCacheKey.contentHash(asset,true)!=null&&current.getAsBoolean()){
                try{photos.storePreview(server,asset,temp,current);}catch(IOException ignored){/* Small cache already committed. */}
            }
            return stored;
        } finally {temp.delete();}
    }
    private boolean ensureLocalThumbnail(app.nikkisync.mobile.model.Models.PairedServer server,AssetSummary asset,boolean evict)throws Exception{
        if(photos.thumbnail(server,asset).isFile()||photos.pinned(server,asset).isFile())return true;
        File large=photos.preview(server,asset);
        if(large.isFile())try{return photos.storeThumbnail(server,asset,large,evict,()->shared(server,asset));}
        catch(IOException unavailable){/* A bad cached preview must not block a fresh thumbnail. */}
        File legacy=diskFile(assetKey(server,asset));if(!legacy.isFile())legacy=pinnedFile(assetKey(server,asset));if(!legacy.isFile())return false;
        // Migrate only the exact old revision, and validate a known source hash before trusting it.
        String expected=PhotoCacheKey.contentHash(asset,false);if(expected!=null&&!expected.equals(fileHash(legacy)))return false;
        try {
            if(!photos.storeThumbnail(server,asset,legacy,evict,()->shared(server,asset)))return false;
        } catch(IOException unavailable){return false;}
        if(java.util.Objects.equals(PhotoCacheKey.resource(asset,false),PhotoCacheKey.resource(asset,true)))
            try{photos.storePreview(server,asset,legacy,()->shared(server,asset));}catch(IOException unavailable){/* Thumbnail is already available. */}
        // Keep bounded v1 entries for older organizer/favorite snapshots, whose keys lack content hashes.
        // They age out under the existing legacy budget; a migration never erases a pending preview.
        return true;
    }
    private File downloadPhoto(NikkiSyncClient client,AssetSummary asset,boolean preview,long ticket,PhotoRequests.Binding binding)throws Exception{
        String resource=PhotoCacheKey.resource(asset,preview);
        if(resource==null)throw new IOException("No photo resource");
        BooleanSupplier active=()->(binding==null||binding.active())&&!closed&&shared(client.server(),asset)
                &&(ticket==0||(networkAvailable&&ticket==warmGeneration.get()));
        var spec = new PhotoTransfer.Spec(PhotoCacheKey.contentHash(asset, preview), -1,
                256L * 1024 * 1024, preview ? 60_000 : 30_000, false);
        File temp = File.createTempFile("photo-download-", ".part", diskDir);
        boolean completed = false;
        try {
            PhotoTransfer.download(() -> {
                HttpsURLConnection connection = photoSource.open(client, asset, resource);
                if(binding!=null)binding.register(connection);
                if(ticket!=0){
                    warmConnection=connection;
                    if(!active.getAsBoolean()){
                        connection.disconnect();
                        throw new java.io.InterruptedIOException("Warm transfer cancelled");
                    }
                }
                connection.setConnectTimeout(3000);connection.setReadTimeout(8000);
                return connection;
            }, spec, active, "下载照片预览", TaskProgress.NONE, connection -> {}, () -> new FileOutputStream(temp));
            completed = true;
            return temp;
        } finally {
            // Only the single offline cache executor registers a warm connection.
            if (ticket != 0) warmConnection = null;
            if(binding!=null)binding.clearConnection();
            if (!completed) temp.delete();
        }
    }
    private static String fileHash(File file)throws Exception{MessageDigest digest=MessageDigest.getInstance("SHA-256");try(InputStream in=new FileInputStream(file)){byte[] buffer=new byte[65536];int n;while((n=in.read(buffer))!=-1)digest.update(buffer,0,n);}return hex(digest.digest());}
    private static String hex(byte[] bytes){char[] digits="0123456789abcdef".toCharArray(),out=new char[bytes.length*2];for(int i=0;i<bytes.length;i++){out[2*i]=digits[(bytes[i]&255)>>>4];out[2*i+1]=digits[bytes[i]&15];}return new String(out);}

    public void loadClothingThumbnail(NikkiSyncClient client, String assetId, String clothingId, String cacheVersion, ImageView target) {
        loadClothingThumbnail(client,null,assetId,clothingId,cacheVersion,target);
    }

    public void loadClothingThumbnail(NikkiSyncClient client, app.nikkisync.mobile.model.Models.PairedServer rememberedServer, String assetId, String clothingId, String cacheVersion, ImageView target) {
        String key = ClothingCacheKey.of(client==null?rememberedServer:client.server(),assetId,clothingId,cacheVersion);
        loadNetwork(key, target, () -> {if(client==null)throw new IllegalStateException("Offline icon is not cached");return client.clothingThumbnail(assetId, clothingId);}, () -> showClothingPlaceholder(target));
    }

    private void loadNetwork(String key, ImageView target, ConnectionFactory connectionFactory, Runnable onFailure) {
        boolean same=key.equals(target.getTag())&&target.getDrawable()!=null;
        target.setTag(key);
        Bitmap cached = cache.get(key);
        if (cached != null) { target.setImageBitmap(cached); return; }
        if(same)return;
        target.setImageDrawable(null);
        executor.execute(() -> {
            synchronized(downloadLocks[(key.hashCode()&0x7fffffff)%downloadLocks.length]) {
            HttpsURLConnection connection = null;
            File temp=null;
            try {
                Bitmap memory=cache.get(key);
                if(memory!=null) {main.post(()->{if(key.equals(target.getTag()))target.setImageBitmap(memory);});return;}
                File disk = diskFile(key);
                if(!disk.isFile()&&pinnedFile(key).isFile())disk=pinnedFile(key);
                if (disk.isFile()) {
                    Bitmap bitmap;
                    bitmap = decodeDisplayFile(disk);
                    if (bitmap != null) {
                        disk.setLastModified(System.currentTimeMillis());
                        cache.put(key, bitmap);
                        main.post(() -> { if (key.equals(target.getTag())) target.setImageBitmap(bitmap); });
                        return;
                    }
                    disk.delete();
                }
                if(!networkAvailable)throw new IllegalStateException("Offline");
                connection = connectionFactory.open();
                int responseCode = connection.getResponseCode();
                if (responseCode != 200) throw new IllegalStateException("image request HTTP " + responseCode);
                Bitmap bitmap;
                temp = File.createTempFile("ui-", ".part", diskDir);
                try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(temp)) {
                    byte[] buffer = new byte[64 * 1024]; int read;
                    while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
                }
                bitmap = decodeDisplayFile(temp);
                if (bitmap == null) { temp.delete(); throw new IllegalStateException("image decode failed"); }
                publishExportThumbnail(temp,disk);
                cache.put(key, bitmap);
                main.post(() -> { if (key.equals(target.getTag())) target.setImageBitmap(bitmap); });
                diskFileAdded(disk.length());
            } catch (Exception ignored) {
                if (onFailure != null) main.post(() -> { if (key.equals(target.getTag())) onFailure.run(); });
            } finally {
                if (connection != null) connection.disconnect();
                if(temp!=null)temp.delete();
            }
            }
        });
    }

    /** Keep a failed clothing image visible and diagnosable instead of leaving an empty grey tile. */
    private void showClothingPlaceholder(ImageView target) {
        final int size = 128;
        Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        canvas.drawColor(Color.rgb(236, 232, 228));
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setColor(Color.rgb(112, 105, 100));
        paint.setTextAlign(Paint.Align.CENTER);
        paint.setTextSize(25f);
        canvas.drawText("暂无图", size / 2f, size / 2f + 9f, paint);
        target.setImageBitmap(bitmap);
    }

    private File diskFile(String key) throws Exception {
        return diskFile(diskDir, key);
    }

    private static File diskFile(File directory, String key) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(key.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        StringBuilder name = new StringBuilder(64);
        for (byte b : hash) name.append(String.format("%02x", b));
        return new File(directory, name + ".img");
    }

    /** Worker-thread export path. Returns an independently owned, bounded bitmap, including offline cache hits. */
    public static Bitmap readClothingForExport(Context context, NikkiSyncClient client,
                                               String assetId, String clothingId, String version) {
        return readClothingForExport(context, client, assetId, clothingId, version,
                android.os.SystemClock.elapsedRealtime() + 12000);
    }

    public static Bitmap readClothingForExport(Context context, NikkiSyncClient client,
                                               String assetId, String clothingId, String version, long deadline) {
        if (clothingId == null || clothingId.isBlank()) return null;
        HttpsURLConnection connection = null;
        File temp = null;
        try {
            File dir = new File(context.getFilesDir(), "thumbnail-cache-v1");
            dir.mkdirs();
            File disk = diskFile(dir, ClothingCacheKey.of(client==null?null:client.server(),assetId,clothingId,version));
            Bitmap cached = decodeExportThumbnail(disk);
            if (cached != null) return cached;
            if (client == null || android.os.SystemClock.elapsedRealtime() >= deadline) return null;
            connection = client.clothingThumbnail(assetId, clothingId);
            connection.setConnectTimeout((int) Math.max(1, Math.min(1500, deadline - android.os.SystemClock.elapsedRealtime())));
            connection.setReadTimeout((int) Math.max(1, Math.min(2500, deadline - android.os.SystemClock.elapsedRealtime())));
            if (connection.getResponseCode() != 200) return null;
            // Unique temporary files cannot collide with the UI loader's .part file.
            temp = File.createTempFile("share-", ".tmp", dir);
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(temp)) {
                copyExportThumbnail(input, output, deadline, android.os.SystemClock::elapsedRealtime);
            }
            Bitmap bitmap = decodeExportThumbnail(temp);
            if (bitmap != null) {
                try { publishExportThumbnail(temp, disk); } catch (Exception ignored) { /* Export can use decoded pixels. */ }
            }
            return bitmap;
        } catch (Exception ignored) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
            if (temp != null) temp.delete();
        }
    }

    static void publishExportThumbnail(File temp, File disk) throws java.io.IOException {
        // Same-directory atomic replacement also repairs corrupt old entries without exposing partial data.
        try {
            java.nio.file.Files.move(temp.toPath(), disk.toPath(),
                    java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        } catch (java.nio.file.FileSystemException unsupportedReplacement) {
            // Windows-hosted native tests/filesystems may not support atomic replacement.
            // Move a complete validated file, never copy bytes into an entry readers can see.
            java.nio.file.Files.move(temp.toPath(), disk.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
    }

    static void copyExportThumbnail(InputStream input, java.io.OutputStream output, long deadline,
                                    java.util.function.LongSupplier clock) throws java.io.IOException {
        byte[] buffer = new byte[8192];
        int total = 0;
        while (true) {
            if (clock.getAsLong() >= deadline) throw new java.io.IOException("thumbnail export deadline exceeded");
            int read = input.read(buffer);
            if (clock.getAsLong() >= deadline) throw new java.io.IOException("thumbnail export deadline exceeded");
            if (read == -1) return;
            total += read;
            if (total > 4 * 1024 * 1024) throw new java.io.IOException("thumbnail exceeds export limit");
            output.write(buffer, 0, read);
        }
    }

    private static Bitmap decodeExportThumbnail(File file) throws java.io.IOException {
        if (!file.isFile()) return null;
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream input = new FileInputStream(file)) { BitmapFactory.decodeStream(input, null, bounds); }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / options.inSampleSize > 512) options.inSampleSize *= 2;
        try (InputStream input = new FileInputStream(file)) { return BitmapFactory.decodeStream(input, null, options); }
    }

    private synchronized void diskFileAdded(long bytes) {
        if(diskBytes>=0)diskBytes+=bytes;
        pruneDiskCache();
    }

    private synchronized void pruneDiskCache() {
        if(diskBytes>=0&&diskBytes<=MAX_DISK_CACHE_BYTES)return;
        File[] files = diskDir.listFiles((dir, name) -> name.endsWith(".img"));
        if (files == null) return;
        long total = 0; for (File file : files) total += file.length();
        diskBytes=total;
        if (total <= MAX_DISK_CACHE_BYTES) return;
        Arrays.sort(files, Comparator.comparingLong(File::lastModified));
        for (File file : files) {
            if (total <= MAX_DISK_CACHE_BYTES) break;
            long size = file.length(); if (file.delete()) total -= size;
        }
        diskBytes=total;
    }

    public void shutdown() { closed=true;pauseOfflineCaching();requests.shutdown();offlineExecutor.shutdownNow();previewExecutor.shutdownNow();executor.shutdownNow();cache.evictAll(); }
}
