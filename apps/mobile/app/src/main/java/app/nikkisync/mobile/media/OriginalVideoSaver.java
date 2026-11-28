package app.nikkisync.mobile.media;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.model.Models.MediaResource;
import app.nikkisync.mobile.net.NikkiSyncClient;
import app.nikkisync.mobile.util.Hex;
import app.nikkisync.mobile.util.TaskProgress;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.security.MessageDigest;
import javax.net.ssl.HttpsURLConnection;

/** A separate, byte-preserving MP4 save; never changes the LIVE export or its rotation. */
public final class OriginalVideoSaver {
    private OriginalVideoSaver() {}

    public static Uri save(Context context,NikkiSyncClient client,AssetSummary asset,TaskProgress progress) throws Exception {
        progress.update("读取原视频信息",0,0);
        MediaResource motion=client.asset(asset.assetId()).motionResource();
        if(motion==null)throw new IOException("这张照片没有原始动态视频");
        return saveDownload(context.getContentResolver(),motion,()->client.resource(asset.assetId(),motion.resourceId()),progress);
    }

    static Uri saveDownload(ContentResolver resolver, MediaResource motion,
                            PhotoTransfer.Request<HttpsURLConnection> request, TaskProgress progress) throws Exception {
        Uri[] pendingUri = {null};
        try {
            if(!"video/mp4".equals(motion.mimeType())||motion.sizeBytes()<=0)throw new IOException("原视频资源不是有效 MP4");
            String name=motion.fileName()==null?"NikkiSync_original.mp4":motion.fileName().replaceAll("[/\\\\]","_");
            var download = PhotoTransfer.download(request, PhotoTransfer.Spec.source(motion), () -> true,
                    "下载并保存原视频", progress, connection -> {}, () -> {
                if (pendingUri[0] == null) {
                    ContentValues pending = new ContentValues();
                    pending.put(MediaStore.MediaColumns.DISPLAY_NAME,
                            name.toLowerCase(java.util.Locale.ROOT).endsWith(".mp4") ? name : name + ".mp4");
                    pending.put(MediaStore.MediaColumns.MIME_TYPE, "video/mp4");
                    pending.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_MOVIES+"/NikkiSync");
                    pending.put(MediaStore.MediaColumns.IS_PENDING, 1);
                    pendingUri[0] = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, pending);
                    if (pendingUri[0] == null) throw new IOException("系统相册无法创建原视频");
                }
                return resolver.openOutputStream(pendingUri[0], "wt");
            });
            Uri uri = pendingUri[0];
            long received = download.size();
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[128 * 1024];
            // Read back the actual stored file before publishing, not just the network buffer.
            progress.update("核对相册原视频",0,received);long stored=0;
            try(InputStream input=resolver.openInputStream(uri)) {
                if(input==null)throw new IOException("系统相册无法读取已写入的视频");
                int n;while((n=input.read(buffer))!=-1){checkCancelled();stored+=n;digest.update(buffer,0,n);}
            }
            if(stored!=received||!download.sha256().equals(Hex.lower(digest.digest())))
                throw new IOException("相册写入的视频与原视频不一致，已取消保存");
            checkCancelled();ContentValues ready=new ContentValues();ready.put(MediaStore.MediaColumns.IS_PENDING,0);
            if(resolver.update(uri,ready,null,null)!=1)throw new IOException("系统相册未完成原视频保存");
            progress.update("保存完成",1,1);return uri;
        } catch(Exception error) {
            if(pendingUri[0]!=null)try{resolver.delete(pendingUri[0],null,null);}catch(Exception cleanup){error.addSuppressed(cleanup);}
            throw error;
        }
    }
    private static void checkCancelled() throws InterruptedIOException {
        if(Thread.currentThread().isInterrupted())throw new InterruptedIOException("原视频保存已取消");
    }
}
