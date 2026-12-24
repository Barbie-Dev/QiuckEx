import { Injectable, Logger } from '@nestjs/common';
import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import * as toml from 'toml';
import {
  ParsedStellarToml,
  TomlCurrency,
  AssetBranding,
} from './types/asset-metadata.types';

/** Maximum accepted stellar.toml body size, checked while streaming. */
export const MAX_TOML_BYTES = 256 * 1024;
/** Total budget for one request (connect + read), in milliseconds. */
export const TOML_TIMEOUT_MS = 3000;
/** Maximum number of redirects followed per URL. */
export const MAX_REDIRECTS = 2;
/** How long failed lookups (DNS failure, 404, invalid TOML, blocked target) are remembered. */
export const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_MAX_ENTRIES = 1000;

/**
 * Returns true when an IP address must never be contacted by the fetcher:
 * loopback, private, link-local, multicast, reserved, cloud metadata and IPv6 ULA ranges.
 * Non-IP input is treated as blocked.
 */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isBlockedIPv4(address);
  if (version === 6) return isBlockedIPv6(address);
  return true;
}

function isBlockedIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 || // "this" network
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, incl. 169.254.169.254 metadata
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0) || // IETF protocol assignments / TEST-NET-1
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || // TEST-NET-2
    (a === 203 && b === 0) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

