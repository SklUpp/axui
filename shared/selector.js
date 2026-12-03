/* AxSelect — selector matcher shared by the Termux CLI, the AutoX.js agent and tests.
 * ES5 only (runs inside AutoX.js/Rhino). Node/Bun: module.exports. Rhino: global AxSelect.
 * Contract: docs/PROTOCOL.md §3.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.AxSelect = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : Function("return this")(), function () {
  "use strict";

  var RE_CACHE = Object.create(null);
  var MAX_DEPTH = 256;

  function str(v) {
    return v === undefined || v === null ? "" : String(v);
  }

  function bool(v) {
    return v === true;
  }

  function boundsOf(n) {
    var b = n && n.bounds;
    return b && b.length === 4 ? b : [0, 0, 0, 0];
  }

  function areaOf(b) {
    var w = b[2] - b[0];
    var h = b[3] - b[1];
    return w > 0 && h > 0 ? w * h : 0;
  }

  function centerOf(b) {
    return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  }

  // Deterministic role map: exact platform/AndroidX class names first, then
  // suffixes for app subclasses. Compose commonly reports android.view.View,
  // which stays `unknown` unless its id/desc carries an unambiguous role word.
  var ROLE_CLASS = {
    radiobutton: "radio",
    appcompatradiobutton: "radio",
    checkbox: "check",
    appcompatcheckbox: "check",
    materialcheckbox: "check",
    switch: "switch",
    switchcompat: "switch",
    switchmaterial: "switch",
    materialswitch: "switch",
    button: "button",
    imagebutton: "button",
    appcompatbutton: "button",
    materialbutton: "button",
    edittext: "edit",
    appcompatedittext: "edit",
    textinputedittext: "edit",
    autocompletetextview: "edit",
    multiautocompletetextview: "edit",
    textview: "text",
    appcompattextview: "text",
    materialtextview: "text",
    imageview: "image",
    appcompatimageview: "image",
    tabwidget: "tab",
    tablayout: "tab",
    tabitem: "tab",
    listview: "list",
    gridview: "list",
    recyclerview: "list",
    expandablelistview: "list",
    dialog: "dialog",
    toolbar: "toolbar",
    webview: "webview"
  };

  var ROLE_WORD = {
    button: "button",
    btn: "button",
    edit: "edit",
    edittext: "edit",
    input: "edit",
    textfield: "edit",
    check: "check",
    checkbox: "check",
    radio: "radio",
    radiobutton: "radio",
    switch: "switch",
    toggle: "switch",
    tab: "tab",
    list: "list",
    listitem: "listitem",
    text: "text",
    label: "text",
    image: "image",
    icon: "image",
    dialog: "dialog",
    toolbar: "toolbar",
    webview: "webview"
  };

  function endsWith(s, suffix) {
    return s.length >= suffix.length && s.slice(s.length - suffix.length) === suffix;
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function simpleName(cls) {
    var name = str(cls).replace(/^\s+|\s+$/g, "");
    var dot = name.lastIndexOf(".");
    return (dot >= 0 ? name.slice(dot + 1) : name).toLowerCase();
  }

  function roleFromClass(name) {
    if (!name) return "";
    if (hasOwn(ROLE_CLASS, name)) return ROLE_CLASS[name];
    if (endsWith(name, "listitem")) return "listitem";
    if (endsWith(name, "dialog")) return "dialog";
    if (endsWith(name, "toolbar")) return "toolbar";
    if (endsWith(name, "webview")) return "webview";
    if (endsWith(name, "radiobutton")) return "radio";
    if (endsWith(name, "checkbox")) return "check";
    if (endsWith(name, "autocompletetextview")) return "edit";
    if (endsWith(name, "edittext")) return "edit";
    if (endsWith(name, "textview")) return "text";
    if (endsWith(name, "imageview")) return "image";
    if (endsWith(name, "tablayout")) return "tab";
    if (endsWith(name, "button")) return "button";
    if (endsWith(name, "switch")) return "switch";
    return "";
  }

  function roleFromWords(value) {
    var tokens = str(value).toLowerCase().split(/[^a-z0-9]+/);
    for (var i = tokens.length - 1; i >= 0; i--) {
      if (hasOwn(ROLE_WORD, tokens[i])) return ROLE_WORD[tokens[i]];
    }
    return "";
  }

  /** Normalized role for a node. Class wins; only Compose `android.view.View`
   * falls back to id/desc words, so container ids never invent a role. */
  function roleOf(n) {
    if (!n) return "unknown";
    var cls = roleFromClass(simpleName(n.cls));
    if (cls) return cls;
    if (str(n.cls).replace(/^\s+|\s+$/g, "").toLowerCase() !== "android.view.view") {
      return "unknown";
    }
    var fromId = roleFromWords(n.id);
    if (fromId) return fromId;
    var desc = str(n.desc).replace(/^\s+|\s+$/g, "").toLowerCase();
    if (hasOwn(ROLE_WORD, desc)) return ROLE_WORD[desc];
    return "unknown";
  }

  function regex(src) {
    var key = String(src);
    if (!RE_CACHE[key]) {
      RE_CACHE[key] = new RegExp(key);
    }
    return RE_CACHE[key];
  }

  function inside(inner, outer) {
    return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
  }

  function hasPoint(b, p) {
    return p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
  }

  function childrenOf(n) {
    return (n && n.children) || [];
  }

  /** Normalizes a relation value into anchor groups plus a perpendicular margin. */
  function relationOf(value) {
    var margin = 0;
    var groups;
    var extra = null;
    if (Object.prototype.toString.call(value) === "[object Array]") {
      groups = value;
    } else {
      var src = value || {};
      var cond = {};
      for (var key in src) {
        if (key !== "margin" && key !== "anchor") {
          cond[key] = src[key];
        }
      }
      margin = src.margin === undefined ? 0 : Number(src.margin);
      if (src.anchor === undefined) {
        groups = [cond];
      } else {
        groups = normalize(src.anchor);
        extra = cond;
      }
    }
    return { groups: groups, margin: margin, extra: extra };
  }

  function sideMatches(n, anchor, side, margin) {
    var nb = boundsOf(n);
    var ab = boundsOf(anchor);
    var nc = centerOf(nb);
    var ac = centerOf(ab);
    if (side === "rightOf") {
      return nc[0] > ac[0] && nb[3] + margin >= ab[1] && nb[1] - margin <= ab[3];
    }
    if (side === "leftOf") {
      return nc[0] < ac[0] && nb[3] + margin >= ab[1] && nb[1] - margin <= ab[3];
    }
    if (side === "above") {
      return nc[1] < ac[1] && nb[2] + margin >= ab[0] && nb[0] - margin <= ab[2];
    }
    return nc[1] > ac[1] && nb[2] + margin >= ab[0] && nb[0] - margin <= ab[2];
  }

  /** True when any node in `root` matches one of the anchor groups and satisfies `test`. */
  function someAnchor(root, groups, test) {
    var stack = [{ n: root, depth: 0, anc: [] }];
    while (stack.length) {
      var item = stack.pop();
      if (item.depth >= MAX_DEPTH) {
        continue;
      }
      for (var g = 0; g < groups.length; g++) {
        if (matchesCond(item.n, groups[g], item.depth, { root: root, ancestors: item.anc }) && test(item.n)) {
          return true;
        }
      }
      var kids = childrenOf(item.n);
      var nextAnc = item.anc.concat([item.n]);
      for (var i = kids.length - 1; i >= 0; i--) {
        stack.push({ n: kids[i], depth: item.depth + 1, anc: nextAnc });
      }
    }
    return false;
  }

  function relationMatches(n, value, side, depth, ctx) {
    var root = (ctx && ctx.root) || n;
    var rel = relationOf(value);
    if (rel.extra && !matchesCond(n, rel.extra, depth, ctx)) {
      return false;
    }
    return someAnchor(root, rel.groups, function (anchor) {
      return sideMatches(n, anchor, side, rel.margin);
    });
  }

  function withinMatches(n, selector, ctx) {
    var ancestors = (ctx && ctx.ancestors) || [];
    var root = (ctx && ctx.root) || n;
    for (var i = ancestors.length - 1; i >= 0; i--) {
      if (matches(ancestors[i], selector, i, { root: root, ancestors: ancestors.slice(0, i) })) {
        return true;
      }
    }
    return false;
  }

  function someDescendant(node, cond, depth, ctx) {
    var root = (ctx && ctx.root) || node;
    var base = (ctx && ctx.ancestors) || [];
    var kids = childrenOf(node);
    for (var i = 0; i < kids.length; i++) {
      if (depth >= MAX_DEPTH) {
        return false;
      }
      var childCtx = { root: root, ancestors: base.concat([node]) };
      if (matchesCond(kids[i], cond, depth + 1, childCtx)) {
        return true;
      }
      if (someDescendant(kids[i], cond, depth + 1, childCtx)) {
        return true;
      }
    }
    return false;
  }

  function squash(v) {
    return str(v).replace(/\s+/g, " ").trim();
  }

  function matchesCond(n, c, depth, ctx) {
    if (!c) {
      return true;
    }
    if (c.not && matchesCond(n, c.not, depth, ctx)) {
      return false;
    }
    if (c.text !== undefined && squash(n.text) !== squash(c.text)) return false;
    if (c.textContains !== undefined && squash(n.text).indexOf(squash(c.textContains)) < 0) return false;
    if (c.textStartsWith !== undefined && squash(n.text).indexOf(squash(c.textStartsWith)) !== 0) return false;
    if (c.textMatches !== undefined && !regex(c.textMatches).test(str(n.text))) return false;
    if (c.desc !== undefined && squash(n.desc) !== squash(c.desc)) return false;
    if (c.descContains !== undefined && squash(n.desc).indexOf(squash(c.descContains)) < 0) return false;
    if (c.descMatches !== undefined && !regex(c.descMatches).test(str(n.desc))) return false;
    if (c.id !== undefined && str(n.id) !== str(c.id)) return false;
    if (c.idContains !== undefined && str(n.id).indexOf(str(c.idContains)) < 0) return false;
    if (c.cls !== undefined && str(n.cls) !== str(c.cls)) return false;
    if (c.clsContains !== undefined && str(n.cls).indexOf(str(c.clsContains)) < 0) return false;
    if (c.pkg !== undefined && str(n.pkg) !== str(c.pkg)) return false;
    if (c.role !== undefined && roleOf(n) !== str(c.role)) return false;
    if (c.clickable !== undefined && bool(n.clickable) !== bool(c.clickable)) return false;
    if (c.longClickable !== undefined && bool(n.longClickable) !== bool(c.longClickable)) return false;
    if (c.scrollable !== undefined && bool(n.scrollable) !== bool(c.scrollable)) return false;
    if (c.editable !== undefined && bool(n.editable) !== bool(c.editable)) return false;
    if (c.checkable !== undefined && bool(n.checkable) !== bool(c.checkable)) return false;
    if (c.checked !== undefined && bool(n.checked) !== bool(c.checked)) return false;
    if (c.selected !== undefined && bool(n.selected) !== bool(c.selected)) return false;
    if (c.enabled !== undefined && bool(n.enabled) !== bool(c.enabled)) return false;
    if (c.visible !== undefined && bool(n.visible) !== bool(c.visible)) return false;
    if (c.depth !== undefined && depth !== c.depth) return false;
    if (c.idx !== undefined && Number(n.idx) !== Number(c.idx)) return false;
    if (c.boundsInside !== undefined && !inside(boundsOf(n), c.boundsInside)) return false;
    if (c.boundsContains !== undefined && !inside(c.boundsContains, boundsOf(n))) return false;
    if (c.areaMin !== undefined && areaOf(boundsOf(n)) < Number(c.areaMin)) return false;
    if (c.areaMax !== undefined && areaOf(boundsOf(n)) > Number(c.areaMax)) return false;
    if (c.point !== undefined && !hasPoint(boundsOf(n), c.point)) return false;
    if (c.rightOf !== undefined && !relationMatches(n, c.rightOf, "rightOf", depth, ctx)) return false;
    if (c.leftOf !== undefined && !relationMatches(n, c.leftOf, "leftOf", depth, ctx)) return false;
    if (c.above !== undefined && !relationMatches(n, c.above, "above", depth, ctx)) return false;
    if (c.below !== undefined && !relationMatches(n, c.below, "below", depth, ctx)) return false;
    if (c.within !== undefined && !withinMatches(n, c.within, ctx)) return false;
    if (c.hasChild !== undefined && !someDescendant(n, c.hasChild, depth, ctx)) return false;
    return true;
  }

  function normalize(sel) {
    if (sel === undefined || sel === null) {
      return [];
    }
    if (Object.prototype.toString.call(sel) === "[object Array]") {
      return sel;
    }
    return [sel];
  }

  function matches(n, selector, depth, ctx) {
    if (!n) {
      return false;
    }
    var groups = normalize(selector);
    if (!groups.length) {
      return true;
    }
    for (var i = 0; i < groups.length; i++) {
      if (matchesCond(n, groups[i], depth || 0, ctx || { root: n, ancestors: [] })) {
        return true;
      }
    }
    return false;
  }

  function ancestorsOf(entry) {
    var out = [];
    var p = entry.parent;
    while (p) {
      out.unshift(p.n);
      p = p.parent;
    }
    return out;
  }

  function entryOf(item) {
    return { node: item.n, parent: item.parent, depth: item.depth, key: item.n.key };
  }

  /** DFS pre-order over the whole tree. Returns [{node, key, depth, ancestors}] up to `limit`. */
  function find(rootNode, selector, opts) {
    opts = opts || {};
    var groups = normalize(selector);
    var limit = opts.limit === undefined ? Infinity : Number(opts.limit);
    var out = [];
    if (!rootNode || limit <= 0) {
      return out;
    }
    var stack = [{ n: rootNode, depth: 0, parent: null }];
    while (stack.length) {
      var item = stack.pop();
      if (item.depth >= MAX_DEPTH) {
        continue;
      }
      var entry = entryOf(item);
      var ancestors = ancestorsOf(entry);
      if (matches(item.n, groups, item.depth, { root: rootNode, ancestors: ancestors })) {
        out.push({
          node: item.n,
          key: item.n.key,
          depth: item.depth,
          ancestors: ancestors
        });
        if (out.length >= limit) {
          break;
        }
      }
      var kids = childrenOf(item.n);
      for (var i = kids.length - 1; i >= 0; i--) {
        stack.push({ n: kids[i], depth: item.depth + 1, parent: item });
      }
    }
    return out;
  }

  function first(rootNode, selector) {
    var r = find(rootNode, selector, { limit: 1 });
    return r.length ? r[0] : null;
  }

  /** Nearest self-or-ancestor to click; falls back to a coordinate tap on the match. */
  function clickTarget(entry) {
    if (!entry) {
      return null;
    }
    var chain = entry.ancestors.concat([entry.node]);
    for (var i = chain.length - 1; i >= 0; i--) {
      if (bool(chain[i].clickable)) {
        return { node: chain[i], byCoord: false, point: null };
      }
    }
    var b = boundsOf(entry.node);
    return { node: entry.node, byCoord: true, point: centerOf(b) };
  }

  /** Nearest self-or-ancestor that can receive text. */
  function editableTarget(entry) {
    if (!entry) {
      return null;
    }
    var chain = entry.ancestors.concat([entry.node]);
    for (var i = chain.length - 1; i >= 0; i--) {
      if (bool(chain[i].editable)) {
        return chain[i];
      }
    }
    return null;
  }

  function brief(n) {
    var out = {
      key: n.key,
      idx: n.idx,
      cls: str(n.cls),
      id: str(n.id),
      text: str(n.text),
      desc: str(n.desc),
      pkg: str(n.pkg),
      bounds: boundsOf(n),
      clickable: bool(n.clickable),
      editable: bool(n.editable),
      scrollable: bool(n.scrollable),
      enabled: bool(n.enabled),
      visible: bool(n.visible)
    };
    return out;
  }

  function eachNode(rootNode, fn) {
    var depth = 0;
    var stack = [{ n: rootNode, depth: 0 }];
    while (stack.length) {
      var item = stack.pop();
      depth = item.depth;
      if (fn(item.n, depth) === false) {
        continue;
      }
      var kids = childrenOf(item.n);
      for (var i = kids.length - 1; i >= 0; i--) {
        stack.push({ n: kids[i], depth: item.depth + 1 });
      }
    }
  }

  return {
    normalize: normalize,
    matches: matches,
    matchesCond: matchesCond,
    find: find,
    first: first,
    clickTarget: clickTarget,
    editableTarget: editableTarget,
    brief: brief,
    eachNode: eachNode,
    roleOf: roleOf,
    boundsOf: boundsOf,
    areaOf: areaOf,
    centerOf: centerOf
  };
});
