import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import * as schema from './schema.ts';

const DATA_DIR = join(process.cwd(), 'data');
mkdirSync(DATA_DIR, { recursive: true });

const client = createClient({ url: `file:${join(DATA_DIR, 'bots.db')}` });
await client.execute('PRAGMA foreign_keys = ON');
await client.execute('PRAGMA journal_mode = WAL');

export const db = drizzle(client, { schema });

await migrate(db, { migrationsFolder: join(process.cwd(), 'drizzle') });
