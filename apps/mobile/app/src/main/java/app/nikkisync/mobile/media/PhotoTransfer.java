package app.nikkisync.mobile.media;

import app.nikkisync.mobile.model.Models.MediaResource;
import app.nikkisync.mobile.util.Hex;
import app.nikkisync.mobile.util.TaskProgress;

import java.io.Closeable;
import java.io.EOFException;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLProtocolException;

/** Streams a verified media resource over fresh signed requests when a download is interrupted. */
public final class PhotoTransfer {
    private static final int MAX_RECONNECTS = 16;
    private PhotoTransfer() {}

    @FunctionalInterface public interface Request<T> { T run() throws Exception; }
    @FunctionalInterface interface Attempt<T> { T run(boolean retry) throws Exception; }
    @FunctionalInterface interface CheckHeaders { void check(HttpsURLConnection connection) throws IOException; }

    record Spec(String sha256, long size, long maxBytes, long timeLimitMs, boolean requireHeaderHash) {
        static Spec source(MediaResource resource) {
            String hash = resource.sha256();
            return new Spec(hash == null || hash.isEmpty() ? null : hash,
                    resource.sizeBytes(), Long.MAX_VALUE, 0, true);
        }
    }
    record Result(long size, String sha256) {}

    static <T> T withRetry(BooleanSupplier active, Runnable onRetry, Attempt<T> attempt) throws Exception {
        checkActive(active);
        try {
            return attempt.run(false);
        } catch (InterruptedTransfer first) {
            checkActive(active);
            onRetry.run();
            retryDelay(active);
            try {
                return attempt.run(true);
            } catch (InterruptedTransfer second) {
                throw new IOException("照片传输中断，请确认电脑仍在线后重试", second);
            }
        }
    }

    private static void retryDelay(BooleanSupplier active) throws InterruptedIOException {
        try {
            Thread.sleep(180);
        } catch (InterruptedException cancelled) {
            Thread.currentThread().interrupt();
        }
        checkActive(active);
    }

    static <T> T network(Request<T> request) throws Exception {
        try {
            return request.run();
        } catch (IOException error) {
            throw networkFailure(error);
        }
    }

    private static void configure(HttpsURLConnection connection, boolean retry) {
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept-Encoding", "identity");
        if (retry) connection.setRequestProperty("Connection", "close");
    }

    private static int status(HttpsURLConnection connection) throws Exception {
        int status = network(connection::getResponseCode);
        if (status == 408 || status == 429 || status == 502 || status == 503 || status == 504) {
            throw new InterruptedTransfer(new IOException("HTTP " + status));
        }
        return status;
    }

    private static String responseHash(HttpsURLConnection connection) {
        String value = connection.getHeaderField("X-NikkiSync-SHA256");
        return value != null && value.matches("[0-9a-fA-F]{64}") ? value.toLowerCase(Locale.ROOT) : null;
    }

    public static void downloadResource(Request<HttpsURLConnection> request, MediaResource resource, File destination,
                                        String stage, TaskProgress progress) throws Exception {
        download(request, Spec.source(resource), () -> true, stage, progress, connection -> {},
                () -> Files.newOutputStream(destination.toPath()));
    }

    /** The destination is opened in truncate mode for a full response and kept open while continuing a range. */
    static Result download(Request<HttpsURLConnection> request, Spec spec, BooleanSupplier active,
                           String stage, TaskProgress progress, CheckHeaders headers,
                           Request<OutputStream> destination) throws Exception {
        try (var transfer = new Download(spec, active, stage, progress, destination)) {
            return transfer.run(request, headers);
        }
    }

    static final class IntegrityFailure extends IOException {
        IntegrityFailure(String message) { super(message); }
    }

    private static final class Download implements Closeable {
        private final Spec spec;
        private final BooleanSupplier active;
        private final String stage;
        private final TaskProgress progress;
        private final Request<OutputStream> destination;
        private final MessageDigest digest = MessageDigest.getInstance("SHA-256");
        private final byte[] buffer = new byte[128 * 1024];
        private final long started = System.nanoTime();
        private OutputStream output;
        private long received;
        private long total = -1;
        private String responseHash;
        private boolean acceptsRanges;
        private int lastPercent = -1;

        Download(Spec spec, BooleanSupplier active, String stage, TaskProgress progress,
                 Request<OutputStream> destination) throws Exception {
            this.spec = spec;
            this.active = active;
            this.stage = stage;
            this.progress = progress;
            this.destination = destination;
        }

        Result run(Request<HttpsURLConnection> request, CheckHeaders headers) throws Exception {
            int reconnects = 0;
            int stalled = 0;
            while (true) {
                checkTime();
                long offset = resumeOffset();
                try {
                    receive(request, headers, offset, reconnects > 0);
                    break;
                } catch (InterruptedTransfer error) {
                    checkTime();
                    long nextOffset = resumeOffset();
                    stalled = nextOffset > offset ? 0 : stalled + 1;
                    if (reconnects >= MAX_RECONNECTS || stalled > 1) {
                        throw new IOException("传输中断，请确认电脑仍在线后重试", error);
                    }
                    reconnects++;
                    progress.update(nextOffset > 0 ? "传输中断，正在续传" : "传输中断，正在重试", nextOffset, total);
                    retryDelay(active);
                }
            }
            String actualHash = Hex.lower(digest.digest());
            String expectedHash = spec.sha256() != null ? spec.sha256() : responseHash;
            if (expectedHash != null && !expectedHash.equalsIgnoreCase(actualHash)) {
                throw new IntegrityFailure("文件 SHA-256 校验失败，请刷新后重试");
            }
            output.flush();
            return new Result(received, actualHash);
        }

