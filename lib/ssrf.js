import net from 'node:net';
import dns from 'node:dns/promises';

// True for loopback, private, link-local (cloud metadata 169.254.x), CGNAT, multicast, reserved.
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return l === '::' || l === '::1' || l.startsWith('fc') || l.startsWith('fd') ||
      /^fe[89ab]/.test(l) || l.startsWith('ff');
  }
  return true; // not an IP we understand -> treat as unsafe
}

const BAD_HOST = /(^|\.)(localhost|local|internal|localdomain|lan|home|corp)$/i;

/**
 * Throws unless the URL is plain http(s) pointing at a public IP.
 * Resolves DNS and checks EVERY returned address. Returns {url, address}.
 */
export async function assertPublicUrl(raw, { anyPort = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('invalid URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`blocked scheme ${u.protocol}`);
  if (u.username || u.password) throw new Error('credentials in URL not allowed');
  if (!anyPort && u.port && !['80', '443'].includes(u.port)) throw new Error(`blocked port ${u.port}`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (BAD_HOST.test(host)) throw new Error(`blocked host ${host}`);
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`blocked private address ${host}`);
    return { url: u, address: host };
  }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); }
  catch (e) { throw new Error(`DNS lookup failed (${e.code || e.message})`); }
  if (!addrs.length) throw new Error('DNS returned no addresses');
  for (const a of addrs) if (isPrivateIp(a.address)) throw new Error(`blocked: ${host} resolves to private address ${a.address}`);
  return { url: u, address: addrs[0].address };
}
