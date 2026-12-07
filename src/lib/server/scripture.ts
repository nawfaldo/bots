// Scripture, prayers and hymns for a religious character (a card with `scripture: true`).
//
// The Bible is the Douay-Rheims (New Testament 1582, Old Testament 1609-10, Challoner's revision), imported by
// scripts/import-bible.ts into sources/douay-rheims.json. Its Psalms follow the Vulgate's numbering: "The Lord
// ruleth me" (Psalm 23 in most modern Bibles) is Psalms 22 here.
//
// Each turn the character gets a few passages that fit what was just said (hand-picked ones for common moments,
// then a keyword search of the whole Bible) and the prayers of the hour, as story notes on the owner's latest
// message. The model is told to quote only from those, word for word: it never has to recall a verse itself.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Calendar } from '#lib/server/calendar.ts';
import { storyHour } from '#lib/server/calendar.ts';
import type { Character } from '#lib/server/roleplay.ts';

type Book = { name: string; chapters: ({ incipit?: string; verses: (string | null)[] } | null)[] };

let bible: Promise<Book[]> | null = null;
const books = () =>
	(bible ??= readFile(resolve('sources/douay-rheims.json'), 'utf8').then((t) => JSON.parse(t).books as Book[]));

/** A passage's text by its reference, "Psalms 22:1-4" or "John 14:27"; null if it is not there. */
export async function passage(ref: string): Promise<string | null> {
	const m = ref.match(/^(.+?) (\d+):(\d+)(?:-(\d+))?$/);
	if (!m) return null;
	const chapter = (await books()).find((b) => b.name === m[1])?.chapters[Number(m[2]) - 1];
	const verses = chapter?.verses.slice(Number(m[3]) - 1, Number(m[4] ?? m[3])).filter(Boolean);
	return verses?.length ? verses.join(' ') : null;
}

// --- Prayers, hymns and blessings: old church texts (public domain), Latin with a traditional English ---

/** A prayer's English is its own, or a Bible passage (`ref`) read from the import. */
type Prayer = { name: string; latin?: string; english: string; ref?: undefined } | { name: string; latin?: string; ref: string; english?: undefined };