        private long resumeOffset() {
            return acceptsRanges && responseHash != null && received > 0 && received < total ? received : 0;
        }

        private void receive(Request<HttpsURLConnection> request, CheckHeaders headers, long offset,
                             boolean retry) throws Exception {
            HttpsURLConnection connection = network(request);
            try {
                configure(connection, retry);
                if (offset > 0) {
                    connection.setRequestProperty("Range", "bytes=" + offset + "-");
                    connection.setRequestProperty("If-Range", "\"sha256:" + responseHash + "\"");
                }
                int code = status(connection);
                checkTime();
                if (code != 200 && !(code == 206 && offset > 0))
                    throw new IOException("电脑未能提供完整文件：HTTP " + code);
                headers.check(connection);
                checkRepresentation(connection);
                long length = connection.getContentLengthLong();
                if (code == 206) {
                    String expectedRange = "bytes " + offset + "-" + (total - 1) + "/" + total;
                    if (!expectedRange.equals(connection.getHeaderField("Content-Range"))
                            || (length >= 0 && length != total - offset)) {
                        throw new IOException("电脑返回的续传范围不一致，请刷新后重试");
                    }
                } else {
                    prepareFullResponse(connection, length, offset > 0);
                }
                readBody(connection);
            } finally {
                connection.disconnect();
            }
        }

        private void checkRepresentation(HttpsURLConnection connection) throws IOException {
            String encoding = connection.getHeaderField("Content-Encoding");
            if (encoding != null && !"identity".equalsIgnoreCase(encoding))
                throw new IOException("电脑返回了无法校验的传输编码");
            String hash = PhotoTransfer.responseHash(connection);
            if (hash == null && spec.requireHeaderHash())
                throw new IOException("电脑未返回有效的文件 SHA-256");
            if ((hash != null && spec.sha256() != null && !spec.sha256().equalsIgnoreCase(hash))
                    || (responseHash != null && !responseHash.equals(hash))) {
                throw new IOException("电脑上的文件已发生变化，请刷新后重试");
            }
            responseHash = hash;
        }

        private void prepareFullResponse(HttpsURLConnection connection, long length, boolean ignoredRange) throws Exception {
            long expectedSize = spec.size();
            if (length >= 0 && expectedSize > 0 && length != expectedSize)
                throw new IOException("文件长度与电脑记录不一致，请刷新后重试");
            total = length >= 0 ? length : expectedSize > 0 ? expectedSize : -1;
            if (total > spec.maxBytes()) throw new IOException("文件超过传输大小限制");
            acceptsRanges = !ignoredRange && "bytes".equalsIgnoreCase(connection.getHeaderField("Accept-Ranges"));
            if (received > 0) {
                close();
                digest.reset();
                received = 0;
            }
            if (output == null) {
                output = destination.run();
                if (output == null) throw new IOException("无法写入下载文件");
            }
        }

        private void readBody(HttpsURLConnection connection) throws Exception {
            lastPercent = -1;
            progress.update(stage, received, total);
            try (InputStream input = network(connection::getInputStream)) {
                while (true) {
                    checkTime();
                    int count = network(() -> input.read(buffer));
                    if (count < 0) break;
                    long remaining = (total >= 0 ? total : spec.maxBytes()) - received;
                    if (count > remaining) throw new IOException("文件长度超过电脑返回的限制");
                    output.write(buffer, 0, count);
                    digest.update(buffer, 0, count);
                    received += count;
                    int percent = total > 0 ? (int) (received * 100.0 / total) : -1;
                    if (percent != lastPercent) {
                        lastPercent = percent;
                        progress.update(stage, received, total);
                    }
                }
            }
            checkTime();
            if (received == 0 || (total >= 0 && received < total))
                throw new InterruptedTransfer(new EOFException("文件数据提前结束"));
        }

        private void checkTime() throws IOException {
            checkActive(active);
            if (spec.timeLimitMs() > 0 && System.nanoTime() - started > TimeUnit.MILLISECONDS.toNanos(spec.timeLimitMs()))
                throw new IOException("文件超过传输时间限制");
        }

        @Override public void close() throws IOException {
            OutputStream opened = output;
            output = null;
            if (opened != null) opened.close();
        }
    }

    private static void checkActive(BooleanSupplier active) throws InterruptedIOException {
        if (Thread.currentThread().isInterrupted() || !active.getAsBoolean())
            throw new InterruptedIOException("照片传输已取消");
    }

    private static IOException networkFailure(IOException error) {
        if (Thread.currentThread().isInterrupted()) return error;
        boolean interrupted = false;
        Throwable cause = error;
        for (int depth = 0; cause != null && depth < 8; depth++, cause = cause.getCause()) {
            if (cause instanceof SSLHandshakeException || cause instanceof SSLPeerUnverifiedException
                    || cause instanceof SSLProtocolException || cause instanceof CertificateException
                    || (cause instanceof InterruptedIOException && !(cause instanceof SocketTimeoutException))) return error;
            if (cause instanceof EOFException || cause instanceof SocketException || cause instanceof SocketTimeoutException)
                interrupted = true;
            if (cause instanceof IOException && cause.getMessage() != null) {
                String message = cause.getMessage().toLowerCase(Locale.ROOT);
                if (message.startsWith("unexpected end of stream") || message.contains("connection reset by peer"))
                    interrupted = true;
            }
        }
        return interrupted ? new InterruptedTransfer(error) : error;
    }

    private static final class InterruptedTransfer extends IOException {
        InterruptedTransfer(IOException cause) { super(cause); }
    }
}
