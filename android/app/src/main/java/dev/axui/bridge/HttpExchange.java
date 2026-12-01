package dev.axui.bridge;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/** Minimal HTTP/1.1 request parser and response writer. One or more exchanges per connection. */
final class HttpExchange {
    private static final int MAX_LINE = 8192;
    private static final int MAX_HEADERS = 65536;
    private static final int MAX_BODY = 1048576;
    /** Wall-clock budget for reading one request, independent of per-read socket timeout. */
    static final long REQUEST_DEADLINE_MS = 5000L;

    private final String method;
    private final String path;
    private final Map<String, String> query;
    private final Map<String, String> headers;
    private final byte[] body;
    private final OutputStream out;
    private final Socket socket;
    private boolean keepAlive;

    private HttpExchange(String method, String path, Map<String, String> query,
                         Map<String, String> headers, byte[] body, OutputStream out,
                         Socket socket, boolean keepAlive) {
        this.method = method;
        this.path = path;
        this.query = query;
        this.headers = headers;
        this.body = body;
        this.out = out;
        this.socket = socket;
        this.keepAlive = keepAlive;
    }

    /**
     * Reads one request. Returns null on a clean EOF before any request byte
     * (the connection is then closed without a response). The first line may
     * wait up to `idleMs`; once it arrives the rest of the request is bounded
     * by {@link #REQUEST_DEADLINE_MS}.
     */
    static HttpExchange read(InputStream in, OutputStream out, Socket socket, long idleMs)
            throws IOException {
        int[] consumed = new int[1];
        String requestLine = readLine(in, System.currentTimeMillis() + idleMs, consumed);
        if (requestLine == null) {
            return null;
        }
        if (requestLine.isEmpty()) {
            throw new IOException("empty request line");
        }
        // Headers/body get the normal budget; a silent header stall must not
        // keep the worker for the whole idle-connection window.
        socket.setSoTimeout((int) REQUEST_DEADLINE_MS);
        long deadline = System.currentTimeMillis() + REQUEST_DEADLINE_MS;
        String[] parts = requestLine.split(" ");
        if (parts.length < 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
            throw new IOException("malformed request line");
        }
        String method = parts[0];
        String target = parts[1];
        String version = parts.length > 2 ? parts[2] : "HTTP/1.1";

        Map<String, String> headers = new HashMap<>();
        int headerBytes = 0;
        while (true) {
            String line = readLine(in, deadline, consumed);
            if (line == null) {
                throw new IOException("truncated headers");
            }
            headerBytes += consumed[0];
            if (headerBytes > MAX_HEADERS) {
                throw new IOException("headers too large");
            }
            if (line.isEmpty()) {
                break;
            }
            int colon = line.indexOf(':');
            if (colon <= 0) {
                continue;
            }
            String name = line.substring(0, colon).trim().toLowerCase(Locale.US);
            String value = line.substring(colon + 1).trim();
            if (!name.isEmpty()) {
                headers.put(name, value);
            }
        }

        int length = 0;
        String declared = headers.get("content-length");
        if (declared != null) {
            try {
                length = Integer.parseInt(declared.trim());
            } catch (NumberFormatException e) {
                throw new IOException("bad content-length");
            }
        }
        if (length < 0 || length > MAX_BODY) {
            throw new IOException("bad content-length");
        }
        byte[] body = new byte[length];
        int offset = 0;
        while (offset < length) {
            if (System.currentTimeMillis() > deadline) {
                throw new IOException("request deadline exceeded");
            }
            int read = in.read(body, offset, length - offset);
            if (read < 0) {
                throw new IOException("truncated body");
            }
            offset += read;
        }

        int question = target.indexOf('?');
        String path = question >= 0 ? target.substring(0, question) : target;
        Map<String, String> query = new HashMap<>();
        if (question >= 0) {
            parseQuery(target.substring(question + 1), query);
        }

        String connection = headers.get("connection");
        boolean http11 = !"HTTP/1.0".equalsIgnoreCase(version);
        boolean close = connection != null
                && connection.toLowerCase(Locale.US).contains("close");
        boolean keepAlive = http11
                ? !close
                : connection != null
                && connection.toLowerCase(Locale.US).contains("keep-alive");
        return new HttpExchange(method, path, query, headers, body, out, socket, keepAlive);
    }

