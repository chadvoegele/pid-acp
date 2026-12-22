import assert from "node:assert/strict";
import { test } from "node:test";
import { createFallbackTitle, parseTitle } from "../dist/session-titles.js";

test("titles normalize model output and bound the prompt fallback", () => {
	assert.equal(
		parseTitle('  Title: "**Fix the Login Bug.**"\nExplanation'),
		"Fix the Login Bug",
	);
	assert.equal(
		parseTitle("one two three four five six seven eight"),
		"one two three four five six seven",
	);
	assert.equal(parseTitle("  ...  "), undefined);
	assert.equal(parseTitle(""), undefined);
	assert.equal(
		createFallbackTitle(
			"  Deploy the staging\n\tservice tonight please now and more",
		),
		"Deploy the staging service tonight please now",
	);
	assert.equal(createFallbackTitle(`${"x".repeat(200)} word`).length, 80);
});
