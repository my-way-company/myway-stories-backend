import { isIP } from "node:net";

const AUTH_SUBJECT_PATTERN = /^[A-Za-z0-9._:@/-]{1,255}$/;

export function normalizeAuthSubject(value) {
    if (typeof value !== "string") return null;
    const subject = value.trim();
    return AUTH_SUBJECT_PATTERN.test(subject) ? subject : null;
}

export function normalizeIpAddress(value) {
    if (typeof value !== "string" || value.includes("%")) return null;
    const version = isIP(value);
    if (version === 4) return value;
    if (version !== 6) return null;
    const address = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
    if (!mapped) return address;
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return [ high >>> 8, high & 255, low >>> 8, low & 255 ].join(".");
}
