import { spawn } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Headless Chrome driven over the DevTools Protocol, shared by the bots. Each bot uses a Chrome profile
// of its own (signed in once through a visible window), never your everyday profile. Headless: no
// window, never takes focus, and Chrome is closed again when done.

export const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

export type Send = (method: string, params?: object, sessionId?: string) => Promise<any>;
export type Page = { evaluate: (expression: string) => Promise<any>; navigate: (url: string) => Promise<void> };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Chrome writes its debugging port to this file once it is listening. */
async function debuggingPort(profileDir: string): Promise<number> {
	for (let i = 0; i < 100; i++) {
		try {
			const port = Number((await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
			if (port) return port;
		} catch {}
		await sleep(150);
	}
	throw new Error('Chrome did not start');
}

/** Minimal Chrome DevTools Protocol client over the browser's WebSocket. */
async function connect(port: number): Promise<{ send: Send; close: () => void }> {
	const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
	const ws = new WebSocket(webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = reject;
	});
	let id = 0;
	const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
	ws.onmessage = (e) => {
		const msg = JSON.parse(String(e.data));
		const p = pending.get(msg.id);
		if (!p) return;
		pending.delete(msg.id);
		if (msg.error) p.reject(new Error(msg.error.message));
		else p.resolve(msg.result);
	};
	const send: Send = (method, params = {}, sessionId) =>
		new Promise((resolve, reject) => {
			pending.set(++id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	return { send, close: () => ws.close() };
}

/** Open a tab, run `fn` with it, then close the tab. */
export async function withPage<T>(send: Send, fn: (page: Page) => Promise<T>): Promise<T> {
	const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
	const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
	const call: Send = (method, params) => send(method, params, sessionId);
	try {
		// Sites like Gmail turn away "HeadlessChrome", so present as regular Chrome.
		const { userAgent } = await send('Browser.getVersion');
		await call('Network.setUserAgentOverride', { userAgent: userAgent.replace('HeadlessChrome', 'Chrome') });
		return await fn({
			evaluate: async (expression) => {
				const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
				if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'script failed');
				return r.result.value;
			},
			navigate: async (url) => {
				await call('Page.navigate', { url });
			}
		});
	} finally {
		await send('Target.closeTarget', { targetId }).catch(() => {});
	}
}

/** Start a headless Chrome with the given profile, run `fn`, then close Chrome. */
export async function withHeadlessChrome<T>(profileDir: string, fn: (send: Send) => Promise<T>): Promise<T> {
	await mkdir(profileDir, { recursive: true });
	await rm(join(profileDir, 'DevToolsActivePort'), { force: true });
	const chrome = spawn(
		CHROME,
		[
			'--headless=new',
			'--remote-debugging-port=0',
			`--user-data-dir=${profileDir}`,
			'--no-first-run',
			'--no-default-browser-check',
			'about:blank'
		],
		{ stdio: 'ignore', windowsHide: true }
	);
	try {
		const cdp = await connect(await debuggingPort(profileDir));
		try {
			return await fn(cdp.send);
		} finally {
			await cdp.send('Browser.close').catch(() => {});
			cdp.close();
		}
	} finally {
		chrome.kill();
	}
}

/** One-time sign-in: open a normal Chrome window with the profile and wait until it is closed. */
export async function openLoginWindow(profileDir: string, url: string) {
	await mkdir(profileDir, { recursive: true });
	const chrome = spawn(CHROME, [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', url], {
		stdio: 'ignore'
	});
	await new Promise((resolve) => chrome.on('exit', resolve));
}
