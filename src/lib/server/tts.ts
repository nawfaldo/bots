import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spokenLines } from '../text.ts';
import { deliveryMoods, translateReply } from './llm.ts';
import type { Character } from './roleplay.ts';

// Text to speech for roleplay characters: GPT-SoVITS v5 (the Windows package in ~/bot-voice), fine-tuned
// per character. Its api_v2.py server runs on 127.0.0.1:9880, started on the first request and stopped
// after IDLE_MS without one, so it gives its VRAM back to games like the LLM does (start_llm.bat).
// Requests are spoken one at a time.

const ROOT = join(homedir(), 'bot-voice');
const SOVITS = join(ROOT, 'GPT-SoVITS-v5-20261006');
const PORT = 9880;
const URL = `http://127.0.0.1:${PORT}`;
const IDLE_MS = 5 * 60_000;

/** A character's voice. Paths are relative to ~/bot-voice/voices/<character id>/. */
export type Voice = {
	/** GPT-SoVITS version of the SoVITS weights. */
	version: 'v5turbo' | 'v5dev' | 'v2ProPlus';
	/** Fine-tuned GPT (text to semantic) weights, .ckpt. */
	gpt: string;
	/** SoVITS weights, .pth (a v5 base model path relative to the GPT-SoVITS folder also works). */
	sovits: string;
	/**
	 * Reference clips by mood: GPT-SoVITS copies the tone of the clip it is given, so each mood gets a real line
	 * of the character said that way (file, and what is said in it). The first one is the default.
	 */
	moods: Record<string, { ref: string; text: string }>;
	refLang: 'ja' | 'en';
	/** Language the character speaks in. */
	lang: 'ja' | 'en';
	/** Sampling settings that scored best for this voice. */
	topK?: number;
	temperature?: number;
	speed?: number;
	sampleSteps?: number;
};

const voiceDir = (characterId: string) => join(ROOT, 'voices', characterId);

/** Logged to the console and to data/voice.log (the dev server's console isn't kept). */
const log = (...args: unknown[]) => {
	console.log('[TTS]', ...args);
	appendFile('data/voice.log', `${new Date().toISOString()} ${args.map(String).join(' ')}
`, 'utf8').catch(() => {});
};

// --- A disk cache of plans and made lines (in the system's temp folder: a cache, never personal data), so a
// reload of the page or of this code, or a replay, never plans or makes a line again. Oldest files go past 400.
const CACHE = join(tmpdir(), 'bots-voice-cache');
const CACHE_FILES = 400;
const cacheName = (key: string, ext: string) => join(CACHE, createHash('sha1').update(key).digest('hex') + ext);

async function cached<T>(key: string, ext: '.json' | '.wav', make: () => Promise<T>): Promise<T> {
	const file = cacheName(key, ext);
	try {
		const data = await readFile(file);
		return (ext === '.wav' ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : JSON.parse(data.toString('utf8'))) as T;
	} catch {
		// Not there yet: make it.
	}
	const value = await make();
	void (async () => {
		await mkdir(CACHE, { recursive: true });
		await writeFile(file, ext === '.wav' ? new Uint8Array(value as ArrayBuffer) : JSON.stringify(value));
		const names = await readdir(CACHE);
		if (names.length <= CACHE_FILES) return;
		const ages = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(CACHE, n))).mtimeMs })));
		ages.sort((a, b) => a.t - b.t);
		await Promise.all(ages.slice(0, names.length - CACHE_FILES).map((a) => unlink(join(CACHE, a.n))));
	})().catch(() => {});
	return value;
}

/** `p`, or an error after `ms`: no step of the voice may hold the queue forever. */
const within = <T>(p: Promise<T>, ms: number, what: string) =>
	Promise.race([p, new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`${what}: no answer in ${ms / 1000} s`)), ms))]);

type Server = { proc: ChildProcess; key: string; ready: Promise<void> };
const g = globalThis as {
	tts?: Server;
	ttsIdle?: ReturnType<typeof setTimeout>;
	/** Work for the server, one at a time: remakes first, then in the order asked. */
	ttsJobs?: { urgent: boolean; run: () => Promise<void> }[];
	/** Lines being made or a start under way: the idle stop waits for these. */
	ttsActive?: number;
	/** A stopped server still exiting: a new one waits for it, or the old one answers on the port and then dies. */
	ttsStopping?: Promise<void>;
	/** Replies being written (holdVoice): while any is, the server is off and its work waits. */
	ttsHolds?: number;
	ttsHeld?: Promise<void>;
	ttsLetGo?: () => void;
};
// A fresh queue whenever this file is (re)loaded: one stuck in an older version of it must not hold new lines.
g.ttsJobs = [];
let working = false;