    String method() {
        return method;
    }

    String path() {
        return path;
    }

    Socket socket() {
        return socket;
    }

    String query(String name) {
        return query.get(name);
    }

    String header(String name) {
        return headers.get(name.toLowerCase(Locale.US));
    }

    String bodyText() {
        try {
            return new String(body, StandardCharsets.UTF_8);
        } catch (RuntimeException e) {
            return "";
        }
    }

    boolean keepAlive() {
        return keepAlive;
    }

    /** Forces `connection: close` on the next response (request limit reached). */
    void markClose() {
        keepAlive = false;
    }

    void sendJson(int status, JSONObject json) throws IOException {
        sendJson(status, json.toString());
    }

    void sendJson(int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        write(out, status, bytes, keepAlive);
    }

    /** Writes the chunked `text/event-stream` response head. */
    void startEventStream() throws IOException {
        String head = "HTTP/1.1 200 OK\r\n"
                + "content-type: text/event-stream; charset=utf-8\r\n"
                + "cache-control: no-cache\r\n"
                + "connection: close\r\n"
                + "transfer-encoding: chunked\r\n"
                + "\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    /** Writes one chunk of an event-stream response. */
    void writeEventChunk(String text) throws IOException {
        if (text.isEmpty()) {
            return;
        }
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        out.write((Integer.toHexString(bytes.length) + "\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    /** Ends the chunked body; best effort because the peer may be gone. */
    void endEventStream() {
        try {
            out.write("0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
        } catch (IOException ignored) {
            // Peer disconnected mid-stream.
        }
    }

    static void sendError(OutputStream out, int status, String code, String error) {
        JSONObject json = Json.obj();
        Json.put(json, "ok", false);
        Json.put(json, "code", code);
        Json.put(json, "error", error);
        try {
            write(out, status, json.toString().getBytes(StandardCharsets.UTF_8), false);
        } catch (IOException ignored) {
            // The peer is gone; nothing useful to do.
        }
    }

    private static void write(OutputStream out, int status, byte[] body, boolean keepAlive)
            throws IOException {
        String head = "HTTP/1.1 " + status + " " + reason(status) + "\r\n"
                + "content-type: application/json; charset=utf-8\r\n"
                + "content-length: " + body.length + "\r\n"
                + "connection: " + (keepAlive ? "keep-alive" : "close") + "\r\n"
                + "\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static String reason(int status) {
        switch (status) {
            case 200:
                return "OK";
            case 400:
                return "Bad Request";
            case 401:
                return "Unauthorized";
            case 404:
                return "Not Found";
            case 409:
                return "Conflict";
            case 500:
                return "Internal Server Error";
            case 503:
                return "Service Unavailable";
            case 504:
                return "Gateway Timeout";
            default:
                return "Unknown";
        }
    }

    private static String readLine(InputStream in, long deadline, int[] consumedOut)
            throws IOException {
        StringBuilder line = new StringBuilder();
        int consumed = 0;
        int b = -1;
        while ((b = in.read()) >= 0) {
            consumed++;
            if (System.currentTimeMillis() > deadline) {
                throw new IOException("request deadline exceeded");
            }
            if (b == '\n') {
                break;
            }
            if (b != '\r') {
                line.append((char) b);
            }
            // Count every consumed byte, including discarded '\r', so a client
            // cannot stream CR bytes past the limit.
            if (consumed > MAX_LINE) {
                throw new IOException("line too long");
            }
        }
        consumedOut[0] = consumed;
        if (b < 0 && consumed == 0) {
            return null;
        }
        return line.toString();
    }

    private static void parseQuery(String raw, Map<String, String> out) {
        String[] pairs = raw.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) {
                continue;
            }
            int equals = pair.indexOf('=');
            String key = equals >= 0 ? pair.substring(0, equals) : pair;
            String value = equals >= 0 ? pair.substring(equals + 1) : "";
            try {
                out.put(URLDecoder.decode(key, "UTF-8"), URLDecoder.decode(value, "UTF-8"));
            } catch (Exception e) {
                out.put(key, value);
            }
        }
    }
}
