package dev.axui.bridge;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/** Minimal HTTP/1.1 request parser and response writer. One exchange per connection. */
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

    private HttpExchange(String method, String path, Map<String, String> query,
                         Map<String, String> headers, byte[] body, OutputStream out) {
        this.method = method;
        this.path = path;
        this.query = query;
        this.headers = headers;
        this.body = body;
        this.out = out;
    }

    static HttpExchange read(InputStream in, OutputStream out) throws IOException {
        long deadline = System.currentTimeMillis() + REQUEST_DEADLINE_MS;
        int[] consumed = new int[1];
        String requestLine = readLine(in, deadline, consumed);
        if (requestLine == null || requestLine.isEmpty()) {
            throw new IOException("empty request line");
        }
        String[] parts = requestLine.split(" ");
        if (parts.length < 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
            throw new IOException("malformed request line");
        }
        String method = parts[0];
        String target = parts[1];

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
        return new HttpExchange(method, path, query, headers, body, out);
    }

    String method() {
        return method;
    }

    String path() {
        return path;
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

    void sendJson(int status, JSONObject json) throws IOException {
        sendJson(status, json.toString());
    }

    void sendJson(int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        write(out, status, bytes);
    }

    static void sendError(OutputStream out, int status, String code, String error) {
        JSONObject json = Json.obj();
        Json.put(json, "ok", false);
        Json.put(json, "code", code);
        Json.put(json, "error", error);
        try {
            write(out, status, json.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
            // The peer is gone; nothing useful to do.
        }
    }

    private static void write(OutputStream out, int status, byte[] body) throws IOException {
        String head = "HTTP/1.1 " + status + " " + reason(status) + "\r\n"
                + "content-type: application/json; charset=utf-8\r\n"
                + "content-length: " + body.length + "\r\n"
                + "connection: close\r\n"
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