/**
 * Keep the voice off the GPU while a reply is written: the roleplay model and the voice don't both fit in its 8 GB,
 * and with the voice loaded the model reads its prompt ~4x slower (99 vs 362 tokens/s on a 10k-token prompt), so
 * a reply sat for minutes before its first word. Stops the server (a line being made fails and is made again when
 * asked) and holds its work until every hold is let go (the returned function; at most 10 minutes).
 */
export function holdVoice(): () => void {
	g.ttsHolds = (g.ttsHolds ?? 0) + 1;
	g.ttsHeld ??= new Promise<void>((open) => (g.ttsLetGo = open));
	if (g.tts) stopServer();
	let done = false;
	const letGo = () => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		g.ttsHolds = Math.max(0, (g.ttsHolds ?? 1) - 1);
		if (g.ttsHolds) return;
		g.ttsLetGo?.();
		g.ttsHeld = g.ttsLetGo = undefined;
	};
	const timer = setTimeout(letGo, 10 * 60_000);
	return letGo;
}

/** Run work on the server when its turn comes; urgent (a remake of a line being waited for) goes first. */
function enqueue<T>(work: () => Promise<T>, urgent = false): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const jobs = g.ttsJobs!;
		const job = { urgent, run: () => work().then(resolve, reject) };
		if (urgent) jobs.splice(jobs.findLastIndex((j) => j.urgent) + 1, 0, job);
		else jobs.push(job);
		void pump();
	});
}

async function pump() {
	if (working) return;
	working = true;
	// This version's queue: after a reload, an older runner must not take jobs from the new one.
	const jobs = g.ttsJobs!;
	try {
		for (;;) {
			// While a reply is being written, the voice waits (holdVoice).
			while (g.ttsHeld) await g.ttsHeld;
			const job = jobs.shift();
			if (!job) break;
			await job.run();
		}
	} finally {
		working = false;
	}
}

/** (Re)arm the idle stop. Always replaces the last timer: a stray one would stop the server mid-reply. */
function scheduleIdle() {
	clearTimeout(g.ttsIdle);
	g.ttsIdle = setTimeout(() => ((g.ttsActive ?? 0) > 0 ? scheduleIdle() : stopServer()), IDLE_MS);
}

/** Count a piece of work on the server while `work` runs, then arm the idle stop. */
async function busy<T>(work: () => Promise<T>): Promise<T> {
	clearTimeout(g.ttsIdle);
	g.ttsActive = (g.ttsActive ?? 0) + 1;
	try {
		return await work();
	} finally {
		g.ttsActive = Math.max(0, (g.ttsActive ?? 1) - 1);
		scheduleIdle();
	}
}

