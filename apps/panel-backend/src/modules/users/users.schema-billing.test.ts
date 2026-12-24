import { describe, expect, it } from 'vitest';
import { UpdateUserSchema } from './users.schemas.js';

describe('UpdateUserSchema billing bytes', () => {
  it('parses exact byte quota as decimal string and null', () => {
    expect(UpdateUserSchema.parse({ trafficLimitBytes: '1099511627776' }).trafficLimitBytes).toBe('1099511627776');
    expect(UpdateUserSchema.parse({ trafficLimitBytes: null }).trafficLimitBytes).toBeNull();
    expect(() => UpdateUserSchema.parse({ trafficLimitBytes: '-1' })).toThrow();
    expect(() => UpdateUserSchema.parse({ trafficLimitBytes: '1.5' })).toThrow();
  });
});
