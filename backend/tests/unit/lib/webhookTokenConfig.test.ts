import { afterEach, describe, expect, it, vi } from 'vitest';

// .env.example ships these lines blank, so a blank value must mean "not set up" and never stop the server from starting.
const NAMES = ['SHADOWFAX_SURFACE_WEBHOOK_TOKEN', 'SHADOWFAX_BRAND_WEBHOOK_TOKEN', 'LORRIGO_WEBHOOK_TOKEN', 'SHIPROCKET_WEBHOOK_TOKEN', 'COURIER_WEBHOOK_SECRET'];
const load = async () => { vi.resetModules(); return import('../../../src/config.js'); };

describe('courier webhook tokens in the environment', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it.each(NAMES)('%s may be blank', async (name) => {
    vi.stubEnv(name, '');
    await expect(load()).resolves.toBeDefined();
  });
  it.each(NAMES)('%s is still refused when it is too short', async (name) => {
    vi.stubEnv(name, 'short');
    await expect(load()).rejects.toThrow(name);
  });
  it('a blank Shadowfax callback token never accepts a callback', async () => {
    vi.stubEnv('SHADOWFAX_BRAND_WEBHOOK_TOKEN', '');
    await load();
    const { shadowfaxBrand } = await import('../../../src/couriers/aggregators/shadowfax/index.js');
    const credentials = shadowfaxBrand.envCredentials();
    expect(shadowfaxBrand.webhook!.configured(credentials)).toBe(false);
    expect(shadowfaxBrand.webhook!.verify({}, credentials, '')).toBe(false);
    expect(shadowfaxBrand.webhook!.verify({ authorization: 'Token ' }, credentials, '')).toBe(false);
  });
});
