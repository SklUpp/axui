#!/usr/bin/env bun
/* Device smoke test: proves the APK + accessibility service answer the protocol.
 * Usage: bun scripts/smoke.ts [--click]
 * Exit: 0 ok, 1 protocol failure, 3 bridge unreachable/unauthorized.
 */
import { BridgeError, clientFromEnv } from "../src/client.ts";
// @ts-ignore shared/selector.js ships without TypeScript declarations.
import AxSelect from "../shared/selector.js";
import type { TreeInfo, UiNode } from "../src/types.ts";

interface Match {
  node: UiNode;
  key: string;
  ancestors: UiNode[];
}
interface SelectApi {
  find(root: UiNode, sel: unknown, opts?: { limit?: number }): Match[];
  eachNode(root: UiNode, fn: (n: UiNode) => void): void;
}

const S = AxSelect as SelectApi;
const doClick = process.argv.includes("--click");
const client = clientFromEnv();

try {
  const health = await client.health();
  console.log(
    `health  ok v${health.version} service=${health.agent.ready ? "ready" : "off"} pkg=${health.agent.pkg} sdk=${health.agent.sdk}`,
  );
  if (!health.agent.ready) {
    console.error("accessibility service is not bound; enable axbridge in Settings → Accessibility");
    process.exit(3);
  }

  const ping = await client.call("ping", {}, 5000);
  if (!ping.ok) throw new Error(`ping failed: ${ping.error ?? ping.code}`);
  console.log(`ping    ok ${JSON.stringify(ping.value)}`);

  const treeRes = await client.call("tree", { visibleOnly: true }, 10000);
  if (!treeRes.ok) throw new Error(`tree failed: ${treeRes.error ?? treeRes.code}`);
  const tree = treeRes.value as TreeInfo;
  let count = 0;
  S.eachNode(tree.root, () => {
    count++;
  });
  console.log(`tree    ok pkg=${tree.pkg} nodes=${count} screen=${tree.screen.width}x${tree.screen.height}`);

  const target = S.find(tree.root, [{ clickable: true, areaMin: 100 }], { limit: 1 })[0];
  if (!target) {
    console.log("nodes   no clickable node on screen (ok)");
  } else {
    const label = target.node.text || target.node.desc || target.node.id || target.node.cls;
    console.log(`nodes   first clickable: key=${target.key} "${label}" bounds=${target.node.bounds.join(",")}`);
    if (doClick) {
      const clicked = await client.call(
        "click",
        {
          key: target.key,
          expect: {
            text: target.node.text,
            id: target.node.id,
            cls: target.node.cls,
            bounds: target.node.bounds,
          },
        },
        5000,
      );
      if (!clicked.ok) throw new Error(`click failed: ${clicked.error ?? clicked.code}`);
      console.log(`click   ok ${JSON.stringify(clicked.value)}`);
    } else {
      console.log("click   skipped (pass --click to tap that node)");
    }
  }
  console.log("smoke   PASS");
} catch (err) {
  if (err instanceof BridgeError) {
    console.error(`smoke   FAIL ${err.code}: ${err.message}`);
    process.exit(3);
  }
  console.error(`smoke   FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
