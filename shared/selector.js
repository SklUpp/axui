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

  function someDescendant(node, cond, depth) {
    var kids = childrenOf(node);
    for (var i = 0; i < kids.length; i++) {
      if (depth >= MAX_DEPTH) {
        return false;
      }
      if (matchesCond(kids[i], cond, depth + 1)) {
        return true;
      }
      if (someDescendant(kids[i], cond, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  function matchesCond(n, c, depth) {
    if (!c) {
      return true;
    }
    if (c.not && matchesCond(n, c.not, depth)) {
      return false;
    }
    if (c.text !== undefined && str(n.text) !== str(c.text)) return false;
    if (c.textContains !== undefined && str(n.text).indexOf(str(c.textContains)) < 0) return false;
    if (c.textStartsWith !== undefined && str(n.text).indexOf(str(c.textStartsWith)) !== 0) return false;
    if (c.textMatches !== undefined && !regex(c.textMatches).test(str(n.text))) return false;
    if (c.desc !== undefined && str(n.desc) !== str(c.desc)) return false;
    if (c.descContains !== undefined && str(n.desc).indexOf(str(c.descContains)) < 0) return false;
    if (c.descMatches !== undefined && !regex(c.descMatches).test(str(n.desc))) return false;
    if (c.id !== undefined && str(n.id) !== str(c.id)) return false;
    if (c.idContains !== undefined && str(n.id).indexOf(str(c.idContains)) < 0) return false;
    if (c.cls !== undefined && str(n.cls) !== str(c.cls)) return false;
    if (c.clsContains !== undefined && str(n.cls).indexOf(str(c.clsContains)) < 0) return false;
    if (c.pkg !== undefined && str(n.pkg) !== str(c.pkg)) return false;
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
    if (c.hasChild !== undefined && !someDescendant(n, c.hasChild, depth)) return false;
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

  function matches(n, selector, depth) {
    if (!n) {
      return false;
    }
    var groups = normalize(selector);
    if (!groups.length) {
      return true;
    }
    for (var i = 0; i < groups.length; i++) {
      if (matchesCond(n, groups[i], depth || 0)) {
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
      if (matches(item.n, groups, item.depth)) {
        out.push({
          node: item.n,
          key: item.n.key,
          depth: item.depth,
          ancestors: ancestorsOf(entry)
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
    boundsOf: boundsOf,
    areaOf: areaOf,
    centerOf: centerOf
  };
});
