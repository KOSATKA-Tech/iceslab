import { z } from 'zod';

/** What a reporter can say the report is about. Kept broad on purpose: an
 *  abuse desk routes after triage, not at intake. */
export const ABUSE_CATEGORIES = [
  'malware',
  'phishing',
  'fraud',
  'network_attack',
  'illegal_access',
  'illegal_content',
  'spam',
  'other',
] as const;
export const AbuseCategorySchema = z.enum(ABUSE_CATEGORIES);
export type AbuseCategory = z.infer<typeof AbuseCategorySchema>;

export const ABUSE_TARGET_TYPES = [
  'subscription_token',
  'telegram_id',
  'panel_user_id',
  'domain',
  'url',
  'ip_address',
  'other',
] as const;
export const AbuseTargetTypeSchema = z.enum(ABUSE_TARGET_TYPES);
export type AbuseTargetType = z.infer<typeof AbuseTargetTypeSchema>;

export const ABUSE_STATUSES = ['new', 'triaged', 'investigating', 'confirmed', 'rejected', 'appealed', 'closed'] as const;
export type AbuseStatus = (typeof ABUSE_STATUSES)[number];

export const ABUSE_SEVERITIES = ['low', 'normal', 'high', 'critical'] as const;
export type AbuseSeverity = (typeof ABUSE_SEVERITIES)[number];

export const ABUSE_RESTRICTIONS = ['none', 'disable_user', 'revoke_subscription'] as const;
export type AbuseRestriction = (typeof ABUSE_RESTRICTIONS)[number];

const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);

/** Public intake: no account required. Contact is optional, but an appeal
 *  token is returned once so the reporter can follow up anonymously. */
export const CreatePublicAbuseReportSchema = z.object({
  category: AbuseCategorySchema,
  targetType: AbuseTargetTypeSchema,
  targetValue: trimmed(1, 512),
  summary: trimmed(20, 4000),
  evidenceText: trimmed(1, 4000).optional(),
  reporterContact: trimmed(3, 255).optional(),
});
export type CreatePublicAbuseReportInput = z.infer<typeof CreatePublicAbuseReportSchema>;

export const CreateAdminAbuseReportSchema = CreatePublicAbuseReportSchema.extend({
  severity: z.enum(ABUSE_SEVERITIES).optional(),
  contact: trimmed(3, 255).optional(),
});
export type CreateAdminAbuseReportInput = z.infer<typeof CreateAdminAbuseReportSchema>;

export const PublicAbuseAppealSchema = z.object({
  ref: trimmed(4, 24),
  accessToken: trimmed(16, 128),
  statement: trimmed(10, 4000),
});
export type PublicAbuseAppealInput = z.infer<typeof PublicAbuseAppealSchema>;

export const AbuseReportIdParamSchema = z.object({ id: z.uuid() });

export const ListAbuseReportsQuerySchema = z.object({
  status: z.enum(ABUSE_STATUSES).optional(),
  category: AbuseCategorySchema.optional(),
  search: trimmed(1, 120).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
});
export type ListAbuseReportsQuery = z.infer<typeof ListAbuseReportsQuerySchema>;

export const AbuseActionSchema = z
  .object({
    action: z.enum([
      'triage',
      'investigate',
      'confirm',
      'reject',
      'close',
      'add_note',
      'freeze_evidence',
      'apply_restriction',
      'lift_restriction',
      'resolve_appeal',
    ]),
    note: trimmed(1, 4000).optional(),
    restriction: z.enum(['disable_user', 'revoke_subscription']).optional(),
    appealOutcome: z.enum(['upheld', 'overturned']).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === 'add_note' && !v.note) {
      ctx.addIssue({ code: 'custom', path: ['note'], message: 'note is required for add_note' });
    }
    if (v.action === 'apply_restriction' && !v.restriction) {
      ctx.addIssue({ code: 'custom', path: ['restriction'], message: 'restriction is required' });
    }
    if (v.action === 'resolve_appeal' && !v.appealOutcome) {
      ctx.addIssue({ code: 'custom', path: ['appealOutcome'], message: 'appealOutcome is required' });
    }
  });
export type AbuseActionInput = z.infer<typeof AbuseActionSchema>;
