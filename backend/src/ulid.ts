const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encode(n: bigint): string {
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = CROCKFORD[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

/** 26-char ULID: 48-bit ms timestamp + 80 random bits, Crockford base32. */
export function ulid(now = Date.now()): string {
  const rand = crypto.getRandomValues(new Uint8Array(10));
  let n = BigInt(now);
  for (const b of rand) n = (n << 8n) | BigInt(b);
  return encode(n);
}

/** Deterministic sibling ULID: `base` with its random part incremented by `i` (i = 0 returns `base`). */
export function deriveUlid(base: string, i: number): string {
  let n = 0n;
  for (const ch of base) n = (n << 5n) | BigInt(CROCKFORD.indexOf(ch));
  return encode(n + BigInt(i));
}
