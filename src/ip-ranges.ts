// A list of address ranges an operator setting holds, e.g. network.arvan_ranges
// (7 Dec 2026, foldrun-infra docs/cloudagent-koder-plan.md step 8b): the
// sources whose word about a visitor's address the platform believes.
//
// Written as the provider publishes it: comma-separated IPv4 or IPv6
// addresses, each with an optional /prefix (a lone address is its own range).
// Checked whole at the write (rangeListError, the setting's `check`). Read
// fail-closed (ipRanges): one malformed or too wide entry and the list
// believes nobody, because a list that does not say what the operator meant
// must not widen who is trusted. The matching is node's BlockList, which
// reads an IPv4-mapped IPv6 peer (::ffff:a.b.c.d) as its IPv4 address.

import net from "node:net";

/** Entries a list may hold. */
export const MAX_RANGES = 64;
/** The widest prefix allowed per family: wider than this is not a provider's
 *  range but most of the internet, and would let anyone vouch for anyone. */
const WIDEST = { 4: 8, 6: 16 } as const;

export interface IpRanges {
  /** The entries as written (trimmed); empty when nobody is believed. */
  entries: string[];
  /** Whether this address (exactly an address: no space, port or zone) is
   *  inside one of the ranges. */
  has(ip: string): boolean;
}

const MAPPED = new net.BlockList();
MAPPED.addSubnet("::ffff:0:0", 96, "ipv6");

interface Range {
  addr: string;
  prefix: number;
  family: 4 | 6;
}

function parseEntry(raw: string): Range | string {
  const e = raw.trim();
  if (!e) return "an empty entry";
  const parts = e.split("/");
  if (parts.length > 2) return `"${e}" is not an address or a range`;
  const [addr, len] = parts;
  if (addr.includes("%")) return `"${e}": no zone in an address`;
  const family = net.isIP(addr);
  if (family !== 4 && family !== 6) return `"${e}" is not an address or a range`;
  const bits = family === 4 ? 32 : 128;
  let prefix = bits;
  if (len !== undefined) {
    if (!/^(0|[1-9]\d{0,2})$/.test(len)) return `"${e}": the prefix is a number`;
    prefix = Number(len);
    if (prefix > bits) return `"${e}": an IPv${family} prefix is at most /${bits}`;
  }
  if (prefix < WIDEST[family]) return `"${e}" is wider than /${WIDEST[family]}`;
  // An IPv6 range over IPv4-mapped space (::ffff:0:0/96) matches plain IPv4
  // peers too (BlockList maps them), so ::/16 would trust every IPv4 address:
  // IPv4 is written as IPv4, held to its own /8.
  if (family === 6) {
    const one = new net.BlockList();
    one.addSubnet(addr, prefix, "ipv6");
    if (MAPPED.check(addr, "ipv6") || one.check("::ffff:0:0", "ipv6")) return `"${e}" covers IPv4-mapped addresses: write IPv4 ranges as IPv4`;
  }
  return { addr, prefix, family };
}

function parseList(text: string): Range[] | string {
  const s = text.trim();
  if (!s) return [];
  const raw = s.split(",");
  if (raw.length > MAX_RANGES) return `at most ${MAX_RANGES} entries`;
  const out: Range[] = [];
  for (const r of raw) {
    const p = parseEntry(r);
    if (typeof p === "string") return p;
    out.push(p);
  }
  return out;
}

/** Why this text is not a list of ranges, or null when it is (empty is a
 *  list of none). */
export function rangeListError(text: string): string | null {
  const p = parseList(text);
  return typeof p === "string" ? p : null;
}

const NOBODY: IpRanges = { entries: [], has: () => false };
const cache = new Map<string, IpRanges>();

/** The ranges a setting's text names; believes nobody when the text is
 *  empty, unset or not wholly a list of ranges. Cached by text. */
export function ipRanges(text: string | null | undefined): IpRanges {
  const key = text ?? "";
  const hit = cache.get(key);
  if (hit) return hit;
  const p = parseList(key);
  let out = NOBODY;
  if (typeof p !== "string" && p.length) {
    const list = new net.BlockList();
    for (const r of p) list.addSubnet(r.addr, r.prefix, r.family === 4 ? "ipv4" : "ipv6");
    out = {
      entries: key.split(",").map((e) => e.trim()),
      has: (ip) => {
        const family = net.isIP(ip);
        return (family === 4 || family === 6) && !ip.includes("%") && list.check(ip, family === 4 ? "ipv4" : "ipv6");
      },
    };
  }
  if (cache.size > 16) cache.clear();
  cache.set(key, out);
  return out;
}
