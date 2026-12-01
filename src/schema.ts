// Machine-readable catalog of the ax CLI. `ax schema` prints it verbatim, and
// tests assert every dispatched command appears here, so keep this in sync with
// src/cli.ts.

export type FlagType = "string" | "boolean" | "number";
export type OutputKind = "stdout-json" | "stderr-human" | "both";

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

export interface SchemaDoc {
  name: string;
  version: string;
  exitCodes: Record<string, string>;
  commands: SchemaCommand[];
}

const SELECTOR_FLAGS: SchemaFlag[] = [
  { name: "text", type: "string" },
  { name: "text-contains", type: "string" },
  { name: "text-regex", type: "string" },
  { name: "id", type: "string" },
  { name: "id-contains", type: "string" },
  { name: "desc", type: "string" },
  { name: "desc-contains", type: "string" },
  { name: "cls", type: "string" },
  { name: "pkg", type: "string" },
  { name: "clickable", type: "boolean" },
  { name: "scrollable", type: "boolean" },
  { name: "editable", type: "boolean" },
  { name: "checked", type: "boolean" },
  { name: "enabled", type: "boolean" },
  { name: "bounds", type: "string" },
  { name: "inside", type: "string" },
  { name: "area-min", type: "number" },
  { name: "area-max", type: "number" },
  { name: "depth", type: "number" },
  { name: "or", type: "boolean" },
];

const JSON_FLAG: SchemaFlag = { name: "json", type: "boolean" };

// `type` consumes --text as the text to type, so it must not appear twice.
const TYPE_SELECTOR_FLAGS = SELECTOR_FLAGS.filter((flag) => flag.name !== "text");

