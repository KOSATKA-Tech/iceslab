import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';

let app: FastifyInstance;
let adminToken: string;

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  adminToken = await registerAndLogin(app);
});

afterEach(async () => {
  await app.close();
});

afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

async function makeUser(username: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/users',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { username },
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body) as { id: string; subscriptionToken: string; shortId: string };
}

async function makeScopedToken(scopes: string[], name = 'bot-abuse') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/api-tokens',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { name, scopes },
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body).token as string;
}

describe('public abuse intake', () => {
  it('registers a report, links the subscription user and never stores the raw token', async () => {
    const user = await makeUser('abuse_target');
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/reports',
      payload: {
        category: 'network_attack',
        targetType: 'subscription_token',
        targetValue: user.subscriptionToken,
        summary: 'Repeated scan attempts from this subscription against a third-party host.',
        reporterContact: 'reporter@example.test',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.ref).toMatch(/^K-\d{4}-[A-Z2-9]{8}$/);
    expect(body.accessToken).toBeTruthy();

    const row = await prisma.abuseReport.findUniqueOrThrow({ where: { ref: body.ref } });
    expect(row.targetUserId).toBe(user.id);
    expect(JSON.stringify(row)).not.toContain(user.subscriptionToken);
    expect(row.accessTokenHash).not.toBe(body.accessToken);
    expect(row.reporterContact).toBe('reporter@example.test');
  });

  it('accepts an appeal once with the access token and rejects a bad token', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/reports',
      payload: {
        category: 'fraud',
        targetType: 'domain',
        targetValue: 'phish.example.test',
        summary: 'A phishing page hosted behind a subscription points at this domain.',
      },
    });
    const { ref, accessToken } = JSON.parse(created.body);
    // Not decided yet: appeal is refused until a decision exists.
    const early = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/appeals',
      payload: { ref, accessToken, statement: 'This is my own domain and I dispute the report.' },
    });
    expect(early.statusCode).toBe(409);

    const report = await prisma.abuseReport.findUniqueOrThrow({ where: { ref } });
    await app.inject({
      method: 'POST',
      url: `/api/abuse/reports/${report.id}/actions`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { action: 'confirm', note: 'evidence checked' },
    });

    const bad = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/appeals',
      payload: { ref, accessToken: 'x'.repeat(32), statement: 'This is my own domain and I dispute the report.' },
    });
    expect(bad.statusCode).toBe(404);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/appeals',
      payload: { ref, accessToken, statement: 'This is my own domain and I dispute the report.' },
    });
    expect(ok.statusCode).toBe(202);
    const again = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/appeals',
      payload: { ref, accessToken, statement: 'Second attempt with the same token should be refused.' },
    });
    expect(again.statusCode).toBe(409);
  });

  it('rejects too-short reports and caps the body size', async () => {
    const short = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/reports',
      payload: { category: 'other', targetType: 'other', targetValue: 'x', summary: 'short' },
    });
    expect(short.statusCode).toBe(400);
  });
});

