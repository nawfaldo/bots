import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fillCard, type Character } from './roleplay.ts';

// The story calendar of a roleplay character (data/roleplay-<id>-calendar.json): the in-story date and time, a diary
// of each story day, milestones, the promises and plans ahead, yearly dates learned in the story, and the story
// time of every exchange. After each reply a quick call (roleplayClock in llm.ts) says how much story time the
// exchange took and what happened, was promised, kept or moved; applyClock writes it down.
// The world around the story is worked out, not stored: daylight, the weather (always the same for a given date),
// the school year (weekends, breaks) and special days. The roleplay prompt's "Time" section (calendarPrompt), the
// story times in the chat history it reads (withStoryTime) and the page (calendarView, storyMarks) show it all.
// Story times are wall-clock times, "YYYY-MM-DDTHH:MM", with no time zone: they are handled as UTC so no DST or
// zone shifts creep in.

export type Plan = { due: string; what: string };
export type Moment = { date: string; what: string };
export type Yearly = { date: string; what: string };
/** One exchange (the owner's message and the reply); `at` is the owner's message's createdAt (ms). */
export type Exchange = { at: number; start: string; end: string; contact?: Contact };
/** How the owner and the character are talking: together, on a phone call, or by text on MomoTalk. */
export type Contact = 'in person' | 'phone call' | 'MomoTalk';
/**
 * How the character feels about the owner. Closeness (0-100) is earned slowly and lost fast and sets the stage of
 * their relationship (STAGES); trust (0-100) follows kept and broken promises and honesty. `gained` caps how much
 * closeness one story day can add.
 */
export type Heart = {
	mood: string;
	closeness: number;
	trust: number;
	status: 'not dating' | 'dating';
	gained: { date: string; closeness: number };
};
/**
 * When the character last ate, bathed and woke up, how long they slept, whether sweat or rain calls for a bath
 * sooner, and whether they are asleep now: hunger, energy and freshness follow from these.
 */
export type Body = { ateAt: string; bathedAt: string; wokeAt: string; slept: number; sweaty: boolean; asleep: boolean };
export type Calendar = {
	/** Meals and sleep. */
	body: Body;
	/** The character's mood and their relationship with the owner. */
	heart: Heart;
	/** How they are talking right now, and where the character is. */
	scene: { contact: Contact; place: string };
	/** Story time now. */
	now: string;
	/** What happened, per story day (YYYY-MM-DD), oldest first; each event "HH:MM what" (or just "what"). */
	days: { date: string; events: string[] }[];
	/** Promises and plans still ahead (or just missed), soonest first. `due` is a date or a date and time. */
	plans: Plan[];
	/** Milestones of the relationship, kept for good and remembered on their anniversaries; oldest first. */
	moments: Moment[];
	/** Dates learned in the story that come back every year ("MM-DD"), like the owner's birthday. */
	yearly: Yearly[];
	/** The story time of each exchange, oldest first. */
	log: Exchange[];
};

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
/** Diary days kept in the file; older days live on in the story-so-far summary. */
const KEEP_DAYS = 60;
/** A plan this many days past due leaves the plans and goes in the diary as missed (until then it shows as missed). */
const MISSED_DAYS = 3;
/** Exchanges kept in the log (the chat shows story times for these). */
const KEEP_LOG = 3000;

const file = (c: Character) => join(process.cwd(), 'data', `roleplay-${c.id}-calendar.json`);

