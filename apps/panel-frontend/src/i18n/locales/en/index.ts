/**
 * English locale. Same key set as ru, translated strings.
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

  relays: {"title": "Relays", "subtitle": "Declarative ingress relays: the panel applies DNAT on entry nodes and uses them as Auto candidates.", "add": "New relay", "edit": "Edit", "name": "Name", "entry": "Entry node", "target": "Target node", "protocol": "Transport", "listenPort": "Listen port", "targetPort": "Target port", "targetHost": "Target host (optional)", "optional": "use node address", "priority": "Priority", "enabled": "Enabled", "advertiseDirect": "Also advertise direct", "save": "Save", "saved": "Relay saved and applied on the node", "saveFailed": "Could not save relay", "remove": "Delete", "removeFailed": "Could not delete relay", "cancel": "Cancel", "ports": "Ports", "status": "Status", "off": "off", "empty": "No relays yet"},

  monitoring: {
    title: 'Monitoring',
    subtitle: 'Server health, VPN availability, traffic and connection quality (Prometheus + Grafana, management network only).',
    directHint: 'Open Grafana directly (still requires a panel session):',
  },
};
