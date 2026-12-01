// Data-only allowlist of safe dialogs the recovery ladder may dismiss.
// ES5 CommonJS like shared/selector.js so AutoX.js can load it too.
// `pkg` and every label are regular expressions (sources). A dialog is only
// dismissed by a control matching `dismiss`; controls matching `destructive`
// are never tapped, even when both lists match.
var DIALOGS = [
  {
    pkg: '^com\\.android\\.permissioncontroller$',
    dismiss: ['^(Don\u0027t allow|Deny|Cancel|Not now)$'],
    destructive: ['^(Allow|While using the app|Only this time)$']
  },
  {
    pkg: '^com\\.google\\.android\\.permissioncontroller$',
    dismiss: ['^(Don\u0027t allow|Deny|Cancel|Not now)$'],
    destructive: ['^(Allow|While using the app|Only this time)$']
  },
  {
    pkg: '^android$',
    dismiss: ['^(Wait|Close app|Close)$'],
    destructive: ['^(Report|Send feedback)$']
  },
  {
    pkg: '^com\\.miui\\.securitycenter$',
    dismiss: ['^(Cancel|Deny|No|Not now|Close|Skip|\u4ee5\u540e\u518d\u8bf4|\u53d6\u6d88)$'],
    destructive: ['^(Install|Update|Agree|Allow|OK|\u786e\u5b9a|\u7acb\u5373\u66f4\u65b0|\u5b89\u88c5)$']
  },
  {
    pkg: '^com\\.android\\.systemui$',
    dismiss: ['^(Not now|Cancel|Dismiss|Close)$'],
    destructive: ['^(Update|Install|Agree|Allow)$']
  }
];

module.exports = { dialogs: DIALOGS };