/** Parse a story time or date ("2026-04-14T15:30", "2026-04-14 9:30", "2026-04-14") to ms, or NaN. */
export const parseTime = (s: string) => {
	const m = s.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}):(\d{2}))?$/);
	return m ? Date.parse(`${m[1]}T${(m[2] ?? '0').padStart(2, '0')}:${m[3] ?? '00'}:00Z`) : NaN;
};
const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const dateOf = (ms: number) => stamp(ms).slice(0, 10);
const monthDay = (ms: number) => stamp(ms).slice(5, 10);
const clock = (ms: number) => stamp(ms).slice(11, 16);
const hasTime = (due: string) => /\d:\d\d$/.test(due);
const startOfDay = (ms: number) => parseTime(dateOf(ms));
const minutesOfDay = (ms: number) => Math.floor((ms - startOfDay(ms)) / MINUTE);
const hm = (minutes: number) => {
	const m = Math.round(minutes);
	return `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const FILLER = new Set(['a', 'an', 'the', 'and', 'or', 'to', 'at', 'on', 'in', 'of', 'for', 'with', 'will', 'be', 'is', 'by', 'their', 'them']);
const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).filter((w) => !FILLER.has(w)));
/** Two descriptions of the same thing: most of their words shared (Jaccard 0.6 and up, filler words aside). */
function alike(a: string, b: string) {
	const x = words(a);
	const y = words(b);
	let shared = 0;
	for (const w of x) if (y.has(w)) shared++;
	return shared > 0 && shared / (x.size + y.size - shared) >= 0.6;
}

export async function readCalendar(c: Character): Promise<Calendar | null> {
	if (!c.storyStart) return null;
	const fresh: Calendar = {
		now: c.storyStart,
		body: startBody(c),
		heart: {
			mood: c.heart?.mood ?? 'calm',
			closeness: c.heart?.closeness ?? 20,
			trust: c.heart?.trust ?? 50,
			status: 'not dating',
			gained: { date: '', closeness: 0 }
		},
		scene: { contact: 'in person', place: c.startPlace ?? '' },
		days: [],
		plans: [],
		moments: [],
		yearly: [],
		log: []
	};
	let text: string;
	try {
		text = await readFile(file(c), 'utf8');
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fresh;
		throw e;
	}
	// A file that doesn't parse is an error, never a fresh start: the next save would overwrite the story.
	const saved: Partial<Calendar> = JSON.parse(text);
	// Files from before meals and sleep were tracked: the usual rhythm, as of the story's time now.
	return { ...fresh, ...saved, body: { ...startBody(c, saved.now), ...saved.body } };
}

async function saveCalendar(c: Character, cal: Calendar) {
	const path = file(c);
	await mkdir(dirname(path), { recursive: true });
	// Write, then swap in: a crash mid-write never leaves half a file.
	await writeFile(path + '.tmp', JSON.stringify(cal, null, '\t') + '\n', 'utf8');
	await rename(path + '.tmp', path);
}

// --- Dates ---

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "Tuesday, April 14" */
const longDate = (ms: number) => {
	const d = new Date(ms);
	return `${WEEKDAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
};
/** "Tue, Apr 14" */
const shortDate = (ms: number) => {
	const d = new Date(ms);
	return `${WEEKDAYS[d.getUTCDay()].slice(0, 3)}, ${MONTHS[d.getUTCMonth()].slice(0, 3)} ${d.getUTCDate()}`;
};
/** "05-05" → "May 5" */
const shortMonthDay = (md: string) => `${MONTHS[Number(md.slice(0, 2)) - 1].slice(0, 3)} ${Number(md.slice(3))}`;

function partOfDay(ms: number) {
	const h = new Date(ms).getUTCHours();
	if (h < 5) return 'late night';
	if (h < 8) return 'early morning';
	if (h < 12) return 'morning';
	if (h < 14) return 'midday';
	if (h < 17) return 'afternoon';
	if (h < 19) return 'evening';
	if (h < 23) return 'night';
	return 'late night';
}

/** Whole calendar days from `from` to `to`: 0 the same day, 1 the next day, -1 the day before. */
const daysBetween = (from: number, to: number) => Math.round((startOfDay(to) - startOfDay(from)) / DAY);
const relativeDay = (n: number) =>
	n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n > 0 ? `in ${n} days` : `${-n} days ago`;
const dayLabel = (n: number, ms: number) => (n === 0 ? 'Today' : n === 1 ? 'Yesterday' : shortDate(ms));
const storyDay = (c: Character, now: number) => daysBetween(parseTime(c.storyStart!), now) + 1;

/** "40 min", "2 h 30 min", "1 day 3 h" */
export function duration(minutes: number) {
	const m = Math.max(0, Math.round(minutes));
	if (m < 60) return `${m} min`;
	if (m < 1440) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
	const h = Math.floor((m % 1440) / 60);
	return `${plural(Math.floor(m / 1440), 'day')}${h ? ` ${h} h` : ''}`;
}

/** How far a plan's time is from now: "now", "today, in 2 h", "tomorrow", "in 3 days", "2 days ago". */
function relative(now: number, due: number, timed: boolean) {
	const n = daysBetween(now, due);
	if (!timed || n !== 0) return relativeDay(n);
	const minutes = Math.round((due - now) / MINUTE);
	if (Math.abs(minutes) <= 15) return 'now';
	return minutes > 0 ? `today, in ${duration(minutes)}` : `today, ${duration(-minutes)} ago`;
}

/** How long ago a moment was; on a whole week (up to 4), month or year it is an anniversary. */
function since(from: number, now: number) {
	const n = daysBetween(from, now);
	if (n <= 0) return { text: 'today', anniversary: false };
	if (n === 1) return { text: 'yesterday', anniversary: false };
	const a = new Date(from);
	const b = new Date(now);
	const months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
	if (a.getUTCDate() === b.getUTCDate() && months > 0)
		return { text: `${months % 12 ? plural(months, 'month') : plural(months / 12, 'year')} ago today`, anniversary: true };
	if (n % 7 === 0 && n <= 28) return { text: `${plural(n / 7, 'week')} ago today`, anniversary: true };
	return { text: `${n} days ago`, anniversary: false };
}

// --- The world: daylight, weather, the school year, special days ---

/** Sunrise and sunset in minutes after midnight, as in Tokyo (Kivotos is a Japanese-style city), by season. */
function sun(ms: number) {
	const yearStart = Date.UTC(new Date(ms).getUTCFullYear(), 0, 1);
	const k = Math.cos((2 * Math.PI * ((startOfDay(ms) - yearStart) / DAY + 1 - 172)) / 365.25);
	return { rise: 336 - 71 * k, set: 1065 + 75 * k };
}

function light(ms: number): 'dark' | 'dawn' | 'daylight' | 'dusk' {
	const t = minutesOfDay(ms);
	const { rise, set } = sun(ms);
	if (t < rise - 30 || t > set + 40) return 'dark';
	if (t < rise + 30) return 'dawn';
	if (t < set - 30) return 'daylight';
	return 'dusk';
}
const LIGHT = { dark: 'dark outside', dawn: 'dawn', daylight: 'daylight', dusk: 'dusk' };

const CONTACT_NOW: Record<Contact, string> = {
	'in person': 'together, in person',
	'phone call': 'apart, talking on a phone call',
	MomoTalk: 'apart, texting on MomoTalk'
};
const CONTACT_ICON: Record<Contact, string> = { 'in person': '', 'phone call': '📞', MomoTalk: '💬' };

// --- The body: meals, sleep and baths ---
//
// The card's `rhythm` gives the usual times. When story time skips past one (90 minutes or more without a scene),
// the character did it off-screen: ate at mealtimes, bathed at bath time, slept the night (from bedtime, or from
// when the skip began if later: a late night is a short one). On screen the clock call says ATE, BATHED, SLEPT and
// SWEATY. A meal, bath or bedtime spent in a scene with the owner is missed, and that shows later.

const HOUR = 60 * MINUTE;
const atMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const rhythm = (c: Character) => ({ wake: '07:00', sleep: '23:00', meals: ['07:30', '12:30', '19:00'], bath: '21:00', ...c.rhythm });

/** Story times of a daily "HH:MM" in (from, to]. */
function timesWithin(hhmm: string, from: number, to: number) {
	const out: number[] = [];
	for (let d = startOfDay(from); d <= to; d += DAY) {
		const t = d + atMinutes(hhmm) * MINUTE;
		if (t > from && t <= to) out.push(t);
	}
	return out;
}

/** The latest time of a daily "HH:MM" at or before `t`. */
const lastAt = (hhmm: string, t: number) => {
	const today = startOfDay(t) + atMinutes(hhmm) * MINUTE;
	return today <= t ? today : today - DAY;
};

/** Whether story time `t` is between bedtime and wake time. */
function inNight(c: Character, t: number) {
	const r = rhythm(c);
	const m = minutesOfDay(t);
	const bed = atMinutes(r.sleep);
	const wake = atMinutes(r.wake);
	return bed > wake ? m >= bed || m < wake : m >= bed && m < wake;
}

/** The nights between two story times, as [fell asleep, woke up]: bedtime (or `from`) to wake time (or `to`). */
function nightsWithin(c: Character, from: number, to: number) {
	const r = rhythm(c);
	const bedLate = atMinutes(r.sleep) < atMinutes(r.wake); // bedtime after midnight
	const out: [number, number][] = [];
	for (let d = startOfDay(from) - DAY; d <= to; d += DAY) {
		const bed = d + (atMinutes(r.sleep) + (bedLate ? 1440 : 0)) * MINUTE;
		const wake = d + DAY + atMinutes(r.wake) * MINUTE;
		const start = Math.max(bed, from);
		const end = Math.min(wake, to);
		// Three hours or more of the night inside: that night was slept.
		if (end - start >= 3 * HOUR) out.push([start, end]);
	}
	return out;
}

const hours = (ms: number) => Math.round((ms / HOUR) * 10) / 10;

/** The body at story time `at` (the story's start) on a usual day: last meal, last bath, a full night behind. */
function startBody(c: Character, at = c.storyStart!): Body {
	const r = rhythm(c);
	const t = parseTime(at);
	const night = nightsWithin(c, t - DAY, t).at(-1) ?? [t - 16 * HOUR, t - 8 * HOUR];
	const asleep = inNight(c, t);
	return {
		ateAt: stamp(Math.max(...r.meals.map((m) => lastAt(m, t)))),
		bathedAt: stamp(lastAt(r.bath, t)),
		wokeAt: stamp(asleep ? night[0] : night[1]),
		slept: hours(night[1] - night[0]),
		sweaty: false,
		asleep
	};
}

/** The body after an exchange from story time `before` to `after`. */
function moveBody(c: Character, body: Body, say: (key: string) => string[], before: number, after: number): Body {
	const r = rhythm(c);
	const next = { ...body };
	const yes = (key: string) => /^y/i.test(say(key)[0] ?? '');
	const offScreen = after - before >= 90 * MINUTE;
	if (offScreen) {
		const meal = Math.max(...r.meals.flatMap((m) => timesWithin(m, before, after)));
		if (meal > 0) next.ateAt = stamp(meal);
		const bath = timesWithin(r.bath, before, after).at(-1);
		if (bath) {
			next.bathedAt = stamp(bath);
			next.sweaty = false;
		}
		// Asleep already at the last exchange: the night began at bedtime, not then. A night still going on at
		// `after` is not over yet: it counts when they wake.
		const from = body.asleep ? Math.min(before, lastAt(r.sleep, before)) : before;
		const night = nightsWithin(c, from, after)
			.filter(([, end]) => !(end === after && inNight(c, after)))
			.at(-1);
		if (night) {
			next.wokeAt = stamp(night[1]);
			next.slept = hours(night[1] - night[0]);
		}
	}
	if (yes('ATE')) next.ateAt = stamp(after);
	if (yes('BATHED')) {
		next.bathedAt = stamp(after);
		next.sweaty = false;
	}
	if (yes('SWEATY')) next.sweaty = true;
	const slept = Number(say('SLEPT')[0]?.match(/\d+(?:\.\d+)?/)?.[0]);
	// A nap (under 3 hours) tops up the night; a real sleep replaces it.
	if (slept > 0 && slept < 3) next.slept = Math.min(9, Math.round((body.slept + slept) * 10) / 10);
	else if (slept >= 3) {
		next.slept = Math.min(14, slept);
		next.wokeAt = stamp(after);
	}
	// Asleep: in the night with 45 quiet minutes or more since bedtime (or since the last exchange, if later).
	// The next message finds them asleep; their reply wakes them (the next exchange starts from it).
	const bed = lastAt(r.sleep, after);
	next.asleep = !slept && inNight(c, after) && after - Math.max(before, bed) >= 45 * MINUTE;
	return next;
}

/** The story's hour against the character's day (scripture.ts picks prayers by it): minutes after midnight. */
export function storyHour(c: Character, cal: Calendar) {
	const now = parseTime(cal.now);
	const r = rhythm(c);
	return {
		minutes: minutesOfDay(now),
		/** 0 is Sunday. */
		weekday: new Date(now).getUTCDay(),
		dusk: light(now) === 'dusk',
		wake: atMinutes(r.wake),
		sleep: atMinutes(r.sleep),
		meals: r.meals.map(atMinutes),
		asleep: cal.body.asleep
	};
}

/** Hunger, energy and freshness in words, from the body at story time `now`. */
function bodyNow(c: Character, body: Body, now: number) {
	const sinceMeal = (now - parseTime(body.ateAt)) / HOUR;
	const sinceBath = (now - parseTime(body.bathedAt)) / HOUR;
	const awake = (now - parseTime(body.wokeAt)) / HOUR;
	// Hunger builds slowly in sleep: a night counts as about 2 hours, so breakfast finds them hungry, not starving.
	const night = nightsWithin(c, parseTime(body.ateAt), now).reduce((sum, [a, b]) => sum + (b - a) / HOUR, 0);
	const hungerHours = sinceMeal - night * 0.75;
	return {
		hunger: hungerHours < 2.5 ? 'Full' : hungerHours < 5 ? 'Not hungry' : hungerHours < 7.5 ? 'Hungry' : 'Starving',
		energy: body.asleep
			? 'Asleep'
			: awake > 18
				? 'Exhausted'
				: awake > 15 || inNight(c, now)
					? 'Sleepy'
					: body.slept < 6
						? 'Short on sleep'
						: awake < 1
							? 'Just woke up'
							: 'Rested',
		fresh: body.sweaty
			? 'Sweaty'
			: sinceBath < 12
				? 'Fresh'
				: sinceBath < 28
					? 'Fine'
					: sinceBath < 40
						? 'Needs a bath'
						: 'Grimy',
		sinceMeal,
		sinceBath
	};
}

// --- The heart: mood, closeness, trust, the stage of the relationship ---

/** Stages of the relationship by closeness: [from, name, how the character treats the owner at this stage]. */
const STAGES: [number, string, string][] = [
	[0, 'Distant', 'wary or hurt: short, formal answers; turns down almost everything; needs real amends first.'],
	[15, 'Acquaintance', 'polite and kind, as to any teacher; keeps personal matters private; turns down dates, outings for two and being alone together at night (a proper reason, like school business or helping someone, is different); compliments on looks make them uneasy; romance is out of the question.'],
	[35, 'Friend', 'chats freely and shares small personal things; accepts casual time together when it fits the schedule; deflects anything romantic, flustered.'],
	[55, 'Close', 'confides and seeks the owner out; accepts outings for two (not called dates); romantic gestures fluster and confuse, and may make them pull back.'],
	[75, 'Deeply attached', 'open about their feelings; a confession could be accepted, after real hesitation; still keeps their values, limits and pace.']
];
const stageOf = (closeness: number) => [...STAGES].reverse().find(([from]) => closeness >= from)!;

/** Each stage in plain words, for the owner (the right bar). */
const STAGE_WORDS: Record<string, string> = {
	Distant: 'Hurt or wary. Answers stay short until things are made right.',
	Acquaintance: 'Polite and kind, but keeps a distance. Dates are off the table for now.',
	Friend: 'Talks freely and enjoys your company, but backs away from romance.',
	Close: 'Seeks you out and confides in you. Romance still flusters and confuses.',
	'Deeply attached': 'Feelings are out in the open. A confession might be accepted.'
};

/** The next stage and how far along the way to it, in words; null at the last stage. */
function nextStage(closeness: number) {
	const i = STAGES.findLastIndex(([from]) => closeness >= from);
	if (i === STAGES.length - 1) return null;
	const [from] = STAGES[i];
	const [to, name] = STAGES[i + 1];
	const part = (closeness - from) / (to - from);
	return { name, progress: part < 0.34 ? 'a long way off' : part < 0.67 ? 'getting there' : 'almost there' };
}

/** Trust in a word. */
const trustWord = (trust: number) =>
	trust >= 85 ? 'Complete' : trust >= 65 ? 'Strong' : trust >= 45 ? 'Some' : trust >= 25 ? 'Shaky' : 'Broken';
/** Closeness and trust needed before a confession can turn into dating. */
const DATING = { closeness: 75, trust: 60 };
/** Closeness one story day can add at most. */
const DAILY_GAIN = 4;

/** The body, for the story notes: when the character last ate, bathed and slept, and how that feels now. */
function bodyLine(c: Character, cal: Calendar, now: number) {
	const body = cal.body;
	const b = bodyNow(c, body, now);
	const r = rhythm(c);
	const ago = (h: number) => (h < 1 ? 'just now' : `${duration(h * 60).replace(/ \d+ min$/, '')} ago`);
	const sleep = body.asleep
		? `${c.name} is asleep (bedtime ${r.sleep}). A call or a knock wakes them groggy and slow; a MomoTalk message goes unread until morning unless it buzzes them awake.`
		: `Up since ${clock(parseTime(body.wokeAt))} after ${body.slept} h of sleep: ${b.energy.toLowerCase()}` +
			(inNight(c, now) ? ` (past bedtime, ${r.sleep}; kept up by the story).` : '.');
	return [
		`Body: last ate at ${clock(parseTime(body.ateAt))} (${ago(b.sinceMeal)}): ${b.hunger.toLowerCase()}.`,
		`Last bath at ${clock(parseTime(body.bathedAt))} (${ago(b.sinceBath)}): ${b.fresh.toLowerCase()}${body.sweaty ? ' (sweat, rain or a hard day since)' : ''}.`,
		sleep,
		`Usual times: up ${r.wake}, meals ${r.meals.join(', ')}, bath ${r.bath}, bed ${r.sleep}.`
	].join(' ');
}

/** The heart, for the roleplay prompt. */
function heartPrompt(c: Character, heart: Heart): string[] {
	const [, stage, how] = stageOf(heart.closeness);
	return [
		`How ${c.name} feels:`,
		`- Mood: ${heart.mood}.`,
		`- Relationship with ${c.userName}: ${stage} (closeness ${Math.round(heart.closeness)}/100, trust ${Math.round(heart.trust)}/100), ${heart.status}.`,
		`  At this stage ${c.name} is ${how.replace(/the owner/g, c.userName)}`,
		...(heart.status === 'dating'
			? [`  They are dating: affectionate and openly fond, yet ${c.name} keeps their own values, limits and pace.`]
			: []),
		...(heart.trust < 40 ? [`- Trust is low: ${c.userName}'s promises and excuses are met with doubt.`] : [])
	];
}

/**
 * Move the heart by the clock call's answer: MOOD, CLOSENESS (-10..+3), TRUST (-15..+3), STATUS. Gains are small
 * and shrink as closeness grows, and a day adds at most DAILY_GAIN; losses count in full. Missed promises cost
 * trust. On a new story day without a MOOD, the mood settles back to the character's usual one.
 */
function moveHeart(c: Character, heart: Heart, say: (key: string) => string[], newDay: boolean, missed: number, today: string): Heart {
	const delta = (key: string, min: number, max: number) => {
		const n = Number(say(key)[0]?.match(/[+-]?\d+(?:\.\d+)?/)?.[0] ?? 0);
		return Math.min(max, Math.max(min, Number.isFinite(n) ? n : 0));
	};
	const clamp = (n: number) => Math.round(Math.min(100, Math.max(0, n)) * 10) / 10;
	const gained = heart.gained.date === today ? heart.gained : { date: today, closeness: 0 };

	let closeness = delta('CLOSENESS', -10, 3);
	// Having to say no never brings them closer, however sweetly it was asked.
	if (/^y/i.test(say('REFUSED')[0] ?? '')) closeness = Math.min(closeness, 0);
	if (closeness > 0) {
		closeness *= heart.closeness < 35 ? 1 : heart.closeness < 55 ? 0.7 : heart.closeness < 75 ? 0.45 : 0.3;
		closeness = Math.min(closeness, Math.max(0, DAILY_GAIN - gained.closeness));
	}
	const trust = delta('TRUST', -15, 3) - 5 * missed;

	const mood = say('MOOD')[0]?.slice(0, 120) || (newDay ? (c.heart?.mood ?? 'calm') : heart.mood);
	const next = { ...heart, mood, closeness: clamp(heart.closeness + closeness), trust: clamp(heart.trust + trust) };
	next.gained = { date: today, closeness: Math.round((gained.closeness + Math.max(0, closeness)) * 10) / 10 };
	const status = say('STATUS')[0] ?? '';
	if (/not|broke|break|ended|single/i.test(status)) next.status = 'not dating';
	else if (/dating|together|couple|relationship/i.test(status) && next.closeness >= DATING.closeness && next.trust >= DATING.trust)
		next.status = 'dating';
	return next;
}

/** A random number generator seeded by text (FNV-1a into mulberry32): the same text, the same numbers. */
function seeded(text: string) {
	let a = 2166136261;
	for (let i = 0; i < text.length; i++) a = Math.imul(a ^ text.charCodeAt(i), 16777619);
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Tokyo-like climate per month: average high and low (°C) and the chance of a wet day (June is the rainy season). */
const CLIMATE: [number, number, number][] = [
	[10, 2, 0.2], [10, 2, 0.25], [14, 5, 0.35], [19, 10, 0.35], [23, 15, 0.35], [26, 19, 0.5],
	[30, 23, 0.4], [31, 24, 0.3], [27, 21, 0.45], [22, 15, 0.35], [17, 9, 0.25], [12, 4, 0.2]
];
const SKY_ICONS: Record<string, string> = {
	clear: '☀️', 'partly cloudy': '⛅', cloudy: '☁️', drizzle: '🌦️', rain: '🌧️', 'heavy rain': '🌧️', thunderstorm: '⛈️', snow: '❄️'
};
const skyIcon = (sky: string, dark: boolean) =>
	dark && sky === 'clear' ? '🌙' : dark && sky === 'partly cloudy' ? '☁️' : (SKY_ICONS[sky] ?? '☁️');

type Weather = { sky: string; high: number; low: number };

/** The day's weather: random but fixed per date, so the story's past and forecast never change. */
function weather(c: Character, date: string): Weather {
	const month = Number(date.slice(5, 7)) - 1;
	const [avgHigh, avgLow, wetChance] = CLIMATE[month];
	const random = seeded(`weather ${date}`);
	const wet = random() < wetChance;
	const kind = random();
	let high = avgHigh + Math.round((random() - 0.5) * 6);
	let low = avgLow + Math.round((random() - 0.5) * 4);
	let sky: string;
	// The opening scene is written in fair weather (sunlight through the windows).
	if (date === c.storyStart?.slice(0, 10)) sky = 'clear';
	else if (!wet) sky = kind < 0.4 ? 'clear' : kind < 0.7 ? 'partly cloudy' : 'cloudy';
	else {
		high -= 2;
		if ((month <= 1 || month === 11) && kind < 0.2) {
			sky = 'snow';
			high = Math.min(high, 3);
			low = Math.min(low, -1);
		} else if (kind < 0.35) sky = 'drizzle';
		else if (kind < 0.8) sky = 'rain';
		else sky = month >= 5 && month <= 8 ? 'thunderstorm' : 'heavy rain';
	}
	return { sky, high, low: Math.min(low, high - 4) };
}

/** The temperature at a time of day: the low at sunrise, the high at 14:00, cooling until the next sunrise. */
function temperature(w: Weather, ms: number) {
	const { rise } = sun(ms);
	const t = minutesOfDay(ms) < rise ? minutesOfDay(ms) + 1440 : minutesOfDay(ms);
	const peak = 840;
	const v =
		t <= peak
			? w.low + ((w.high - w.low) * (t - rise)) / (peak - rise)
			: w.high - ((w.high - w.low) * (t - peak)) / (rise + 1440 - peak);
	return Math.round(v);
}

/** The school year Kivotos academies keep (Japanese-style): [first day, last day, name, what the day after is]. */
const BREAKS: [string, string, string, string][] = [
	['03-25', '04-05', 'Spring break', 'The new school year begins'],
	['04-29', '05-05', 'Golden Week', 'Classes resume after Golden Week'],
	['07-20', '08-31', 'Summer break', 'The second term begins'],
	['12-25', '01-07', 'Winter break', 'The third term begins']
];
const within = (md: string, from: string, to: string) => (from <= to ? md >= from && md <= to : md >= from || md <= to);

function schoolDay(ms: number) {
	const off = BREAKS.find(([from, to]) => within(monthDay(ms), from, to));
	if (off) return `${off[2]}: no classes`;
	const day = new Date(ms).getUTCDay();
	if (day === 0 || day === 6) return `${WEEKDAYS[day]}: no classes`;
	return 'A school day: classes about 8:40–15:30';
}

const HOLIDAYS: [string, string][] = [
	['01-01', "New Year's Day"],
	['02-14', "Valentine's Day"],
	['03-14', 'White Day'],
	['07-07', 'Tanabata'],
	['10-31', 'Halloween'],
	['12-24', 'Christmas Eve'],
	['12-25', 'Christmas'],
	['12-31', "New Year's Eve"]
];

/** Easter Sunday ("MM-DD") of a year (the Gregorian computus). */
function easter(year: number) {
	const a = year % 19;
	const b = Math.floor(year / 100);
	const c = year % 100;
	const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
	const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
	const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
	return `${pad(Math.floor(n / 31))}-${pad((n % 31) + 1)}`;
}

/** What is special about a day: holidays, the school year's turns, the card's and the story's yearly dates. */
function specialsOn(c: Character, cal: Calendar, ms: number): string[] {
	const md = monthDay(ms);
	const dayBefore = monthDay(ms - DAY);
	return [
		...HOLIDAYS.filter(([d]) => d === md).map(([, what]) => what),
		...(md === easter(new Date(ms).getUTCFullYear()) ? ['Easter Sunday'] : []),
		...BREAKS.filter(([from]) => from === md).map(([, to, name]) => `${name} begins (no classes through ${shortMonthDay(to)})`),
		...BREAKS.filter(([, to]) => to === dayBefore).map(([, , , after]) => after),
		...[...(c.yearly ?? []), ...cal.yearly].filter((y) => y.date === md).map((y) => y.what)
	];
}

type Item = { when: string; relative: string; what: string };

function specialsAhead(c: Character, cal: Calendar, now: number, days: number): Item[] {
	const out: Item[] = [];
	for (let i = 1; i <= days; i++) {
		const ms = startOfDay(now) + i * DAY;
		for (const what of specialsOn(c, cal, ms)) out.push({ when: shortDate(ms), relative: relativeDay(i), what });
	}
	return out;
}

// --- Plans, moments, the diary ---

/** Past due: a dated plan once its day is over; a timed one an hour after its time. */
const isMissed = (p: Plan, now: number) => {
	const due = parseTime(p.due);
	return hasTime(p.due) ? now > due + 60 * MINUTE : daysBetween(due, now) > 0;
};

const planItem = (now: number) => (p: Plan): Item => {
	const due = parseTime(p.due);
	return {
		when: shortDate(due) + (hasTime(p.due) ? ` ${clock(due)}` : ''),
		relative: relative(now, due, hasTime(p.due)),
		what: p.what
	};
};

/** A diary event "HH:MM what" as its time and text. */
const splitEvent = (e: string) => {
	const m = e.match(/^(\d{1,2}:\d{2})\s+(.*)$/);
	return m ? { time: m[1], text: m[2] } : { time: '', text: e };
};

// --- What the model and the page are shown ---

// The prompt gets the calendar in two parts. What never changes (the routine, how to live by the clock) is in the
// system prompt: calendarRules. What changes every turn (time, weather, place, feelings, plans, diary) is a notes
// block on the owner's latest message: calendarNow, via withStoryTime. That keeps the system prompt and the history
// the same from turn to turn, so llama-server reuses its cache instead of reading the whole chat again, and the
// notes sit where the model weighs them most.

/** The fixed part of the calendar in the roleplay prompt: the routine and the rules of living by the clock. */
export function calendarRules(c: Character): string {
	return [
		...(c.routine?.trim() ? [`${c.name}'s usual day and week:`, fillCard(c, c.routine), ''] : []),
		`The latest message from ${c.userName} starts with story notes from the system: the date and time, the weather,`,
		`where ${c.name} is and how they are talking, how ${c.name} feels, plans and recent days. They are true; follow them.`,
		'',
		'Living by the clock:',
		`- Let the hour, the light, the weather and the day's schedule shape the scene: who is around, classes,`,
		'  meals, curfew, being sleepy late at night, rain on the windows.',
		`- ${c.name} keeps to the schedule above: at any hour ${c.name} is where the usual day puts them (in class,`,
		`  at prayer, at the dormitory) unless the story moved them. ${c.userName} can only be with ${c.name} in person`,
		`  by coming to where ${c.name} is, or by meeting as planned; otherwise they talk by phone or MomoTalk.`,
		`- In person: they see and touch each other, share the place. On a phone call: ${c.name} hears ${c.userName}'s`,
		`  voice only; write ${c.name}'s words and what ${c.name} does on their own side, nothing ${c.userName} could not`,
		`  hear. On MomoTalk (Kivotos' messaging app, where students and Sensei chat): ${c.name} writes short text`,
		`  messages, which can include emoji or stickers; *actions* are only ${c.name}'s own side, unseen. Busy in class`,
		`  or at prayer, ${c.name} answers late, briefly or in secret, or not at all and apologizes later.`,
		`- If ${c.userName}'s message changes how they talk (calling, texting, walking up), go with it.`,
		`- ${c.name} has a body with needs, and the notes say how each one is right now:`,
		`  - Meals: hunger shows (a growling stomach, distraction, a snack) and ${c.name} goes to eat at mealtimes,`,
		`    or invites ${c.userName} along. A skipped meal leaves them weak and short-tempered.`,
		`  - Sleep: tiredness shows (yawns, heavy eyelids, slow answers, nodding off) and ${c.name} heads to bed near`,
		`    bedtime and says good night. Kept up late, they fade; after a short night, they are cranky or foggy.`,
		`    Asleep, they cannot answer until woken.`,
		`  - Baths: a daily evening bath, after sweat or rain sooner. A bath is private and happens off-screen:`,
		`    ${c.name} excuses themself for it, or it shows after (damp hair, the scent of soap); never describe it.`,
		`    Going without one, they feel uncomfortable and self-conscious, and want to wash before anything else.`,
		`  - A pressing need comes first: ${c.name} cuts a talk short to eat, bathe or sleep, politely but firmly.`,
		`- ${c.name} knows what day it is and remembers what happened on which day ("yesterday", "last Tuesday").`,
		`  Promises matter: ${c.name} looks forward to them, brings them up as their time comes near, and reacts to`,
		'  a missed one honestly and in character.',
		`- Time moves only as the story does. If ${c.userName} skips ahead ("the next morning"), the scene goes on at`,
		`  that later time. The [bracketed] notes in ${c.userName}'s messages come from the system: never write them.`,
		'',
		'A person, not a yes-machine:',
		`- ${c.name} has a life and a will. ${c.name} says no when a request clashes with the schedule, duties, faith,`,
		'  values or mood, or asks for more than the relationship allows: the stage in the notes is a hard limit,',
		`  not a suggestion, and ${c.userName} insisting does not move it. A no can be gentle, flustered or firm, and`,
		'  may come with a proper alternative (another time, a public place, with friends) instead.',
		'- Closeness is earned slowly: time together, kindness, listening, kept promises. Pushiness, rudeness, flattery',
		'  used as pressure and broken promises cost it fast. Moods carry over: hurt or worry does not vanish in one line,',
		'  and there can be tiredness, worries or a bad day of their own.'
	].join('\n');
}

/** The changing part: the story notes on the owner's latest message. */
export function calendarNow(c: Character, cal: Calendar): string {
	const now = parseTime(cal.now);
	const w = weather(c, dateOf(now));
	const next = weather(c, dateOf(now + DAY));
	const { rise, set } = sun(now);
	const today = specialsOn(c, cal, now);
	const coming = specialsAhead(c, cal, now, 21).slice(0, 4);
	const item = planItem(now);
	const ahead = cal.plans.filter((p) => !isMissed(p, now)).map(item);
	const missed = cal.plans.filter((p) => isMissed(p, now)).map(item);
	const moments = cal.moments.slice(-8);
	// The diary of the last week; if it runs long, the newest days win.
	const diary: string[] = [];
	let size = 0;
	for (const d of [...cal.days].reverse()) {
		const n = daysBetween(parseTime(d.date), now);
		if (n > 7) break;
		const line = `- ${dayLabel(n, parseTime(d.date))}: ${d.events.join('; ')}`;
		if (size + line.length > 1200) break;
		diary.unshift(line);
		size += line.length;
	}
	return [
		`It is ${longDate(now)}, ${clock(now)}: ${partOfDay(now)}, ${LIGHT[light(now)]} (sunrise ${hm(rise)}, sunset ${hm(set)}). Day ${storyDay(c, now)} of the story.`,
		`Weather: ${w.sky}, ${temperature(w, now)}°C now (high ${w.high}°C, low ${w.low}°C). Tomorrow: ${next.sky}, ${next.low}–${next.high}°C.`,
		`${schoolDay(now)}.`,
		...(today.length ? [`Today is special: ${today.join('; ')}.`] : []),
		...(coming.length ? [`Coming days: ${coming.map((s) => `${s.what} (${s.when}, ${s.relative})`).join('; ')}.`] : []),
		'',
		`Right now: ${cal.scene.place ? `${c.name} is at ${cal.scene.place}; ` : ''}${c.userName} and ${c.name} are ${CONTACT_NOW[cal.scene.contact]}.`,
		bodyLine(c, cal, now),
		'',
		...heartPrompt(c, cal.heart),
		...(ahead.length ? ['', 'Promises and plans ahead:', ...ahead.map((p) => `- ${p.when} (${p.relative}): ${p.what}`)] : []),
		...(missed.length
			? ['', 'Promises and plans whose time passed without them happening:', ...missed.map((p) => `- ${p.when} (${p.relative}): ${p.what}`)]
			: []),
		...(moments.length
			? ['', 'Moments to remember:', ...moments.map((m) => `- ${shortDate(parseTime(m.date))} (${since(parseTime(m.date), now).text}): ${m.what}`)]
			: []),
		...(diary.length ? ['', 'Recent days:', ...diary] : [])
	].join('\n');
}

export type CalendarView = {
	/** "15:33" */
	time: string;
	/** "Tuesday, April 14" */
	date: string;
	/** "Afternoon · Clear, 19°" */
	line: string;
	/** Where the character is, how they are talking ("In person", "Phone call", "MomoTalk"), mood, hunger, energy, freshness. */
	now: { place: string; contact: string; mood: string; hunger: string; energy: string; fresh: string };
	/** The relationship in plain words. */
	relationship: { stage: string; about: string; next: string | null; trust: string; dating: boolean };
	/** Promises: ahead, soonest first, then missed. */
	plans: { what: string; when: string; missed: boolean }[];
	/** Newest first. */
	moments: { what: string; when: string; anniversary: boolean }[];
	/** Newest day first, at most 7. */
	days: { label: string; events: { time: string; text: string }[] }[];
};

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The calendar ready for the page's right bar: only what is worth a look, in plain words. */
export function calendarView(c: Character, cal: Calendar): CalendarView {
	const now = parseTime(cal.now);
	const w = weather(c, dateOf(now));
	const body = bodyNow(c, cal.body, now);
	const [, stage] = stageOf(cal.heart.closeness);
	const next = nextStage(cal.heart.closeness);
	const plan = (missed: boolean) => (p: Plan) => {
		const due = parseTime(p.due);
		const n = daysBetween(now, due);
		const day = n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : n === -1 ? 'Yesterday' : shortDate(due);
		return { what: p.what, when: day + (hasTime(p.due) ? ` ${clock(due)}` : ''), missed };
	};
	return {
		time: clock(now),
		date: longDate(now),
		line: `${capital(partOfDay(now))} · ${capital(w.sky)}, ${temperature(w, now)}°`,
		now: {
			place: capital(cal.scene.place || 'Unknown'),
			contact: cal.scene.contact === 'in person' ? 'In person' : cal.scene.contact === 'phone call' ? 'Phone call' : 'MomoTalk',
			mood: capital(cal.heart.mood),
			hunger: body.hunger,
			energy: body.energy,
			fresh: body.fresh
		},
		relationship: {
			stage: cal.heart.status === 'dating' ? 'Dating' : stage,
			about:
				cal.heart.status === 'dating'
					? 'You are together. Still keeps to their own values and pace.'
					: STAGE_WORDS[stage],
			next: next && cal.heart.status !== 'dating' ? `${next.name}, ${next.progress}` : null,
			trust: trustWord(cal.heart.trust),
			dating: cal.heart.status === 'dating'
		},
		plans: [
			...cal.plans.filter((p) => !isMissed(p, now)).map(plan(false)),
			...cal.plans.filter((p) => isMissed(p, now)).map(plan(true))
		],
		moments: [...cal.moments]
			.reverse()
			.slice(0, 10)
			.map((m) => {
				const s = since(parseTime(m.date), now);
				return { what: m.what, when: s.anniversary ? capital(s.text) : shortDate(parseTime(m.date)), anniversary: s.anniversary };
			}),
		days: [...cal.days]
			.reverse()
			.slice(0, 7)
			.map((d) => ({ label: dayLabel(daysBetween(parseTime(d.date), now), parseTime(d.date)), events: d.events.map(splitEvent) }))
	};
}

/** For the chat header: "☀️ Tue, Apr 14 · 15:30 · afternoon". */
export function calendarLabel(c: Character, cal: Calendar) {
	const now = parseTime(cal.now);
	return `${skyIcon(weather(c, dateOf(now)).sky, light(now) === 'dark')} ${shortDate(now)} · ${clock(now)} · ${partOfDay(now)}`;
}

/**
 * Story times in the chat history the model reads: the owner's latest message starts with the time now, earlier
 * ones with their exchange's time where the story day changed or an hour or more passed since the exchange before.
 */
export function withStoryTime<T extends { role: 'user' | 'assistant'; text: string; createdAt: Date }>(
	c: Character,
	cal: Calendar,
	messages: T[],
	latest: boolean,
	/** More notes for the latest message (scripture.ts). */
	extra = ''
): T[] {
	const log = new Map(cal.log.map((e) => [e.at, e]));
	const last = latest ? messages.findLastIndex((m) => m.role === 'user') : -1;
	let previous = NaN;
	return messages.map((m, i) => {
		if (m.role !== 'user') return m;
		if (i === last)
			return {
				...m,
				text: `[Story notes from the system, not ${c.userName}'s words]\n${calendarNow(c, cal)}${extra ? `\n\n${extra}` : ''}\n[End of notes. ${c.userName} writes:]\n${m.text}`
			};
		const e = log.get(+m.createdAt);
		if (!e) return m;
		const end = parseTime(e.end);
		const mark = Number.isNaN(previous) || dateOf(end) !== dateOf(previous) || end - previous >= 60 * MINUTE;
		previous = end;
		return mark ? { ...m, text: `[${longDate(end)}, ${clock(end)}]\n${m.text}` } : m;
	});
}

export type StoryMarks = {
	/** When the story starts (shown above the opening message). */
	start: { date: string; time: string; icon: string };
	/** By the owner's message's createdAt (ms): the story time after that exchange and how long it took. */
	marks: Record<number, { date: string; time: string; elapsed: string; icon: string; via: string; newDay: boolean }>;
};

/** Story times for the chat: a date line where the story day changes, and the time under each reply. */
export function storyMarks(c: Character, cal: Calendar): StoryMarks {
	const icon = (ms: number) => skyIcon(weather(c, dateOf(ms)).sky, light(ms) === 'dark');
	const begin = parseTime(c.storyStart!);
	const marks: StoryMarks['marks'] = {};
	let day = dateOf(begin);
	cal.log.forEach((e, i) => {
		const end = parseTime(e.end);
		const newDay = dateOf(end) !== day;
		day = dateOf(end);
		// The page only needs the recent ones; the day before them still counts for newDay.
		if (i < cal.log.length - 500) return;
		marks[e.at] = {
			date: longDate(end),
			time: clock(end),
			elapsed: `+${duration((end - parseTime(e.start)) / MINUTE)}`,
			/** 📞 or 💬 when they talked by phone or MomoTalk, '' in person. */
			via: e.contact ? CONTACT_ICON[e.contact] : '',
			icon: icon(end),
			newDay
		};
	});
	return { start: { date: longDate(begin), time: clock(begin), icon: icon(begin) }, marks };
}

/** What roleplayClock is told: the story time now, the day's schedule and the open plans, numbered for DONE/MOVE. */
export function clockContext(cal: Calendar) {
	const now = parseTime(cal.now);
	return [
		`Story time before this exchange: ${longDate(now)}, ${clock(now)} (${cal.now.replace('T', ' ')}), ${partOfDay(now)}. ${schoolDay(now)}.`,
		`Before this exchange they were talking ${cal.scene.contact === 'in person' ? 'in person' : `by ${cal.scene.contact}`}${cal.scene.place ? `, and the character was at ${cal.scene.place}` : ''}.`,
		`The character's mood: ${cal.heart.mood}. Relationship: ${stageOf(cal.heart.closeness)[1]} (closeness ${Math.round(cal.heart.closeness)}/100, trust ${Math.round(cal.heart.trust)}/100), ${cal.heart.status}.`,
		cal.plans.length
			? `Open plans:\n${cal.plans.map((p, i) => `${i + 1}. ${p.due.replace('T', ' ')}: ${p.what}`).join('\n')}`
			: 'Open plans: none.'
	].join('\n');
}

/** A date and time for roleplayClock's examples: two days after now, at `time`. */
export const exampleDue = (cal: Calendar, time: string) => `${dateOf(parseTime(cal.now) + 2 * DAY)} ${time}`;

/** Whether this character's clock update is still running. */
export const clockPending = (c: Character) => pending.has(c.id);

// --- Moving the clock ---

/** Minutes in "+20m", "+1h 30m", "+2 days", "+1 week": the story time an exchange took. NaN if none. */
function parseElapsed(s: string) {
	let total = 0;
	let found = false;
	for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(months?|weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m)\b/gi)) {
		const unit = m[2].toLowerCase();
		const per = unit.startsWith('mo') ? 43200 : unit.startsWith('w') ? 10080 : unit.startsWith('d') ? 1440 : unit.startsWith('h') ? 60 : 1;
		total += Number(m[1]) * per;
		found = true;
	}
	return found ? total : NaN;
}

