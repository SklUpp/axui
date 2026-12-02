import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import type { BridgeClient } from "./client.ts";
import {
  ApiError,
  createApi,
  dumpTree,
  selectorBuilder,
  type NodeHandle,
} from "./api.ts";
import { appsFromValue } from "./ops.ts";
import type { KeyName, TreeInfo, UiNode } from "./types.ts";

const KEY_NAMES: readonly KeyName[] = [
  "back",
  "home",
  "recents",
  "notifications",
  "quickSettings",
  "powerDialog",
  "splitScreen",
  "volumeUp",
  "volumeDown",
];

const HELP = [
  "commands:",
  "  tree                    dump the current UI tree",
  "  find <text>             find nodes whose text contains <text>",
  "  click <n|text>          click the n-th find result, or the first node with text",
  "  type <text>             set text on the last find result or the first editable node",
  "  tap <x> <y>             tap screen coordinates",
  "  swipe <x1> <y1> <x2> <y2> [ms]",
  "  key <name>              back|home|recents|notifications|quickSettings|powerDialog|splitScreen|volumeUp|volumeDown",
  "  launch <app>            start a package and wait for its window",
  "  open <app>              alias for launch",
  "  app                     print current package and activity",
  "  status                  bridge/device health",
  "  apps                    list launchable packages",
  "  inspect                 alias for tree",
  "  act <args...>           run one ax act command",
  "  exec <args...>          run any ax command (e.g. exec flow run f.json)",
  "  watch on|off            stream bridge events",
  "  help                    this text",
  "  quit                    leave the shell",
].join("\n");

function formatNode(node: UiNode): string {
  const id = node.id ? `#${node.id}` : "";
  const text = node.text ? ` "${node.text}"` : "";
  const flags = node.clickable ? " clickable" : "";
  return `${node.key} ${node.cls}${id}${text} [${node.bounds.join(",")}]${flags}`;
}

function printTree(tree: TreeInfo): void {
  process.stdout.write(`${tree.pkg} ${tree.activity} ${tree.screen.width}x${tree.screen.height}\n`);
  const walk = (node: UiNode): void => {
    process.stdout.write(`${"  ".repeat(Math.min(node.depth, 40))}${formatNode(node)}\n`);
    node.children.forEach(walk);
  };
  walk(tree.root);
}

