/**
 * Prometheus host label for a logical node's physical box. Node names carry a
 * protocol suffix (Frankfurt-AWG-R, Riga-XHTTP, ...) while the node_exporter
 * `host` label is the base server name (frankfurt, riga, riga2, ...).
 */
export function physicalHostLabel(nodeName: string): string {
  return nodeName
    .replace(/-(AWG-R|AWG|XHTTP|HY2R?|Reality|TLS)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Physical server key shared by the dashboard and the nodes page. */
export function physicalServerKey(node: { publicIp?: string | null; address: string }): string {
  const ip = node.publicIp?.trim();
  if (ip) return `ip:${ip}`;
  const host = node.address.trim().toLowerCase();
  const bare = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  return `host:${bare}`;
}