/** Times the model writes in words after a date ("2026-04-14 evening"). */
const TIME_WORDS: [RegExp, string][] = [
	[/after class|after school/i, '15:40'],
	[/noon|lunch/i, '12:00'],
	[/tonight|dinner/i, '19:00'],
	[/evening/i, '19:00'],
	[/night/i, '21:00'],
	[/afternoon/i, '15:00'],
	[/morning/i, '09:00']
];

/**
 * "2026-04-15 08:00", "2026-04-15 evening" or "2026-04-15" anywhere in the text, as ms (a date alone means 10:00),
 * or NaN.
 */
function findTime(s: string): number {
	const m = s.match(/(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}:\d{2}))?/);
	if (!m) return NaN;
	const word = m[2] ? undefined : TIME_WORDS.find(([re]) => re.test(s.slice(m.index! + 10)))?.[1];
	return parseTime(`${m[1]} ${m[2] ?? word ?? '10:00'}`);
}
/** Whether a PLAN or MOVE time gives the time of day, in digits or words. */
const givesTime = (s: string) => /\d:\d\d/.test(s) || TIME_WORDS.some(([re]) => re.test(s));

/**
 * Apply roleplayClock's answer to the calendar and save it. Its lines: TIME (+20m, or a new date and time), EVENT,
 * MOMENT, PLAN (date [time] | what), MOVE (N | date [time]), DONE (N, kept), CANCEL (N), YEARLY (MM-DD | what);
 * plans numbered as clockContext gave them. `at` is the owner's message's createdAt (ms), for the exchange log.
 */