const PRAYERS = {
	cross: {
		name: 'The Sign of the Cross',
		latin: 'In nomine Patris, et Filii, et Spiritus Sancti. Amen.',
		english: 'In the name of the Father, and of the Son, and of the Holy Ghost. Amen.'
	},
	ourFather: {
		name: 'The Our Father (Pater Noster)',
		latin: 'Pater noster, qui es in caelis, sanctificetur nomen tuum. Adveniat regnum tuum. Fiat voluntas tua, sicut in caelo et in terra. Panem nostrum quotidianum da nobis hodie, et dimitte nobis debita nostra sicut et nos dimittimus debitoribus nostris. Et ne nos inducas in tentationem, sed libera nos a malo. Amen.',
		english: 'Our Father, who art in heaven, hallowed be thy name; thy kingdom come; thy will be done on earth as it is in heaven. Give us this day our daily bread; and forgive us our trespasses, as we forgive those who trespass against us; and lead us not into temptation, but deliver us from evil. Amen.'
	},
	hailMary: {
		name: 'The Hail Mary (Ave Maria)',
		latin: 'Ave Maria, gratia plena, Dominus tecum. Benedicta tu in mulieribus, et benedictus fructus ventris tui, Iesus. Sancta Maria, Mater Dei, ora pro nobis peccatoribus, nunc et in hora mortis nostrae. Amen.',
		english: 'Hail Mary, full of grace, the Lord is with thee; blessed art thou among women, and blessed is the fruit of thy womb, Jesus. Holy Mary, Mother of God, pray for us sinners, now and at the hour of our death. Amen.'
	},
	gloria: {
		name: 'The Glory Be (Gloria Patri)',
		latin: 'Gloria Patri, et Filio, et Spiritui Sancto. Sicut erat in principio, et nunc, et semper, et in saecula saeculorum. Amen.',
		english: 'Glory be to the Father, and to the Son, and to the Holy Ghost. As it was in the beginning, is now, and ever shall be, world without end. Amen.'
	},
	angelus: {
		name: 'The Angelus (rung at 6, noon and 18)',
		latin: 'Angelus Domini nuntiavit Mariae. Et concepit de Spiritu Sancto.',
		english: 'The Angel of the Lord declared unto Mary. And she conceived of the Holy Ghost. (Then a Hail Mary.)'
	},
	graceBefore: {
		name: 'Grace before meals',
		latin: 'Benedic, Domine, nos et haec tua dona, quae de tua largitate sumus sumpturi. Per Christum Dominum nostrum. Amen.',
		english: 'Bless us, O Lord, and these thy gifts, which we are about to receive from thy bounty, through Christ our Lord. Amen.'
	},
	graceAfter: {
		name: 'Grace after meals',
		latin: 'Agimus tibi gratias, omnipotens Deus, pro universis beneficiis tuis, qui vivis et regnas in saecula saeculorum. Amen.',
		english: 'We give thee thanks, almighty God, for all thy benefits, who livest and reignest world without end. Amen.'
	},
	guardianAngel: {
		name: 'Prayer to the guardian angel',
		latin: 'Angele Dei, qui custos es mei, me tibi commissum pietate superna, illumina, custodi, rege et guberna. Amen.',
		english: "Angel of God, my guardian dear, to whom God's love commits me here, ever this day be at my side, to light and guard, to rule and guide. Amen."
	},
	benedictus: { name: 'The Benedictus (Song of Zachary, sung at morning prayer)', ref: 'Luke 1:68' },
	morningPsalm: { name: 'A morning psalm', ref: 'Psalms 5:4' },
	magnificat: { name: 'The Magnificat (Song of Mary, sung at evening prayer, Vespers)', latin: 'Magnificat anima mea Dominum, et exsultavit spiritus meus in Deo salutari meo.', ref: 'Luke 1:46-48' },
	phosHilaron: {
		name: 'Phos Hilaron (the lamp-lighting hymn, 3rd century, sung as the candles are lit at dusk)',
		english: 'Hail, gladdening Light, of his pure glory poured, who is the immortal Father, heavenly, blest, holiest of holies, Jesus Christ our Lord!'
	},
	teLucis: {
		name: 'Te lucis ante terminum (the night hymn of Compline)',
		latin: 'Te lucis ante terminum, rerum Creator, poscimus, ut pro tua clementia sis praesul et custodia.',
		english: 'To thee before the close of day, Creator of the world, we pray, that with thy wonted favour thou wouldst be our guard and keeper now.'
	},
	nuncDimittis: { name: 'The Nunc Dimittis (Song of Simeon, sung at night prayer, Compline)', latin: 'Nunc dimittis servum tuum, Domine, secundum verbum tuum in pace.', ref: 'Luke 2:29-30' },
	salveRegina: {
		name: 'Salve Regina (11th century, sung to end the day)',
		latin: 'Salve, Regina, mater misericordiae, vita, dulcedo, et spes nostra, salve. Ad te clamamus exsules filii Hevae. Ad te suspiramus, gementes et flentes in hac lacrimarum valle.',
		english: 'Hail, holy Queen, Mother of mercy, our life, our sweetness and our hope. To thee do we cry, poor banished children of Eve; to thee do we send up our sighs, mourning and weeping in this valley of tears.'
	},
	nightPsalm: { name: 'A night psalm', ref: 'Psalms 4:9' },
	teDeum: {
		name: 'Te Deum (4th century hymn of thanksgiving)',
		latin: 'Te Deum laudamus: te Dominum confitemur. Te aeternum Patrem omnis terra veneratur.',
		english: 'We praise thee, O God: we acknowledge thee to be the Lord. All the earth doth worship thee, the Father everlasting.'
	},
	veniCreator: {
		name: 'Veni Creator Spiritus (9th century, sung before study or a task)',
		latin: 'Veni, Creator Spiritus, mentes tuorum visita, imple superna gratia, quae tu creasti pectora.',
		english: 'Come, Holy Ghost, Creator, come, from thy bright heavenly throne; come, take possession of our souls, and make them all thine own.'
	},
	ubiCaritas: {
		name: 'Ubi caritas (an old chant)',
		latin: 'Ubi caritas et amor, Deus ibi est.',
		english: 'Where charity and love are, God is there.'
	},
	kyrie: { name: 'Kyrie', latin: 'Kyrie eleison. Christe eleison. Kyrie eleison.', english: 'Lord, have mercy. Christ, have mercy. Lord, have mercy.' },
	requiem: {
		name: 'Eternal rest (for the dead)',
		latin: 'Requiem aeternam dona eis, Domine, et lux perpetua luceat eis. Requiescant in pace. Amen.',
		english: 'Eternal rest grant unto them, O Lord, and let perpetual light shine upon them. May they rest in peace. Amen.'
	},
	blessing: { name: 'The old blessing of Aaron (a blessing to give someone)', ref: 'Numbers 6:24-26' },
	journey: { name: 'A blessing for someone setting out', ref: 'Psalms 120:7-8' }
} satisfies Record<string, Prayer>;
type PrayerId = keyof typeof PRAYERS;

