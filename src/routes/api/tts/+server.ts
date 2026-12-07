import { error } from '@sveltejs/kit';
import { characterFor } from '#lib/server/roleplay.ts';
import { lineAudio, partStarts } from '#lib/server/tts.ts';
import type { RequestHandler } from './$types';

/**
 * POST { conversationId, text, mood, lang, parts? }: one line (from /api/tts/plan) in the character's voice, as WAV.
 * With parts (the line's pieces, as said), the x-part-starts header says when each one starts (seconds, comma-separated).
 */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const character = typeof body?.conversationId === 'string' ? characterFor(body.conversationId) : undefined;
	const voice = character?.voice;
	if (!character || !voice) error(404, 'no voice for this conversation');
	const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 1000) : '';
	if (!text) error(400, 'nothing to say');
	const mood = typeof body?.mood === 'string' && body.mood in voice.moods ? body.mood : undefined;
	const lang = body?.lang === 'ja' || body?.lang === 'en' ? body.lang : voice.lang;
	const parts: string[] = Array.isArray(body?.parts)
		? body.parts.slice(0, 20).map((p: unknown) => (typeof p === 'object' && p && 'say' in p ? String(p.say) : String(p)))
		: [];
	try {
		const wav = await lineAudio(character, text, mood, lang);
		const headers: Record<string, string> = { 'content-type': 'audio/wav', 'cache-control': 'private, max-age=3600' };
		if (parts.length > 1) headers['x-part-starts'] = partStarts(wav, parts).join(',');
		return new Response(wav, { headers });
	} catch (e) {
		console.error('[TTS]', e);
		error(503, 'voice unavailable');
	}
};
