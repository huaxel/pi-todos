/**
 * Property tests for the two hand-rolled pieces the example suite can only
 * sample: the front-matter scanner/serializer, and the lock.
 *
 * Every property states an observable contract rather than re-running the code:
 * parsing what we serialized returns the record, the brace scanner finds the
 * true end of an arbitrary JSON object, canonical ids re-canonicalize, and a
 * contended todo has at most one writer at a time.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
// The port must stay byte-for-byte faithful, so compare against the original.
import { fuzzyMatch as tuiFuzzyMatch } from "@earendil-works/pi-tui";
import {
	acquireLock,
	appendTodoText,
	buildTodoSearchText,
	claimTodoAssignment,
	deleteTodo,
	displayTodoId,
	fuzzyMatch,
	formatTodoId,
	normalizeTodoId,
	parseTodoContent,
	releaseTodoAssignment,
	searchTodos,
	serializeTodo,
	splitFrontMatter,
	updateTodo,
	validateTodoId,
	validateTodos,
	withTodoLock,
} from "./project-todo/store.mts";

const RUNS = 200;
const root = mkdtempSync(path.join(tmpdir(), "pi-todos-properties-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
let caseId = 0;
const freshDir = () => {
	const dir = path.join(root, `case-${caseId++}`);
	mkdirSync(dir, { recursive: true });
	return dir;
};
const check = (name) => console.log(`ok: ${name}`);
const isLocked = (outcome) =>
	typeof outcome === "object" && outcome !== null && "error" in outcome;

// Braces, quotes, escapes, and newlines are what a naive scanner gets wrong, so
// the alphabet keeps them frequent instead of letting random text drown them.
const NASTY = ["{", "}", '"', "\\", "\n", "\r\n", " ", "\t", "#", "-", "a", "Z", "\uFEFF"];
const charArb = fc.constantFrom(...NASTY);
const textArb = fc.array(charArb, { maxLength: 24 }).map((chars) => chars.join(""));
/** Any string with at least one non-whitespace character: no rejection filter. */
const nonBlankArb = fc
	.tuple(textArb, fc.constantFrom("a", "{", "}", '"'), textArb)
	.map(([before, middle, after]) => `${before}${middle}${after}`);

// A body as `serializeTodo` writes it: no leading newline, no trailing
// whitespace, and - because a todo file is line-terminated - one final "\n"
// when it is not empty. This is the domain of an exact round-trip.
const bodyArb = textArb.map((text) => text.replace(/^[\r\n]+/, "").replace(/\s+$/, ""));
const onDiskBodyArb = fc.tuple(bodyArb, fc.boolean()).map(([body, terminated]) => (body ? `${body}\n` : ""));
const hexArb = fc
	.array(fc.constantFrom(..."0123456789abcdef".split("")), { minLength: 8, maxLength: 8 })
	.map((chars) => chars.join(""));
const optionalText = fc.option(nonBlankArb, { nil: undefined });

const todoArb = fc.record({
	id: hexArb,
	title: textArb,
	tags: fc.array(textArb, { maxLength: 4 }),
	status: nonBlankArb,
	created_at: textArb,
	body: onDiskBodyArb,
	assigned_to_session: optionalText,
	updated_at: optionalText,
	due: optionalText,
});

/** The same record with a body that is not yet line-terminated. */
const editedTodoArb = fc.record({
	id: hexArb,
	title: textArb,
	tags: fc.array(textArb, { maxLength: 4 }),
	status: nonBlankArb,
	created_at: textArb,
	body: bodyArb,
	assigned_to_session: optionalText,
	updated_at: optionalText,
	due: optionalText,
});

// --- parser and serializer -------------------------------------------------

fc.assert(
	fc.property(todoArb, (todo) => {
		// Whatever the record holds - empty title, brace-heavy body, escaped tags -
		// serializing then parsing recovers it without loss or reinterpretation.
		// fast-check records have a null prototype; the parsed record is a literal.
		assert.deepEqual(parseTodoContent(serializeTodo(todo), todo.id), { ...todo });
	}),
	{ numRuns: RUNS },
);
check("serialize -> parse recovers every field, optional ones included");

fc.assert(
	fc.property(editedTodoArb, (todo) => {
		// Re-serializing a parsed record is a fixed point: however the body was
		// edited, writing it twice cannot produce two different files, so a stored
		// todo does not drift as it is rewritten.
		const once = serializeTodo(parseTodoContent(serializeTodo(todo), todo.id));
		const twice = serializeTodo(parseTodoContent(once, todo.id));
		assert.equal(twice, once);
	}),
	{ numRuns: RUNS },
);
check("serialization is a fixed point after one round-trip");

