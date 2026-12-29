const assert = require("assert");
const {
  parseHomebotEstimate,
  asksForSignup,
  previewIsLoading,
  previewMentionsAddress,
  suggestionMatchesAddress,
  pickHomebotSuggestion,
  homebotUnavailableError,
  homebotQuery,
  SIGNUP_ERROR,
  NO_ESTIMATE_ERROR,
} = require("./homebot");

const SUNSHADE = "2603 Sunshade Ct, Pearland, TX 77584";
const PADDOCK = "9822 Paddock Park Dr, Houston, TX 77065";

const LANDING_TEXT = `
Homebot
Understand your home's value
Add your street address...
Already have Homebot access?
Sign in with Email
Hi, I'm Matthew Villaflor with Serhant Texas, LLC. Please enjoy your free Homebot.
`;

const PREVIEW_TEXT = `
Homebot
PREVIEWING DIGEST FOR:
2603 Sunshade Ct
The estimated value of your home is
$613000
$613,000
That means the net worth of the home to you is
$613000
$575,249
Unlock your free report
Provided by Matthew Villaflor
Email Address
Go
`;

const LOADING_TEXT = `
Homebot
Loading...
© 2026 Homebot Inc. All rights reserved.
`;

const DETAILS_WALL_TEXT = `
Homebot
PREVIEWING DIGEST FOR: 1 Main St
Homebot is gathering more info on your home.
We're having a little trouble verifying some of the details for this address.
Have no fear, Matthew is on the case!
Provide us with a few details and we'll get to work on resolving your address:
First Name
Last Name
Email Address
Submit
`;

function testParsePreviewEstimate() {
  assert.strictEqual(parseHomebotEstimate(PREVIEW_TEXT), 613000);
  assert.strictEqual(
    parseHomebotEstimate("The estimated value of your home is $286,000"),
    286000
  );
  assert.strictEqual(parseHomebotEstimate(LOADING_TEXT), null);
  assert.strictEqual(parseHomebotEstimate(DETAILS_WALL_TEXT), null);
  assert.strictEqual(parseHomebotEstimate("Estimated value $613,000"), null);
  assert.strictEqual(parseHomebotEstimate("The estimated value of your home is $900"), null);
}

function testSignupDetectionIgnoresPermanentChrome() {
  assert.strictEqual(asksForSignup(LANDING_TEXT), false);
  assert.strictEqual(asksForSignup(PREVIEW_TEXT), false);
  assert.strictEqual(asksForSignup(LOADING_TEXT), false);
  assert.strictEqual(asksForSignup("No results\nAlready have Homebot access?\nSign in with Email"), false);
  assert.strictEqual(asksForSignup(DETAILS_WALL_TEXT), true);
  assert.strictEqual(asksForSignup("Sign up to see your home value. Email Address"), true);
}

function testPreviewWaitingStates() {
  assert.strictEqual(previewIsLoading(""), true);
  assert.strictEqual(previewIsLoading("Loading..."), true);
  assert.strictEqual(previewIsLoading(LOADING_TEXT), true);
  assert.strictEqual(previewIsLoading(PREVIEW_TEXT), false);
  assert.strictEqual(previewIsLoading(DETAILS_WALL_TEXT), false);
  assert.strictEqual(previewMentionsAddress(PREVIEW_TEXT, SUNSHADE), true);
  assert.strictEqual(previewMentionsAddress(PREVIEW_TEXT, PADDOCK), false);
  assert.strictEqual(
    previewMentionsAddress("PREVIEWING DIGEST FOR:\nSunshade Ct\nThe estimated value of your home is $613,000", SUNSHADE),
    true
  );
}

