// Where a body offset sits relative to the start tag around it, answered without rescanning
// the tag for every offset. A body that reflects a value hundreds of times inside one long
// script or tag would otherwise be rescanned from the last "<" once per occurrence, which is
// quadratic and, in Caido's QuickJS runtime, takes seconds on a large page.

export type TagPosition = "quoted" | "unquoted" | "tag" | "text";

type Quote = '"' | "'" | "" | null;

// The reading of one start tag so far. `at`/`state` record where the state changes:
// state(pos) is the last state whose `at` is <= pos, after reading body[start+1 .. pos-1].
interface TagScan {
	at: number[];
	state: TagPosition[];
	next: number;
	quote: Quote;
	done: boolean;
}

const GT = 62; // ">"
const EQ = 61; // "="
const DQ = 34; // '"'
const SQ = 39; // "'"
const SLASH = 47; // "/"

/** True for the characters a JS regex `\s` matches. */
export function isJsSpace(c: number): boolean {
	if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
	if (c < 160) return false;
	return c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028
		|| c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

function isAsciiLetter(c: number): boolean {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

export class TagPositions {
	private readonly body: string;
	private ltOffsets?: number[];
	private readonly scans = new Map<number, TagScan>();

	constructor(body: string) {
		this.body = body;
	}

	/** Offset of the last "<" at or before `pos`, or -1. */
	lastLt(pos: number): number {
		const lts = this.lts();
		let lo = 0;
		let hi = lts.length - 1;
		let found = -1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if ((lts[mid] as number) <= pos) {
				found = lts[mid] as number;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return found;
	}

	/**
	 * Classifies body[pos] relative to the enclosing start tag: inside a quoted or unquoted
	 * attribute value, elsewhere in the tag (names/whitespace), or outside any tag (text).
	 */
	positionAt(pos: number): TagPosition {
		const tagStart = this.lastLt(pos);
		if (tagStart === -1 || !isAsciiLetter(this.body.charCodeAt(tagStart + 1))) return "text";
		let scan = this.scans.get(tagStart);
		if (!scan) {
			scan = { at: [tagStart], state: ["tag"], next: tagStart + 1, quote: null, done: false };
			this.scans.set(tagStart, scan);
		}
		while (!scan.done && scan.next < pos) this.step(scan, pos);
		return TagPositions.stateAt(scan, pos);
	}

	/**
	 * Where body[pos] sits when it is in a tag outside any attribute value: the tag name
	 * ("<VAL", "<x-VAL", "</VAL>"), the start of an attribute name ("<a VAL"), a later part
	 * of one ("<a data-VAL"), or none of these.
	 */
	namePositionAt(pos: number): "tagName" | "attrNameStart" | "attrNamePartial" | undefined {
		const body = this.body;
		const tagStart = this.lastLt(pos);
		// An end tag name ("</VAL>") is a tag name too: "x><svg onload=...>" breaks out of it.
		if (tagStart !== -1 && body.charCodeAt(tagStart + 1) === SLASH && this.endTagNameUpTo(tagStart + 2, pos)) {
			return "tagName";
		}
		if (this.positionAt(pos) !== "tag") return undefined;
		for (let i = tagStart + 1; i < pos; i++) {
			const c = body.charCodeAt(i);
			if (isJsSpace(c) || c === SLASH || c === GT) {
				const last = body.charCodeAt(pos - 1);
				return isJsSpace(last) || last === SLASH ? "attrNameStart" : "attrNamePartial";
			}
		}
		return "tagName";
	}

	// True when body[from .. to-1] is empty or reads as the start of a tag name: a letter,
	// then no whitespace, "/" or ">".
	private endTagNameUpTo(from: number, to: number): boolean {
		if (from >= to) return true;
		if (!isAsciiLetter(this.body.charCodeAt(from))) return false;
		for (let i = from + 1; i < to; i++) {
			const c = this.body.charCodeAt(i);
			if (isJsSpace(c) || c === SLASH || c === GT) return false;
		}
		return true;
	}

	private lts(): number[] {
		if (this.ltOffsets) return this.ltOffsets;
		const out: number[] = [];
		let i = this.body.indexOf("<");
		while (i !== -1) {
			out.push(i);
			i = this.body.indexOf("<", i + 1);
		}
		this.ltOffsets = out;
		return out;
	}

	private static stateAt(scan: TagScan, pos: number): TagPosition {
		let lo = 0;
		let hi = scan.at.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if ((scan.at[mid] as number) <= pos) lo = mid;
			else hi = mid - 1;
		}
		return scan.state[lo] as TagPosition;
	}

	private static record(scan: TagScan, at: number, state: TagPosition): void {
		if (scan.state[scan.state.length - 1] === state) return;
		scan.at.push(at);
		scan.state.push(state);
	}

	// Reads the tag from scan.next, recording state changes. Plain characters, which change
	// nothing, are skipped in one loop up to `limit`.
	private step(scan: TagScan, limit: number): void {
		const body = this.body;
		const i = scan.next;
		if (i >= body.length) {
			scan.done = true;
			return;
		}
		const quote = scan.quote;
		if (quote === '"' || quote === "'") {
			const close = body.indexOf(quote, i);
			if (close === -1) {
				scan.next = body.length;
				return;
			}
			scan.quote = null;
			TagPositions.record(scan, close + 1, "tag");
			scan.next = close + 1;
			return;
		}
		const c = body.charCodeAt(i);
		if (c === GT) {
			TagPositions.record(scan, i + 1, "text");
			scan.done = true;
		} else if (quote === "") {
			if (isJsSpace(c)) {
				scan.quote = null;
				TagPositions.record(scan, i + 1, "tag");
				scan.next = i + 1;
			} else {
				scan.next = this.skipUnquoted(i + 1, limit);
			}
		} else if (c === EQ) {
			this.readValueStart(scan, i);
		} else {
			scan.next = this.skipTagText(i + 1, limit);
		}
	}

	// First offset from `from` (below `limit`) of a character that ends an unquoted value.
	private skipUnquoted(from: number, limit: number): number {
		const body = this.body;
		let j = from;
		while (j < limit) {
			const c = body.charCodeAt(j);
			if (c === GT || isJsSpace(c)) break;
			j++;
		}
		return j;
	}

	// First offset from `from` (below `limit`) of a ">" or "=" outside a value.
	private skipTagText(from: number, limit: number): number {
		const body = this.body;
		let j = from;
		while (j < limit) {
			const c = body.charCodeAt(j);
			if (c === GT || c === EQ) break;
			j++;
		}
		return j;
	}

	// After "=" at `eq`: whitespace, then a quoted value or an unquoted one. Up to and
	// including the first non-space character, an offset reads as an unquoted value.
	private readValueStart(scan: TagScan, eq: number): void {
		const body = this.body;
		let j = eq + 1;
		while (j < body.length && isJsSpace(body.charCodeAt(j))) j++;
		TagPositions.record(scan, eq + 1, "unquoted");
		const q = body.charCodeAt(j);
		if (j < body.length && (q === DQ || q === SQ)) {
			scan.quote = q === DQ ? '"' : "'";
			TagPositions.record(scan, j + 1, "quoted");
			scan.next = j + 1;
		} else {
			scan.quote = "";
			scan.next = j;
		}
	}
}
