const assert = require("assert");
const { matchingRow, parseHarPage, pageMatchesAddress, pickUrlForAddress, sitemapUrlFromXml } = require("./har");

const PADDOCK = "9822 Paddock Park Dr, Houston, TX 77065";
const ETTA = "8919 Etta St, Houston, TX 77093";

function testHarMatchingRejectsWrongHome() {
  const rows = [
    {
      myurl: "/homedetail/8919-etta-st-houston-tx-77093/14916564",
      sqft: 9822,
      zip: "77065",
      query: PADDOCK,
    },
    {
      myurl: "/homedetail/9822-paddock-park-dr-houston-tx-77065/3512747",
      zip: "77065",
    },
  ];
  const paddock = matchingRow(PADDOCK, rows);
  assert.ok(paddock);
  assert.strictEqual(paddock.url, "https://www.har.com/homedetail/9822-paddock-park-dr-houston-tx-77065/3512747");

  const ettaOnly = matchingRow(PADDOCK, [rows[0]]);
  assert.strictEqual(ettaOnly, null);

  const echoed = matchingRow(ETTA, [{
    myurl: "/homedetail/1234-other-st-houston-tx-77093/1",
    address: ETTA,
    zip: "77093",
  }]);
  assert.strictEqual(echoed, null);
}

function testHarPageAddressCheck() {
  const html = "<html><body>9822 Paddock Park Dr HOUSTON TX 77065 ICE Cotality</body></html>";
  assert.strictEqual(pageMatchesAddress(html, PADDOCK), true);
  assert.strictEqual(pageMatchesAddress(html, ETTA), false);
  assert.strictEqual(
    pickUrlForAddress(PADDOCK, [
      "https://www.har.com/homedetail/8919-etta-st-houston-tx-77093/14916564",
      "https://www.har.com/homedetail/9822-paddock-park-dr-houston-tx-77065/3512747",
    ]),
    "https://www.har.com/homedetail/9822-paddock-park-dr-houston-tx-77065/3512747"
  );
}

function testHarParser() {
  const html = `
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "ICE Estimate",
      variableMeasured: [
        { name: "AVM", value: 262000, minValue: 225000, maxValue: 299000 },
        { name: "Confidence", value: 86 },
      ],
    })}</script>
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "Cotality Estimate",
      variableMeasured: [
        { name: "AVM", value: 271000, minValue: 253000, maxValue: 290000 },
        { name: "Confidence", value: 93 },
      ],
    })}</script>
    <p>2026 Assessed Value/Appraisal District: $254,082</p>
  `;
  const estimates = parseHarPage(html);
  assert.strictEqual(estimates[0].name, "ICE");
  assert.strictEqual(estimates[0].value, 262000);
  assert.strictEqual(estimates[1].value, 271000);
  assert.strictEqual(estimates[2].value, 254082);
  assert.strictEqual(estimates[2].year, 2026);
}

function testHarParserPrefersSubjectOverComparable() {
  const html = `
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "ICE Estimate",
      variableMeasured: [
        { name: "AVM", value: 331000, minValue: 281350, maxValue: 380650 },
        { name: "Confidence", value: 85 },
      ],
    })}</script>
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "Cotality Estimate",
      variableMeasured: [
        { name: "AVM", value: 346200, minValue: 317000, maxValue: 375500 },
        { name: "Confidence", value: 86 },
      ],
    })}</script>
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "Appraisal District",
      variableMeasured: [{ name: "AVM", value: 331793 }],
    })}</script>
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "ICE Estimate",
      variableMeasured: [
        { name: "AVM", value: 262000, minValue: 225000, maxValue: 299000 },
        { name: "Confidence", value: 86 },
      ],
    })}</script>
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Dataset",
      name: "Cotality Estimate",
      variableMeasured: [
        { name: "AVM", value: 271000, minValue: 253000, maxValue: 290000 },
        { name: "Confidence", value: 93 },
      ],
    })}</script>
    <p>December 2026 $262,000 $271,000</p>
    <p>Market Value $254,082</p>
    <p>9822 Paddock Park Dr HOUSTON TX 77065</p>
  `;
  const estimates = parseHarPage(html);
  assert.strictEqual(estimates[0].value, 262000);
  assert.strictEqual(estimates[0].low, 225000);
  assert.strictEqual(estimates[1].value, 271000);
  assert.strictEqual(estimates[2].value, 254082);
}

function testSitemapIdIsNotStreetNumber() {
  const xml = "<url><loc>https://www.har.com/homedetail/9822-paddock-park-dr-houston-tx-77065/3512747</loc></url>";
  assert.strictEqual(
    sitemapUrlFromXml(xml, PADDOCK),
    "https://www.har.com/homedetail/9822-paddock-park-dr-houston-tx-77065/3512747"
  );
  assert.strictEqual(sitemapUrlFromXml(xml, ETTA), null);
}

testHarMatchingRejectsWrongHome();
testHarPageAddressCheck();
testHarParser();
testHarParserPrefersSubjectOverComparable();
testSitemapIdIsNotStreetNumber();
process.stdout.write("source parser tests passed\n");
