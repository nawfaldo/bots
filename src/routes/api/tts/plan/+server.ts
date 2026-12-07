import { error, json } from '@sveltejs/kit';
import { characterFor } from '#lib/server/roleplay.ts';
import { speechLines } from '#lib/server/tts.ts';
import type { RequestHandler } from './$types';

/**
 * POST { conversationId, text, lang }: what to say for a message's spoken lines ("quotes"), sentence by sentence:
 * [{ mood, text, lang, q, show }] (see speechLines in tts.ts). lang 'en' says the English lines (as the page shows them), 'ja'
 * her Japanese ones (the EN/JP switch). The page then gets each one from /api/tts and plays them in order. The
 * page always shows English: q is which quote a sentence belongs to, show the English sentence to highlight
 * while it plays (for Japanese, the one at the same place in the quote).
 */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const character = typeof body?.conversationId === 'string' ? characterFor(body.conversationId) : undefined;
	if (!character?.voice) error(404, 'no voice for this conversation');
	const text = typeof body?.text === 'string' ? body.text.slice(0, 8000) : '';
	return json(await speechLines(character, text, body?.lang === 'en' ? 'en' : 'ja'));
};
