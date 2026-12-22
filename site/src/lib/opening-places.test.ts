import test from "node:test";
import assert from "node:assert/strict";
import { openingPlaces } from "./opening-places.ts";

const at = (id: string, location: string) => ({ id, location });

test("openings in the same place share one entry however the place is written", () => {
  const places = openingPlaces([at("a", "SF"), at("b", "Austin, TX"), at("c", "San Francisco, CA, United States"),
    at("d", "San Francisco, California"), at("e", "Austin, TX, USA")]);
  assert.deepEqual(places.map(place => [place.location, place.openings.map(opening => opening.id)]),
    [["San Francisco, CA", ["a", "c", "d"]], ["Austin, TX", ["b", "e"]]]);
});

test("different places and unknown places stay apart", () => {
  const places = openingPlaces([at("a", "Portland, OR"), at("b", "Portland, ME"), at("c", ""), at("d", "Remote"), at("e", "Remote in USA"), at("f", "")]);
  assert.deepEqual(places.map(place => [place.location, place.openings.length]),
    [["Portland, OR", 1], ["Portland, ME", 1], ["Location unavailable", 2], ["Remote", 1], ["Remote in USA", 1]]);
});
