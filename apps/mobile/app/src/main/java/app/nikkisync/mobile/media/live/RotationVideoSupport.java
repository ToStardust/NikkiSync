package app.nikkisync.mobile.media.live;

import android.media.MediaCodecInfo;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.Size;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.transformer.EncoderUtil;
import androidx.media3.transformer.ExportException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.function.Predicate;

@UnstableApi
final class RotationVideoSupport {
    private RotationVideoSupport() {}

    static void requireSupported(VideoFacts source, int clockwise) throws IOException {
        Size size = targetSize(source, clockwise);
        List<MediaCodecInfo> candidates;
        try {
            candidates = compatibleEncoders(MimeTypes.VIDEO_H264, size.getWidth(), size.getHeight());
        } catch (RuntimeException failure) {
            throw new LivePhotoRotation.Failure("LR-CODECS", "读取视频编码器能力失败", failure);
        }
        if (candidates.isEmpty()) {
            throw new LivePhotoRotation.Failure(Integer.toString(ExportException.ERROR_CODE_ENCODING_FORMAT_UNSUPPORTED),
                "视频编码尺寸不支持（" + size.getWidth() + "×" + size.getHeight() + "）", null);
        }
    }

    static Size targetSize(VideoFacts source, int clockwise) {
        return new Size(QuarterTurn.outputWidth(source.displayWidth(), source.displayHeight(), clockwise),
            QuarterTurn.outputHeight(source.displayWidth(), source.displayHeight(), clockwise));
    }

    static List<MediaCodecInfo> compatibleEncoders(String mime, int width, int height) {
        if (!MimeTypes.VIDEO_H264.equals(mime) || width <= 0 || height <= 0) return List.of();
        return select(EncoderUtil.getSupportedEncoders(mime), codec -> {
            if (codec.isAlias()) return false;
            MediaCodecInfo.CodecCapabilities caps = codec.getCapabilitiesForType(mime);
            return caps.getVideoCapabilities().isSizeSupported(width, height)
                && Arrays.stream(caps.colorFormats).anyMatch(color -> color == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        }, MediaCodecInfo::isHardwareAccelerated);
    }

    static <T> List<T> select(List<T> encoders, Predicate<T> supportsOutput, Predicate<T> isHardware) {
        List<T> compatible = new ArrayList<>();
        for (T encoder : encoders) {
            try {
                if (supportsOutput.test(encoder)) compatible.add(encoder);
            } catch (RuntimeException ignored) {
                // A broken capability report for one codec must not hide other compatible encoders.
            }
        }
        compatible.sort(Comparator.comparingInt(codec -> isHardware.test(codec) ? 0 : 1));
        return compatible;
    }
}
