// Speak a roleplay character's first message in its voice, as the page does (mood/translation plan, then line
// by line), and time it: bun scripts/tts-test.ts [out-prefix]
import { writeFile } from 'node:fs/promises';
import { deliveryMoods } from '#lib/server/llm.ts';
import { CHARACTERS, fillCard } from '#lib/server/roleplay.ts';
import { speak } from '#lib/server/tts.ts';
import { spokenLines } from '#lib/text.ts';

const c = CHARACTERS.find((x) => x.voice)!;
const v = c.voice!;
const text = fillCard(c, c.firstMessage);
const lines = spokenLines(text);
const secs = (t: number) => `${((Date.now() - t) / 1000).toFixed(1)}s`;
let t = Date.now();
const said = await deliveryMoods(c, text, lines, Object.keys(v.moods), v.lang === 'ja');
console.log(`plan (moods + translation): ${secs(t)}`);
for (const [k, s] of said.entries()) {
	t = Date.now();
	const wav = await speak(c.id, v, s.text, s.mood, s.text === lines[k] ? 'en' : 'ja');
	console.log(`line ${k + 1} [${s.mood}] ${secs(t)}: ${s.text}`);
	await writeFile(`${process.argv[2] ?? 'tts-test'}-${k + 1}.wav`, new Uint8Array(wav));
}
process.exit(0);
