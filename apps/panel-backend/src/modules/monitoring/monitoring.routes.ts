import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth, requireSession } from '../auth/auth.hook.js';

/**
 * Authenticated reverse proxy to the KOSATKA Grafana OSS instance.
 *
 * Grafana itself listens only on the management WireGuard address
 * (10.78.0.2:3000) and is never exposed publicly. The admin reaches it
 * through the panel's own session: `/api/monitoring/grafana/<rest>` is
 * gated by requireAuth and forwarded with the Grafana admin credentials
 * injected server-side, so the browser never holds Grafana credentials.
 */
const PREFIX = '/api/monitoring/grafana';

function grafanaBase(): string {
  return (process.env.GRAFANA_URL ?? 'http://10.78.0.2:3000/api/monitoring/grafana').replace(/\/+$/, '');
}

function grafanaAuth(): string | null {
  const pw = process.env.GRAFANA_ADMIN_PASSWORD;
  if (!pw) return null;
  return `Basic ${Buffer.from(`admin:${pw}`, 'utf8').toString('base64')}`;
}

async function proxy(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const auth = grafanaAuth();
  if (!auth) {
    reply.code(503).send({ error: 'MONITORING_NOT_CONFIGURED', message: 'Grafana proxy is not configured' });
    return;
  }
  const url = request.url;
  const queryIdx = url.indexOf('?');
  const pathPart = queryIdx === -1 ? url : url.slice(0, queryIdx);
  const queryPart = queryIdx === -1 ? '' : url.slice(queryIdx);
  const rest = pathPart.startsWith(`${PREFIX}/`) ? pathPart.slice(PREFIX.length + 1) : '';
  if (!rest && pathPart === PREFIX) {
    reply.redirect(`${PREFIX}/`);
    return;
  }
  const target = `${grafanaBase()}/${rest}${queryPart}`;
  const headers: Record<string, string> = { authorization: auth, 'accept-encoding': 'identity' };
  for (const name of ['accept', 'content-type', 'accept-language', 'user-agent', 'x-grafana-org-id']) {
    const value = request.headers[name];
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  let body: string | Buffer | undefined;
  if (!['GET', 'HEAD'].includes(request.method) && request.body !== undefined) {
    if (typeof request.body === 'string') body = request.body;
    else if (Buffer.isBuffer(request.body)) body = request.body;
    else body = JSON.stringify(request.body);
  }
  try {
    const res = await fetch(target, {
      method: request.method,
      headers,
      body: body as BodyInit | undefined,
      redirect: 'manual',
    });
    reply.code(res.status);
    res.headers.forEach((value, name) => {
      if (['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(name)) return;
      if (name === 'location' && value.startsWith(grafanaBase())) {
        reply.header(name, `${PREFIX}/${value.slice(grafanaBase().length + 1)}`);
        return;
      }
      reply.header(name, value);
    });
    const ct = res.headers.get('content-type') ?? 'application/octet-stream';
    const buf = Buffer.from(await res.arrayBuffer());
    reply.type(ct).send(buf);
  } catch (err) {
    request.log.warn({ err }, '[monitoring] Grafana proxy failed');
    reply.code(502).send({ error: 'MONITORING_UNAVAILABLE', message: 'Grafana is not reachable' });
  }
}

export async function monitoringRoutes(app: FastifyInstance): Promise<void> {
  // `compress: false`: @fastify/compress 8.3.1 turns a proxied Buffer with
  // Accept-Encoding: gzip into an empty body (`content-encoding: gzip`,
  // content-length 0), which left the Grafana iframe blank. The frontend
  // nginx still compresses these responses on the way to the browser.
  // Grafana admin credentials are injected server-side: only a logged-in admin
  // session may use this proxy; API tokens (icp_*) are not accepted here.
  const route = { onRequest: [requireAuth, requireSession], config: { compress: false as const } };
  app.all(PREFIX, route, proxy);
  app.all(`${PREFIX}/*`, route, proxy);
}
