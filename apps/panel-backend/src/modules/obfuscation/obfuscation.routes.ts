import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../prisma.js';
import { requireAuth } from '../auth/auth.hook.js';

// Client metadata/layers. `noise` is accepted only in explicit FinalMask
// form; header-custom is intentionally absent (Xray < fix for PR #7723).
const LayerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('salamander') }),
  z.object({ type: z.literal('noise'), settings: z.record(z.string(), z.unknown()) }),
]);
const ConfigSchema = z.object({
  xrayJson: z.object({ layers: z.array(LayerSchema).max(4) }).optional(),
});
const CreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(500).nullable().optional(),
  transport: z.enum(['udp', 'tcp']),
  method: z.enum(['none', 'salamander', 'finalmask-noise-r']),
  config: ConfigSchema,
  clientMinVersion: z.string().trim().max(32).nullable().optional(),
  serverSync: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
const UpdateSchema = CreateSchema.partial();
const IdParam = z.object({ id: z.uuid() });

function validatePair(input: { transport?: string; method?: string }): string | null {
  if (input.method === 'finalmask-noise-r' && input.transport && input.transport !== 'udp') {
    return 'finalmask-noise-r is only valid for udp';
  }
  if (input.method === 'finalmask-noise-r') return null;
  if (input.method && input.method !== 'none' && input.method !== 'salamander') return 'unsupported method';
  return null;
}

export async function obfuscationRoutes(app: FastifyInstance): Promise<void> {
  const auth = { onRequest: [requireAuth] };
  app.get('/api/obfuscation-templates', auth, async () => ({
    templates: await prisma.obfuscationTemplate.findMany({ orderBy: [{ createdAt: 'asc' }, { name: 'asc' }] }),
  }));
  app.post('/api/obfuscation-templates', auth, async (req, reply) => {
    const body = CreateSchema.parse(req.body);
    const err = validatePair(body);
    if (err) return reply.code(400).send({ error: 'INVALID_TEMPLATE', message: err });
    const row = await prisma.obfuscationTemplate.create({
      data: {
        name: body.name,
        description: body.description ?? null,
        transport: body.transport,
        method: body.method,
        config: body.config as Prisma.InputJsonValue,
        clientMinVersion: body.clientMinVersion ?? null,
        serverSync: body.serverSync ?? false,
        enabled: body.enabled ?? true,
      },
    });
    return reply.code(201).send(row);
  });
  app.patch('/api/obfuscation-templates/:id', auth, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const body = UpdateSchema.parse(req.body);
    const old = await prisma.obfuscationTemplate.findUnique({ where: { id } });
    if (!old) return reply.code(404).send({ error: 'NOT_FOUND', message: 'template not found' });
    const err = validatePair({ transport: body.transport ?? old.transport, method: body.method ?? old.method });
    if (err) return reply.code(400).send({ error: 'INVALID_TEMPLATE', message: err });
    const row = await prisma.obfuscationTemplate.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.transport !== undefined ? { transport: body.transport } : {}),
        ...(body.method !== undefined ? { method: body.method } : {}),
        ...(body.config !== undefined ? { config: body.config as Prisma.InputJsonValue } : {}),
        ...(body.clientMinVersion !== undefined ? { clientMinVersion: body.clientMinVersion } : {}),
        ...(body.serverSync !== undefined ? { serverSync: body.serverSync } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      },
    });
    return reply.send(row);
  });
}