async function startServer(characterId: string, v: Voice): Promise<Server> {
	await g.ttsStopping;
	const dir = voiceDir(characterId);
	const abs = (p: string) => (/^[A-Za-z]:|^GPT_SoVITS[\\/]/.test(p) ? p : join(dir, p));
	const config = join(tmpdir(), `bots-tts-${characterId}.yaml`);
	await writeFile(
		config,
		[
			'custom:',
			'  bert_base_path: GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large',
			'  cnhuhbert_base_path: GPT_SoVITS/pretrained_models/chinese-hubert-base',
			'  device: cuda',
			'  is_half: true',
			`  t2s_weights_path: ${JSON.stringify(abs(v.gpt))}`,
			`  version: ${v.version}`,
			`  vits_weights_path: ${JSON.stringify(abs(v.sovits))}`,
			''
		].join('\n'),
		'utf8'
	);
	log(`starting for ${characterId}`);
	const proc = spawn(join(SOVITS, 'runtime', 'python.exe'), ['-I', '-X', 'utf8', 'api_v2.py', '-a', '127.0.0.1', '-p', String(PORT), '-c', config], {
		cwd: SOVITS,
		windowsHide: true,
		stdio: 'ignore',
		env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
	});
	proc.on('exit', (code) => {
		log(`server exited (${code})`);
		if (g.tts?.proc === proc) g.tts = undefined;
	});
	const ready = (async () => {
		for (let i = 0; i < 240; i++) {
			if (proc.exitCode !== null) throw new Error('GPT-SoVITS server exited while starting');
			const ok = await fetch(`${URL}/docs`).then((r) => r.ok, () => false);
			if (ok) {
				// The first line after a start is slow (~60 s, the model warming up): spend that on a throwaway
				// word now, so a real line never waits for it.
				const t0 = Date.now();
				const mood = Object.values(v.moods)[0];
				await fetch(`${URL}/tts`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					signal: AbortSignal.timeout(180_000),
					body: JSON.stringify({
						text: 'はい。',
						text_lang: 'ja',
						ref_audio_path: join(voiceDir(characterId), mood.ref),
						prompt_text: mood.text,
						prompt_lang: v.refLang,
						sample_steps: v.sampleSteps,
						media_type: 'wav'
					})
				}).then((r) => r.arrayBuffer(), () => {});
				return log(`ready (warmed up in ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
			}
			await new Promise((r) => setTimeout(r, 500));
		}
		throw new Error('GPT-SoVITS server did not start in 2 minutes');
	})();
	return { proc, key: `${characterId}:${JSON.stringify(v)}`, ready };
}

function stopServer() {
	const s = g.tts;
	g.tts = undefined;
	if (!s?.proc.pid) return;
	clearTimeout(g.ttsIdle);
	log('stopping');
	// The server starts helper processes: end the whole tree.
	spawn('taskkill', ['/pid', String(s.proc.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
	// Done when it has exited and nothing answers on the port any more (at most ~20 s).
	g.ttsStopping = (async () => {
		if (s.proc.exitCode === null)
			await new Promise<void>((done) => {
				s.proc.once('exit', () => done());
				setTimeout(done, 10_000);
			});
		for (let i = 0; i < 20; i++) {
			const up = await fetch(`${URL}/docs`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
			if (!up) return;
			await new Promise((r) => setTimeout(r, 500));
		}
	})();
}

/**
 * Cut a 16-bit PCM WAV's silent start and end, keeping a margin (80 ms before, 250 ms after) so soft sounds at
 * the edges of words (a closing "s", a breath) are never cut. Silence is judged on 10 ms windows, relative to
 * the clip's loudest window (under -40 dB). The pauses between lines are added by the page. Anything other
 * than a 16-bit PCM WAV is returned as it is.
 */
/** A 16-bit PCM WAV's loudness in 10 ms windows, and where its samples are; undefined for any other file. */
function levels(wav: ArrayBuffer) {
	const v = new DataView(wav);
	if (wav.byteLength < 44 || v.getUint32(0, false) !== 0x52494646 || v.getUint16(34, true) !== 16) return;
	const channels = v.getUint16(22, true);
	const rate = v.getUint32(24, true);
	// Find the data chunk.
	let at = 12;
	while (at + 8 <= wav.byteLength && v.getUint32(at, false) !== 0x64617461) at += 8 + v.getUint32(at + 4, true);
	if (at + 8 > wav.byteLength) return;
	const start = at + 8;
	const frame = 2 * channels;
	const frames = Math.floor(Math.min(v.getUint32(at + 4, true), wav.byteLength - start) / frame);
	const win = Math.max(1, Math.round(rate * 0.01));
	const level: number[] = [];
	for (let w = 0; w * win < frames; w++) {
		let sum = 0;
		const end = Math.min(frames, (w + 1) * win);
		for (let f = w * win; f < end; f++) sum += v.getInt16(start + f * frame, true) ** 2;
		level.push(Math.sqrt(sum / (end - w * win)));
	}
	return { v, rate, start, frame, frames, win, level };
}

function trimSilence(wav: ArrayBuffer): ArrayBuffer {
	const l = levels(wav);
	if (!l) return wav;
	const { rate, start, frame, frames, win, level } = l;
	const floor = Math.max(...level) * 0.01; // -40 dB
	const first = level.findIndex((l) => l > floor);
	const last = level.findLastIndex((l) => l > floor);
	if (first < 0) return wav;
	const a = Math.max(0, first * win - Math.round(rate * 0.08));
	const b = Math.min(frames, (last + 1) * win + Math.round(rate * 0.25));
	const bytes = (b - a) * frame;
	const out = new Uint8Array(44 + bytes);
	out.set(new Uint8Array(wav, 0, 36));
	const o = new DataView(out.buffer);
	o.setUint32(16, 16, true); // fmt chunk size: the plain 16-byte one copied above
	o.setUint32(4, 36 + bytes, true);
	o.setUint32(36, 0x64617461, false);
	o.setUint32(40, bytes, true);
	out.set(new Uint8Array(wav, start + a * frame, bytes), 44);
	return out.buffer;
}

/**
 * Roughly how long a piece takes to say, in morae: kana 1, kanji ~2, an English syllable 1, and the pauses its
 * marks make (、 , 2; 。 ? ! 2; …… 3).
 */
function sayLength(text: string) {
	const kana = text.replace(/[ゃゅょぁぃぅぇぉャュョァィゥェォ…]/g, '').match(/[぀-ヿ]/g)?.length ?? 0;
	const kanji = text.match(/[一-鿿々]/g)?.length ?? 0;
	const syllables = (text.match(/[a-z]+/gi) ?? []).reduce((n, w) => n + Math.max(1, w.match(/[aeiouy]+/gi)?.length ?? 1), 0);
	const pauses = 2 * (text.match(/[、，,;:。！？!?.]/g)?.length ?? 0) + 3 * (text.match(/…+|\.{3,}/g)?.length ?? 0);
	return Math.max(1, kana + 2 * kanji + syllables + pauses);
}

/**
 * When each part of a spoken sentence starts in its audio (seconds), for the page's highlight: placed by how long
 * each part takes to say, then moved to the end of the pause nearest it (she pauses at 、 and commas), if one is
 * close. The first part starts at 0.
 */
export function partStarts(wav: ArrayBuffer, parts: string[]): number[] {
	const l = levels(wav);
	if (!l || parts.length < 2) return parts.map(() => 0);
	const { level, win, rate } = l;
	const sec = win / rate;
	const floor = Math.max(...level) * 0.01;
	const first = Math.max(0, level.findIndex((x) => x > floor));
	const last = level.findLastIndex((x) => x > floor);
	// Pauses: runs of 60 ms or more under -30 dB, by the window where speech comes back. A sound under 200 ms
	// between two of them (a breath) is part of the pause: speech comes back after it.
	const quiet = Math.max(...level) * 0.03;
	const pauses: number[] = [];
	for (let w = first, run = 0; w <= last; w++) {
		if (level[w] < quiet) run++;
		else if (run >= 6) {
			const back = pauses.at(-1);
			if (back !== undefined && w - run - back < 20) pauses[pauses.length - 1] = w;
			else pauses.push(w);
			run = 0;
		} else run = 0;
	}
	const weights = parts.map(sayLength);
	const total = weights.reduce((a, b) => a + b, 0);
	const starts = [0];
	let before = 0;
	for (let k = 1; k < parts.length; k++) {
		before += weights[k - 1];
		const guess = first + ((last - first) * before) / total;
		const reach = Math.max(60, (last - first) * 0.3);
		const prev = starts[k - 1] / sec;
		const near = pauses.filter((p) => p > prev && Math.abs(p - guess) <= reach).sort((a, b) => Math.abs(a - guess) - Math.abs(b - guess))[0];
		starts.push(Math.max(starts[k - 1], ((near ?? guess) - 3) * sec));
	}
	return starts.map((s) => Math.round(s * 100) / 100);
}

/**
 * Speak `text` in the character's voice, in one of its moods (default: the first). Returns a WAV file. `urgent`: a
 * remake, made before lines asked for later (or the line it is for would wait for the whole message).
 */
export function speak(characterId: string, v: Voice, text: string, mood?: string, lang = v.lang, urgent = false): Promise<ArrayBuffer> {
	const ref = v.moods[mood ?? ''] ?? Object.values(v.moods)[0];
	const run = () => busy(async () => {
		const key = `${characterId}:${JSON.stringify(v)}`;
		if (g.tts && g.tts.key !== key) stopServer();
		g.tts ??= await startServer(characterId, v);
		try {
			await g.tts.ready.catch((e) => {
				stopServer();
				throw e;
			});
			const t0 = Date.now();
			const res = await fetch(`${URL}/tts`, {
				signal: AbortSignal.timeout(120_000),
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					text,
					text_lang: lang,
					ref_audio_path: join(voiceDir(characterId), ref.ref),
					prompt_text: ref.text,
					prompt_lang: v.refLang,
					top_k: v.topK ?? 15,
					top_p: 1,
					temperature: v.temperature ?? 1,
					speed_factor: v.speed ?? 1,
					sample_steps: v.sampleSteps,
					text_split_method: 'cut5',
					batch_size: 1,
					parallel_infer: true,
					repetition_penalty: 1.35,
					media_type: 'wav',
					streaming_mode: false
				})
			});
			if (!res.ok) throw new Error(`GPT-SoVITS ${res.status}: ${await res.text()}`);
			const wav = trimSilence(await res.arrayBuffer());
			log(`made in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${text}`);
			return wav;
		} catch (e) {
			log(`failed: ${text}: ${e}`);
			throw e;
		}
	});
	return enqueue(run, urgent);
}


/** Start the character's voice server ahead of time (e.g. while the reply is being written), so speaking starts sooner. */
export function warmVoice(characterId: string, v: Voice) {
	const run = () => busy(async () => {
		const key = `${characterId}:${JSON.stringify(v)}`;
		if (g.tts && g.tts.key !== key) stopServer();
		g.tts ??= await startServer(characterId, v);
		await g.tts.ready.catch(() => stopServer());
	});
	void enqueue(run).catch(() => {});
}

// --- What a message's spoken lines sound like, and the message in Japanese. Both come from the roleplay model and
// are kept by message text (in memory), so a replay or another EN/JP switch doesn't ask again.

export type SpokenLine = { mood: string; text: string; lang: 'ja' | 'en' };
const plans = new Map<string, Promise<SpokenLine[]>>();
const translations = new Map<string, Promise<string>>();

function remember<T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>) {
	let p = cache.get(key);
	if (!p) {
		p = make();
		p.catch(() => cache.delete(key));
		cache.set(key, p);
		if (cache.size > 300) cache.delete(cache.keys().next().value!);
	}
	return p;
}

/**
 * How the character says each "quoted" line of a message: its mood (picked by the roleplay model from the scene)
 * and, for a Japanese voice, the line in the character's Japanese. Without the model: the default mood, English.
 */
export function planSpeech(
	c: Character,
	text: string,
	/** Each line as soon as the model has written it (only when the plan is made now, not from a cache). */
	onLine?: (q: number, line: SpokenLine) => void
): Promise<SpokenLine[]> {
	const v = c.voice!;
	const lines = spokenLines(text);
	const moods = Object.keys(v.moods);
	if (!lines.length) return Promise.resolve([]);
	// Each line goes to the model split into the parts the page highlights: sentences, long ones at their commas
	// ("Yes. / If it troubles you, / you can tell me."). Its Japanese comes back split the same way, so each
	// Japanese part belongs to one English one (speechLines).
	const split = lines.map((l) => sentences(l).flatMap(clauses).join(' / '));
	const spoken = (s: { mood: string; text: string }, i: number): SpokenLine =>
		v.lang === 'ja' && s.text !== split[i] ? { mood: s.mood, text: s.text, lang: 'ja' } : { mood: s.mood, text: lines[i], lang: 'en' };
	// On disk too (keyed by the plan's format, the moods and the text): a failed plan is not kept.
	const key = `plan 3\n${c.id}\n${v.lang}\n${Object.keys(v.moods)}\n${text}`;
	return remember(plans, `${c.id}\n${text}`, () =>
		cached(key, '.json', () =>
			deliveryMoods(c, text, split, moods, v.lang === 'ja', onLine && ((i, s) => onLine(i, spoken(s, i)))).then((said) =>
				said.map(spoken)
			)
		).catch((e) => {
			console.error('[TTS] mood pick failed:', e);
			return lines.map((l) => ({ mood: moods[0], text: l, lang: 'en' }) as SpokenLine);
		})
	);
}

/** The whole message in Japanese, its spoken lines exactly as the voice says them. */
export function japaneseOf(c: Character, text: string): Promise<string> {
	return remember(translations, `${c.id}\n${text}`, async () => {
		const spoken = (await planSpeech(c, text)).map((l) => (l.lang === 'ja' ? l.text.replace(/\s*\/\s*/g, '') : null));
		return translateReply(c, text, spoken);
	});
}

// --- Line check: the voice model sometimes skips words (about 1 line in 5-10). Each line is transcribed by a small
// Whisper model on the CPU (~1-2 s, no VRAM; ~/bot-voice/tools/check_server.py) and remade, up to twice, when
// words are missing; the best take is kept. ---
const CHECKER = join(ROOT, 'evalenv', 'Scripts', 'python.exe');
const WHISPER = join(ROOT, 'models', 'faster-whisper-small');
type Checker = {
	proc: ChildProcess;
	pending: ((r: { err: number; heard: string }) => void)[];
	ready: Promise<void>;
	/** Set once it ends (a killed process keeps exitCode null, so that can't tell). */
	gone: boolean;
	/** The code that made it: a checker from an older version of this file is replaced. */
	version: number;
};
const CHECKER_VERSION = 2;

/** End the line checker and the python it starts (the venv's python.exe runs the real one as a child). */
function stopChecker() {
	const c = cg.ttsChecker;
	cg.ttsChecker = undefined;
	if (c?.proc.pid && !c.gone) spawn('taskkill', ['/pid', String(c.proc.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
}
const cg = globalThis as { ttsChecker?: Checker; ttsCheckerIdle?: ReturnType<typeof setTimeout> };

function checker(): Checker {
	const old = cg.ttsChecker;
	if (old && !old.gone && old.version === CHECKER_VERSION) return old;
	if (old) stopChecker();
	const proc = spawn(CHECKER, ['-I', '-X', 'utf8', join(ROOT, 'tools', 'check_server.py')], {
		env: { ...process.env, WHISPER, THREADS: '8', PYTHONUTF8: '1' },
		windowsHide: true,
		stdio: ['pipe', 'pipe', 'pipe']
	});
	const c: Checker = { proc, pending: [], ready: Promise.resolve(), gone: false, version: CHECKER_VERSION };
	let buffer = '';
	c.ready = new Promise((ok, fail) => {
		proc.on('exit', (code) => {
			c.gone = true;
			if (cg.ttsChecker === c) cg.ttsChecker = undefined;
			log(`line checker exited (${code})`);
			fail(new Error('checker exited'));
			for (const p of c.pending.splice(0)) p({ err: 0, heard: '' });
		});
		proc.stdout!.on('data', (d: Buffer) => {
			buffer += d.toString('utf8');
			let nl;
			while ((nl = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				const r = JSON.parse(line);
				if (!r.ready) log(`checked (${r.err}): heard "${r.heard}"${r.error ? ' error ' + r.error : ''}`);
				if (r.ready) ok();
				else c.pending.shift()?.(r);
			}
		});
	});
	proc.stderr!.on('data', (d: Buffer) => {
		const text = d.toString('utf8').trim();
		if (text && !/warn/i.test(text)) log(`line checker: ${text.slice(0, 500)}`);
	});
	c.ready.catch(() => {});
	cg.ttsChecker = c;
	return c;
}

/** How many words (English) or kana-ish characters (Japanese) Whisper missed or got wrong, 0-1. */
async function check(wav: ArrayBuffer, text: string, lang: string): Promise<{ err: number; heard: string }> {
	clearTimeout(cg.ttsCheckerIdle);
	cg.ttsCheckerIdle = setTimeout(stopChecker, IDLE_MS);
	const c = checker();
	await within(c.ready, 60_000, 'line checker start');
	const answer = new Promise<{ err: number; heard: string }>((done) => {
		c.pending.push(done);
		c.proc.stdin!.write(JSON.stringify({ wav: Buffer.from(wav).toString('base64'), text, lang }) + '\n');
	});
	// A checker that stops answering is ended (its next start is fresh); the line then counts as fine.
	return within(answer, 30_000, 'line check').catch((e) => {
		log(String(e));
		if (cg.ttsChecker === c) stopChecker();
		return { err: 0, heard: '?' };
	});
}

/** speak(), checked: a take with missing words is remade once, ahead of other lines; returns the better one. */
export async function speakChecked(characterId: string, v: Voice, text: string, mood?: string, lang = v.lang) {
	// Too short to judge ("Or...", "はい……"): Whisper mishears single words as often as the voice drops them.
	const size = lang === 'ja' ? text.replace(/[^぀-ヿ一-鿿]/g, '').length : text.split(/\s+/).filter(Boolean).length;
	if (size < (lang === 'ja' ? 5 : 3)) return speak(characterId, v, text, mood, lang);
	let best: { wav: ArrayBuffer; err: number } | undefined;
	// Two takes at most: a third rarely fixes what the second didn't, and it holds up every line after it.
	for (let take = 1; take <= 2; take++) {
		const wav = await speak(characterId, v, text, mood, lang, take > 1);
		const { err, heard } = await check(wav, text, lang).catch(() => ({ err: 0, heard: '?' }));
		if (!best || err < best.err) best = { wav, err };
		// One misheard word in her accent ("verse" as "of us") is fine; a skipped phrase is not.
		if (err < (lang === 'ja' ? 0.2 : 0.3)) break;
		log(`take ${take} off (${err}): "${text}" heard as "${heard}"`);
	}
	return best!.wav;
}

// --- Sentences to play, and getting them ready before ▶ is pressed. ---

/**
 * A line split into sentences (after 。！？…, or . ! ? … and a space): each is spoken on its own, so the first
 * sound comes sooner. A short piece ("Yes...", "Ah!") goes with the sentence after it, never at the end of the one
 * before: GPT-SoVITS tends to stop before a short last word ("…a verse? Or..." loses "Or"). A short piece at the
 * very end is spoken on its own, which it does say.
 * Goetia sometimes writes ASCII ? or ! in Japanese with no space after: those end a sentence too.
 */
function sentences(line: string) {
	const pieces = (line.match(/.+?(?:[。！？…]+[」』）)]*|[.!?…]+["')]*(?=\s|[぀-ヿ一-鿿])|$)/gs) ?? [line]).map((p) => p.trim()).filter(Boolean);
	const out: string[] = [];
	let carry = '';
	for (const [k, p] of pieces.entries()) {
		const last = k === pieces.length - 1;
		// A short last piece is said alone, so it never ends a merged sentence.
		if (last && p.length < 12 && carry) (out.push(carry), (carry = ''));
		const t = carry ? carry + (/^[぀-ヿ一-鿿]/.test(p) ? '' : ' ') + p : p;
		if (t.length < 12 && !last) carry = t;
		else (out.push(t), (carry = ''));
	}
	return out;
}

/**
 * An English sentence split where it pauses (after , ; : or a dash), for the highlight to follow her through a long
 * sentence: each piece is a slice of the sentence as written. Pieces under 18 characters go with the next one, or a
 * short last one ("…for coming, Sensei.") with the one before.
 */
function clauses(sentence: string) {
	const cuts = [...sentence.matchAll(/[,;:]["'’”)]*(?=\s)|\s[—–-]{1,2}(?=\s)|—(?=\S)/g)].map((m) => m.index + m[0].length);
	const bounds = [0, ...cuts, sentence.length];
	const out: [number, number][] = [];
	let from: number | undefined;
	for (let k = 0; k + 1 < bounds.length; k++) {
		const last = k + 2 === bounds.length;
		from ??= bounds[k];
		const end = bounds[k + 1];
		const short = sentence.slice(from, end).trim().length < 18;
		if (short && !last) continue;
		if (short && out.length) out[out.length - 1][1] = end;
		else out.push([from, end]);
		from = undefined;
	}
	return out.map(([a, b]) => sentence.slice(a, b).trim()).filter(Boolean);
}

/**
 * A message's spoken lines as the page plays them, sentence by sentence: [{ mood, text, lang, q, show, parts? }].
 * lang 'en' says the English lines as shown, 'ja' her Japanese ones. q: which quote a sentence belongs to; show:
 * the English sentence to highlight while it plays (for Japanese, the one at the same place in the quote).
 * parts, for a sentence said in pieces: each piece as said, and the English one to highlight while it is said
 * (the sentence is still made as one clip; /api/tts says when each piece starts).
 */
export async function speechLines(c: Character, text: string, lang: 'en' | 'ja') {
	const plan = await planSpeech(c, text);
	const english = spokenLines(text);
	return plan.flatMap((l, q) => quoteLines(l, q, english, lang));
}

/** One quote's sentences as the page plays them (speechLines). */
function quoteLines(l: SpokenLine, q: number, english: string[], lang: 'en' | 'ja') {
	const shownLines = sentences(english[q] ?? '');
	const shownParts = shownLines.map(clauses);
	type Part = { say: string; show: string };
	const line = (text: string, show: string, parts?: Part[]) => ({
		mood: l.mood,
		text,
		lang: lang === 'en' ? ('en' as const) : l.lang,
		q,
		show,
		...(parts && parts.length > 1 ? { parts } : {})
	});
	if (lang === 'en' || l.lang === 'en') return shownLines.map((s, k) => line(s, s, shownParts[k].map((c) => ({ say: c, show: c }))));
	// The Japanese came back one part per English part: each sentence is said whole, its parts highlighted in turn.
	// (A part can come with a stray bracket from the quote around it, 「 or 」: not said, so dropped.)
	const parts = l.text
		.split(/\s*\/\s*/)
		.map((p) => p.trim().replace(/^[「『]+|[」』]+$/g, ''))
		.filter(Boolean);
	const count = shownParts.reduce((n, p) => n + p.length, 0);
	if (parts.length === count) {
		let at = 0;
		return shownLines.map((s, k) => {
			const mine = parts.slice(at, (at += shownParts[k].length));
			// Joined as one sentence, with a 、 where a part has no pause mark of its own (the voice pauses there).
			const said = mine.map((p, i) => (i < mine.length - 1 && !/[、。，,！？!?…」』]$/.test(p) ? p + '、' : p)).join('');
			return line(said, s, mine.map((say, i) => ({ say, show: shownParts[k][i] })));
		});
	}
	// A plan split by sentence only.
	if (parts.length === shownLines.length) return parts.map((p, k) => line(p, shownLines[k]));
	// Otherwise (an older plan, or the model split it differently) match by position along the line: the English
	// sentence at the same share of the text as the middle of the Japanese one.
	const said = sentences(parts.join(''));
	const total = said.reduce((n, s) => n + s.length, 0);
	const shownTotal = shownLines.reduce((n, s) => n + s.length, 0);
	let before = 0;
	return said.map((s) => {
		const middle = (before + s.length / 2) / total;
		before += s.length;
		let reach = 0;
		const show = shownLines.find((e) => (reach += e.length) / shownTotal >= middle) ?? shownLines.at(-1) ?? '';
		return line(s, show);
	});
}
/** Made lines (WAV), by character, mood, language and text: a replay, or a line made ahead, is sent at once. */
const made = new Map<string, Promise<ArrayBuffer>>();

/** speakChecked, kept: the same line is made once. */
export function lineAudio(c: Character, text: string, mood: string | undefined, lang: 'ja' | 'en') {
	const key = `${c.id}
${mood}
${lang}
${text}`;
	// On disk too, keyed by everything that shapes the sound (the voice's settings included).
	const p = remember(made, key, () =>
		cached(`line 1\n${JSON.stringify(c.voice)}\n${key}`, '.wav', () => speakChecked(c.id, c.voice!, text, mood, lang))
	);
	if (made.size > 80) made.delete(made.keys().next().value!);
	return p;
}

/**
 * Get a message ready to be heard (when her chat opens, or her reply is done): start the voice server and the
 * line checker, plan the lines (the roleplay model), and make all of them in `lang`, so ▶ plays straight through.
 * Resolves when they are made (or failed: pressing ▶ does it all again anyway); the reply's own model calls wait
 * for it, so the voice gets the model and the GPU first.
 */
export function prepareSpeech(c: Character, text: string, lang: 'en' | 'ja' = 'en'): Promise<void> {
	if (!c.voice || !spokenLines(text).length) return Promise.resolve();
	warmVoice(c.id, c.voice);
	checker();
	// Each quote's sentences start being made as soon as the plan has that quote (the plan streams in), not after
	// the whole plan: the first sound comes seconds sooner. Then every line, so ▶ plays straight through.
	const english = spokenLines(text);
	const early = (q: number, l: SpokenLine) => {
		for (const s of quoteLines(l, q, english, lang)) lineAudio(c, s.text, s.mood, s.lang).catch(() => {});
	};
	return planSpeech(c, text, early)
		.then(() => speechLines(c, text, lang))
		.then((lines) => Promise.all(lines.map((l) => lineAudio(c, l.text, l.mood, l.lang))))
		.then(() => {}, () => {});
}
