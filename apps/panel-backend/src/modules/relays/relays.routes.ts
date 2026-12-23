import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.hook.js';
import {
  RelayError,
  createRelayRoute,
  deleteRelayRoute,
  listRelayRoutes,
  updateRelayRoute,
  type RelayRouteInput,
} from './relays.service.js';

const RouteBase = {
  name: z.string().trim().min(1).max(64),
  entryNodeId: z.uuid(),
  targetNodeId: z.uuid(),
  transport: z.enum(['tcp', 'udp']),
  listenPort: z.number().int().min(1).max(65535),
  targetHost: z.string().trim().min(1).max(253).nullable().optional(),
  targetPort: z.number().int().min(1).max(65535),
  priority: z.number().int().min(0).max(10000),
  enabled: z.boolean(),
  advertiseDirect: z.boolean(),
};

const CreateSchema = z.object(RouteBase);
const UpdateSchema = z.object({
  name: RouteBase.name.optional(),
  entryNodeId: RouteBase.entryNodeId.optional(),
  targetNodeId: RouteBase.targetNodeId.optional(),
  transport: RouteBase.transport.optional(),
  listenPort: RouteBase.listenPort.optional(),
  targetHost: RouteBase.targetHost,
  targetPort: RouteBase.targetPort.optional(),
  priority: RouteBase.priority.optional(),
  enabled: RouteBase.enabled.optional(),
  advertiseDirect: RouteBase.advertiseDirect.optional(),
});
const IdParam = z.object({ id: z.uuid() });

function sendRelayError(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) {
  if (err instanceof RelayError) {
    return reply.code(err.status).send({ error: err.code, message: err.message });
  }
  throw err;
}

export async function relayRoutes(app: FastifyInstance): Promise<void> {
  const auth = { onRequest: [requireAuth] };

  app.get('/api/relays', auth, async () => ({ relays: await listRelayRoutes() }));

  app.post('/api/relays', auth, async (req, reply) => {
    const body = CreateSchema.parse(req.body) as RelayRouteInput;
    try {
      const created = await createRelayRoute(body);
      return reply.code(201).send(created);
    } catch (err) {
      return sendRelayError(reply, err);
    }
  });

  app.patch('/api/relays/:id', auth, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const body = UpdateSchema.parse(req.body) as Partial<RelayRouteInput>;
    try {
      return reply.send(await updateRelayRoute(id, body));
    } catch (err) {
      return sendRelayError(reply, err);
    }
  });

  app.put('/api/relays/:id', auth, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const body = UpdateSchema.parse(req.body) as Partial<RelayRouteInput>;
    try {
      return reply.send(await updateRelayRoute(id, body));
    } catch (err) {
      return sendRelayError(reply, err);
    }
  });

  app.delete('/api/relays/:id', auth, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    try {
      await deleteRelayRoute(id);
      return reply.code(204).send();
    } catch (err) {
      return sendRelayError(reply, err);
    }
  });
}