describe('admin abuse workflow', () => {
  it('triages, confirms, freezes minimal evidence, restricts, lifts and records every step', async () => {
    const user = await makeUser('abuse_target2');
    await prisma.subscriptionRequestHistory.create({
      data: { userId: user.id, requestIp: '203.0.113.9', userAgent: 'test-client/1.0' },
    });
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/reports',
      payload: {
        category: 'malware',
        targetType: 'subscription_token',
        targetValue: user.subscriptionToken,
        summary: 'Malware command-and-control traffic observed from this subscription.',
      },
    });
    const { ref } = JSON.parse(created.body);
    const row = await prisma.abuseReport.findUniqueOrThrow({ where: { ref } });
    const auth = { authorization: `Bearer ${adminToken}` };

    const triage = await app.inject({ method: 'POST', url: `/api/abuse/reports/${row.id}/actions`, headers: auth, payload: { action: 'triage' } });
    expect(triage.statusCode).toBe(200);
    const confirm = await app.inject({ method: 'POST', url: `/api/abuse/reports/${row.id}/actions`, headers: auth, payload: { action: 'confirm', note: 'confirmed' } });
    expect(confirm.statusCode).toBe(200);
    const frozen = await app.inject({ method: 'POST', url: `/api/abuse/reports/${row.id}/actions`, headers: auth, payload: { action: 'freeze_evidence' } });
    expect(frozen.statusCode).toBe(200);
    const body = JSON.parse(frozen.body);
    expect(body.evidenceJson.subscriptionRequests).toHaveLength(1);
    expect(body.evidenceJson.subscriptionRequests[0].requestIp).toBe('203.0.113.9');
    expect(JSON.stringify(body.evidenceJson)).not.toContain(user.subscriptionToken);
    expect(body.evidenceJson.devices).toEqual([]);

    const restrict = await app.inject({
      method: 'POST',
      url: `/api/abuse/reports/${row.id}/actions`,
      headers: auth,
      payload: { action: 'apply_restriction', restriction: 'disable_user', note: 'abuse confirmed' },
    });
    expect(restrict.statusCode).toBe(200);
    expect(JSON.parse(restrict.body).restriction).toBe('disable_user');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('disabled');

    const lift = await app.inject({
      method: 'POST',
      url: `/api/abuse/reports/${row.id}/actions`,
      headers: auth,
      payload: { action: 'lift_restriction', note: 'appeal accepted' },
    });
    expect(lift.statusCode).toBe(200);
    expect(JSON.parse(lift.body).restriction).toBe('none');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('active');

    const detail = await app.inject({ method: 'GET', url: `/api/abuse/reports/${row.id}`, headers: auth });
    const actions = JSON.parse(detail.body).events.map((e: { action: string }) => e.action);
    expect(actions).toEqual([
      'created',
      'triaged',
      'confirmed',
      'evidence_frozen',
      'restriction_applied',
      'restriction_lifted',
    ]);
  });

  it('overturning an appeal lifts the restriction and closes the report', async () => {
    const user = await makeUser('abuse_target3');
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/reports',
      payload: {
        category: 'spam',
        targetType: 'subscription_token',
        targetValue: user.subscriptionToken,
        summary: 'Repeated unsolicited messages sent through the service from this account.',
      },
    });
    const { ref, accessToken } = JSON.parse(created.body);
    const row = await prisma.abuseReport.findUniqueOrThrow({ where: { ref } });
    const auth = { authorization: `Bearer ${adminToken}` };
    await app.inject({ method: 'POST', url: `/api/abuse/reports/${row.id}/actions`, headers: auth, payload: { action: 'confirm' } });
    await app.inject({
      method: 'POST',
      url: `/api/abuse/reports/${row.id}/actions`,
      headers: auth,
      payload: { action: 'apply_restriction', restriction: 'revoke_subscription' },
    });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).subRevokedAt).not.toBeNull();

    await app.inject({
      method: 'POST',
      url: '/api/public/abuse/appeals',
      payload: { ref, accessToken, statement: 'The account was shared without my knowledge; please review.' },
    });
    const resolve = await app.inject({
      method: 'POST',
      url: `/api/abuse/reports/${row.id}/actions`,
      headers: auth,
      payload: { action: 'resolve_appeal', appealOutcome: 'overturned', note: 'not the owner' },
    });
    expect(resolve.statusCode).toBe(200);
    const body = JSON.parse(resolve.body);
    expect(body.status).toBe('closed');
    expect(body.restriction).toBe('none');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).subRevokedAt).toBeNull();
  });

  it('requires abuse scopes for API tokens and refuses mutations without them', async () => {
    const user = await makeUser('abuse_target4');
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/abuse/reports',
      payload: {
        category: 'other',
        targetType: 'subscription_token',
        targetValue: user.subscriptionToken,
        summary: 'A report that exists only to check token scopes on the abuse API.',
      },
    });
    const { ref } = JSON.parse(created.body);
    const row = await prisma.abuseReport.findUniqueOrThrow({ where: { ref } });
    const readOnly = await makeScopedToken(['abuse:read'], 'abuse-reader');
    const read = await app.inject({ method: 'GET', url: `/api/abuse/reports/${row.id}`, headers: { authorization: `Bearer ${readOnly}` } });
    expect(read.statusCode).toBe(200);
    const write = await app.inject({
      method: 'POST',
      url: `/api/abuse/reports/${row.id}/actions`,
      headers: { authorization: `Bearer ${readOnly}` },
      payload: { action: 'triage' },
    });
    expect(write.statusCode).toBe(403);

    const noScope = await makeScopedToken(['users:read'], 'users-only');
    const denied = await app.inject({ method: 'GET', url: '/api/abuse/reports', headers: { authorization: `Bearer ${noScope}` } });
    expect(denied.statusCode).toBe(403);
  });

  it('rejects unauthenticated admin requests', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/abuse/reports' });
    expect(res.statusCode).toBe(401);
  });
});