fc.assert(
	fc.property(fc.dictionary(textArb, fc.jsonValue(), { maxKeys: 6 }), bodyArb, (object, body) => {
		// The brace scanner must find the true end of an arbitrary JSON object whose
		// keys and values may contain braces, quotes, and escaped quotes. Compare
		// bytes, not parsed values: JSON itself cannot tell -0 from 0.
		const frontMatter = JSON.stringify(object);
		const split = splitFrontMatter(`${frontMatter}\n\n${body}\n`);
		assert.equal(split.frontMatter, frontMatter);
		assert.equal(split.body, body ? `${body}\n` : "");
	}),
	{ numRuns: RUNS },
);
check("splitFrontMatter isolates an arbitrary JSON object from the body after it");

fc.assert(
	fc.property(fc.array(charArb, { maxLength: 80 }).map((chars) => chars.join("")), (content) => {
		// Malformed files are ordinary input: the scanner reports "no front matter"
		// instead of throwing, looping, or inventing a prefix.
		const split = splitFrontMatter(content);
		assert.ok(content.replace(/^\uFEFF/, "").trimStart().startsWith(split.frontMatter));
		if (!split.frontMatter) assert.equal(split.body, content.replace(/^\uFEFF/, "").trimStart());
	}),
	{ numRuns: RUNS },
);
check("splitFrontMatter never throws and returns a real prefix of the file");

// --- ids -------------------------------------------------------------------

// Arbitrary text rarely lands on a valid id, so mix in the shape ids actually
// take: eight hex digits in either case, with the prefixes people copy around.
const mixedHexArb = fc
	.array(fc.constantFrom(..."0123456789abcdefABCDEF".split("")), { minLength: 8, maxLength: 8 })
	.map((chars) => chars.join(""));
const idCandidateArb = fc.oneof(
	fc.string(),
	mixedHexArb,
	fc
		.tuple(fc.constantFrom("", "TODO-", "todo-", "#", " #", " ", "\t"), mixedHexArb, fc.constantFrom("", " ", "\n"))
		.map(([prefix, hex, suffix]) => `${prefix}${hex}${suffix}`),
);

fc.assert(
	fc.property(mixedHexArb, (hex) => {
		// An id typed in either case with the usual prefix is accepted and stored
		// canonically, which is what makes two spellings the same todo.
		assert.deepEqual(validateTodoId(`TODO-${hex}`), { id: hex.toLowerCase() });
		assert.deepEqual(validateTodoId(hex.toUpperCase()), { id: hex.toLowerCase() });
	}),
	{ numRuns: RUNS },
);
check("ids are canonical however their hex digits are cased");

fc.assert(
	fc.property(idCandidateArb, (raw) => {
		const result = validateTodoId(raw);
		if ("error" in result) {
			assert.match(result.error, /Expected TODO-<hex>/);
			return;
		}
		// An accepted id is canonical and stays canonical when shown and re-read.
		assert.match(result.id, /^[a-f0-9]{8}$/);
		assert.deepEqual(validateTodoId(formatTodoId(result.id)), result);
		assert.equal(displayTodoId(displayTodoId(raw)), displayTodoId(raw));
		assert.equal(normalizeTodoId(formatTodoId(result.id)), result.id);
	}),
	{ numRuns: RUNS },
);
check("accepted ids are canonical, re-readable, and idempotent under display");

// --- search ----------------------------------------------------------------

/** Independent oracle: are the query's characters in order inside the text? */
const isSubsequence = (query, text) => {
	let index = 0;
	for (const character of text) {
		if (character === query[index]) index += 1;
	}
	return index === query.length;
};
/** The matcher also accepts digits/letters typed in the other order. */
const swapEnds = (query) => {
	const lettersFirst = query.match(/^([a-z]+)([0-9]+)$/);
	if (lettersFirst) return `${lettersFirst[2]}${lettersFirst[1]}`;
	const digitsFirst = query.match(/^([0-9]+)([a-z]+)$/);
	if (digitsFirst) return `${digitsFirst[2]}${digitsFirst[1]}`;
	return undefined;
};
const lowerTextArb = textArb.map((text) => text.toLowerCase());

fc.assert(
	fc.property(lowerTextArb, lowerTextArb, (query, text) => {
		// Acceptance is exactly "the query is a subsequence of the text" (or its
		// digits/letters order swapped). A matcher that over- or under-accepts makes
		// a search result wrong, which is the whole contract.
		const swapped = swapEnds(query);
		const expected = isSubsequence(query, text) || (swapped !== undefined && isSubsequence(swapped, text));
		assert.equal(fuzzyMatch(query, text).matches, expected, `${query} in ${text}`);
	}),
	{ numRuns: RUNS },
);
check("fuzzyMatch accepts exactly the subsequences of the text");

