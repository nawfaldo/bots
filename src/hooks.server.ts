import { appendFile } from 'node:fs/promises';
import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { SESSION_COOKIE, sessionUser } from '#lib/server/auth.ts';
import { startMemoryCleanup } from '#lib/server/memoryCleanup.ts';
import { startMiracleAndSleeper } from '#lib/server/miracleAndSleeper.ts';
import { startNovemberRain } from '#lib/server/novemberRain.ts';
import { startRoleplay } from '#lib/server/roleplay.ts';

export const init: ServerInit = async () => {
	await startNovemberRain();
	await startMiracleAndSleeper();
	await startRoleplay();
	startMemoryCleanup();
};

// Logged out: every page shows the fake Cloudflare 522 page (the layout swaps it in, and the page
// load returns no data); APIs answer a blank 401. The login is typed blind on that page.
const BLANK = '<!doctype html><html><head><meta charset="utf-8"><title>bots</title></head><body></body></html>';

export const handle: Handle = async ({ event, resolve }) => {
	const p = event.url.pathname;
	const method = event.request.method;
	if (p === '/api/login' && method === 'POST') return resolve(event);
	const user = await sessionUser(event.cookies.get(SESSION_COOKIE));
	if (user) {
		event.locals.user = user;
		return resolve(event);
	}
	if (method === 'GET' && !p.startsWith('/api/')) return resolve(event);
	return new Response(BLANK, {
		status: 401,
		headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
	});
};

/** Unexpected server errors (the "500 Internal Error" page) also go to data/server-errors.log, with the request. */
export const handleError: HandleServerError = async ({ error, event }) => {
	const stack = error instanceof Error ? (error.stack ?? error.message) : String(error);
	console.error(error);
	await appendFile(
		'data/server-errors.log',
		`${new Date().toISOString()} ${event.request.method} ${event.url.pathname}\n${stack}\n\n`,
		'utf8'
	).catch(() => {});
};
