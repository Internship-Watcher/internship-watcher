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

test("a city must sit beside its state, not just share the listing with it", () => {
  const match = (query: string, place: string) => placeMatcher(query)!(place);
  assert.equal(match("New York, NY", "Buffalo, New York"), false);
  assert.equal(match("Portland, OR", "Portland, ME, Bend, OR"), false);
  for (const place of ["New York, NY", "New York, New York", "New York City, NY", "Boston, MA; New York, NY, United States"]) assert.equal(match("New York, NY", place), true, place);
  for (const place of ["New York City", "New York", "Chicago, New York City"]) assert.equal(match("New York, NY", place), true, place);
  assert.equal(match("Santa Clara, CA", "US, CA, Santa Clara"), true);
  for (const place of ["US-TX-Austin", "TX - Austin", "Austin, Tx", "Austin TX", "Austin, Texas, US"]) assert.equal(match("Austin, TX", place), true, place);
});

test("mixed-case state codes count after a comma, but ordinary words do not", () => {
  const match = (query: string, place: string) => placeMatcher(query)!(place);
  assert.equal(match("Texas", "Dallas, Tx"), true);
  assert.equal(match("Louisiana", "San Diego, La Jolla"), false);
  assert.equal(match("Indiana", "Hybrid in Boston"), false);
  assert.equal(match("sf", "SF Bay Area"), true);
});
