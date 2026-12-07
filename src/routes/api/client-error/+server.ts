import { appendFile } from 'node:fs/promises';
import type { RequestHandler } from './$types';

/** POST { path, stack }: a browser-side error (hooks.client.ts), appended to data/server-errors.log. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const stack = String(body?.stack ?? '').slice(0, 4000);
	await appendFile('data/server-errors.log', `${new Date().toISOString()} BROWSER ${String(body?.path ?? '')}\n${stack}\n\n`, 'utf8');
	return new Response(null, { status: 204 });
};
