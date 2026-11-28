package app.nikkisync.mobile.media.live;

import android.content.Context;
import android.media.MediaCodec;
import android.media.metrics.LogSessionId;
import android.view.Surface;
import androidx.media3.common.Format;
import androidx.media3.common.util.Clock;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;
import androidx.media3.transformer.AssetLoader;
import androidx.media3.transformer.Codec;
import androidx.media3.transformer.DefaultDecoderFactory;
import androidx.media3.transformer.ExoPlayerAssetLoader;
import androidx.media3.transformer.ExportException;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/** An alternate video decoder for a restarted export after a runtime decoding error. */
@UnstableApi
final class RotationDecoderRetry {
    private RotationDecoderRetry() {}

    @FunctionalInterface interface ExportAttempt {
        void export(File output, String failedDecoder) throws IOException;
    }

    static File export(File output, AtomicBoolean cleanupSafe, ExportAttempt attempt) throws IOException {
        try {
            attempt.export(output, null);
            return output;
        } catch (LivePhotoRotation.Failure failure) {
            String failedDecoder = failedVideoDecoder(failure.getCause());
            if (failedDecoder == null || !cleanupSafe.get() || Thread.currentThread().isInterrupted()) throw failure;
            File retryOutput = new File(output.getParentFile(), "rotated-retry.mp4");
            try {
                attempt.export(retryOutput, failedDecoder);
                return retryOutput;
            } catch (IOException retryFailure) {
                if (retryFailure != failure) retryFailure.addSuppressed(failure);
                throw retryFailure;
            }
        }
    }

    private static String failedVideoDecoder(Throwable cause) {
        if (!(cause instanceof ExportException error) || !isVideoDecodingError(error) || error.codecInfo == null
            || error.codecInfo.name == null || error.codecInfo.name.isBlank()) return null;
        return error.codecInfo.name;
    }

    private static boolean isVideoDecodingError(Throwable cause) {
        return cause instanceof ExportException error
            && error.errorCode == ExportException.ERROR_CODE_DECODING_FAILED
            && (error.codecInfo == null || (error.codecInfo.isVideo && error.codecInfo.isDecoder));
    }

    static String diagnostic(LivePhotoRotation.Failure failure, int clockwise) {
        String angle = "旋转 " + clockwise + "°\n";
        for (Throwable suppressed : failure.getSuppressed()) {
            if (suppressed instanceof LivePhotoRotation.Failure first && isVideoDecodingError(first.getCause())) {
                return angle + "首次导出  " + describe(first)
                    + "\n兼容解码器重试  " + describe(failure) + earlierEncoderAttempts(failure.getCause());
            }
        }
        Throwable cause = failure.getCause();
        if (isVideoDecodingError(cause)) {
            return angle + "首次导出  " + describe(failure) + "\n未执行更换解码器重试";
        }
        if (cause instanceof ExportException error && error.errorCode == ExportException.ERROR_CODE_ENCODER_INIT_FAILED
            && (error.codecInfo == null || (error.codecInfo.isVideo && !error.codecInfo.isDecoder))) {
            return angle + describe(failure) + earlierEncoderAttempts(error);
        }
        return null;
    }

    private static String earlierEncoderAttempts(Throwable last) {
        var report = new StringBuilder();
        // The encoder factory links each failed candidate to the preceding one.
        for (int i = 0; last instanceof ExportException && i < 8; i++) {
            ExportException preceding = null;
            for (Throwable suppressed : last.getSuppressed()) {
                if (suppressed instanceof ExportException earlier && earlier.codecInfo != null
                    && earlier.codecInfo.isVideo && !earlier.codecInfo.isDecoder) {
                    preceding = earlier;
                    break;
                }
            }
            if (preceding == null) break;
            report.append("\n先前尝试  ").append(describe(LivePhotoRotation.exportFailure(preceding)));
            last = preceding;
        }
        return report.toString();
    }

    private static String describe(LivePhotoRotation.Failure failure) {
        String summary = failure.getMessage();
        if (!(failure.getCause() instanceof ExportException error)) return summary;
        var codec = error.codecInfo;
        String name = codec == null ? null : codec.name;
        if (name != null && name.matches("[a-zA-Z0-9_.-]{1,100}")) summary += "\n组件 " + name;
        Throwable underlying = error.getCause();
        if (underlying instanceof MediaCodec.CodecException platform) {
            summary += "\nAndroid 底层错误码 " + platform.getErrorCode();
        } else if (underlying != null) {
            summary += "\n底层异常 " + underlying.getClass().getSimpleName();
        }
        return summary;
    }

    static AssetLoader.Factory loader(Context context, String failedDecoder) {
        DefaultDecoderFactory defaults = new DefaultDecoderFactory.Builder(context).build();
        Codec.DecoderFactory decoder = new Codec.DecoderFactory() {
            @Override public Codec createForAudioDecoding(Format format, LogSessionId logSessionId)
                throws ExportException {
                return defaults.createForAudioDecoding(format, logSessionId);
            }

            @Override public Codec createForVideoDecoding(Format format, Surface surface,
                boolean requestSdrToneMapping, LogSessionId logSessionId) throws ExportException {
                // Preserve Media3's video decoder configuration and device workarounds.
                return new DefaultDecoderFactory.Builder(context)
                    .setEnableDecoderFallback(true)
                    .setMediaCodecSelector((mime, secure, tunneling) ->
                        retryDecoders(MediaCodecSelector.DEFAULT.getDecoderInfos(mime, secure, tunneling), format, failedDecoder))
                    .build()
                    .createForVideoDecoding(format, surface, requestSdrToneMapping, logSessionId);
            }
        };
        return new ExoPlayerAssetLoader.Factory(context, decoder, Clock.DEFAULT);
    }

    static List<MediaCodecInfo> retryDecoders(List<MediaCodecInfo> decoders, Format format, String failedDecoder)
        throws MediaCodecUtil.DecoderQueryException {
        List<MediaCodecInfo> compatible = new ArrayList<>();
        for (MediaCodecInfo decoder : decoders) {
            if (decoder.name.equalsIgnoreCase(failedDecoder)) continue;
            if (decoder.isFormatSupported(format)) compatible.add(decoder);
        }
        // Prefer a different implementation over a variant of the hardware decoder that just failed.
        return MediaCodecUtil.getDecoderInfosSortedBySoftwareOnly(compatible);
    }
}