// At least two characters, so "contiguous" and "scattered" are different texts.
const queryArb = fc.tuple(lowerTextArb, lowerTextArb).map(([before, after]) => `${before}aa${after}`);

fc.assert(
	fc.property(lowerTextArb, lowerTextArb, (query, text) => {
		// Parity with the implementation this was ported from. If pi-tui changes its
		// scoring, this fails on purpose: the two must be updated together.
		assert.deepEqual(fuzzyMatch(query, text), tuiFuzzyMatch(query, text));
	}),
	{ numRuns: RUNS },
);
check("the ported matcher scores exactly like pi-tui's");

fc.assert(
	fc.property(queryArb, (query) => {
		// A contiguous hit always beats the same characters spread out, so "the
		// query as typed" ranks above "those letters somewhere in the text".
		const contiguous = fuzzyMatch(query, query);
		const scattered = fuzzyMatch(query, query.split("").join("xx"));
		assert.ok(contiguous.matches && scattered.matches);
		assert.ok(contiguous.score < scattered.score, `${query}: ${contiguous.score} vs ${scattered.score}`);
		// An exact hit is the best match there is for that text.
		assert.ok(contiguous.score < fuzzyMatch(query, `zz${query}zz`).score);
	}),
	{ numRuns: RUNS },
);
check("a contiguous match always outscores a scattered one");

fc.assert(
	fc.property(fc.array(todoArb, { maxLength: 5 }), textArb, (todos, query) => {
		const tokens = query.trim().split(/\s+/).filter(Boolean);
		const results = searchTodos(todos, query);
		const matchesAll = (todo) => tokens.every((token) => fuzzyMatch(token, buildTodoSearchText(todo)).matches);
		// Soundness: everything returned satisfies every token.
		for (const todo of results) assert.ok(matchesAll(todo));
		// Completeness: nothing that satisfies every token was dropped.
		assert.equal(results.length, todos.filter(matchesAll).length);
		// An empty query filters and reorders nothing.
		if (tokens.length === 0) assert.deepEqual(results, todos);
	}),
	{ numRuns: RUNS },
);
check("searchTodos returns exactly the todos that satisfy every token");

// --- locks -----------------------------------------------------------------

// fast-check returns a promise for async properties; without `await` the
// assertions below would run detached and never fail the suite.
await fc.assert(
	fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (writers) => {
		const dir = freshDir();
		const id = "abcdef01";
		let inside = 0;
		let peak = 0;
		const write = (session) =>
			withTodoLock(dir, id, { session }, async () => {
				inside += 1;
				peak = Math.max(peak, inside);
				// Yield, so an interleaved writer would overlap inside this section.
				await new Promise((resolve) => setTimeout(resolve, 1));
				inside -= 1;
			});
		const outcomes = await Promise.all(
			Array.from({ length: writers }, (_, index) => write(`w${index}`)),
		);

		assert.equal(peak, 1, "two writers entered the critical section at once");
		assert.equal(inside, 0, "the critical section was left unbalanced");
		// A concurrent loser is told the todo is locked, never silently skipped.
		for (const outcome of outcomes.filter(isLocked)) assert.match(outcome.error, /locked/);
		// Everyone got an answer, and every winner released what it took.
		assert.equal(outcomes.length, writers);
		assert.deepEqual(readdirSync(dir).filter((entry) => entry.endsWith(".lock")), []);
	}),
	{ numRuns: 25 },
);
check("concurrent writers never share the critical section and release their locks");

// A callback that throws must not leave the todo locked for the next writer.
{
	const dir = freshDir();
	const id = "abcdef02";
	let threw = false;
	try {
		await withTodoLock(dir, id, { session: "thrower" }, async () => {
			throw new Error("boom");
		});
	} catch (error) {
		threw = error instanceof Error && error.message === "boom";
	}
	assert.ok(threw, "the callback error propagates");
	assert.deepEqual(readdirSync(dir).filter((entry) => entry.endsWith(".lock")), []);
	const lock = await acquireLock(dir, id, { session: "after" });
	assert.equal(typeof lock, "function", "a later writer can still lock");
	if (typeof lock === "function") await lock();
	check("a throwing callback propagates and still releases the lock");
}

// --- mutations refuse what they cannot parse ---------------------------------

// Front matter the scanner cannot read. Three shapes, each unparseable by
// construction rather than by luck: text that does not open with `{` is never
// scanned for a JSON object, a `{` with no closing brace has no end, and a
// balanced object with a trailing comma is not JSON. Only the last shape reaches
// the `parseJsonObject` half of the guard, so it avoids quotes, which would leave
// a string open and make the scanner find no end instead.
const SIMPLE = [" ", "\t", "\n", "\r\n", ",", "#", "-", "a", "Z", "0", "9"];
const malformedTodoArb = fc
	.record({
		shape: fc.constantFrom("no-brace", "unterminated", "trailing-comma"),
		chars: fc.array(charArb, { maxLength: 24 }),
		simple: fc.array(fc.constantFrom(...SIMPLE), { maxLength: 24 }),
	})
	.map(({ shape, chars, simple }) => {
		const body = chars.join("").replace(/[{}]/g, "");
		if (shape === "no-brace") return { content: body, reachesJson: false };
		if (shape === "unterminated") return { content: `{${body}`, reachesJson: false };
		return { content: `{${simple.join("")},}`, reachesJson: true };
	});

