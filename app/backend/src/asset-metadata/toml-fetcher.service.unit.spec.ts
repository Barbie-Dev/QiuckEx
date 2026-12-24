import {
  TomlFetcherService,
  isBlockedAddress,
  MAX_TOML_BYTES,
} from './toml-fetcher.service';

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '169.254.169.254',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('allows public %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe('TomlFetcherService', () => {
  let service: TomlFetcherService;

  beforeEach(() => {
    service = new TomlFetcherService();
  });

  it('refuses IP-literal private targets without network I/O', async () => {
    const spy = jest.spyOn(service as any, 'requestOnce');

    // Domain is an IP literal, so every URL built from it must be rejected before connecting.
    await expect(service.fetchStellarToml('127.0.0.1')).resolves.toBeNull();
    await expect(service.fetchStellarToml('169.254.169.254')).resolves.toBeNull();
    await expect(service.fetchStellarToml('[::1]')).resolves.toBeNull();

    expect(spy).not.toHaveBeenCalled();
  });

  it('serves repeated failures from the negative cache', async () => {
    const spy = jest.spyOn(service as any, 'fetchWithRedirects');
    await service.fetchStellarToml('127.0.0.1');
    const callsAfterFirst = spy.mock.calls.length;

    await service.fetchStellarToml('127.0.0.1');
    expect(spy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('exposes the body cap constant used for streaming', () => {
    expect(MAX_TOML_BYTES).toBe(256 * 1024);
  });
});