export const SCHEMA: SchemaDoc = {
  name: "ax",
  version: "0.1.0",
  exitCodes: {
    "0": "ok",
    "1": "device or operation error",
    "2": "usage error",
    "3": "bridge unreachable or unauthorized",
    "4": "timeout",
    "5": "assertion failed",
  },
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
      summary: "Create an empty config file.",
      usage: "ax init",
      mutates: true,
      flags: [],
      output: "stderr-human",
    },
    {
      name: "doctor",
      summary: "Check app server, token, and accessibility service state.",
      usage: "ax doctor [--json]",
      mutates: false,
      flags: [JSON_FLAG],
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
      name: "off",
      summary: "Shut down the bridge and turn the accessibility service off.",
      usage: "ax off [--json]",
      mutates: true,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "lock",
      summary: "Block user touches with a full-screen overlay, or report/unlock it.",
      usage: "ax lock [on|off] [--message S] [--timeout 60000] [--json]",
      mutates: true,
      flags: [
        { name: "message", type: "string", note: "text under the overlay title" },
        { name: "timeout", type: "number", note: "auto-expiry in ms (1..600000)" },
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
      name: "launch",
      summary: "Start an app by package or label and wait for its window.",
      usage: "ax launch <pkg|label> [--timeout 10000] [--json]",
      mutates: true,
      flags: [
        { name: "timeout", type: "number", default: 10000 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "tree",
      summary: "Dump the accessibility tree.",
      usage: "ax tree [--json|--flat|--brief] [--depth N] [--all] [--interactive] [--since HASH]",
      mutates: false,
      flags: [
        JSON_FLAG,
        { name: "flat", type: "boolean" },
        { name: "brief", type: "boolean" },
        { name: "depth", type: "number" },
        { name: "all", type: "boolean" },
        { name: "interactive", type: "boolean" },
        { name: "since", type: "string" },
      ],
      output: "both",
    },
    {
      name: "find",
      summary: "Find nodes matching a selector.",
      usage: "ax find [selector flags] [--all] [--brief] [--json]",
      mutates: false,
      flags: [...SELECTOR_FLAGS, { name: "all", type: "boolean" }, { name: "brief", type: "boolean" }, JSON_FLAG],
      output: "both",
    },
    {
      name: "screen",
      summary: "Print a compact map of interactive nodes.",
      usage: "ax screen [--json] [--all] [--max N]",
      mutates: false,
      flags: [JSON_FLAG, { name: "all", type: "boolean" }, { name: "max", type: "number", default: 80 }],
      output: "both",
    },
    {
      name: "analyze",
      summary: "Search the whole tree by word and report selector candidates.",
      usage: "ax analyze [--query WORD] [--depth N] [--all] [--json]",
      mutates: false,
      flags: [
        { name: "query", type: "string" },
        { name: "depth", type: "number" },
        { name: "all", type: "boolean", note: "include invisible nodes (default: visible only)" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "do",
      summary: "Execute a deterministic goal (open/click/type/wait/swipe/scroll) with verification.",
      usage:
        'ax do "<goal>" [--dry-run] [--lock [--lock-message S]] [--timeout 30000] [--max-scroll 5] [--max-actions 25] [--keep] [--shot-on-fail] [--json]',
      mutates: true,
      flags: [
        { name: "dry-run", type: "boolean", note: "print the planned flow without acting" },
        { name: "lock", type: "boolean", note: "block user input until the run ends" },
        { name: "lock-message", type: "string", note: "text under the overlay title" },
        { name: "timeout", type: "number", default: 30000 },
        { name: "max-scroll", type: "number", default: 5 },
        { name: "max-actions", type: "number", default: 25 },
        { name: "keep", type: "boolean", note: "keep the temp audit flow" },
        { name: "shot-on-fail", type: "boolean", note: "write a temp PNG when the run fails" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "wait",
      summary: "Wait until a selector appears (or disappears with --gone).",
      usage: "ax wait [selector flags] [--gone] [--timeout 10000] [--interval 250] [--json]",
      mutates: false,
      flags: [
        ...SELECTOR_FLAGS,
        { name: "gone", type: "boolean" },
        { name: "timeout", type: "number", default: 10000 },
        { name: "interval", type: "number", default: 250 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "click",
      summary: "Click a selector match, a keyed node, or coordinates.",
      usage: "ax click [selector flags | --key K | --xy X,Y] [--long] [--timeout 5000] [--json]",
      mutates: true,
      flags: [
        ...SELECTOR_FLAGS,
        { name: "key", type: "string" },
        { name: "xy", type: "string" },
        { name: "long", type: "boolean" },
        { name: "timeout", type: "number", default: 5000 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "type",
      summary: "Type text into a matched editor, a keyed editor, or the focused editor.",
      usage: "ax type [selector flags] [--key K] --text S [--clear] [--json]",
      mutates: true,
      flags: [
        ...TYPE_SELECTOR_FLAGS,
        { name: "key", type: "string" },
        { name: "text", type: "string", required: true },
        { name: "clear", type: "boolean" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "swipe",
      summary: "Swipe between two points.",
      usage: "ax swipe X1 Y1 X2 Y2 [--ms 300] [--json]",
      mutates: true,
      flags: [
        { name: "ms", type: "number", default: 300 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "key",
      summary: "Press a system key.",
      usage: "ax key <name> [--json]",
      mutates: true,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "idle",
      summary: "Wait until the screen hash and event stream are quiet.",
      usage: "ax idle [--timeout 2000] [--quiet 300] [--json]",
      mutates: false,
      flags: [
        { name: "timeout", type: "number", default: 2000 },
        { name: "quiet", type: "number", default: 300 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "act",
      summary: "Perform one verified node action (click, scroll, check, ...).",
      usage:
        "ax act [selector flags | --key K | --sid S] <action> [--verify-gone[=K]] [--verify-text S] [--verify-pkg P] [--timeout 3000] [--idem K] [--json]",
      mutates: true,
      flags: [
        ...SELECTOR_FLAGS,
        { name: "click", type: "boolean" },
        { name: "long", type: "boolean" },
        { name: "scroll", type: "string", values: ["forward", "backward", "left", "right"] },
        { name: "check", type: "boolean" },
        { name: "uncheck", type: "boolean" },
        { name: "ime-enter", type: "boolean" },
        { name: "paste", type: "boolean" },
        { name: "copy", type: "boolean" },
        { name: "cut", type: "boolean" },
        { name: "focus", type: "boolean" },
        { name: "key", type: "string" },
        { name: "sid", type: "string" },
        { name: "verify-gone", type: "boolean", note: "bare flag, or --verify-gone=<key>" },
        { name: "verify-text", type: "string" },
        { name: "verify-pkg", type: "string" },
        { name: "timeout", type: "number", default: 3000 },
        { name: "idem", type: "string" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "windows",
      summary: "List accessibility windows and the active window id.",
      usage: "ax windows [--json]",
      mutates: false,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "current",
      summary: "Print the foreground package and activity.",
      usage: "ax current [--json]",
      mutates: false,
      flags: [JSON_FLAG],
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
      name: "gesture",
      summary: "Trace one continuous gesture through screen points.",
      usage: 'ax gesture --path "x,y;x,y;..." [--ms 400] [--json]',
      mutates: true,
      flags: [
        { name: "path", type: "string", required: true, note: "semicolon-separated integer x,y points" },
        { name: "ms", type: "number", default: 400 },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "record",
      summary: "Record clicks, long-clicks and typing into a flow file.",
      usage: "ax record [-o flow.json] [--duration 15000] [--json]",
      mutates: false,
      flags: [
        { name: "o", type: "string" },
        { name: "output", type: "string" },
        { name: "duration", type: "number", default: 15000, note: "clamped to 500..120000 ms" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "batch",
      summary: "Execute ordered device-side steps in one round trip.",
      usage: "ax batch <json|-> [--json]",
      mutates: true,
      flags: [JSON_FLAG],
      output: "both",
    },
    {
      name: "shot",
      summary: "Capture a screenshot to a PNG file.",
      usage: "ax shot [-o file.png] [--scale 1] [--json]",
      mutates: false,
      flags: [
        { name: "o", type: "string" },
        { name: "output", type: "string" },
        { name: "scale", type: "number", default: 1, note: "0 < scale <= 1" },
        JSON_FLAG,
      ],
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
      name: "run",
      summary: "Run a JavaScript automation script.",
      usage: "ax run <file.js> [-- args...]",
      mutates: true,
      flags: [],
      output: "both",
    },
    {
      name: "flow",
      summary: "Run a JSON flow file.",
      usage: "ax flow run <flow.json> [--lock] [--var k=v ...] [--json]",
      mutates: true,
      flags: [
        { name: "lock", type: "boolean", note: "block user input until the run ends" },
        { name: "var", type: "string" },
        JSON_FLAG,
      ],
      output: "both",
    },
    {
      name: "scaffold",
      summary: "Write a starter flow skeleton from the current screen.",
      usage: "ax scaffold [-o flow.json] [--force] [--json]",
      mutates: false,
      flags: [
        { name: "output", type: "string" },
        { name: "o", type: "string" },
        { name: "force", type: "boolean", note: "overwrite an existing -o file" },
        JSON_FLAG,
      ],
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
  ],
};
