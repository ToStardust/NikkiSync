package app.nikkisync.mobile.media.live;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.Size;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.effect.MatrixTransformation;
import androidx.media3.effect.ScaleAndRotateTransformation;
import androidx.media3.transformer.Composition;
import androidx.media3.transformer.EditedMediaItem;
import androidx.media3.transformer.Effects;
import androidx.media3.transformer.ExportException;
import androidx.media3.transformer.ExportResult;
import androidx.media3.transformer.ProgressHolder;
import androidx.media3.transformer.TransformationRequest;
import androidx.media3.transformer.Transformer;
import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.IntConsumer;

/** Physical, paired-media rotation. Worker-thread API; Transformer stays on its own application Looper. */
@UnstableApi
public final class LivePhotoRotation {
    public record Output(File image,File video,VideoFacts videoFacts,Integer desktopCoverFrame){}
    private record RotatedVideo(File file, VideoFacts facts, Integer desktopCoverFrame) {}
    public static final class Failure extends IOException {
        private final String code;

        Failure(String code, String stage, Throwable cause) {
            super(code + " · " + stage, cause);
            this.code = code;
        }

        public String videoCodecDiagnostic(int clockwise) {
            String report = RotationDecoderRetry.diagnostic(this, clockwise);
            for (Throwable error : getSuppressed()) {
                if (error instanceof DesktopVideoRotation.Failure desktop) {
                    if (report == null) report = "旋转 " + clockwise + "°\n" + getMessage();
                    return report + "\n电脑端兜底  " + desktop.getMessage();
                }
            }
            return report;
        }
    }
    private LivePhotoRotation(){}

    /** Standalone MP4 uses the same physical rotation and track validation as LIVE, without downloading a cover. */
    public static File rotateVideoOnly(Context context,File video,int clockwise,File directory,
                                      AtomicBoolean cleanupSafe,IntConsumer progress)throws IOException{
        return rotateVideoOnly(context,video,clockwise,directory,cleanupSafe,progress,null);
    }

    public static File rotateVideoOnly(Context context,File video,int clockwise,File directory,
                                      AtomicBoolean cleanupSafe,IntConsumer progress,DesktopVideoRotation.Fallback desktop)throws IOException{
        int degrees=QuarterTurn.normalize(clockwise);
        if(degrees==0)return video;
        if(Looper.myLooper()==Looper.getMainLooper())throw new IllegalStateException("视频旋转不能阻塞 UI 线程");
        VideoFacts before=readForRotation(video);
        return rotateAndVerify(context,video,degrees,directory,cleanupSafe,progress,before,desktop).file();
    }

    public static Output rotate(Context context,File image,File video,int clockwise,File directory,
                                AtomicBoolean cleanupSafe,IntConsumer progress)throws IOException{
        int degrees=QuarterTurn.normalize(clockwise);
        if(degrees==0)return new Output(image,video,VideoFacts.read(video),null); // No re-encode or metadata rewrite.
        return rotate(context,image,video,degrees,directory,cleanupSafe,progress,readForRotation(video),null);
    }

    static Output rotate(Context context,File image,File video,int degrees,File directory,
                         AtomicBoolean cleanupSafe,IntConsumer progress,VideoFacts before,
                         DesktopVideoRotation.Fallback desktop)throws IOException{
        if(degrees==0)return new Output(image,video,before,null);
        if(Looper.myLooper()==Looper.getMainLooper())throw new IllegalStateException("Live 旋转不能阻塞 UI 线程");
        if(before.hdr())throw new Failure("LR-HDR","HDR 视频不支持旋转",null);
        File rotatedImage=new File(directory,"rotated.jpg");
        try {
            rotateJpeg(image,rotatedImage,degrees);
        } catch(InterruptedIOException cancelled) {
            throw cancelled;
        } catch(IOException failure) {
            throw new Failure("LR-COVER","旋转封面失败",failure);
        }
        RotatedVideo rotated=rotateAndVerify(context,video,degrees,directory,cleanupSafe,progress,before,desktop);
        return new Output(rotatedImage,rotated.file(),rotated.facts(),rotated.desktopCoverFrame());
    }

