import { test } from "node:test";
import assert from "node:assert/strict";
import { placeMatcher } from "./places.ts";

const PLACES = ["Austin, TX", "Dallas, Texas, United States", "San Francisco, CA", "Los Angeles, California", "Toronto, Canada",
  "Chicago, IL", "Cambridge, MA", "Buffalo, NY", "New York, New York", "Remote"];
const found = (query: string) => PLACES.filter(place => placeMatcher(query)?.(place));

test("a state's name and its abbreviation find the same jobs", () => {
  for (const query of ["Texas", "TX", " tx "]) assert.deepEqual(found(query), ["Austin, TX", "Dallas, Texas, United States"], query);
  assert.deepEqual(found("new york"), found("NY"));
  assert.deepEqual(found("NY"), ["Buffalo, NY", "New York, New York"]);
});

test("California means only the state; CA also means Canada, never Chicago", () => {
  assert.deepEqual(found("california"), ["San Francisco, CA", "Los Angeles, California"]);
  assert.deepEqual(found("CA"), ["San Francisco, CA", "Los Angeles, California", "Toronto, Canada"]);
});

test("a city with a state matches either spelling of the state", () => {
  for (const query of ["Austin, Texas", "austin tx", "Austin, TX"]) assert.deepEqual(found(query), ["Austin, TX"], query);
  assert.deepEqual(found("Dallas, TX"), ["Dallas, Texas, United States"]);
});

test("city nicknames work, and other text is left to the caller", () => {
  assert.deepEqual(found("SF"), ["San Francisco, CA"]);
  assert.deepEqual(found("nyc"), ["New York, New York"]);
  for (const query of ["", "Cambridge", "remote", "Kansas City", "New York City"]) assert.equal(placeMatcher(query), null, query);
});
