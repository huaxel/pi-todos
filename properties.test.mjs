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
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import {
	acquireLock,
	displayTodoId,
	formatTodoId,
	normalizeTodoId,
	parseTodoContent,
	serializeTodo,
	splitFrontMatter,
	validateTodoId,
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

console.log("\nALL PROPERTY TESTS PASSED");