    private static RotatedVideo rotateAndVerify(Context context, File source, int degrees, File directory,
        AtomicBoolean cleanupSafe, IntConsumer progress, VideoFacts before, DesktopVideoRotation.Fallback desktop)
        throws IOException {
        if (before.hdr()) throw new Failure("LR-HDR","HDR 视频不支持旋转",null);
        return withDesktopFallback(cleanupSafe, () -> {
            RotationVideoSupport.requireSupported(before,degrees);
            File output=rotateVideo(context,source,new File(directory,"rotated.mp4"),degrees,cleanupSafe,progress);
            return new RotatedVideo(output,verifyOutput(before,output,degrees),null);
        }, desktop == null ? null : () -> {
            File output = new File(directory,"rotated-desktop.mp4");
            Integer frame = desktop.rotate(source,output,degrees);
            VideoFacts facts = verifyOutput(before,output,degrees);
            if (frame != null && (frame < 0 || frame >= facts.sampleTimesUs().size())) {
                throw new DesktopVideoRotation.Failure("电脑端实况封面帧不在视频范围内");
            }
            return new RotatedVideo(output,facts,frame);
        });
    }

    @FunctionalInterface
    interface RotationAttempt<T> {
        T run() throws IOException;
    }

    static <T> T withDesktopFallback(AtomicBoolean cleanupSafe, RotationAttempt<T> phone, RotationAttempt<T> desktop)
        throws IOException {
        try {
            return phone.run();
        } catch (Failure failure) {
            boolean eligible = switch (failure.code) {
                case "3001","3002","3003","4001","4002","4003","LR-FORMAT","LR-CODECS","LR-VERIFY" -> true;
                default -> false;
            };
            if (desktop == null || !eligible || !cleanupSafe.get() || Thread.currentThread().isInterrupted()) throw failure;
            try {
                return desktop.run();
            } catch (InterruptedIOException cancelled) {
                throw cancelled;
            } catch (IOException error) {
                failure.addSuppressed(error instanceof DesktopVideoRotation.Failure ? error
                    : new DesktopVideoRotation.Failure("电脑端旋转结果未通过校验"));
                throw failure;
            }
        }
    }

    static VideoFacts readForRotation(File video)throws IOException {
        try {
            return VideoFacts.read(video);
        } catch(InterruptedIOException cancelled) {
            throw cancelled;
        } catch(IOException failure) {
            throw new Failure("LR-INPUT","读取原视频失败",failure);
        }
    }

    private static VideoFacts verifyOutput(VideoFacts before,File video,int degrees)throws IOException {
        try {
            VideoFacts after=VideoFacts.read(video);
            before.verifyRotated(after,degrees);
            return after;
        } catch(InterruptedIOException cancelled) {
            throw cancelled;
        } catch(IOException failure) {
            throw new Failure("LR-VERIFY","旋转视频校验失败",failure);
        }
    }

    static Failure exportFailure(ExportException failure) {
        var codec = failure.codecInfo;
        String media = codec != null && !codec.isVideo ? "音频" : "视频";
        String stage = switch(failure.errorCode) {
            case ExportException.ERROR_CODE_DECODER_INIT_FAILED -> media + "解码初始化失败";
            case ExportException.ERROR_CODE_DECODING_FAILED -> media + "解码失败";
            case ExportException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED -> media + "解码格式不支持";
            case ExportException.ERROR_CODE_ENCODER_INIT_FAILED -> media + "编码初始化失败";
            case ExportException.ERROR_CODE_ENCODING_FAILED -> media + "编码失败";
            case ExportException.ERROR_CODE_ENCODING_FORMAT_UNSUPPORTED -> media + "编码格式不支持";
            case ExportException.ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED -> "旋转画面处理失败";
            case ExportException.ERROR_CODE_AUDIO_PROCESSING_FAILED -> "音频处理失败";
            case ExportException.ERROR_CODE_MUXING_FAILED, ExportException.ERROR_CODE_MUXING_TIMEOUT -> "合成旋转视频失败";
            default -> codec == null ? "视频旋转失败" : media + (codec.isDecoder ? "解码失败" : "编码失败");
        };
        return new Failure(Integer.toString(failure.errorCode),stage,failure);
    }

