// These are rough tests for IPs: they exclude valid domain names,
// but they don't strictly check IP formatting (that's fine - invalid
// IPs will fail elsewhere - this is for intended-format checks).
// IPv6 addresses always contain at least two colons, which also
// distinguishes them from hex-only name:port strings like 'db:80'.
const IPv4_REGEX = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const IPv6_REGEX = /^(?=.*[0-9a-fA-F])(?=.*:.*:)[0-9a-fA-F:]{2,39}$/;

export const isIPv4Address = (ip: string) =>
    IPv4_REGEX.test(ip);

export const isIPv6Address = (ip: string) =>
    IPv6_REGEX.test(ip);

export const isIP = (ip: string) =>
    isIPv4Address(ip) || isIPv6Address(ip);

// We need to normalize ips some cases (especially comparisons), because the same ip may be reported
// as ::ffff:127.0.0.1 and 127.0.0.1 on the two sides of the connection, for the same ip.
export function normalizeIP(ip: string): string;
export function normalizeIP(ip: string | null | undefined): string | null | undefined;
export function normalizeIP(ip: string | null | undefined): string | null | undefined {
    return (ip && ip.toLowerCase().startsWith('::ffff:'))
        ? ip.slice('::ffff:'.length)
        : ip;
}

export const isLocalhostAddress = (host: string | null | undefined) => {
    if (!host) return false; // Null/undef are something else weird, but not localhost
    // Hostnames are case-insensitive, and may carry a trailing root dot:
    const normalizedHost = host.toLowerCase().replace(/\.$/, '');
    return (
        normalizedHost === 'localhost' || // Most common
        normalizedHost.endsWith('.localhost') ||
        normalizedHost === '::1' || // IPv6
        /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalizeIP(normalizedHost)!) // 127.0.0.0/8 range
    );
};