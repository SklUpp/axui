import { afterEach, describe, expect, test } from "bun:test";
import {
  ApiError,
  createApi,
  ExitSignal,
  expectOf,
  locateByKey,
  NotFoundError,
  SelectorBuilder,
  selectorBuilder,
  WaitTimeoutError,
} from "../src/api.ts";
import { BridgeClient } from "../src/client.ts";
import { dumpTree } from "../src/ops.ts";
import { startFakeBridge, type FakeBridge } from "./fake-device.ts";

const bridges: FakeBridge[] = [];

function clientFor(opts: { screen?: "login" | "welcome" | "dupedit" } = {}): { client: BridgeClient; bridge: FakeBridge } {
  const bridge = startFakeBridge();
  if (opts.screen) bridge.state.screen = opts.screen;
  bridges.push(bridge);
  return { client: new BridgeClient({ url: bridge.url, token: bridge.token }), bridge };
}
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.stop();
});

describe("script api surface", () => {
  test("locateByKey rejects foreign roots and walks the fake tree", async () => {
    const { client } = clientFor();
    const info = await dumpTree(client);
    expect(locateByKey(info.root, "0")?.key).toBe("0");
    expect(locateByKey(info.root, "1")).toBeNull();
    expect(locateByKey(info.root, "0.0.0.0")).toBeNull();
  });

  test("locateByKey walks nested keys and rejects out-of-range", async () => {
    const { client } = clientFor();
    const info = await dumpTree(client);
    expect(locateByKey(info.root, "0.1")?.key).toBe("0.1");
    expect(locateByKey(info.root, "1.1")).toBeNull();
    expect(locateByKey(info.root, "0.99")).toBeNull();
    expect(locateByKey(info.root, "0.nope")).toBeNull();
    expect(locateByKey(info.root, "0.-1")).toBeNull();
  });

  test("expectOf captures identity fields for keyed actions", async () => {
    const { client } = clientFor();
    const info = await dumpTree(client);
    const node = locateByKey(info.root, "0.1");
    if (!node) throw new Error("username node missing");
    expect(expectOf(node)).toMatchObject({ id: "username", cls: node.cls, bounds: node.bounds });
  });

  test("error classes carry codes and selector context", () => {
    const sel = [{ text: "Missing" }];
    expect(new WaitTimeoutError(sel, 80).code).toBe("timeout");
    expect(new WaitTimeoutError(sel, 80).message).toContain("80ms");
    expect(new NotFoundError(sel).code).toBe("not_found");
    expect(new ApiError("boom", "device_error").code).toBe("device_error");
    expect(new ExitSignal(3).code).toBe(3);
  });

  test("selectorBuilder passes builders through and wraps raw selectors", async () => {
    const { client } = clientFor();
    const api = createApi(client);
    const builder = api.text("Login");
    expect(builder).toBeInstanceOf(SelectorBuilder);
    expect(selectorBuilder(client, builder)).toBe(builder);
    const wrapped = selectorBuilder(client, [{ text: "Login" }]);
    expect(wrapped).toBeInstanceOf(SelectorBuilder);
    expect(wrapped.sel).toEqual([{ text: "Login" }]);
  });

  test("find/count/exists on the builder see the fake screen", async () => {
    const { client } = clientFor();
    const api = createApi(client);
    expect(await api.text("Login").count()).toBe(1);
    expect(await api.text("Nope").exists()).toBe(false);
    expect(await api.text("Login").exists()).toBe(true);
    const one = await api.text("Login").findOne();
    expect(one?.text()).toBe("Login");
    expect(await api.text("Nope").findOne()).toBeNull();
  });

  test("builder chains every sugar without losing the client", async () => {
    const { client } = clientFor();
    const api = createApi(client);
    const chained = api
      .text("Login")
      .textContains("og")
      .desc("d")
      .descContains("d")
      .id("x")
      .idContains("x")
      .cls("android.widget.Button")
      .clsContains("Button")
      .pkg("com.example.app")
      .clickable()
      .scrollable()
      .editable()
      .checked()
      .enabled()
      .boundsSel([0, 0, 1080, 2400]);
    expect(chained.sel[0]).toEqual({
      text: "Login",
      textContains: "og",
      desc: "d",
      descContains: "d",
      id: "x",
      idContains: "x",
      cls: "android.widget.Button",
      clsContains: "Button",
      pkg: "com.example.app",
      clickable: true,
      scrollable: true,
      editable: true,
      checked: true,
      enabled: true,
      boundsInside: [0, 0, 1080, 2400],
    });
    expect(await chained.exists()).toBe(false);
  });

  test("textMatches builder matches the fake screen", async () => {
    const { client } = clientFor();
    const api = createApi(client);
    expect(await api.textMatches("^Log").exists()).toBe(true);
  });

  test("coordinate clicks, long clicks, and key presses reach the device", async () => {
    const { client, bridge } = clientFor({ screen: "welcome" });
    const api = createApi(client);
    await api.key("back");
    expect(bridge.state.screen).toBe("login");
    const clicked = await api.click(540, 820);
    expect(clicked.text).toBe("Login");
    await api.click(540, 460);
    const pressed = await api.longClick(540, 820);
    expect(pressed.text).toBe("Login");
    await api.press(100, 100, 50);
    expect(bridge.state.lastGesture).toEqual([[100, 100], [101, 100]]);
    await api.swipe(100, 200, 100, 100, 300);
    expect(bridge.state.swipes).toBe(1);
  });

  test("launch by package and label plus current activity", async () => {
    const { client, bridge } = clientFor();
    const api = createApi(client);
    await api.launch("com.example.app");
    expect(bridge.state.pkg).toBe("com.example.app");
    expect(await api.currentActivity()).toContain("com.example.app");
    await api.launch("Settings");
    expect(bridge.state.pkg).toBe("com.android.settings");
    expect(await api.currentPackage()).toBe("com.android.settings");
  });

  test("launch with timeout and unknown label reports not_found", async () => {
    const { client } = clientFor();
    const api = createApi(client);
    await api.launch("com.example.app", 5000);
    try {
      await api.launch("no-such-app-xyz");
      throw new Error("expected launch to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe("not_found");
    }
  });

  test("screenshot returns a decodable PNG of the device display", async () => {
    const { client, bridge } = clientFor();
    const api = createApi(client);
    const shot = await api.screenshot();
    const raw = Buffer.from(shot.png, "base64");
    expect(raw.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(shot.width).toBe(bridge.state.display.width);
    expect(shot.height).toBe(bridge.state.display.height);
    expect(shot.screen).toEqual({ width: bridge.state.display.width, height: bridge.state.display.height });
  });

  test("log writes to the injected sink and toast reaches stderr", async () => {
    const { client } = clientFor();
    const logged: unknown[][] = [];
    const api = createApi(client, { log: (...args: unknown[]) => logged.push(args) });
    api.log("hello-log", 42);
    expect(logged).toEqual([["hello-log", 42]]);
    const chunks: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      api.toast("hi-toast");
    } finally {
      process.stderr.write = original;
    }
    expect(chunks.join("")).toContain("hi-toast");
  });

  test("exit throws ExitSignal with the code", () => {
    const { client } = clientFor();
    const api = createApi(client);
    try {
      api.exit(4);
      throw new Error("expected exit to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ExitSignal);
      expect((err as ExitSignal).code).toBe(4);
    }
  });

  test("NodeHandle accessors expose the bound node", async () => {
    const { client } = clientFor();
    const api = createApi(client);
    const handle = await api.text("Login").findOne();
    if (!handle) throw new Error("login handle missing");
    expect(handle.text()).toBe("Login");
    expect(handle.key().length).toBeGreaterThan(0);
    expect(handle.bounds().length).toBe(4);
    expect(handle.cls()).toContain("Button");
    expect(handle.pkg()).toBe("com.example.app");
    expect(handle.clickable()).toBe(true);
    expect(handle.id()).toBe("");
    expect(handle.desc()).toBe("");
    expect(handle.children()).toEqual([]);
    const parent = handle.parent();
    if (!parent) throw new Error("login parent missing");
    expect(parent.key()).toBe("0");
    expect(parent.parent()).toBeNull();
    expect(handle.index()).toBe(3);
  });

  test("NodeHandle click retries once after a stale key", async () => {
    const { client, bridge } = clientFor();
    const api = createApi(client);
    const handle = await api.text("Login").findOne();
    if (!handle) throw new Error("login handle missing");
    await api.id("username").setText("bob");
    handle.node.key = "0.9.9";
    await handle.click();
    expect(bridge.state.screen).toBe("welcome");
  });

  test("NodeHandle click and setText hit missing paths", async () => {
    const { client, bridge } = clientFor();
    const api = createApi(client);
    try {
      await api.text("Nope").click();
      throw new Error("expected click to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(NotFoundError);
    }
    try {
      await api.text("Nope").setText("x");
      throw new Error("expected setText to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(NotFoundError);
    }
    const user = await api.id("username").findOne();
    if (!user) throw new Error("username missing");
    await user.setText("bob");
    expect(bridge.state.fields.username).toBe("bob");
    const long = await api.text("Login").findOne();
    await long?.longClick();
    expect(bridge.state.lastAction).toContain("Login");
    expect(await user.exists()).toBe(false);
  });
});