    static void rotateJpeg(File input,File output,int clockwise)throws IOException{
        Bitmap rotated=null;
        try{
            if(!LosslessJpegRotation.tryRotate(input,output,clockwise)){
                Runtime runtime=Runtime.getRuntime();long available=runtime.maxMemory()-(runtime.totalMemory()-runtime.freeMemory());
                rotated=TiledJpegRotation.decode(input,clockwise,available);
                try(OutputStream out=Files.newOutputStream(output.toPath(),StandardOpenOption.CREATE_NEW,StandardOpenOption.WRITE)){
                    if(!rotated.compress(Bitmap.CompressFormat.JPEG,100,out))throw new IOException("Live 封面 JPEG 编码失败");
                }
            }
            BitmapFactory.Options bounds=new BitmapFactory.Options();bounds.inJustDecodeBounds=true;BitmapFactory.decodeFile(output.getAbsolutePath(),bounds);
            if(bounds.outWidth<=0||bounds.outHeight<=0)throw new IOException("Live 旋转封面尺寸校验失败");
            ExifInterface old=new ExifInterface(input),fresh=new ExifInterface(output);
            for(String tag:new String[]{ExifInterface.TAG_DATETIME,ExifInterface.TAG_DATETIME_ORIGINAL,ExifInterface.TAG_DATETIME_DIGITIZED,
                ExifInterface.TAG_MAKE,ExifInterface.TAG_MODEL,ExifInterface.TAG_IMAGE_DESCRIPTION,ExifInterface.TAG_ARTIST,
                ExifInterface.TAG_COPYRIGHT,ExifInterface.TAG_SUBSEC_TIME_ORIGINAL,"OffsetTimeOriginal"}){
                String value=old.getAttribute(tag);if(value!=null)fresh.setAttribute(tag,value);
            }
            fresh.setAttribute(ExifInterface.TAG_ORIENTATION,Integer.toString(ExifInterface.ORIENTATION_NORMAL));
            fresh.setAttribute(ExifInterface.TAG_IMAGE_WIDTH,Integer.toString(bounds.outWidth));
            fresh.setAttribute(ExifInterface.TAG_IMAGE_LENGTH,Integer.toString(bounds.outHeight));
            fresh.setAttribute("PixelXDimension",Integer.toString(bounds.outWidth));fresh.setAttribute("PixelYDimension",Integer.toString(bounds.outHeight));
            fresh.setAttribute(ExifInterface.TAG_SOFTWARE,"NikkiSync Live rotation");fresh.saveAttributes();
        }catch(IOException e){throw e;}catch(RuntimeException e){throw new IOException("Live 封面旋转失败："+e.getMessage(),e);}
        finally{if(rotated!=null)rotated.recycle();}
    }

    /** Avoid Media3 1.8.0's ScaleAndRotateTransformation -> muxer-metadata-only optimization. */
    private static final class PixelRotation implements MatrixTransformation {
        private final ScaleAndRotateTransformation delegate;
        PixelRotation(int clockwise){delegate=new ScaleAndRotateTransformation.Builder().setRotationDegrees(QuarterTurn.counterClockwise(clockwise)).build();}
        @Override public Size configure(int width,int height){return delegate.configure(width,height);}
        @Override public Matrix getMatrix(long presentationTimeUs){return delegate.getMatrix(presentationTimeUs);}
        @Override public boolean isNoOp(int width,int height){return false;}
    }

    private static File rotateVideo(Context context,File input,File output,int clockwise,
                                    AtomicBoolean cleanupSafe,IntConsumer progress)throws IOException{
        return RotationDecoderRetry.export(output,cleanupSafe,(destination,failedDecoder)->{
            if (failedDecoder!=null) progress.accept(0);
            rotateVideoAttempt(context,input,destination,clockwise,cleanupSafe,progress,failedDecoder);
        });
    }