function isBlockedIPv6(ip: string): boolean {
  const groups = parseIPv6(ip);
  if (!groups) return true;

  const zeroPrefix = (n: number) => groups.slice(0, n).every((g) => g === 0);

  if (zeroPrefix(6)) return true; // ::, ::1 and deprecated IPv4-compatible addresses
  if (zeroPrefix(5) && groups[5] === 0xffff) {
    // IPv4-mapped: judge the embedded IPv4 address
    return isBlockedIPv4(
      [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.'),
    );
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((groups[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true; // NAT64 64:ff9b::/96
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation
  return false;
}

/** Expands an IPv6 literal (including "::" and dotted IPv4 tails) into eight 16-bit groups. */
function parseIPv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const dotted = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted && dotted.index !== undefined) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    s =
      s.slice(0, dotted.index) +
      ((a << 8) | b).toString(16) +
      ':' +
      ((c << 8) | d).toString(16);
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  let groupsText: string[];
  if (halves.length === 2) {
    const tail = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groupsText = [...head, ...Array(missing).fill('0'), ...tail];
  } else {
    groupsText = head;
  }
  if (groupsText.length !== 8) return null;

  const groups = groupsText.map((g) => parseInt(g, 16));
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

class BlockedTargetError extends Error {
  constructor(target: string) {
    super(`Blocked fetch target: ${target}`);
    this.name = 'BlockedTargetError';
  }
}

type FetchOutcome =
  | { kind: 'ok'; body: string }
  | { kind: 'not_found'; status: number };

interface DomainCacheEntry {
  expiresAt: number;
}

@Injectable()
export class TomlFetcherService {
  private readonly logger = new Logger(TomlFetcherService.name);

  /** Domains whose last lookup failed in a cacheable way, keyed by normalized domain. */
  private readonly negativeCache = new Map<string, DomainCacheEntry>();

  /**
   * DNS lookup used for every outbound connection. Validating here, at connect time,
   * means the address we validate is the address we connect to, which defeats DNS rebinding.
   */
  private readonly safeLookup = (
    hostname: string,
    options: dns.LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void,
  ): void => {
    dns.lookup(hostname, { family: options.family, all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err, '', 0);
      const blocked = addresses.find((a) => isBlockedAddress(a.address));
      if (blocked) {
        return callback(new BlockedTargetError(`${hostname} -> ${blocked.address}`), '', 0);
      }
      if (addresses.length === 0) {
        return callback(new Error(`No addresses for ${hostname}`), '', 0);
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };

  /**
   * Fetch and parse stellar.toml from an issuer's domain
   * @param domain - The domain to fetch TOML from
   * @returns Parsed TOML or null if failed
   */
  async fetchStellarToml(domain: string): Promise<ParsedStellarToml | null> {
    if (!domain) {
      this.logger.warn('No domain provided for TOML fetch');
      return null;
    }

    // Normalize domain
    const normalizedDomain = domain.replace(/^https?:\/\//, '').replace(/\/$/, '');

    if (this.isNegativelyCached(normalizedDomain)) {
      this.logger.debug(`Skipping TOML fetch for negatively cached domain: ${normalizedDomain}`);
      return null;
    }

    const urls = [
      `https://${normalizedDomain}/.well-known/stellar.toml`,
      `https://${normalizedDomain}/stellar.toml`,
    ];

    // Only cache the domain as failed when every failure was a definitive one.
    let cacheable = true;

    for (const url of urls) {
      try {
        this.logger.debug(`Fetching TOML from: ${url}`);
        const outcome = await this.fetchWithRedirects(new URL(url));

        if (outcome.kind === 'not_found') {
          this.logger.debug(`TOML fetch failed for ${url}: ${outcome.status}`);
          continue;
        }

        const parsed = this.parseToml(outcome.body);
        if (parsed) {
          this.logger.debug(`Successfully parsed TOML from ${url}`);
          return parsed;
        }
      } catch (error) {
        this.logger.debug(`Error fetching TOML from ${url}: ${error.message}`);
        if (!this.isDefinitiveFailure(error)) {
          cacheable = false;
        }
        continue;
      }
    }

    this.logger.warn(`Failed to fetch TOML from any URL for domain: ${domain}`);
    if (cacheable) {
      this.rememberNegative(normalizedDomain);
    }
    return null;
  }

  /**
   * Extract currency information for a specific asset code
   * @param toml - Parsed TOML
   * @param assetCode - Asset code to find
   * @returns Currency info or null if not found
   */
  findCurrency(
    toml: ParsedStellarToml,
    assetCode: string,
  ): TomlCurrency | null {
    if (!toml.CURRENCIES || !Array.isArray(toml.CURRENCIES)) {
      return null;
    }

    const upperCode = assetCode.toUpperCase();
    const currency = toml.CURRENCIES.find(
      (c) => c.code?.toUpperCase() === upperCode,
    );

    return currency || null;
  }

  /**
   * Convert TOML currency to asset branding
   * @param currency - TOML currency entry
   * @param toml - Full parsed TOML for context
   * @returns Asset branding information
   */
  extractBranding(currency: TomlCurrency, toml: ParsedStellarToml): AssetBranding {
    const branding: AssetBranding = {
      name: currency.name,
      description: currency.desc,
      conditions: currency.conditions,
      is_asset_anchored: currency.is_asset_anchored,
      anchor_asset_type: currency.anchor_asset_type,
      anchor_asset: currency.anchor_asset,
      attestation_of_reserve: currency.attestation_of_reserve,
      redemption_instructions: currency.redemption_instructions,
      collateral_addresses: currency.collateral_addresses,
      collateral_address_signatures: currency.collateral_address_signatures,
    };

    // Handle image/logo - can be a direct URL or relative path
    if (currency.image) {
      branding.icon = this.resolveUrl(currency.image, toml);
      branding.logo = branding.icon;
    }

    // If no currency image, try organization logo from DOCUMENTATION
    if (!branding.logo && toml.DOCUMENTATION?.ORG_LOGO) {
      branding.logo = this.resolveUrl(toml.DOCUMENTATION.ORG_LOGO, toml);
    }

    return branding;
  }

  /**
   * Follow up to MAX_REDIRECTS redirects, validating every hop before any socket I/O.
   */
  private async fetchWithRedirects(startUrl: URL): Promise<FetchOutcome> {
    let current = startUrl;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      this.assertAllowedUrl(current);

      const response = await this.requestOnce(current);
      if (response.kind === 'redirect') {
        if (hop === MAX_REDIRECTS) {
          throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`);
        }
        current = new URL(response.location, current);
        continue;
      }
      return response;
    }

    throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`);
  }

  /**
   * Rejects disallowed schemes and IP-literal hosts before a connection is attempted.
   * Hostnames are checked by safeLookup at connect time.
   */
  private assertAllowedUrl(url: URL): void {
    const isProduction = process.env.NODE_ENV === 'production';
    if (url.protocol !== 'https:' && (isProduction || url.protocol !== 'http:')) {
      throw new Error(`Disallowed protocol: ${url.protocol}`);
    }

    const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    if (isIP(host) && isBlockedAddress(host)) {
      throw new BlockedTargetError(host);
    }
  }

  /**
   * Performs one request without following redirects. Enforces the overall time budget
   * and streams the body, aborting as soon as it exceeds MAX_TOML_BYTES.
   */
  private requestOnce(
    url: URL,
  ): Promise<FetchOutcome | { kind: 'redirect'; location: string }> {
    const client = url.protocol === 'http:' ? http : https;

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        fn();
      };

      const req = client.get(
        url,
        {
          // Connect-time validation: applied to every connection, including redirect hops.
          lookup: this.safeLookup as any,
          headers: { Accept: 'text/plain, application/toml' },
        },
        (res) => {
          const status = res.statusCode ?? 0;

          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            return finish(() =>
              resolve({ kind: 'redirect', location: res.headers.location as string }),
            );
          }

          if (status !== 200) {
            res.resume();
            return finish(() => resolve({ kind: 'not_found', status }));
          }

          const chunks: Buffer[] = [];
          let received = 0;

          res.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > MAX_TOML_BYTES) {
              req.destroy(new Error(`TOML response exceeds ${MAX_TOML_BYTES} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () =>
            finish(() => resolve({ kind: 'ok', body: Buffer.concat(chunks).toString('utf8') })),
          );
          res.on('error', (err) => finish(() => reject(err)));
        },
      );

      const deadline = setTimeout(
        () => req.destroy(new Error(`TOML fetch timed out after ${TOML_TIMEOUT_MS}ms`)),
        TOML_TIMEOUT_MS,
      );

      req.on('error', (err) => finish(() => reject(err)));
    });
  }

  private isDefinitiveFailure(error: Error): boolean {
    if (error instanceof BlockedTargetError) return true;
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA';
  }

  private isNegativelyCached(domain: string): boolean {
    const entry = this.negativeCache.get(domain);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      this.negativeCache.delete(domain);
      return false;
    }
    return true;
  }

  private rememberNegative(domain: string): void {
    if (this.negativeCache.size >= NEGATIVE_CACHE_MAX_ENTRIES) {
      const oldest = this.negativeCache.keys().next().value;
      if (oldest !== undefined) this.negativeCache.delete(oldest);
    }
    this.negativeCache.set(domain, { expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS });
  }

  /**
   * Parse TOML text into structured object
   */
  private parseToml(tomlText: string): ParsedStellarToml | null {
    try {
      // Use @iarna/toml parser which handles Stellar TOML format well
      const parsed = toml.parse(tomlText) as ParsedStellarToml;
      return parsed;
    } catch (error) {
      this.logger.error(`Failed to parse TOML: ${error.message}`);
      return null;
    }
  }

  /**
   * Resolve a potentially relative URL to absolute
   */
  private resolveUrl(url: string, toml: ParsedStellarToml): string {
    if (!url) return url;

    // Already absolute URL
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return url;
    }

    // Try to construct from ORG_URL in DOCUMENTATION
    const orgUrl = toml.DOCUMENTATION?.ORG_URL;
    if (orgUrl) {
      const base = orgUrl.replace(/\/$/, '');
      const path = url.startsWith('/') ? url : `/${url}`;
      return `${base}${path}`;
    }

    // Return as-is if we can't resolve
    return url;
  }
}
