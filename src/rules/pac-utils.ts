/**
 * The standard PAC helper functions. These run inside the PAC sandbox, under the same limits as
 * the PAC script itself. Only dnsResolve & myIpAddress are provided by the host.
 */
export const PAC_UTILS_SCRIPT = String.raw`
function isPlainHostName(host) {
    return !String(host).includes('.');
}

function dnsDomainIs(host, domain) {
    return String(host).endsWith(String(domain));
}

function localHostOrDomainIs(host, hostdom) {
    host = String(host);
    hostdom = String(hostdom);
    return host === hostdom || (!host.includes('.') && hostdom.startsWith(host + '.'));
}

function dnsDomainLevels(host) {
    return String(host).split('.').length - 1;
}

// Like browsers, other regex syntax is left as-is, so e.g. (a|b) and [0-9] work:
function shExpMatch(str, shexp) {
    const pattern = String(shexp)
        .replace(/\./g, '\\.')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
    return new RegExp('^' + pattern + '$').test(String(str));
}

function isResolvable(host) {
    return dnsResolve(host) !== null;
}

function convert_addr(ipchars) {
    const parts = String(ipchars).split('.');
    return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isInNet(host, pattern, mask) {
    const ipv4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
    const ip = dnsResolve(host);
    if (!ip || !ipv4.test(pattern) || !ipv4.test(mask)) return false;
    const maskInt = convert_addr(mask);
    return ((convert_addr(ip) & maskInt) >>> 0) === ((convert_addr(pattern) & maskInt) >>> 0);
}

function weekdayRange(wd1, wd2, gmt) {
    const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const useGmt = wd2 === 'GMT' || gmt === 'GMT';
    if (wd2 === 'GMT') wd2 = undefined;

    const start = days.indexOf(String(wd1).toUpperCase());
    const end = wd2 === undefined ? start : days.indexOf(String(wd2).toUpperCase());
    if (start === -1 || end === -1) return false;

    const now = new Date();
    const today = useGmt ? now.getUTCDay() : now.getDay();
    return start <= end
        ? start <= today && today <= end
        : today >= start || today <= end;
}

function dateRange() {
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const fieldWeights = { day: 1, month: 32, year: 512 };

    const args = Array.prototype.slice.call(arguments);
    const useGmt = args[args.length - 1] === 'GMT';
    if (useGmt) args.pop();
    if (![1, 2, 4, 6].includes(args.length)) return false;

    const values = args.map((arg) => {
        const month = months.indexOf(String(arg).toUpperCase());
        if (month !== -1) return { field: 'month', value: month };
        const number = Number(arg);
        if (!Number.isInteger(number) || number < 1) return null;
        return { field: number <= 31 ? 'day' : 'year', value: number };
    });
    if (values.includes(null)) return false;

    const start = values.slice(0, Math.max(values.length / 2, 1));
    const end = values.length === 1 ? start : values.slice(start.length);

    const fields = start.map((v) => v.field);
    const fieldOrder = Object.keys(fieldWeights);
    if (
        end.some((v, i) => v.field !== fields[i]) ||
        fields.some((field, i) => i > 0 && fieldOrder.indexOf(field) <= fieldOrder.indexOf(fields[i - 1]))
    ) return false;

    const now = new Date();
    const current = {
        day: useGmt ? now.getUTCDate() : now.getDate(),
        month: useGmt ? now.getUTCMonth() : now.getMonth(),
        year: useGmt ? now.getUTCFullYear() : now.getFullYear()
    };

    const toKey = (dateValues) => dateValues.reduce((key, v) => key + v.value * fieldWeights[v.field], 0);
    const startKey = toKey(start);
    const endKey = toKey(end);
    const nowKey = toKey(fields.map((field) => ({ field, value: current[field] })));

    if (startKey <= endKey) return startKey <= nowKey && nowKey <= endKey;
    // Ranges can wrap around (e.g. DEC to JAN) but only if no year is specified:
    return !fields.includes('year') && (nowKey >= startKey || nowKey <= endKey);
}

function timeRange() {
    const args = Array.prototype.slice.call(arguments);
    const useGmt = args[args.length - 1] === 'GMT';
    if (useGmt) args.pop();

    const n = args.map(Number);
    if (n.some((value) => !Number.isInteger(value) || value < 0)) return false;

    let start, end;
    if (n.length === 1) [start, end] = [n[0] * 3600, (n[0] + 1) * 3600];
    else if (n.length === 2) [start, end] = [n[0] * 3600, n[1] * 3600];
    else if (n.length === 4) [start, end] = [n[0] * 3600 + n[1] * 60, n[2] * 3600 + n[3] * 60];
    else if (n.length === 6) [start, end] = [n[0] * 3600 + n[1] * 60 + n[2], n[3] * 3600 + n[4] * 60 + n[5]];
    else return false;

    const now = new Date();
    const seconds = useGmt
        ? now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds()
        : now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

    return start <= end
        ? start <= seconds && seconds < end
        : seconds >= start || seconds < end;
}

function alert() {}
`;