    private static void rotateVideoAttempt(Context context,File input,File output,int clockwise,
        AtomicBoolean cleanupSafe,IntConsumer progress,String failedDecoder)throws IOException{
        HandlerThread thread=new HandlerThread("NikkiSync-Live-rotation");thread.start();Handler handler=new Handler(thread.getLooper());
        CompletableFuture<Void> complete=new CompletableFuture<>();Transformer[] active=new Transformer[1];AtomicBoolean stopping=new AtomicBoolean(false);
        cleanupSafe.set(false);
        handler.post(()->{
            try{
                Transformer.Listener listener=new Transformer.Listener(){
                    @Override public void onCompleted(Composition composition,ExportResult result){complete.complete(null);}
                    @Override public void onError(Composition composition,ExportResult result,ExportException error){complete.completeExceptionally(error);}
                    @Override public void onFallbackApplied(Composition composition,TransformationRequest original,TransformationRequest fallback){
                        // Refuse codec resolution/HDR fallback instead of reporting a successful but altered export.
                        complete.completeExceptionally(new Failure("LR-FORMAT","旋转时无法保持原分辨率或色彩",null));
                    }
                };
                Transformer.Builder builder=new Transformer.Builder(context.getApplicationContext()).setLooper(thread.getLooper())
                    .setVideoMimeType(MimeTypes.VIDEO_H264).setPortraitEncodingEnabled(true).setUsePlatformDiagnostics(false)
                    .setEncoderFactory(new RotationEncoderFactory(context))
                    .addListener(listener);
                if(failedDecoder!=null)builder.setAssetLoaderFactory(RotationDecoderRetry.loader(context.getApplicationContext(),failedDecoder));
                active[0]=builder.build();
                EditedMediaItem item=new EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(input)))
                    .setEffects(new Effects(List.of(),List.of(new PixelRotation(clockwise)))).build();
                active[0].start(item,output.getAbsolutePath());
                Runnable poll=new Runnable(){@Override public void run(){
                    if(stopping.get()||complete.isDone())return;
                    try{ProgressHolder holder=new ProgressHolder();if(active[0].getProgress(holder)==Transformer.PROGRESS_STATE_AVAILABLE)progress.accept(holder.progress);
                        handler.postDelayed(this,200);
                    }catch(OutOfMemoryError e){complete.completeExceptionally(LiveExportGuard.memoryFailure(e));}
                    catch(RuntimeException e){complete.completeExceptionally(e);}
                }};handler.post(poll);
            }catch(OutOfMemoryError e){complete.completeExceptionally(LiveExportGuard.memoryFailure(e));}
            catch(Exception e){complete.completeExceptionally(e);}
        });
        boolean interrupted=false;
        try{
            complete.get(10,TimeUnit.MINUTES);
        }catch(InterruptedException e){interrupted=true;throw new InterruptedIOException("Live 旋转已取消");}
        catch(TimeoutException e){throw new Failure("LR-TIMEOUT","视频旋转超时",e);}
        catch(ExecutionException e){
            Throwable cause=e.getCause();
            if(cause instanceof ExportException failure)throw exportFailure(failure);
            if(cause instanceof Failure failure)throw failure;
            if(cause instanceof IOException failure && failure.getCause() instanceof OutOfMemoryError)
                throw new Failure("LR-MEMORY","视频旋转内存不足",failure);
            throw new Failure("LR-VIDEO","视频旋转失败",cause);
        }
        finally{
            stopping.set(true);if(Thread.interrupted())interrupted=true;
            CountDownLatch stopped=new CountDownLatch(1);
            handler.post(()->{try{if(active[0]!=null)active[0].cancel();cleanupSafe.set(true);}finally{stopped.countDown();}});
            try{if(stopped.await(30,TimeUnit.SECONDS))thread.quitSafely();}
            catch(InterruptedException e){interrupted=true;}
            // If a codec did not acknowledge shutdown, leave private temp files, never delete under a live writer.
            if(interrupted)Thread.currentThread().interrupt();
        }
        if(!cleanupSafe.get())throw new Failure("LR-STOP","视频编码器未正常停止",null);
    }
}
