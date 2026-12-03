package dev.axui.bridge;

import android.os.Build;
import android.os.Handler;
import android.util.Log;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

/** Loopback HTTP/1.1 server bound strictly to 127.0.0.1:9318. */
final class ApiServer {
    private static final long DEFAULT_TIMEOUT_MS = 10000L;
    private static final long MAX_TIMEOUT_MS = 60000L;
    /** Workers start small and grow immediately on demand; idle ones time out. */
    private static final int CORE_THREADS = 2;
    private static final int MAX_CONNECTIONS = 32;
    private static final int HANDLER_SO_TIMEOUT_MS = 35000;
    /** A connection with no request bytes for this long is closed. */
    private static final int IDLE_TIMEOUT_MS = 15000;
    private static final int MAX_KEEPALIVE_REQUESTS = 100;
    /** Long-lived responses get their own cap so they cannot exhaust the workers. */
    private static final int STREAM_SLOTS = 8;
    private static final int LONG_POLL_SLOTS = 8;
    private static final long STREAM_HEARTBEAT_MS = 30000L;

    private final AxService service;
    private final String token;
    private final Events events;
    private final Actions actions;
    private final ThreadPoolExecutor io = new ThreadPoolExecutor(
            CORE_THREADS, MAX_CONNECTIONS, 60L, TimeUnit.SECONDS,
            new SynchronousQueue<Runnable>(),
            Executors.defaultThreadFactory(),
            new ThreadPoolExecutor.AbortPolicy());
    private final ExecutorService ops = Executors.newSingleThreadExecutor();
    // idle waits for the screen to settle; it must not queue behind (or block)
    // mutating ops on the shared executor.
    private final ExecutorService idleOps = Executors.newSingleThreadExecutor();
    private final Semaphore streamSlots = new Semaphore(STREAM_SLOTS);
    private final Semaphore longPollSlots = new Semaphore(LONG_POLL_SLOTS);
    /** Every accepted connection, so stop() can unblock handlers and rejections clean up. */
    private final Set<Socket> sockets =
            Collections.newSetFromMap(new ConcurrentHashMap<Socket, Boolean>());
    private final AtomicInteger clients = new AtomicInteger();
    private volatile long lastClientAt;

    private volatile ServerSocket socket;
    private volatile Thread acceptThread;
    private volatile boolean running;

    ApiServer(AxService service, String token, Events events) {
        this.service = service;
        this.token = token;
        this.events = events;
        this.actions = new Actions(service);
        io.allowCoreThreadTimeOut(true);
    }

