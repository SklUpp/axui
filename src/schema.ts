// Machine-readable catalog of the ax CLI. `ax schema` prints it verbatim, and
// tests assert every dispatched command appears here, so keep this in sync with
// src/cli.ts.

export type FlagType = "string" | "boolean" | "number";
export type OutputKind = "stdout-json" | "stdout-human" | "stderr-human" | "both";

export interface SchemaFlag {
  name: string;
  type: FlagType;
  required?: boolean;
  default?: string | number | boolean;
  values?: string[];
  note?: string;
}

export interface SchemaCommand {
  name: string;
  summary: string;
  usage: string;
  mutates: boolean;
  flags: SchemaFlag[];
  output: OutputKind;
}

export interface SchemaError {
  exitCode: number;
  summary: string;
}

export interface SchemaDoc {
  name: string;
  version: string;
  exitCodes: Record<string, string>;
  errors: Record<string, SchemaError>;
  commands: SchemaCommand[];
}

/** Canonical failure codes shared by the CLI, `ax script`, and JSON docs.
 * `aborted` covers a HUD abort and a cancelled request and is never retried. */
export const ERROR_CODES: Record<string, SchemaError> = {
  aborted: { exitCode: 1, summary: "user abort via the HUD or a cancelled request" },
  ambiguous: { exitCode: 1, summary: "the target matched more than one node" },
  not_found: { exitCode: 1, summary: "no node or app matched the request" },
  stale_key: { exitCode: 1, summary: "the node key predates a screen change" },
  assertion: { exitCode: 5, summary: "an explicit verification or flow assert failed" },
  timeout: { exitCode: 4, summary: "the operation or wait exceeded its deadline" },
  unreachable: { exitCode: 3, summary: "the bridge cannot be reached (a transport timeout exits 4)" },
  unauthorized: { exitCode: 3, summary: "the bridge rejected the token" },
  no_bridge: { exitCode: 3, summary: "the axbridge API is not served at AX_URL" },
  bad_request: { exitCode: 1, summary: "the bridge rejected the op or its arguments" },
  bad_response: { exitCode: 1, summary: "the bridge returned a malformed response" },
  device_error: { exitCode: 1, summary: "the device-side op failed" },
  locked: { exitCode: 1, summary: "input is blocked by the ax lock overlay" },
  scope_not_found: { exitCode: 1, summary: "--within matched no scope node" },
  usage: { exitCode: 2, summary: "invalid command line" },
  unsupported: { exitCode: 1, summary: "the bridge or CLI does not support the op" },
  busy: { exitCode: 1, summary: "the bridge is busy; retry later" },
  internal: { exitCode: 1, summary: "an unexpected client-side error" },
};

/** The client reports a cancelled AbortSignal as `cancelled`/`canceled`; docs call it `aborted`. */
export function canonicalCode(code: string): string {
  return code === "cancelled" || code === "canceled" ? "aborted" : code;
}

const TIMEOUT_MESSAGE = /timed?\s*-?\s*out|timeout|operation was aborted/i;

/** One mapping for every failure. A transport timeout arrives as `unreachable`
 * with a timeout/abort message, so it keeps exit 4 instead of 3. */
export function exitCodeFor(code: string, message = ""): number {
  if (/\baborted by user\b/i.test(message)) return 1;
  switch (canonicalCode(code)) {
    case "assertion":
      return 5;
    case "timeout":
      return 4;
    case "unreachable":
    case "no_bridge":
    case "unauthorized":
      return TIMEOUT_MESSAGE.test(message) ? 4 : 3;
    case "usage":
      return 2;
    default:
      return 1;
  }
}

const JSON_FLAG: SchemaFlag = { name: "json", type: "boolean" };

const ACT_TARGET_FLAGS: SchemaFlag[] = [
  { name: "node", type: "string", note: "tree key from ax inspect" },
  { name: "sid", type: "string" },
  { name: "gid", type: "string", note: "12-hex structural id; repeated ids are ambiguous unless --first" },
  { name: "text", type: "string" },
  { name: "desc", type: "string" },
  { name: "id", type: "string" },
  { name: "cls", type: "string" },
  { name: "role", type: "string", note: "normalized node role" },
  { name: "at", type: "string", note: "x,y screen coordinates" },
];

import { VERSION } from "./version.ts";

