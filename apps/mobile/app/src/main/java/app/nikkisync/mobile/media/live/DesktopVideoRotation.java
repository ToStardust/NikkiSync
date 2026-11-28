package app.nikkisync.mobile.media.live;

import app.nikkisync.mobile.net.NikkiSyncClient;
import app.nikkisync.mobile.util.ByteStreams;
import app.nikkisync.mobile.util.Hex;
import app.nikkisync.mobile.util.TaskProgress;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.SocketTimeoutException;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import javax.net.ssl.HttpsURLConnection;

/** Fetches a derivative from the same pinned desktop and binds it to the downloaded source. */
public final class DesktopVideoRotation {
    private static final long MAX_MOTION_BYTES = 96L * 1024 * 1024;

    public record Cover(File file, String resourceId) {}

    @FunctionalInterface
    public interface Fallback {
        Integer rotate(File source, File output, int rotation) throws IOException;
    }

    static final class Failure extends IOException {
        Failure(String message) { super(message); }
    }

    private DesktopVideoRotation() {}

    public static Fallback request(NikkiSyncClient client, String assetId, String resourceId, Cover cover,
                                   TaskProgress progress) {
        return (source, output, rotation) -> {
            try {
                if (source.length() > MAX_MOTION_BYTES || (cover != null && cover.file().length() > MAX_MOTION_BYTES)) {
                    throw new Failure("视频或实况封面超过电脑端旋转的大小范围");
                }
                String hash = sha256(source);
                String coverHash = cover == null ? null : sha256(cover.file());
                checkCancelled();
                progress.update("电脑正在旋转视频", 0, 0);
                return receive(client.rotateVideoOnDesktop(assetId, resourceId, rotation, hash,
                    cover == null ? null : cover.resourceId(), coverHash), output, rotation, hash, cover != null, progress);
            } catch (SocketTimeoutException timeout) {
                throw new Failure("电脑端旋转超时");
            } catch (InterruptedIOException | Failure failure) {
                throw failure;
            } catch (Exception failure) {
                throw new Failure("电脑端旋转连接或下载失败");
            }
        };
    }

    static Integer receive(HttpsURLConnection connection, File output, int rotation, String sourceHash,
                           boolean coverRequested, TaskProgress progress) throws IOException {
        try {
            checkCancelled();
            int status = connection.getResponseCode();
            if (status != 200) {
                String message = switch (status) {
                    case 404 -> "电脑端旋转不可用，请检查测试版和照片同步范围";
                    case 409 -> "电脑上的视频或封面已变化，请刷新图册";
                    case 429 -> "电脑正在处理另一段视频，请稍后再试";
                    default -> "电脑端旋转失败（HTTP " + status + "）";
                };
                throw new Failure(message);
            }

            long size = connection.getContentLengthLong();
            String hash = connection.getHeaderField("X-NikkiSync-SHA256");
            if (!"video/mp4".equalsIgnoreCase(connection.getContentType())
                || !"video-rotate-v1".equals(connection.getHeaderField("X-NikkiSync-Export"))
                || !Integer.toString(rotation).equals(connection.getHeaderField("X-NikkiSync-Rotation"))
                || !sourceHash.equals(connection.getHeaderField("X-NikkiSync-Source-SHA256"))
                || hash == null || !hash.matches("[a-f0-9]{64}") || size < 16 || size > MAX_MOTION_BYTES) {
                throw new Failure("电脑端旋转返回的资源信息不匹配");
            }
            String frame = connection.getHeaderField("X-NikkiSync-Cover-Frame");
            if (frame != null && (!coverRequested || !frame.matches("[0-9]{1,5}"))) {
                throw new Failure("电脑端实况封面帧信息无效");
            }

            MessageDigest digest = digest();
            long received = 0;
            long lastPercent = -1;
            progress.update("下载电脑端旋转视频", 0, size);
            try (var input = new DigestInputStream(connection.getInputStream(), digest);
                 var target = new BufferedOutputStream(Files.newOutputStream(output.toPath(), StandardOpenOption.CREATE_NEW))) {
                byte[] buffer = new byte[128 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    checkCancelled();
                    received += count;
                    if (received > size) throw new Failure("电脑端旋转视频长度不匹配");
                    target.write(buffer, 0, count);
                    long percent = received * 100 / size;
                    if (percent != lastPercent) {
                        progress.update("下载电脑端旋转视频", received, size);
                        lastPercent = percent;
                    }
                }
            }
            checkCancelled();
            if (received != size || !hash.equals(Hex.lower(digest.digest()))) {
                throw new Failure("电脑端旋转视频校验失败");
            }
            return frame == null ? null : Integer.valueOf(frame);
        } finally {
            connection.disconnect();
        }
    }

    private static String sha256(File file) throws IOException {
        MessageDigest digest = digest();
        try (var input = new DigestInputStream(Files.newInputStream(file.toPath()), digest)) {
            ByteStreams.copy(input, null);
        }
        return Hex.lower(digest.digest());
    }

    private static MessageDigest digest() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }

    private static void checkCancelled() throws InterruptedIOException {
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException("电脑端旋转已取消");
    }
}