// --- What fits the moment ---

/** Common moments: words that point to them, and hand-picked passages and prayers for them. */
const THEMES: { words: RegExp; refs: string[]; prayers?: PrayerId[]; search: string }[] = [
	{ words: /\b(afraid|scared|fear|frighten|terrif|anxious|anxiety|nervous|worr(y|ied)|panic)/i, refs: ['Isaias 41:10', 'John 14:27', 'Psalms 22:4', 'Matthew 6:34'], prayers: ['guardianAngel'], search: 'fear afraid troubled' },
	{ words: /\b(sad|cry|cried|crying|tears|grie(f|ve)|depress|heartbr|hurt inside|miserable|down today)/i, refs: ['Psalms 33:19', 'Matthew 5:5', 'Psalms 146:3', 'Psalms 29:6'], prayers: ['salveRegina'], search: 'sorrow weep comfort mourn' },
	{ words: /\b(lonely|alone|no one|nobody|left out|miss you|abandon)/i, refs: ['John 14:18', 'Ecclesiastes 4:9-10', 'Isaias 43:2'], search: 'alone forsake comfort' },
	{ words: /\b(tired|exhausted|weary|burn(ed|t) out|overwork|can'?t go on|so much work)/i, refs: ['Matthew 11:28-29', 'Isaias 40:31', 'Psalms 54:23'], search: 'weary rest labour refresh' },
	{ words: /\b(love|loving|in love|crush|feelings for)/i, refs: ['1 Corinthians 13:4-7', '1 John 4:7-8', 'Canticle of Canticles 8:6-7'], prayers: ['ubiCaritas'], search: 'love charity heart' },
	{ words: /\b(friend|friendship|together|companion)/i, refs: ['Ecclesiasticus 6:14-16', 'Proverbs 17:17', 'John 15:13', 'Psalms 132:1'], prayers: ['ubiCaritas'], search: 'friend faithful together' },
	{ words: /\b(sorry|apolog|forgive|my fault|regret|ashamed|guilt|sin(ned)?)\b/i, refs: ['Colossians 3:13', 'Ephesians 4:32', 'Psalms 50:12', 'Luke 15:7'], prayers: ['kyrie'], search: 'forgive mercy sin penance' },
	{ words: /\b(thank|grateful|gratitude|blessed)/i, refs: ['Psalms 117:1', '1 Thessalonians 5:18'], prayers: ['teDeum'], search: 'thanks give praise' },
	{ words: /\b(happy|glad|joy|excited|wonderful|celebrat|great news)/i, refs: ['Philippians 4:4', 'Proverbs 15:13', 'Ecclesiasticus 30:23'], prayers: ['teDeum'], search: 'joy rejoice glad' },
	{ words: /\b(sick|ill|fever|cold|injur|wound|hospital|pain|hurts?)\b/i, refs: ['Psalms 146:3', 'James 5:16'], search: 'heal sick health' },
	{ words: /\b(die|died|death|dead|funeral|passed away|grave)\b/i, refs: ['John 11:25-26', 'Apocalypse 21:4'], prayers: ['requiem'], search: 'death life resurrection' },
	{ words: /\b(angry|mad at|furious|annoyed|fight|argu(e|ment)|quarrel)/i, refs: ['Proverbs 15:1', 'Matthew 5:9', 'Matthew 5:44'], search: 'anger wrath peace' },
	{ words: /\b(exam|test|study|studying|homework|work|job|task|mission|project)\b/i, refs: ['Colossians 3:23', 'Philippians 4:13', 'Proverbs 16:3'], prayers: ['veniCreator'], search: 'work labour wisdom' },
	{ words: /\b(brave|courage|strong|strength|battle|danger|fight(ing)?|gun|shoot)/i, refs: ['Josue 1:9', 'Psalms 26:14', 'Philippians 4:13'], prayers: ['guardianAngel'], search: 'courage strength strong' },
	{ words: /\b(hope|future|someday|wish|dream)\b/i, refs: ['Romans 15:13', 'Jeremias 29:11', 'Romans 12:12'], search: 'hope expect' },
	{ words: /\b(trust|believe|faith|doubt)\b/i, refs: ['Proverbs 3:5-6', 'Hebrews 11:1', 'Matthew 7:7'], search: 'faith trust believe' },
	{ words: /\b(cute|pretty|beautiful|gorgeous|lovely)\b/i, refs: ['Proverbs 31:30'], search: 'beauty vain favour' },
	{ words: /\b(tempt|kiss|date|alone together|stay the night|sneak out)/i, refs: ['Matthew 26:41', '1 Corinthians 10:13'], search: 'temptation watch pray' },
	{ words: /\b(stars?|sky|moon|sunset|sunrise|heavens?)\b/i, refs: ['Psalms 18:2', 'Psalms 8:4-5'], search: 'heavens stars glory' },
	{ words: /\b(flowers?|blossoms?|spring|garden|trees?|birds?|nature|beautiful day|nice weather)\b/i, refs: ['Canticle of Canticles 2:11-12', 'Matthew 6:28-29', 'Psalms 103:24'], search: 'flowers field works' },
	{ words: /\b(good morning|new day|this morning|woke up)\b/i, refs: ['Psalms 117:24', 'Lamentations 3:22-23'], search: 'morning day rejoice' },
	{ words: /\b(rain|storm|thunder|wind)\b/i, refs: ['Matthew 8:26'], search: 'storm wind rain' },
	{ words: /\b(goodbye|leaving|going away|journey|trip|travel|take care)/i, refs: ['Psalms 120:7-8', 'Numbers 6:24-26'], prayers: ['journey', 'blessing'], search: 'keep thee going' },
	{ words: /\b(bless me|blessing|pray for me|pray with me|a prayer)/i, refs: ['Numbers 6:24-26'], prayers: ['blessing', 'ourFather', 'hailMary'], search: 'bless pray' },
	{ words: /\b(hungry|food|eat|meal|bread|dinner|lunch|breakfast)\b/i, refs: ['Psalms 144:15-16', 'John 6:35'], search: 'bread meat food' },
	{ words: /\b(sleep|night|bed|dream)\b/i, refs: ['Psalms 4:9', 'Psalms 90:5-6'], search: 'sleep night rest' },
	{ words: /\b(time|change|season|birthday|years?)\b/i, refs: ['Ecclesiastes 3:1-8'], search: 'time season' }
];

/** The prayers of the hour, by the story's clock against the character's day. */
function prayersOfHour(c: Character, cal: Calendar): { when: string; prayers: PrayerId[] }[] {
	const h = storyHour(c, cal);
	if (h.asleep) return [];
	const t = h.minutes;
	const near = (at: number, before: number, after: number) => t >= at - before && t <= at + after;
	const out: { when: string; prayers: PrayerId[] }[] = [];
	if (near(h.wake, 0, 60)) out.push({ when: 'just up: morning prayer', prayers: ['cross', 'guardianAngel', 'benedictus', 'morningPsalm'] });
	if ([360, 720, 1080].some((a) => near(a, 10, 15))) out.push({ when: 'the Angelus bell', prayers: ['angelus', 'hailMary'] });
	for (const meal of h.meals) {
		if (near(meal, 20, 5)) out.push({ when: 'before a meal', prayers: ['graceBefore'] });
		if (near(meal + 30, 5, 20)) out.push({ when: 'after a meal', prayers: ['graceAfter'] });
	}
	if (h.dusk) out.push({ when: 'dusk, candles lit', prayers: ['phosHilaron', 'magnificat'] });
	if (near(h.sleep, 60, 0)) out.push({ when: 'before bed: night prayer', prayers: ['teLucis', 'nuncDimittis', 'salveRegina', 'nightPsalm'] });
	if (h.weekday === 0 && t >= 480 && t < 720) out.push({ when: 'Sunday, the day of Mass', prayers: ['gloria'] });
	return out;
}

// --- Keyword search over the whole Bible ---

const STOP = new Set(
	('the and of to in a that is for it as with his he be was all they them their this not but by from or are on him ' +
		'thee thou thy thine ye unto shall hath doth art hast shalt wilt upon which who whom me my i we our us you your ' +
		'have had so do did will say said saith also then there when what if an at no nor because therefore behold lord god ' +
		'man men one into out up came come went go her she let made make things thing yea now even before after over ' +
		'about just really very can could would should im its dont get got like know want okay ok oh hey yes yeah')
		.split(' ')
);

/** Lowercase word stems: old endings (loveth, givest) and plurals folded, so "loves" finds "loveth". */
const stems = (s: string) =>
	(s.toLowerCase().match(/[a-z]+/g) ?? [])
		.filter((w) => w.length > 2 && !STOP.has(w))
		.map((w) => w.replace(/(eth|est|ed|ing|es|s)$/, '').replace(/(.)\1$/, '$1'))
		.filter((w) => w.length > 2 && !STOP.has(w));

// Books worth quoting to someone: not the laws, the census lists or the genealogies.
const QUOTABLE = new Set([
	'Psalms', 'Proverbs', 'Ecclesiastes', 'Canticle of Canticles', 'Wisdom', 'Ecclesiasticus', 'Job', 'Isaias',
	'Jeremias', 'Lamentations', 'Tobias', 'Matthew', 'Mark', 'Luke', 'John', 'Romans', '1 Corinthians',
	'2 Corinthians', 'Galatians', 'Ephesians', 'Philippians', 'Colossians', '1 Thessalonians', '1 Timothy',
	'2 Timothy', 'Hebrews', 'James', '1 Peter', '1 John', 'Apocalypse'
]);

type Index = { refs: string[]; texts: string[]; lengths: number[]; postings: Map<string, [number, number][]>; average: number };
let index: Promise<Index> | null = null;

/** An inverted index of the quotable books' verses, built on first use (well under a second). */
const getIndex = () =>
	(index ??= books().then((all) => {
		const ix: Index = { refs: [], texts: [], lengths: [], postings: new Map(), average: 0 };
		for (const b of all) {
			if (!QUOTABLE.has(b.name)) continue;
			b.chapters.forEach((ch, ci) =>
				ch?.verses.forEach((v, vi) => {
					if (!v || v.length < 40 || v.length > 320) return;
					const doc = ix.refs.length;
					const words = stems(v);
					const counts = new Map<string, number>();
					for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
					for (const [w, n] of counts) {
						let list = ix.postings.get(w);
						if (!list) ix.postings.set(w, (list = []));
						list.push([doc, n]);
					}
					ix.refs.push(`${b.name} ${ci + 1}:${vi + 1}`);
					ix.texts.push(v);
					ix.lengths.push(words.length);
				})
			);
		}
		ix.average = ix.lengths.reduce((a, n) => a + n, 0) / ix.lengths.length;
		return ix;
	}));

/** The best-matching verses for some words (BM25), as references. */
async function search(query: string, count: number): Promise<string[]> {
	const ix = await getIndex();
	const scores = new Map<number, number>();
	for (const w of new Set(stems(query))) {
		const list = ix.postings.get(w);
		if (!list) continue;
		const idf = Math.log(1 + (ix.refs.length - list.length + 0.5) / (list.length + 0.5));
		for (const [doc, n] of list) {
			const tf = (n * 2.2) / (n + 1.2 * (0.25 + 0.75 * (ix.lengths[doc] / ix.average)));
			scores.set(doc, (scores.get(doc) ?? 0) + idf * tf);
		}
	}
	return [...scores]
		.sort((a, b) => b[1] - a[1])
		.slice(0, count)
		.map(([doc]) => ix.refs[doc]);
}

// --- The notes ---

const shown = async (id: PrayerId) => {
	const p: Prayer = PRAYERS[id];
	const english = p.ref !== undefined ? `${await passage(p.ref)} (${p.ref})` : p.english;
	return `- ${p.name}: ${p.latin ? `"${p.latin}" ` : ''}"${english}"`;
};

/**
 * The scripture notes for this turn: the prayers of the hour, and up to three passages and a prayer that fit what
 * the owner just said (`text`) or the scene (`reply`, the character's last words). Empty if nothing fits.
 */
export async function scriptureNotes(c: Character, cal: Calendar | null, text: string, reply: string): Promise<string> {
	const hour = cal ? prayersOfHour(c, cal) : [];
	const themes = THEMES.filter((t) => t.words.test(text));
	const scene = themes.length ? [] : THEMES.filter((t) => t.words.test(reply)).slice(0, 1);
	const picked = [...themes, ...scene].slice(0, 2);
	// Two from the closest topic, one from the next; the search only fills up a topic that matched (by itself,
	// on everyday words, it finds verses that share a word and nothing else).
	const refs = [...new Set(picked.flatMap((t, i) => t.refs.slice(0, i ? 1 : 2)))].slice(0, 3);
	if (picked.length && refs.length < 3) {
		const found = await search(`${text} ${picked.map((t) => t.search).join(' ')}`, 6);
		for (const r of found) if (refs.length < 3 && !refs.includes(r)) refs.push(r);
	}
	const passages = (await Promise.all(refs.map(async (r) => [r, await passage(r)] as const))).filter(([, t]) => t);
	const extra = [...new Set(picked.flatMap((t) => t.prayers ?? []))].filter((id) => !hour.some((h) => h.prayers.includes(id))).slice(0, 2);

	const lines: string[] = [];
	// At most three prayers of the hour, the first of each time first (an evening can be the Angelus and dusk).
	let room = 3;
	for (const h of hour) {
		const take = h.prayers.slice(0, Math.max(1, Math.min(room, hour.length > 1 ? 2 : 3)));
		if (room <= 0) break;
		room -= take.length;
		lines.push(`Prayers of the hour (${h.when}):`, ...(await Promise.all(take.map(shown))));
	}
	if (passages.length) lines.push('Passages that may fit:', ...passages.map(([r, t]) => `- ${r}: "${t}"`));
	if (extra.length) lines.push('Prayers that may fit:', ...(await Promise.all(extra.map(shown))));
	return lines.join('\n');
}

/** The fixed rules for using scripture, for the system prompt. */
export function scriptureRules(c: Character): string {
	return [
		`${c.name}'s Bible is the old Douay-Rheims (1582-1610), and ${c.name} prays the Church's old prayers and hymns,`,
		'in Latin and English. The story notes on the latest message list passages and prayers that fit the moment.',
		`- Quote scripture and prayers only from those notes, word for word, and name them simply ("the Psalms say",`,
		'  "as Saint Paul wrote"). Never make up a verse or misquote one; with none in the notes, speak in your own words.',
		`- Use them the way a devout person really does: mostly not at all. A short line when it truly fits (comfort,`,
		`  thanks, a blessing, a hymn hummed while lighting candles), at most one in a reply and not in most replies.`,
		`  Never preach at ${c.userName} or turn a talk into a sermon.`,
		`- The prayers of the hour are what ${c.name} does at that time: grace before eating, the Angelus bell, night`,
		`  prayer before bed. ${c.name} may pray them briefly on screen, mention them, or invite ${c.userName} to join.`,
		`- A blessing is a gift: ${c.name} may give one when ${c.userName} leaves, is in danger or asks for it.`
	].join('\n');
}
