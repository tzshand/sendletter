import { register } from "node:module";

register("./resolve-ts.mjs", import.meta.url);

// The suite runs with toner pricing on (its tests price by ink); tests/flat.test.mts turns it off.
process.env.SENDLETTER_INK_PRICING ??= "1";
