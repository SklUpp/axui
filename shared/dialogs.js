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
    dismiss: ['^(Wait|Close app|Close|Не сейчас|Позже|Закрыть|Подождать)$'],
    destructive: ['^(Report|Send feedback)$']
  },
  {
    pkg: '^com\\.android\\.systemui$',
    dismiss: ['^(Not now|Cancel|Dismiss|Close|Не сейчас|Позже|Закрыть|Подождать)$'],
    destructive: ['^(Update|Install|Agree|Allow|Обновить|Установить|Разрешить)$']
  },
  {
    pkg: '^com\\.google\\.android\\.gms$',
    dismiss: ['^(Not now|No thanks|Dismiss|Close|Не сейчас|Позже|Нет, спасибо|Закрыть)$'],
    destructive: ['^(Update|Install|Agree|Allow|Buy|Pay|Report|Send|Обновить|Установить|Разрешить|Купить|Оплатить|Отправить)$']
  },
  {
    pkg: '^com\\.android\\.vending$',
    dismiss: ['^(Not now|No thanks|Dismiss|Close|Не сейчас|Позже|Нет, спасибо|Закрыть)$'],
    destructive: ['^(Update|Install|Agree|Allow|Buy|Pay|Report|Send|Обновить|Установить|Разрешить|Купить|Оплатить|Отправить)$']
  }
];

module.exports = { dialogs: DIALOGS };
