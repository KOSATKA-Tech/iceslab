import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../prisma.js';
import { requireAuth } from '../auth/auth.hook.js';
import {
  AbuseActionSchema,
  AbuseReportIdParamSchema,
  CreateAdminAbuseReportSchema,
  ListAbuseReportsQuerySchema,
} from './abuse.schemas.js';
import * as service from './abuse.service.js';

async function actorOf(request: FastifyRequest): Promise<service.AbuseActor> {
  if (request.apiToken) return { kind: 'api_token', label: `api token: ${request.apiToken.name}` };
  if (request.admin) {
    const admin = await prisma.adminUser.findUnique({ where: { id: request.admin.id }, select: { username: true } });
    return { kind: 'admin', label: admin?.username ?? 'admin' };
  }
  return { kind: 'system', label: 'system' };
}

/**
 * Internal abuse desk routes.
 *
 * Public intake and the public appeal form are disabled: abuse reports are
 * accepted only at abuse@kosatka.tech and entered by an administrator. All
 * routes under /api/abuse require an admin session or an API token carrying
 * abuse:read / abuse:write; the bot's admin panel uses the token path.
 */
export async function abuseRoutes(app: FastifyInstance): Promise<void> {
  const auth = { onRequest: [requireAuth] };

  app.get('/api/abuse/reports', auth, async (request, reply) => {
    const query = ListAbuseReportsQuerySchema.parse(request.query);
    return reply.send(await service.listReports(query));
  });

  app.post('/api/abuse/reports', auth, async (request, reply) => {
    const input = CreateAdminAbuseReportSchema.parse(request.body);
    const actor = await actorOf(request);
    const created = await service.createReport(input, {
      actor,
      severity: input.severity,
      contact: input.contact,
    });
    const report = await prisma.abuseReport.findUniqueOrThrow({
      where: { ref: created.ref },
      include: {
        targetUser: { select: { id: true, shortId: true, username: true, status: true, expireAt: true, subRevokedAt: true } },
        events: { orderBy: { at: 'asc' } },
      },
    });
    return reply.code(201).send(service.mapReport(report, report.events));
  });

  app.get('/api/abuse/reports/:id', auth, async (request, reply) => {
    const { id } = AbuseReportIdParamSchema.parse(request.params);
    return reply.send(await service.getReport(id));
  });

  app.post('/api/abuse/reports/:id/actions', auth, async (request, reply) => {
    const { id } = AbuseReportIdParamSchema.parse(request.params);
    const input = AbuseActionSchema.parse(request.body);
    const actor = await actorOf(request);
    try {
      return reply.send(await service.actOnReport(id, input, actor));
    } catch (err) {
      if (err instanceof service.AbuseError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });
}
