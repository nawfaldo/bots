import { argon2Sync, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { eq, lte } from 'drizzle-orm';
import { db } from './db/index.ts';
import { sessions } from './db/schema.ts';

// Same users and passwords as Quant's web dashboard: names and argon2id hashes are read from
// Quant's own auth database (only read, never written), so a password changed there works here too.
// Sessions are bots' own (table `sessions` in data/bots.db, token stored only as a SHA-256 hash).
const QUANT_AUTH_DB = join(process.cwd(), '..', 'Quant', 'web', 'data', 'auth.db');
const quant = createClient({ url: `file:${QUANT_AUTH_DB}` });

export type User = { id: number; name: string };

const ARGON = { memory: 65536, passes: 3, parallelism: 4, tagLength: 32 };

function argon(password: string, salt: Buffer, p = ARGON): Buffer {
	return argon2Sync('argon2id', { message: Buffer.from(password, 'utf8'), nonce: salt, ...p });
}

function verifyPassword(password: string, stored: string): boolean {
	const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(stored);
	if (!m) return false;
	const want = Buffer.from(m[5], 'base64');
	const got = argon(password, Buffer.from(m[4], 'base64'), {
		memory: Number(m[1]),
		passes: Number(m[2]),
		parallelism: Number(m[3]),
		tagLength: want.length
	});
	return got.length === want.length && timingSafeEqual(got, want);
}

// Hashed even for an unknown name, so timing doesn't reveal which names exist.
const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
const salt = randomBytes(16);
const DUMMY = `$argon2id$v=19$m=${ARGON.memory},t=${ARGON.passes},p=${ARGON.parallelism}$${b64(salt)}$${b64(argon(randomBytes(16).toString('hex'), salt))}`;

export async function checkLogin(name: string, password: string): Promise<User | null> {
	const { rows } = await quant
		.execute({ sql: 'SELECT id, name, pass_hash FROM users WHERE name = ? COLLATE NOCASE', args: [name] })
		.catch((e) => {
			console.error('[auth] cannot read Quant users', QUANT_AUTH_DB, e);
			return { rows: [] };
		});
	const row = rows[0];
	const ok = verifyPassword(password, row ? String(row.pass_hash) : DUMMY);
	return row && ok ? { id: Number(row.id), name: String(row.name) } : null;
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export const SESSION_COOKIE = 'session';
const SESSION_DAYS = 30;

/** A new 256-bit random session token; only its hash is stored. */
export async function createSession(user: User): Promise<{ token: string; expires: Date }> {
	const token = randomBytes(32).toString('base64url');
	const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
	await db.insert(sessions).values({ tokenHash: tokenHash(token), userId: user.id, userName: user.name, expiresAt: expires });
	return { token, expires };
}

export async function sessionUser(token: string | undefined): Promise<User | null> {
	if (!token || token.length > 100) return null;
	await db.delete(sessions).where(lte(sessions.expiresAt, new Date()));
	const [row] = await db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash(token)));
	return row ? { id: row.userId, name: row.userName } : null;
}
