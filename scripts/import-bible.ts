// Imports the Douay-Rheims Bible (New Testament 1582, Old Testament 1609-10, Challoner's revision) from Project
// Gutenberg's plain text (ebook #1581, public domain) into sources/douay-rheims.json for scripture.ts.
//
//   curl -L -o dr.txt https://www.gutenberg.org/cache/epub/1581/pg1581.txt
//   bun scripts/import-bible.ts dr.txt
//
// The text has "<Book> Chapter N" headings, then each verse as a paragraph "c:v. text"; other paragraphs are
// Challoner's notes and chapter summaries, which are skipped, except a psalm's Latin first words ("Dominus regit me.").
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

type Chapter = { incipit?: string; verses: string[] };
const books: { name: string; chapters: Chapter[] }[] = [];

const raw = readFileSync(process.argv[2], 'utf8').replace(/\r/g, '');
const start = raw.indexOf('Genesis Chapter 1\n');
const end = raw.indexOf('*** END OF THE PROJECT GUTENBERG');
const paragraphs = raw.slice(start, end).split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim());

let chapter: Chapter | null = null;
let afterHeading = 0;
for (const p of paragraphs) {
	const heading = p.match(/^(.+) Chapter (\d+)$/);
	if (heading) {
		const [, name, n] = heading;
		if (books.at(-1)?.name !== name) books.push({ name, chapters: [] });
		chapter = { verses: [] };
		books.at(-1)!.chapters[Number(n) - 1] = chapter;
		afterHeading = 0;
		continue;
	}
	afterHeading++;
	if (!chapter) continue;
	const verse = p.match(/^(\d+):(\d+)\. (.*)$/);
	if (verse) {
		// Lamentations and the acrostic psalms start verses with a Hebrew letter ("Heth."): not part of the text.
		const text = verse[3].replace(/^(Aleph|Beth|Gimel|Daleth|He|Vau|Zain|Heth|Teth|Jod|Caph|Lamed|Mem|Nun|Samech|Ain|Phe|Sade|Coph|Res|Sin|Tau)\. /, '');
		chapter.verses[Number(verse[2]) - 1] = text.replace(/\u2019/g, "'").replace(/[\u201c\u201d]/g, '"');
		continue;
	}
	// A psalm's Latin incipit is the first paragraph after its heading, a short line ending in a full stop.
	if (books.at(-1)!.name === 'Psalms' && afterHeading === 1 && p.length < 60) chapter.incipit = p.replace(/\.$/, '');
}

let verses = 0;
for (const b of books) for (const ch of b.chapters) verses += ch?.verses.filter(Boolean).length ?? 0;
mkdirSync('sources', { recursive: true });
writeFileSync('sources/douay-rheims.json', JSON.stringify({ name: 'Douay-Rheims Bible (Challoner)', books }));
console.log(`${books.length} books, ${verses} verses -> sources/douay-rheims.json`);