export async function applyClock(c: Character, cal: Calendar, answer: string, at: number): Promise<Calendar> {
	const text = answer.replace(/\*\*/g, '');
	const lines = (key: string) =>
		// [ \t], not \s: an empty "PLAN:" must not take the next line as its value.
		[...text.matchAll(new RegExp(`^[ \\t>*•-]*${key}[ \\t]*:[ \\t]*(.+)$`, 'gim'))]
			.map((m) => m[1].trim())
			.filter((s) => s && !/^(none|n\/a|-+)\.?$/i.test(s));

	// TIME: a new date and time, or how long the exchange took. Never backwards, never more than 60 days at once;
	// an answer that can't be read counts as a short exchange.
	const before = parseTime(cal.now);
	const time = lines('TIME')[0] ?? '';
	const absolute = findTime(time);
	let after = absolute >= before ? absolute : before + parseElapsed(/\d{4}-\d{2}-\d{2}/.test(time) ? '' : time) * MINUTE;
	if (Number.isNaN(after)) after = before + 2 * MINUTE;
	after = Math.min(Math.max(after, before + MINUTE), before + 60 * DAY);

	const plans = cal.plans.map((p) => ({ ...p }));
	for (const s of lines('MOVE')) {
		const m = s.match(/^#?(\d+)\s*\|\s*(.+)$/);
		const p = m ? plans[Number(m[1]) - 1] : undefined;
		const due = m ? findTime(m[2]) : NaN;
		if (p && !Number.isNaN(due)) p.due = givesTime(m![2]) ? stamp(due) : dateOf(due);
	}
	const numbers = (key: string) => new Set(lines(key).flatMap((s) => [...s.matchAll(/\d+/g)].map((m) => Number(m[0]) - 1)));
	const cancelled = numbers('CANCEL');
	// A plan can't be kept long before its time: a DONE for a timed plan more than 6 hours ahead of the clock, or
	// for a dated plan of a later day, is a misreading (the model copying its example), and the plan stays open.
	// A timed plan kept within those 6 hours happened at its time: the clock moves on to it (the model sometimes
	// misses "at noon I arrive...").
	const done = new Set<number>();
	for (const i of numbers('DONE')) {
		const p = plans[i];
		if (!p) continue;
		const due = parseTime(p.due);
		if (hasTime(p.due) ? due - after > 6 * 60 * MINUTE : daysBetween(after, due) > 0) continue;
		done.add(i);
		if (hasTime(p.due) && due > after) after = due + 2 * MINUTE;
	}
	const open = plans.filter((_, i) => !done.has(i) && !cancelled.has(i));
	for (const s of lines('PLAN')) {
		const m = s.match(/^(.+?)\s*\|\s*(.+)$/);
		const due = m ? findTime(m[1]) : NaN;
		const what = m?.[2].trim() ?? '';
		// From the start of today (story time) to two years ahead; anything else is a misread date.
		if (Number.isNaN(due) || due < startOfDay(before) || due > before + 730 * DAY || !what) continue;
		const timed = givesTime(m![1]);
		const plan = { due: timed ? stamp(due) : dateOf(due), what };
		// The model often repeats plans it was shown (even one it just marked done or cancelled): the same plan at
		// the same time (or the same day, said less exactly), or any plan at the very same time, is not new.
		const restated = (p: Plan) =>
			(alike(p.what, what) && (p.due === plan.due || (!timed && p.due.startsWith(plan.due)))) ||
			(timed && p.due === plan.due);
		if (cal.plans.some(restated) || open.some(restated)) continue;
		// And instead of MOVE it may write the same plan again at another time: then that plan was moved. Left as two
		// plans, the old one would soon count as a broken promise.
		const moved = open.find((p) => alike(p.what, what));
		if (moved) moved.due = plan.due;
		else open.push(plan);
	}

	const days = cal.days.map((d) => ({ date: d.date, events: [...d.events] }));
	const addEvent = (date: string, event: string) => {
		let day = days.find((d) => d.date === date);
		if (!day) {
			day = { date, events: [] };
			days.push(day);
			days.sort((a, b) => a.date.localeCompare(b.date));
		}
		if (!day.events.some((e) => same(e, event))) day.events.push(event);
	};
	for (const what of lines('EVENT').slice(0, 2)) addEvent(dateOf(after), `${clock(after)} ${what}`);

	// A plan long past due goes in the diary of its day, as missed.
	const plansNext: Plan[] = [];
	let missed = 0;
	for (const p of open) {
		const due = parseTime(p.due);
		if (daysBetween(due, after) > MISSED_DAYS) {
			addEvent(dateOf(due), `${hasTime(p.due) ? clock(due) + ' ' : ''}Missed: ${p.what}`);
			missed++;
		} else plansNext.push(p);
	}
	const heart = moveHeart(c, cal.heart, lines, dateOf(after) !== dateOf(before), missed, dateOf(after));

	// Milestones are rare by nature: at most one per story day, so they keep their weight.
	const moments = [...cal.moments];
	for (const what of lines('MOMENT').slice(0, 1))
		if (!moments.some((m) => same(m.what, what) || m.date === dateOf(after))) moments.push({ date: dateOf(after), what });

	const yearly = [...cal.yearly];
	for (const s of lines('YEARLY')) {
		const m = s.match(/^(?:\d{4}-)?(\d{1,2})-(\d{1,2})\s*\|\s*(.+)$/);
		if (!m || +m[1] < 1 || +m[1] > 12 || +m[2] < 1 || +m[2] > 31) continue;
		const date = `${pad(+m[1])}-${pad(+m[2])}`;
		if (!yearly.some((y) => y.date === date && same(y.what, m[3]))) yearly.push({ date, what: m[3].trim() });
	}

	// CONTACT and PLACE: how they are talking and where the character is, at the end of the exchange.
	const said = lines('CONTACT')[0] ?? '';
	const contact: Contact = /phone|call/i.test(said)
		? 'phone call'
		: /momo|text|messag|chat/i.test(said)
			? 'MomoTalk'
			: /person|together|face|same place/i.test(said)
				? 'in person'
				: cal.scene.contact;
	const place = (lines('PLACE')[0] ?? '').replace(/\.$/, '').slice(0, 80) || cal.scene.place;

	const next: Calendar = {
		now: stamp(after),
		body: moveBody(c, cal.body, lines, before, after),
		heart,
		scene: { contact, place },
		days: days.slice(-KEEP_DAYS),
		plans: plansNext.sort((a, b) => parseTime(a.due) - parseTime(b.due)),
		moments,
		yearly,
		log: [...cal.log.filter((e) => e.at !== at), { at, start: cal.now, end: stamp(after), contact }].slice(-KEEP_LOG)
	};
	await saveCalendar(c, next);
	return next;
}

// Updates run one at a time per character, and the page can wait for the one in flight (so the page it shows
// after a reply already has that reply's time).
const pending = new Map<string, Promise<unknown>>();

/** Queue `update` after any update already running for this character. */
export function queueClock<T>(c: Character, update: () => Promise<T>): Promise<T> {
	const run = (pending.get(c.id) ?? Promise.resolve()).then(
		() => update(),
		() => update()
	);
	const tracked = run.catch(() => {});
	pending.set(c.id, tracked);
	void tracked.then(() => pending.get(c.id) === tracked && pending.delete(c.id));
	return run;
}

/** Wait (up to `ms`) for this character's clock update in flight, if any. */
export async function settledClock(c: Character, ms: number) {
	const p = pending.get(c.id);
	if (p) await Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
}
