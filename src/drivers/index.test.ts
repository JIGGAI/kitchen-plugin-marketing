import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalPlatform, createAllDrivers, createDriver, getPlatforms } from './index';

afterEach(() => vi.unstubAllGlobals());

describe('Google Business Profile driver', () => {
  it('accepts workflow and Postiz platform aliases', () => {
    expect(createDriver('google_business', {} as any)?.platform).toBe('google_business');
    expect(createDriver('google-business', {} as any)?.platform).toBe('google_business');
    expect(createDriver('gmb', {} as any)?.platform).toBe('google_business');
    expect(getPlatforms()).toContain('google_business');
    expect(canonicalPlatform('gmb')).toBe('google_business');
    expect(canonicalPlatform('google-business')).toBe('google_business');
    expect(canonicalPlatform('google_business')).toBe('google_business');
  });

  it('discovers Postiz gmb integrations', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{
      id: 'gmb-1',
      identifier: 'gmb',
      name: 'Hair Mechanix Brighton',
    }]), { status: 200 })));

    const drivers = createAllDrivers({
      postiz: { apiKey: 'test', baseUrl: 'https://example.invalid' },
      _postizIntegrations: [{
        id: 'gmb-1',
        identifier: 'gmb',
        name: 'Hair Mechanix Brighton',
      }],
    });

    const driver = drivers.find((item) => item.platform === 'google_business');
    expect(driver).toBeDefined();
    await expect(driver!.getStatus()).resolves.toMatchObject({
      connected: true,
      backend: 'postiz',
      integrationId: 'gmb-1',
    });
  });
});
