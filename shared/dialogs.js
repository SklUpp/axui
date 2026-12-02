// Data-only allowlist of safe dialogs the recovery ladder may dismiss.
// Permission dialogs are intentionally absent: recovery only grants them
// through the explicit --allow-permissions allowlist in src/recover.ts, and
// never dismisses a permission-controller/MIUI/package-installer screen as a
// fallback. ES5 CommonJS like shared/selector.js so AutoX.js can load it too.
// `pkg` and every label are regular expressions (sources). A dialog is only
// dismissed by a control matching `dismiss`; controls matching `destructive`
// are never tapped, even when both lists match.
var DIALOGS = [
  {
    pkg: '^android$',
    dismiss: ['^(Wait|Close app|Close)$'],
    destructive: ['^(Report|Send feedback)$']
  },
  {
    pkg: '^com\\.android\\.systemui$',
    dismiss: ['^(Not now|Cancel|Dismiss|Close)$'],
    destructive: ['^(Update|Install|Agree|Allow)$']
  }
];

module.exports = { dialogs: DIALOGS };