    void start() throws IOException {
        if (running) {
            return;
        }
        ServerSocket server = new ServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(InetAddress.getByName(AxService.HOST), AxService.PORT), 8);
        socket = server;
        running = true;
        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                acceptLoop();
            }
        }, "ax-accept");
        acceptThread = thread;
        thread.start();
    }

    void stop() {
        running = false;
        ServerSocket current = socket;
        socket = null;
        if (current != null) {
            try {
                current.close();
            } catch (IOException ignored) {
                // Already closed.
            }
        }
        Thread thread = acceptThread;
        acceptThread = null;
        if (thread != null) {
            thread.interrupt();
        }
        events.wakeAll();
        // Closing every accepted socket unblocks handlers parked on reads or
        // SSE waits; their finally blocks then close and decrement the count.
        for (Socket client : sockets) {
            closeQuietly(client);
        }
        io.shutdownNow();
        ops.shutdownNow();
        idleOps.shutdownNow();
    }

    private void acceptLoop() {
        while (running) {
            ServerSocket current = socket;
            if (current == null) {
                return;
            }
            final Socket client;
            try {
                client = current.accept();
            } catch (SocketException e) {
                return;
            } catch (IOException e) {
                if (!running) {
                    return;
                }
                continue;
            }
            clients.incrementAndGet();
            lastClientAt = System.currentTimeMillis();
            sockets.add(client);
            try {
                client.setSoTimeout((int) HttpExchange.REQUEST_DEADLINE_MS);
                io.execute(new Runnable() {
                    @Override
                    public void run() {
                        handle(client);
                    }
                });
            } catch (RejectedExecutionException e) {
                clients.decrementAndGet();
                sockets.remove(client);
                if (running) {
                    rejectBusy(client);
                } else {
                    closeQuietly(client);
                }
            } catch (IOException e) {
                clients.decrementAndGet();
                sockets.remove(client);
                closeQuietly(client);
            }
        }
    }

    /** Answers 503 before closing an overflow connection instead of a bare reset. */
    private static void rejectBusy(Socket client) {
        try {
            byte[] body = "{\"ok\":false,\"code\":\"busy\",\"error\":\"too many connections\"}"
                    .getBytes(StandardCharsets.UTF_8);
            String head = "HTTP/1.1 503 Service Unavailable\r\n"
                    + "Content-Type: application/json\r\n"
                    + "Content-Length: " + body.length + "\r\n"
                    + "Connection: close\r\n\r\n";
            OutputStream out = client.getOutputStream();
            out.write(head.getBytes(StandardCharsets.US_ASCII));
            out.write(body);
            out.flush();
        } catch (IOException ignored) {
            // Peer already gone.
        }
        closeQuietly(client);
    }

    private static void closeQuietly(Socket socket) {
        try {
            socket.close();
        } catch (IOException ignored) {
            // Already closed.
        }
    }

    /** Serves sequential requests on one connection until idle, error or the request cap. */
    private void handle(Socket client) {
        OutputStream out = null;
        try {
            InputStream in = new BufferedInputStream(client.getInputStream());
            out = client.getOutputStream();
            int requests = 0;
            while (running) {
                // An idle keep-alive connection must not hold a worker forever.
                client.setSoTimeout(IDLE_TIMEOUT_MS);
                HttpExchange exchange;
                try {
                    exchange = HttpExchange.read(in, out, client, IDLE_TIMEOUT_MS);
                } catch (SocketTimeoutException e) {
                    break;
                } catch (IOException e) {
                    HttpExchange.sendError(out, 400, "bad_request", "malformed request");
                    break;
                }
                if (exchange == null) {
                    break;
                }
                requests++;
                if (requests >= MAX_KEEPALIVE_REQUESTS) {
                    exchange.markClose();
                }
                lastClientAt = System.currentTimeMillis();
                // Reads are done; restore the normal socket timeout for the handler.
                client.setSoTimeout(HANDLER_SO_TIMEOUT_MS);
                boolean reusable;
                service.clientRequestStarted();
                try {
                    reusable = route(exchange);
                } catch (RuntimeException e) {
                    reusable = false;
                    try {
                        exchange.sendJson(500, error("device_error", "internal error"));
                    } catch (IOException ignored) {
                        // Peer disconnected.
                    }
                } finally {
                    service.clientRequestFinished();
                }
                if (!reusable || !exchange.keepAlive()) {
                    break;
                }
            }
        } catch (Exception ignored) {
            // Peer disconnected or the exchange failed.
        } finally {
            clients.decrementAndGet();
            sockets.remove(client);
            try {
                if (out != null) {
                    out.flush();
                }
            } catch (IOException ignored) {
                // Peer already gone.
            }
            try {
                client.close();
            } catch (IOException ignored) {
                // Already closed.
            }
        }
    }

    /** Returns true when the connection may be reused for another request. */
    private boolean route(HttpExchange exchange) throws IOException {
        if (!tokenMatches(token, exchange.header("x-ax-token"))) {
            exchange.sendJson(401, error("unauthorized", "bad token"));
            return true;
        }
        String method = exchange.method();
        String path = exchange.path();
        if ("GET".equals(method) && "/".equals(path)) {
            info(exchange);
            return true;
        }
        if ("GET".equals(method) && "/health".equals(path)) {
            health(exchange);
            return true;
        }
        if ("GET".equals(method) && "/tree".equals(path)) {
            tree(exchange);
            return true;
        }
        if ("GET".equals(method) && "/events/stream".equals(path)) {
            eventStream(exchange);
            return false;
        }
        if ("GET".equals(method) && "/events".equals(path)) {
            if (longPollSlots.tryAcquire()) {
                try {
                    eventPage(exchange);
                } finally {
                    longPollSlots.release();
                }
            } else {
                exchange.sendJson(503, error("busy", "too many event long-polls"));
            }
            return true;
        }
        if ("POST".equals(method) && "/cmd".equals(path)) {
            command(exchange);
            return true;
        }
        exchange.sendJson(404, error("not_found", "unknown path"));
        return true;
    }

    private static JSONObject error(String code, String message) {
        JSONObject out = Json.obj();
        Json.put(out, "ok", false);
        Json.put(out, "code", code);
        Json.put(out, "error", message);
        return out;
    }

    private void info(HttpExchange exchange) throws IOException {
        JSONObject out = Json.obj();
        Json.put(out, "name", "axbridge");
        Json.put(out, "version", AxService.VERSION);
        JSONArray ops = Json.arr();
        for (String op : Actions.OPS) {
            Json.add(ops, op);
        }
        Json.put(out, "ops", ops);
        exchange.sendJson(200, out);
    }

    private void health(HttpExchange exchange) throws IOException {
        AxService current = AxService.get();
        boolean connected = current != null;
        long now = System.currentTimeMillis();

        JSONObject agent = Json.obj();
        Json.put(agent, "connected", connected);
        Json.put(agent, "ready", connected);
        Json.put(agent, "pkg", connected ? current.lastPkg() : "");
        Json.put(agent, "sdk", Build.VERSION.SDK_INT);
        Json.put(agent, "model", Build.MODEL == null ? "" : Build.MODEL);
        Json.put(agent, "manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
        Json.put(agent, "brand", Build.BRAND == null ? "" : Build.BRAND);
        Json.put(agent, "lastSeen", connected ? current.lastSeen() : 0L);

        JSONObject out = Json.obj();
        Json.put(out, "ok", true);
        Json.put(out, "version", AxService.VERSION);
        if (connected && !current.appVersion().isEmpty()) {
            Json.put(out, "appVersion", current.appVersion());
            Json.put(out, "appVersionCode", current.appVersionCode());
        }
        Json.put(out, "overlay", connected && current.overlayGranted());
        Json.put(out, "foreground", connected && current.inForeground());
        Json.put(out, "notifications", service.notificationState());
        Json.put(out, "uptimeMs", connected ? Math.max(0L, now - current.startedAt()) : 0L);
        Json.put(out, "clients", clients.get());
        Json.put(out, "lastClientAt", lastClientAt);
        Json.put(out, "agent", agent);
        exchange.sendJson(200, out);
    }

    private void tree(HttpExchange exchange) throws IOException {
        long started = System.currentTimeMillis();
        int depth = -1;
        String rawDepth = exchange.query("depth");
        if (rawDepth != null && !rawDepth.isEmpty()) {
            try {
                depth = Integer.parseInt(rawDepth);
            } catch (NumberFormatException e) {
                exchange.sendJson(400, error("bad_request", "depth must be an integer"));
                return;
            }
            if (depth < 0) {
                exchange.sendJson(400, error("bad_request", "depth must be >= 0"));
                return;
            }
        }
        String rawVisible = exchange.query("visibleOnly");
        boolean visibleOnly = rawVisible == null || !"false".equalsIgnoreCase(rawVisible);
        String rawActions = exchange.query("includeActions");
        boolean includeActions = rawActions != null && "true".equalsIgnoreCase(rawActions);
        String rawInteractive = exchange.query("interactiveOnly");
        boolean interactiveOnly = rawInteractive != null && "true".equalsIgnoreCase(rawInteractive);

        // Tree reads join the shared queue so they never race a mutating op,
        // with the same bounded wait and timeout/error shape as /cmd.
        final int treeDepth = depth;
        final boolean treeVisible = visibleOnly;
        final boolean treeInteractive = interactiveOnly;
        final boolean treeActions = includeActions;
        Actions.Result result;
        try {
            result = await(ops.submit(new Callable<Actions.Result>() {
                @Override
                public Actions.Result call() {
                    JSONObject value = actions.tree(treeDepth, treeVisible, treeInteractive,
                            treeActions);
                    return value == null
                            ? Actions.Result.fail("device_error", "no active window")
                            : Actions.Result.ok(value);
                }
            }), "tree", DEFAULT_TIMEOUT_MS, started, exchange);
        } catch (RejectedExecutionException e) {
            // Server is stopping; the executor no longer accepts reads.
            JSONObject out = error("device_error", "server shutting down");
            Json.put(out, "ms", System.currentTimeMillis() - started);
            exchange.sendJson(503, out);
            return;
        }
        if (result == null) {
            return;
        }
        exchange.sendJson(200, Actions.toJson(result, System.currentTimeMillis() - started));
    }

    private void eventPage(HttpExchange exchange) throws IOException {
        long since = parseLong(exchange.query("since"), 0L);
        long wait = parseLong(exchange.query("wait"), 0L);
        exchange.sendJson(200, events.page(since, wait));
    }

    /**
     * Server-sent event stream: chunked JSON lines, one event per `data:` line,
     * heartbeat comment when the ring is quiet. Ends only on disconnect/stop.
     */
    private void eventStream(HttpExchange exchange) throws IOException {
        if (!streamSlots.tryAcquire()) {
            exchange.sendJson(503, error("busy", "too many event streams"));
            return;
        }
        boolean started = false;
        service.streamStarted();
        try {
            exchange.startEventStream();
            started = true;
            long since = Math.max(0L, parseLong(exchange.query("since"), 0L));
            while (running) {
                JSONObject gap = events.gap(since);
                if (gap != null) {
                    exchange.writeEventChunk("data: " + gap.toString() + "\n\n");
                    since = gap.optLong("next", since);
                }
                JSONObject page = events.page(since, STREAM_HEARTBEAT_MS, STREAM_HEARTBEAT_MS);
                // The ring can wrap while page() waits; re-check before writing
                // the batch so dropped ids are reported, not silently skipped.
                JSONObject lateGap = events.gap(since);
                if (lateGap != null) {
                    exchange.writeEventChunk("data: " + lateGap.toString() + "\n\n");
                    since = lateGap.optLong("next", since);
                }
                JSONArray found = page.optJSONArray("events");
                if (found == null || found.length() == 0) {
                    if (lateGap == null) {
                        exchange.writeEventChunk(": heartbeat\n\n");
                    }
                    continue;
                }
                for (int i = 0; i < found.length(); i++) {
                    JSONObject event = found.optJSONObject(i);
                    if (event == null) {
                        continue;
                    }
                    exchange.writeEventChunk("data: " + event.toString() + "\n\n");
                    since = event.optLong("id", since);
                }
            }
        } finally {
            service.streamFinished();
            streamSlots.release();
            if (started) {
                exchange.endEventStream();
            }
        }
    }

    private void command(HttpExchange exchange) throws IOException {
        long started = System.currentTimeMillis();
        JSONObject body;
        try {
            body = new JSONObject(exchange.bodyText());
        } catch (Exception e) {
            JSONObject out = error("bad_request", "invalid json");
            Json.put(out, "ms", 0L);
            exchange.sendJson(400, out);
            return;
        }
        String op = Json.optString(body, "op");
        if (op == null || op.isEmpty()) {
            JSONObject out = error("bad_request", "missing op");
            Json.put(out, "ms", 0L);
            exchange.sendJson(400, out);
            return;
        }
        if (!Actions.isOp(op)) {
            JSONObject out = error("bad_request", "unknown op " + op);
            Json.put(out, "ms", 0L);
            exchange.sendJson(400, out);
            return;
        }
        if ("disable".equals(op)) {
            // Answered here, never queued: a wedged long op must not block the
            // shutdown. The response is flushed before the server socket closes.
            JSONObject out = Json.obj();
            Json.put(out, "ok", true);
            Json.put(out, "action", "disable");
            Json.put(out, "disabling", true);
            Json.put(out, "ms", 0L);
            exchange.sendJson(200, out);
            new Handler(Looper.getMainLooper()).postDelayed(new Runnable() {
                @Override
                public void run() {
                    service.stopBridge();
                }
            }, 100L);
            return;
        }
        JSONObject args = Json.optObj(body, "args");
        final JSONObject finalArgs = args != null ? args : Json.obj();

        if ("lock".equals(op) || "hud".equals(op) || "abort".equals(op)) {
            // Answered on the request thread, never queued: OverlayLock/Hud
            // marshal window work to main and wait for it, and abort polling
            // must not sit behind a long-running op on the shared executor.
            Actions.Result result = actions.execute(op, finalArgs);
            exchange.sendJson(result.status,
                    Actions.toJson(result, System.currentTimeMillis() - started));
            return;
        }

        Integer requested = Json.optInt(body, "timeoutMs");
        long timeout = requested == null ? DEFAULT_TIMEOUT_MS : requested.longValue();
        if (timeout < 1L) {
            timeout = 1L;
        }
        if (timeout > MAX_TIMEOUT_MS) {
            timeout = MAX_TIMEOUT_MS;
        }

        ExecutorService executor = "idle".equals(op) ? idleOps : ops;
        Actions.Result result = await(executor.submit(new Callable<Actions.Result>() {
            @Override
            public Actions.Result call() {
                return actions.execute(op, finalArgs);
            }
        }), op, timeout, started, exchange);
        if (result == null) {
            return;
        }

        long ms = System.currentTimeMillis() - started;
        exchange.sendJson(result.status, Actions.toJson(result, ms));
    }

    /**
     * Waits for a queued op, replying 504 on timeout and 500 on failure or
     * interruption. Returns null when that reply has already been sent.
     */
    private static <T> T await(Future<T> future, String op, long timeout, long started,
                               HttpExchange exchange) throws IOException {
        try {
            return future.get(timeout, TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            future.cancel(true);
            JSONObject out = error("timeout", "command timed out");
            Json.put(out, "ms", System.currentTimeMillis() - started);
            exchange.sendJson(504, out);
            return null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            future.cancel(true);
            JSONObject out = error("device_error", "interrupted");
            Json.put(out, "ms", System.currentTimeMillis() - started);
            exchange.sendJson(500, out);
            return null;
        } catch (ExecutionException e) {
            future.cancel(true);
            Throwable cause = e.getCause() == null ? e : e.getCause();
            Log.e("axbridge", "op " + op + " failed", cause);
            String detail = cause.getMessage();
            if (detail == null || detail.isEmpty()) {
                detail = cause.getClass().getSimpleName();
            }
            JSONObject out = error("device_error", detail);
            Json.put(out, "ms", System.currentTimeMillis() - started);
            exchange.sendJson(500, out);
            return null;
        }
    }

    private static long parseLong(String value, long fallback) {
        if (value == null || value.isEmpty()) {
            return fallback;
        }
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    /** Length-independent comparison that avoids early exit on content mismatch. */
    private static boolean tokenMatches(String expected, String actual) {
        if (expected == null || actual == null || actual.isEmpty()) {
            return false;
        }
        byte[] want = expected.getBytes(StandardCharsets.UTF_8);
        byte[] got = actual.getBytes(StandardCharsets.UTF_8);
        int diff = want.length ^ got.length;
        for (int i = 0; i < want.length; i++) {
            diff |= want[i] ^ got[i % got.length];
        }
        return diff == 0;
    }
}
