/**
 * Русский - base/native locale. Maps `keys.in.dot.notation` → strings.
 *
 * Convention: namespace by feature area (sidebar.users, nodes.create.title,
 * etc) so we can split files later without rename. Keep keys descriptive
 * enough that a missing translation defaults to a meaningful fallback.
 *
 * One file per contour, this index only re-assembles them. A key lives with
 * the contour that reads it; `common` holds what several contours share.
 * Keys, strings and nesting are untouched by the split.
 */
import { common } from './common';
import { app } from './app';
import { login } from './login';
import { dashboard } from './dashboard';
import { users } from './users';
import { nodes } from './nodes';
import { hosts } from './hosts';
import { profiles } from './profiles';
import { cascades } from './cascades';
import { squads } from './squads';
import { traffic } from './traffic';
import { subscription } from './subscription';
import { settings } from './settings';
import { audit } from './audit';
import { abuse } from './abuse';

export default {
  ...common,
  ...app,
  ...login,
  ...dashboard,
  ...users,
  ...nodes,
  ...hosts,
  ...profiles,
  ...cascades,
  ...squads,
  ...traffic,
  ...subscription,
  ...settings,
  ...audit,
  ...abuse,

  relays: {"title": "Релеи", "subtitle": "Декларативные входные релеи: панель сама применяет DNAT на entry-нодах и строит из них кандидатов Auto.", "add": "Новый релей", "edit": "Изменить", "name": "Название", "entry": "Входная нода", "target": "Целевая нода", "protocol": "Транспорт", "listenPort": "Порт входа", "targetPort": "Порт цели", "targetHost": "Host цели (необязательно)", "optional": "по адресу ноды", "priority": "Приоритет", "enabled": "Включён", "advertiseDirect": "Добавить прямого кандидата", "save": "Сохранить", "saved": "Релей сохранён и применён на ноде", "saveFailed": "Не удалось сохранить релей", "remove": "Удалить", "removeFailed": "Не удалось удалить релей", "cancel": "Отмена", "ports": "Порты", "status": "Статус", "off": "выкл", "empty": "Релеев пока нет"},

  monitoring: {
    title: 'Мониторинг',
    subtitle: 'Здоровье серверов, доступность VPN, трафик и качество соединений (Prometheus + Grafana, только management-сеть).',
    directHint: 'Открыть Grafana напрямую (всё ещё требует сессию панели):',
  },
};
