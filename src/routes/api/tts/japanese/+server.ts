import { error, json } from '@sveltejs/kit';
import { characterFor } from '#lib/server/roleplay.ts';
import { japaneseOf } from '#lib/server/tts.ts';
import type { RequestHandler } from './$types';

/** POST { conversationId, text }: { text } the message in Japanese (the page's EN/JP switch), matching what she says. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const character = typeof body?.conversationId === 'string' ? characterFor(body.conversationId) : undefined;
	if (!character?.voice) error(404, 'no voice for this conversation');
	const text = typeof body?.text === 'string' ? body.text.slice(0, 8000) : '';
	if (!text.trim()) error(400, 'nothing to translate');
	try {
		return json({ text: await japaneseOf(character, text) });
	} catch (e) {
		console.error('[Translate]', e);
		error(503, 'translation unavailable');
	}
};