const WRITES = [
	["update", (dir, id) => updateTodo(dir, id, { title: "renamed" }, { session: "writer" })],
	["append", (dir, id) => appendTodoText(dir, id, "more notes", { session: "writer" })],
	["claim", (dir, id) => claimTodoAssignment(dir, id, { session: "writer" })],
	["release", (dir, id) => releaseTodoAssignment(dir, id, { session: "writer" })],
	["close", (dir, id) => updateTodo(dir, id, { status: "closed" }, { session: "writer" })],
];

await fc.assert(
	fc.asyncProperty(malformedTodoArb, async ({ content, reachesJson }) => {
		const dir = freshDir();
		const id = "abcdef03";
		const file = path.join(dir, `${id}.md`);
		// Guard the generator itself: a case that happens to parse would test the
		// happy path, and a case that names a shape the scanner cannot reach would
		// leave half the guard unexercised.
		const { frontMatter } = splitFrontMatter(content);
		assert.equal(frontMatter !== "", reachesJson, `fixture shape is not what it claims: ${JSON.stringify(content)}`);
		let parsed = null;
		try {
			parsed = frontMatter ? JSON.parse(frontMatter) : null;
		} catch {
			parsed = null;
		}
		assert.equal(parsed, null, `fixture is not malformed: ${JSON.stringify(content)}`);
		writeFileSync(file, content);

		for (const [name, mutate] of WRITES) {
			const outcome = await mutate(dir, id);
			// Every writer reports the problem instead of writing it back.
			assert.ok(isLocked(outcome), `${name} accepted malformed front matter`);
			assert.match(outcome.error, /malformed front matter/, `${name}: ${outcome.error}`);
			// The file is byte-identical, so no title, tag, or creation date was blanked.
			assert.equal(readFileSync(file, "utf8"), content, `${name} rewrote the file`);
		}
		// A refused write leaves no lock behind.
		assert.deepEqual(
			readdirSync(dir).filter((entry) => entry.endsWith(".lock")),
			[],
		);
		// Deleting only renames the file, so it is the one mutation that may proceed:
		// it keeps the unreadable original intact in the trash instead of rewriting it.
		const deleted = await deleteTodo(dir, id, { session: "writer" });
		assert.ok(!isLocked(deleted), `delete refused malformed front matter: ${deleted?.error}`);
		assert.equal(existsSync(file), false);
		const trashed = readdirSync(path.join(dir, ".trash"));
		assert.equal(trashed.length, 1);
		assert.equal(readFileSync(path.join(dir, ".trash", trashed[0]), "utf8"), content);
	}),
	{ numRuns: 40 },
);
check("no write rewrites a file whose front matter it could not parse, and delete preserves it");

await fc.assert(
	fc.asyncProperty(malformedTodoArb, async ({ content }) => {
		const dir = freshDir();
		const id = "abcdef04";
		const file = path.join(dir, `${id}.md`);
		writeFileSync(file, content);

		const outcome = await validateTodos(dir, true);
		// Repair is the one writer allowed to touch such a file, and it says so.
		assert.equal(outcome.issues.length, 1);
		assert.equal(outcome.repaired, 1);
		assert.equal(outcome.issues.length - outcome.repaired, 0, "a repaired file is not reported as outstanding");

		// The rewritten file parses, which is what makes the other writers usable again.
		const repaired = readFileSync(file, "utf8");
		const { frontMatter } = splitFrontMatter(repaired);
		assert.notEqual(JSON.parse(frontMatter), null);

		// The unreadable original survives byte-for-byte in the backup directory.
		const backups = readdirSync(path.join(dir, ".trash", "backups"));
		assert.equal(backups.length, 1);
		assert.equal(readFileSync(path.join(dir, ".trash", "backups", backups[0]), "utf8"), content);

		// After repair the same mutation that was refused now goes through.
		const appended = await appendTodoText(dir, id, "after repair", { session: "writer" });
		assert.ok(!isLocked(appended), `append still refused a repaired file: ${appended?.error}`);
		assert.match(readFileSync(file, "utf8"), /after repair/);
	}),
	{ numRuns: 40 },
);
check("repair backs up the original and makes a malformed todo writable again");

console.log("\nALL PROPERTY TESTS PASSED");