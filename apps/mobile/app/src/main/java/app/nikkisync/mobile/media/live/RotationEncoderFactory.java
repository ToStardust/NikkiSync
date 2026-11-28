package app.nikkisync.mobile.media.live;

import android.content.Context;
import android.media.MediaCodecInfo;
import android.media.metrics.LogSessionId;
import androidx.media3.common.Format;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.transformer.Codec;
import androidx.media3.transformer.DefaultEncoderFactory;
import androidx.media3.transformer.ExportException;
import com.google.common.collect.ImmutableList;
import java.util.List;

/** Keep the requested format fixed while trying compatible encoders during initialization. */
@UnstableApi
final class RotationEncoderFactory implements Codec.EncoderFactory {
    private final Context context;
    private final DefaultEncoderFactory audioFactory;

    RotationEncoderFactory(Context context) {
        this.context = context.getApplicationContext();
        audioFactory = builder().build();
    }

    private DefaultEncoderFactory.Builder builder() {
        return new DefaultEncoderFactory.Builder(context).setEnableFallback(false);
    }

    @Override public Codec createForAudioEncoding(Format format, LogSessionId logSessionId) throws ExportException {
        return audioFactory.createForAudioEncoding(format, logSessionId);
    }

    @Override public Codec createForVideoEncoding(Format format, LogSessionId logSessionId) throws ExportException {
        List<MediaCodecInfo> encoders = RotationVideoSupport.compatibleEncoders(
            format.sampleMimeType, format.width, format.height);
        if (encoders.isEmpty()) {
            throw ExportException.createForCodec(new IllegalArgumentException("No compatible rotation encoder"),
                ExportException.ERROR_CODE_ENCODING_FORMAT_UNSUPPORTED,
                new ExportException.CodecInfo(format.width + "×" + format.height, true, false, null));
        }
        return initialize(encoders, encoder -> builder()
            .setVideoEncoderSelector(mime -> ImmutableList.of(encoder))
            .build()
            .createForVideoEncoding(format, logSessionId));
    }

    @FunctionalInterface interface Initializer<T, R> {
        R start(T candidate) throws ExportException;
    }

    static <T, R> R initialize(List<T> encoders, Initializer<T, R> initializer) throws ExportException {
        ExportException lastFailure = null;
        for (T encoder : encoders) {
            try {
                return initializer.start(encoder);
            } catch (ExportException failure) {
                if (!canRetryInitialization(failure)) throw failure;
                if (lastFailure != null && lastFailure != failure) failure.addSuppressed(lastFailure);
                lastFailure = failure;
            }
        }
        if (lastFailure != null) throw lastFailure;
        throw new IllegalArgumentException("Encoder candidates must not be empty");
    }

    private static boolean canRetryInitialization(ExportException failure) {
        ExportException.CodecInfo codec = failure.codecInfo;
        if (codec == null || !codec.isVideo || codec.isDecoder) return false;
        // Media3 can report a codec rejecting its configuration as 4003 or 1001 during opening.
        return failure.errorCode == ExportException.ERROR_CODE_ENCODER_INIT_FAILED
            || failure.errorCode == ExportException.ERROR_CODE_ENCODING_FORMAT_UNSUPPORTED
            || failure.errorCode == ExportException.ERROR_CODE_FAILED_RUNTIME_CHECK;
    }
}
