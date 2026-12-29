const assert = require("assert");
const {
  parseLoose,
  cacheKey,
  addressSlugs,
  slugMatchesAddress,
  streetVariants,
} = require("./address");

function testSuffixVariants() {
  assert.deepStrictEqual(streetVariants("2603 Sunshade Ct"), ["2603 Sunshade Ct", "2603 Sunshade Court"]);
  assert.deepStrictEqual(streetVariants("2603 Sunshade Court"), ["2603 Sunshade Ct", "2603 Sunshade Court"]);
  const slugs = addressSlugs("2603 Sunshade Ct, Pearland, TX 77584");
  assert.ok(slugs.includes("2603-sunshade-ct-pearland-tx-77584"));
  assert.ok(slugs.includes("2603-sunshade-court-pearland-tx-77584"));
}

function testSlugMatch() {
  const address = "9822 Paddock Park Dr, Houston, TX 77065";
  assert.strictEqual(slugMatchesAddress("9822-paddock-park-dr-houston-tx-77065", address), true);
  assert.strictEqual(slugMatchesAddress("9822-paddock-park-drive-houston-tx-77065", address), true);
  assert.strictEqual(slugMatchesAddress("8919-etta-st-houston-tx-77093", address), false);
  assert.strictEqual(slugMatchesAddress("9822-paddock-ct-houston-tx-77065", address), false);
  assert.strictEqual(
    slugMatchesAddress("8919-etta-st-houston-tx-77093", "8919 Etta St, Houston, TX 77093"),
    true
  );
}

function testCacheStillNormalizes() {
  assert.strictEqual(
    cacheKey("9515 Jaywood Drive Houston TX 77040"),
    cacheKey("9515 Jaywood Dr, Houston, TX 77040")
  );
  assert.ok(parseLoose("2603 Sunshade Court, Pearland, TX 77584"));
}

testSuffixVariants();
testSlugMatch();
testCacheStillNormalizes();
process.stdout.write("address tests passed\n");