function parseNumber(value: string | undefined, what: string): number {
  const n = Number(value);
  if (value === undefined || !Number.isFinite(n)) throw new Error(`${what} must be a number`);
  return n;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Minimal interactive shell over one bridge client. */
export async function startRepl(client: BridgeClient): Promise<void> {
  const api = createApi(client);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let lastTree: TreeInfo | null = null;
  let matches: NodeHandle[] = [];
  let watching = false;
  let since = 0;
  let watcher: Promise<void> | null = null;

  const startWatch = (): void => {
    if (watching) {
      process.stdout.write("watch is already on\n");
      return;
    }
    watching = true;
    watcher = (async () => {
      while (watching) {
        try {
          const page = await client.events(since, 1000);
          since = page.next;
          for (const event of page.events) {
            process.stdout.write(`${event.id} ${event.kind} ${JSON.stringify(event.data)}\n`);
          }
        } catch (err) {
          if (watching) process.stderr.write(`watch: ${errorText(err)}\n`);
          watching = false;
        }
      }
    })();
    process.stdout.write("watch on\n");
  };

  const runAx = (args: string[]): void => {
    const res = spawnSync("ax", args, { stdio: "inherit" });
    if (res.error) process.stderr.write(`exec: ${errorText(res.error)}\n`);
    else if (res.status !== 0) process.stderr.write(`exec: exit ${res.status ?? "signal"}\n`);
  };

  const stopWatch = (): void => {
    watching = false;
    watcher?.catch(() => {});
    process.stdout.write("watch off\n");
  };

  try {
    for (;;) {
      let line: string;
      try {
        line = (await rl.question("ax> ")).trim();
      } catch {
        break;
      }
      if (!line) continue;

      const space = line.search(/\s/);
      const cmd = space < 0 ? line : line.slice(0, space);
      const arg = space < 0 ? "" : line.slice(space).trim();
      const words = arg ? arg.split(/\s+/) : [];

      try {
        switch (cmd) {
          case "inspect":
          case "tree": {
            lastTree = await dumpTree(client);
            matches = [];
            printTree(lastTree);
            break;
          }
          case "find": {
            if (!arg) {
              process.stdout.write("usage: find <text>\n");
              break;
            }
            lastTree = await dumpTree(client);
            matches = await selectorBuilder(client, [{ textContains: arg }]).find({ tree: lastTree });
            matches.forEach((handle, i) => {
              process.stdout.write(`[${i + 1}] ${formatNode(handle.node)}\n`);
            });
            if (!matches.length) process.stdout.write("no matches\n");
            break;
          }
          case "click": {
            if (!arg) {
              process.stdout.write("usage: click <n|text>\n");
              break;
            }
            const idx = Number(arg);
            if (Number.isInteger(idx) && idx >= 1) {
              const handle = matches[idx - 1];
              if (!handle) {
                process.stdout.write(`no match ${idx}; run find first\n`);
                break;
              }
              const clicked = await handle.click();
              process.stdout.write(`clicked ${clicked.key} ${clicked.text || clicked.bounds.join(",")}\n`);
              break;
            }
            const found = await selectorBuilder(client, [{ textContains: arg }]).findOne();
            if (!found) {
              process.stdout.write(`no node containing "${arg}"\n`);
              break;
            }
            const clicked = await found.click();
            process.stdout.write(`clicked ${clicked.key} ${clicked.text || clicked.bounds.join(",")}\n`);
            break;
          }
          case "type": {
            if (!arg) {
              process.stdout.write("usage: type <text>\n");
              break;
            }
            let target: NodeHandle | null = matches[0]?.node.editable ? matches[0] : null;
            if (!target) {
              const tree = lastTree ?? (await dumpTree(client));
              target = await selectorBuilder(client, [{ editable: true }]).findOne({ tree });
            }
            if (!target) {
              process.stdout.write("no editable node\n");
              break;
            }
            await target.setText(arg);
            process.stdout.write(`typed into ${target.key()} (${target.id() || target.cls()})\n`);
            break;
          }
          case "tap": {
            if (words.length !== 2) {
              process.stdout.write("usage: tap <x> <y>\n");
              break;
            }
            const clicked = await api.click(parseNumber(words[0], "x"), parseNumber(words[1], "y"));
            process.stdout.write(`tapped ${clicked.bounds.join(",")}\n`);
            break;
          }
          case "swipe": {
            if (words.length < 4 || words.length > 5) {
              process.stdout.write("usage: swipe <x1> <y1> <x2> <y2> [ms]\n");
              break;
            }
            const ms = words.length === 5 ? parseNumber(words[4], "ms") : undefined;
            await api.swipe(
              parseNumber(words[0], "x1"),
              parseNumber(words[1], "y1"),
              parseNumber(words[2], "x2"),
              parseNumber(words[3], "y2"),
              ms,
            );
            process.stdout.write("swiped\n");
            break;
          }
          case "key": {
            if (!KEY_NAMES.includes(arg as KeyName)) {
              process.stdout.write(`usage: key <${KEY_NAMES.join("|")}>\n`);
              break;
            }
            await api.key(arg as KeyName);
            process.stdout.write(`key ${arg}\n`);
            break;
          }
          case "launch": {
            if (!arg) {
              process.stdout.write("usage: launch <app>\n");
              break;
            }
            await api.launch(arg);
            process.stdout.write(`launched ${arg}\n`);
            break;
          }
          case "app": {
            const pkg = await api.currentPackage();
            const activity = await api.currentActivity();
            process.stdout.write(`${pkg} ${activity}\n`);
            break;
          }
          case "open": {
            if (!arg) {
              process.stdout.write("usage: open <app>\n");
              break;
            }
            await api.launch(arg);
            lastTree = await dumpTree(client);
            process.stdout.write(`opened ${lastTree.pkg} ${lastTree.activity}\n`);
            break;
          }
          case "status": {
            const health = await client.health();
            process.stdout.write(
              `${health.ok ? "ok" : "down"} bridge ${health.version} ` +
                `sdk=${health.agent.sdk} pkg=${health.agent.pkg} ` +
                `ready=${health.agent.ready}\n`,
            );
            break;
          }
          case "apps": {
            const res = await client.call("apps");
            const apps = appsFromValue(res.value);
            for (const app of apps) process.stdout.write(`${app.pkg}\t${app.label}\n`);
            break;
          }
          case "act": {
            if (!arg) {
              process.stdout.write("usage: act <args...>\n");
              break;
            }
            runAx(["act", ...words]);
            break;
          }
          case "exec":
          case "ax": {
            if (!arg) {
              process.stdout.write("usage: exec <ax args...>\n");
              break;
            }
            runAx(words);
            break;
          }
          case "watch": {
            if (arg === "on") startWatch();
            else if (arg === "off") stopWatch();
            else process.stdout.write("usage: watch on|off\n");
            break;
          }
          case "help":
            process.stdout.write(`${HELP}\n`);
            break;
          case "quit":
          case "exit":
            return;
          default:
            process.stdout.write(`unknown command "${cmd}" (type help)\n`);
        }
      } catch (err) {
        if (err instanceof ApiError) process.stderr.write(`error (${err.code}): ${err.message}\n`);
        else process.stderr.write(`error: ${errorText(err)}\n`);
      }
    }
  } finally {
    watching = false;
    // TS cannot see the closure assignment above, so it narrows this to null.
    (watcher as Promise<void> | null)?.catch(() => {});
    rl.close();
  }
}