export const SCHEMA: SchemaDoc = {
  name: "ax",
  version: VERSION,
  exitCodes: {
    "0": "ok",
    "1": "device or operation error or user abort (aborted); never retried when aborted",
    "2": "usage error",
    "3": "bridge unreachable or unauthorized",
    "4": "timeout",
    "5": "failed explicit verification",
  },
  errors: ERROR_CODES,
  commands: [
    {
      name: "pair",
      summary: "Store the bridge token in the config file.",
      usage: "ax pair <token>",
      mutates: true,
      flags: [],
      output: "stderr-human",
    },
    {
      name: "init",
      summary: "Create an empty config file; refuses to overwrite a saved token without --force.",
      usage: "ax init [--force]",
      mutates: true,
      flags: [{ name: "force", type: "boolean", note: "overwrite a saved token" }],
      output: "stderr-human",
    },
    {
      name: "connect",
      summary: "Probe the bridge, optionally install/forward/enable over adb, import the token, and save config.",
      usage:
        "ax connect [--url URL] [--adb SERIAL] [--install PATH] [--enable-service] [--json]",
      mutates: true,
      flags: [
        { name: "url", type: "string", note: "override AX_URL/config (loopback unless AX_ALLOW_REMOTE=1)" },
        { name: "adb", type: "string", note: "serial from `adb devices`; needed when several are attached" },
        { name: "install", type: "string", note: "adb install -r this APK" },
        {
          name: "enable-service",
          type: "boolean",
          note: "over adb only: write enabled_accessibility_services/accessibility_enabled, then open MainActivity",
        },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "doctor",
      summary: "Check app server, token, and accessibility service state.",
      usage: "ax doctor [--fix-commands] [--json]",
      mutates: false,
      flags: [
        JSON_FLAG,
        {
          name: "fix-commands",
          type: "boolean",
          note: "print copy-paste remediation commands; never executes them",
        },
      ],
      output: "both",
    },
    {
      name: "status",
      summary: "Print the /health summary.",
      usage: "ax status [--json]",
      mutates: false,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "inspect",
      summary: "Read the screen as a compact map, a full tree, or a word query.",
      usage:
        "ax inspect [--query W] [--all] [--full] [--brief] [--windows] [--wait-idle] [--max N] [--depth N] [--interactive] [--since HASH] [--json]",
      mutates: false,
      flags: [
        { name: "query", type: "string", note: "word search with ancestors and selector candidates" },
        { name: "all", type: "boolean", note: "include invisible nodes" },
        { name: "full", type: "boolean", note: "raw nested tree instead of the compact map" },
        { name: "brief", type: "boolean", note: "compact JSON map" },
        { name: "windows", type: "boolean", note: "include the accessibility window list" },
        { name: "wait-idle", type: "boolean", note: "wait for the screen to settle before dumping" },
        { name: "max", type: "number", default: 80 },
        { name: "depth", type: "number", note: "with --full: limit tree depth" },
        { name: "interactive", type: "boolean", note: "with --full: interactive nodes only" },
        { name: "since", type: "string", note: "with --full: return unchanged when the hash matches" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "act",
      summary: "Perform one action on a target, or run an ordered step batch.",
      usage:
        'ax act <action> [--node K | --sid S | --gid G | --text/--desc/--id/--cls/--role S | --at x,y] [--value S] [--name K] [--direction D | --from x,y --to x,y] [--path "x,y;..."] [--gone K] [--gone-gid G] [--appear S] [--verify-pkg P] [--first] [--timeout 5000] [--json]\n' +
        'ax act scrollUntil [--node K | --sid S] [--direction up|down|left|right] [--max-scrolls 5] [--text S] [--text-contains S] [--desc S] [--desc-contains S] [--id S] [--timeout 5000] [--json]\n' +
        "ax act --steps '<json|@file|->' [--json]",
      mutates: true,
      flags: [
        ...ACT_TARGET_FLAGS,
        {
          name: "value",
          type: "string",
          note: "text for the type action",
        },
        { name: "name", type: "string", note: "key name for the key action" },
        {
          name: "direction",
          type: "string",
          values: ["up", "down", "left", "right"],
          note: "scroll or swipe direction",
        },
        { name: "from", type: "string", note: "swipe start x,y" },
        { name: "to", type: "string", note: "swipe end x,y" },
        { name: "path", type: "string", note: "gesture points: semicolon-separated integer x,y" },
        { name: "ms", type: "number", note: "swipe/gesture duration in ms" },
        { name: "clear", type: "boolean", note: "type: clear the field first" },
        { name: "gone", type: "string", note: "verification: this tree key must disappear" },
        { name: "gone-gid", type: "string", note: "verification: no node with this structural id may remain" },
        { name: "appear", type: "string", note: "verification: this text must appear" },
        { name: "verify-pkg", type: "string", note: "verification: foreground package" },
        { name: "first", type: "boolean", note: "act on the first match when a selector is ambiguous" },
        { name: "max-scrolls", type: "number", default: 5, note: "scrollUntil: scroll budget (1..25)" },
        { name: "text-contains", type: "string", note: "scrollUntil: text substring predicate" },
        { name: "desc-contains", type: "string", note: "scrollUntil: description substring predicate" },
        { name: "timeout", type: "number", default: 5000 },
        { name: "steps", type: "string", note: "JSON batch steps, @file, or - for stdin" },
        { name: "idem", type: "string", note: "device-side idempotency key for act-based actions" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "auto",
      summary: "Execute a deterministic goal (open/click/type/wait/swipe/scroll) with verification.",
      usage:
        'ax auto "<goal>" [--dry-run] [--keep] [--lock|--no-lock] [--hud|--no-hud] [--timeout 30000] [--max-scroll 5] [--max-actions 25]\n' +
        '          [--app <pkg|label>] [--within <selector>] [--strict|--first] [--max-recover 2] [--max-back 2]\n' +
        '          [--no-back] [--no-dismiss] [--allow-permissions] [--no-explore] [--until <selector|json>] [--max-attempts N]\n' +
        '          [--journal PATH] [--sid <sid>|--node <key>] [--shot-on-fail] [--visual|--no-visual] [--graph|--no-graph]\n' +
        '          [--emit-flow] [--flow-out PATH] [--persist-labels] [--json]',
      mutates: true,
      flags: [
        { name: "dry-run", type: "boolean", note: "print the planned flow without acting" },
        { name: "lock", type: "boolean", note: "block user input until the run ends" },
        { name: "no-lock", type: "boolean", note: "do not block user input (wins over --lock)" },
        { name: "hud", type: "boolean", note: "show the Abort HUD for this run" },
        { name: "no-hud", type: "boolean", note: "never show the HUD" },
        { name: "timeout", type: "number", default: 30000 },
        { name: "max-scroll", type: "number", default: 5 },
        { name: "max-actions", type: "number", default: 25 },
        { name: "max-recover", type: "number", default: 2, note: "recovery actions per step" },
        { name: "max-back", type: "number", default: 2, note: "BACK presses per run" },
        { name: "app", type: "string", note: "launch this package or label first" },
        { name: "within", type: "string", note: "scope target lookup and scrolling" },
        { name: "strict", type: "boolean", note: "fail ambiguous targets (default)" },
        { name: "first", type: "boolean", note: "act on the top ambiguous candidate" },
        { name: "no-back", type: "boolean", note: "disable the BACK recovery rung" },
        { name: "no-dismiss", type: "boolean", note: "disable allowlisted dialog dismissal" },
        {
          name: "allow-permissions",
          type: "boolean",
          note: "default: a permission dialog stops the run; set to grant Allow on recognized system dialogs (real OS permissions)",
        },
        {
          name: "explore",
          type: "boolean",
          note: "compatibility no-op; the one-shot drawer/overflow probe is on by default",
        },
        {
          name: "no-explore",
          type: "boolean",
          note: "disable the default one-shot drawer/overflow probe",
        },
        {
          name: "graph",
          type: "boolean",
          default: true,
          note: "record verified screens and transitions (default on)",
        },
        { name: "no-graph", type: "boolean", note: "disable structural graph recording" },
        {
          name: "persist-labels",
          type: "boolean",
          note: "persist vetted static UI labels; default stores structure only",
        },
        {
          name: "until",
          type: "string",
          note: "selector shorthand (e.g. '#done' or '*Saved') or JSON selector/constraint object; stop when it holds",
        },
        {
          name: "max-attempts",
          type: "number",
          default: 1,
          note: "whole-run attempts in task mode (integer >= 1)",
        },
        { name: "journal", type: "string", note: "append JSONL attempts to this path" },
        { name: "sid", type: "string", note: "explicit accessibility node id" },
        { name: "node", type: "string", note: "explicit tree key" },
        { name: "keep", type: "boolean", note: "keep the temp audit flow" },
        { name: "shot-on-fail", type: "boolean", note: "write a temp PNG when the run fails" },
        { name: "visual", type: "boolean", note: "compare target bounds PNG crop before/after click when tree does not change" },
        { name: "no-visual", type: "boolean", note: "disable the visual bounds-diff fallback (wins over --visual)" },
        {
          name: "emit-flow",
          type: "boolean",
          note: "include reproducible flow JSON in --json output, or print it in human mode",
        },
        { name: "flow-out", type: "string", note: "write the reproducible flow JSON to this path on success or --dry-run" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "flow",
      summary: "Run, record, or scaffold a JSON flow file.",
      usage:
        "ax flow run <flow.json> [--app <pkg|label>] [--lock|--no-lock] [--hud|--no-hud] [--var k=v ...] [--within <selector>] [--timeout N] [--no-dismiss] [--allow-permissions] [--journal PATH] [--shot-on-fail] [--graph|--no-graph] [--persist-labels] [--json]\n" +
        "ax flow record [-o flow.json] [--duration 15000] [--json]\n" +
        "ax flow scaffold [-o flow.json] [--force] [--json]",
      mutates: true,
      flags: [
        { name: "lock", type: "boolean", note: "run: block user input until the run ends" },
        { name: "no-lock", type: "boolean", note: "run: do not block user input (wins over --lock)" },
        { name: "hud", type: "boolean", note: "run: show the Abort HUD" },
        { name: "no-hud", type: "boolean", note: "run: never show the HUD" },
        { name: "app", type: "string", note: "run: launch this package or label first" },
        { name: "var", type: "string", note: "run: template variable k=v" },
        { name: "within", type: "string", note: "run: scope every target lookup" },
        { name: "timeout", type: "number", note: "run: whole-run deadline in ms (1..600000); default none" },
        { name: "journal", type: "string", note: "run: append JSONL attempts to this path" },
        { name: "shot-on-fail", type: "boolean", note: "run: capture a PNG on failed attempts" },
        { name: "no-dismiss", type: "boolean", note: "run: do not dismiss allowlisted dialogs during launch or recovery" },
        {
          name: "allow-permissions",
          type: "boolean",
          note: "run: default stops on a permission dialog; set to grant Allow (real OS permissions)",
        },
        {
          name: "graph",
          type: "boolean",
          default: true,
          note: "run: record verified screens and transitions (default on)",
        },
        { name: "no-graph", type: "boolean", note: "run: disable structural graph recording" },
        {
          name: "persist-labels",
          type: "boolean",
          note: "run: persist vetted static UI labels; default stores structure only",
        },
        { name: "o", type: "string" },
        { name: "output", type: "string" },
        { name: "duration", type: "number", default: 15000, note: "record: clamped to 500..120000 ms" },
        { name: "force", type: "boolean", note: "scaffold: overwrite an existing -o file" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "graph",
      summary: "Inspect, build, or prune the structural screen graph recorded by auto/flow.",
      usage:
        "ax graph screens [--device KEY] [--app PKG] [--json]\n" +
        "ax graph show <screen-id> [--device KEY] [--app PKG] [--json]\n" +
        "ax graph find <query> [--device KEY] [--app PKG] [--json]\n" +
        "ax graph path <target> [--from SCREEN] [--device KEY] [--app PKG] [--emit-flow] [--json]\n" +
        "ax graph export [--format mermaid|dot] [-o FILE] [--device KEY] [--app PKG] [--json]\n" +
        "ax graph prune [--device KEY] [--app PKG] [--older-than MS] [--json]\n" +
        "ax graph build [<pkg|label>] [--max-screens 20] [--max-actions 60] [--timeout 60000]\n" +
        "          [--allow-toggles] [--persist-labels] [--json]",
      mutates: true,
      flags: [
        { name: "app", type: "string", note: "package or label; queries filter to it, build launches it" },
        { name: "device", type: "string", note: "device key; default resolved from the bridge" },
        { name: "from", type: "string", note: "path: starting screen id" },
        { name: "older-than", type: "number", note: "prune: age in ms or Nd/Nh/Nm/Nms" },
        { name: "max-screens", type: "number", default: 20, note: "build: screen cap" },
        { name: "max-actions", type: "number", default: 60, note: "build: action cap" },
        { name: "timeout", type: "number", default: 60000, note: "build: wall-clock budget in ms" },
        {
          name: "allow-toggles",
          type: "boolean",
          note: "build: flip switches/checkboxes; default records without flipping",
        },
        {
          name: "persist-labels",
          type: "boolean",
          note: "persist vetted static UI labels; default stores structure only",
        },
        { name: "emit-flow", type: "boolean", note: "path: emit a runnable Flow JSON for the found route" },
        { name: "format", type: "string", default: "mermaid", note: "export: mermaid or dot" },
        { name: "o", type: "string" },
        { name: "output", type: "string" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "script",
      summary: "Run a JavaScript automation script.",
      usage: "ax script <file.js> [args...] [--json]",
      mutates: true,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "screenshot",
      summary: "Capture a screenshot to a PNG file.",
      usage: "ax screenshot [-o file.png] [--scale 1] [--crop x,y,w,h] [--json]",
      mutates: false,
      flags: [
        { name: "o", type: "string" },
        { name: "output", type: "string" },
        { name: "scale", type: "number", default: 1, note: "0 < scale <= 1" },
        {
          name: "crop",
          type: "string",
          note: "one comma-separated x,y,width,height in raw display pixels, before scaling; spaces after commas allowed",
        },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "open",
      summary: "Start an app by package or label and wait for its window.",
      usage: "ax open <pkg|label|http(s)-uri> [--uri URL] [--timeout 20000] [--json]",
      mutates: true,
      flags: [
        { name: "uri", type: "string", note: "http(s) URL to open; other schemes are rejected client-side" },
        { name: "timeout", type: "number", default: 20000 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "apps",
      summary: "List launchable packages.",
      usage: "ax apps [--json]",
      mutates: false,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "apk",
      summary: "Build or read a static APK index: package version, locale strings, and translations by resource id.",
      usage:
        "ax apk index <pkg> [--apk PATH] [--adb SERIAL] [--refresh] [--json] | " +
        "ax apk translate <pkg> <text> [--apk PATH] [--adb SERIAL] [--refresh] [--json]",
      mutates: true,
      flags: [
        { name: "apk", type: "string", note: "explicit APK path; default ~/.cache/axui/apk/<pkg>/base.apk" },
        { name: "adb", type: "string", note: "serial used for pm path/pull" },
        { name: "refresh", type: "boolean", note: "ignore the cache and rebuild the index" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "lock",
      summary: "Block user touches with a full-screen overlay, or report/unlock it.",
      usage: "ax lock on|off [--message S] [--timeout N] [--json]",
      mutates: true,
      flags: [
        { name: "message", type: "string", note: "text under the overlay title" },
        { name: "timeout", type: "number", note: "auto-expiry in ms (1..600000)" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "disable",
      summary: "Shut down the bridge and turn the accessibility service off.",
      usage: "ax disable [--json]",
      mutates: true,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "watch",
      summary: "Stream UI/app change events.",
      usage: "ax watch [--interval 400] [--count N] [--json]",
      mutates: false,
      flags: [
        { name: "interval", type: "number", default: 400 },
        { name: "count", type: "number" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "clipboard",
      summary: "Read or replace the primary clipboard text.",
      usage: "ax clipboard [get | set <text>] [--json]",
      mutates: true,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "shell",
      summary: "Start an interactive REPL.",
      usage: "ax shell",
      mutates: true,
      flags: [],
      output: "stderr-human",
    },
    {
      name: "schema",
      summary: "Print this machine-readable command catalog.",
      usage: "ax schema [--json]",
      mutates: false,
      flags: [JSON_FLAG],
      output: "stdout-json",
    },
    {
      name: "mcp",
      summary: "Run the MCP stdio server (JSON-RPC 2.0, newline-delimited).",
      usage: "ax mcp",
      mutates: true,
      flags: [],
      output: "both",
    },
    {
      name: "help",
      summary: "Print the command list.",
      usage: "ax help",
      mutates: false,
      flags: [],
      output: "stdout-human",
    },
  ],
};