function testSuggestionMatching() {
  assert.strictEqual(homebotQuery("2603 SUNSHADE CT, PEARLAND Texas 77584"), SUNSHADE);
  assert.strictEqual(homebotQuery("9822 Paddock Park Drive, Houston, TX 77065"), PADDOCK);

  assert.strictEqual(
    suggestionMatchesAddress("2603 Sunshade Ct, Pearland, TX 77584", SUNSHADE),
    true
  );
  assert.strictEqual(
    suggestionMatchesAddress("2603 Sunshade Court, Pearland, TX", "2603 Sunshade Ct, Pearland, TX 77584"),
    true
  );
  assert.strictEqual(
    suggestionMatchesAddress("9822 Paddock Park Dr, Houston, TX 77065", "9822 Paddock Park Drive Houston TX 77065"),
    true
  );
  assert.strictEqual(
    suggestionMatchesAddress("13739 Ortega Ln, Houston, TX 77083", "13739 Ortega Ln, Houston, TX 77083"),
    true
  );
  assert.strictEqual(
    suggestionMatchesAddress("13739 Ortega Ln, Houston, TX", "13739 Ortega Ln, Houston, TX 77083"),
    true
  );
  assert.strictEqual(
    pickHomebotSuggestion("13739 Ortega Ln, Houston, TX 77083", ["13739 Ortega Ln, Houston, TX 77083"]),
    0
  );
  assert.strictEqual(
    suggestionMatchesAddress("2603 Sunshade Ct, Pearland, TX 77584", PADDOCK),
    false
  );
  assert.strictEqual(
    suggestionMatchesAddress("8919 Etta St, Houston, TX 77093", PADDOCK),
    false
  );
  assert.strictEqual(
    suggestionMatchesAddress("2603 Sunshade Ct, Pearland, TX 77065", SUNSHADE),
    false
  );
  assert.strictEqual(
    suggestionMatchesAddress("904 Kern St Unit C, Houston, TX 77009", "904 Kern St Unit C, Houston, TX 77009"),
    true
  );
  assert.strictEqual(
    suggestionMatchesAddress("904 Kern St, Houston, TX 77009", "904 Kern St Unit C, Houston, TX 77009"),
    false
  );
  assert.strictEqual(
    suggestionMatchesAddress("904 Kern St Unit D, Houston, TX 77009", "904 Kern St Unit C, Houston, TX 77009"),
    false
  );
}

function testPickSuggestionPrefersSameHouse() {
  const rows = [
    "2601 Sunshade Ct, Pearland, TX 77584",
    "2603 Sunshade Ct, Pearland, TX 77584",
    "2603 Sunshade Ct, Houston, TX 77065",
  ];
  assert.strictEqual(pickHomebotSuggestion(SUNSHADE, rows), 1);
  assert.strictEqual(
    pickHomebotSuggestion(SUNSHADE, ["2603 Sunshade Ct, Pearland, TX", "1111 Other St, Pearland, TX 77584"]),
    0
  );
  assert.strictEqual(
    pickHomebotSuggestion("1 Main St, Houston, TX 77002", [
      "1 Main St # 562, Houston, TX 77002",
      "1 Main St, Houston, TX 77002",
    ]),
    1
  );
  assert.strictEqual(pickHomebotSuggestion(SUNSHADE, ["8919 Etta St, Houston, TX 77093"]), -1);
}

function testErrorReporting() {
  assert.strictEqual(
    homebotUnavailableError({
      pageText: LANDING_TEXT,
      previewText: LOADING_TEXT,
      previewAppeared: true,
    }),
    NO_ESTIMATE_ERROR
  );
  assert.strictEqual(
    homebotUnavailableError({
      pageText: LANDING_TEXT + "\nNo results",
      previewAppeared: false,
    }),
    NO_ESTIMATE_ERROR
  );
  assert.strictEqual(
    homebotUnavailableError({
      pageText: LANDING_TEXT,
      previewText: DETAILS_WALL_TEXT,
      previewAppeared: true,
    }),
    SIGNUP_ERROR
  );
  assert.strictEqual(
    homebotUnavailableError({
      pageText: "Sign up to see your estimate. Email Address Submit",
      previewAppeared: false,
    }),
    SIGNUP_ERROR
  );
  assert.strictEqual(
    homebotUnavailableError({
      previewText: PREVIEW_TEXT,
      previewAppeared: true,
    }),
    null
  );
}

testParsePreviewEstimate();
testSignupDetectionIgnoresPermanentChrome();
testPreviewWaitingStates();
testSuggestionMatching();
testPickSuggestionPrefersSameHouse();
testErrorReporting();
process.stdout.write("homebot parser tests passed\n");
