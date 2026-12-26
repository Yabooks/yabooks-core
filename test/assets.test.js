const { ok, setupBusiness } = require("./support/helpers.js");

// postings of an asset on a single day, spread over several documents, some of them on an alternate ledger only
const DAY = "2026-01-31";
let asset;
beforeAll(async () =>
{
    const business = await setupBusiness("Asset business");
    asset = (await ok("POST", `/api/v1/businesses/${business.id}/assets`, { name: "Machine" }))._id;

    // descending ids, so that the order of the postings differs from the one they were recorded in
    let next = 0xffff;
    const prefix = asset.slice(0, 20);
    const fields = () => ({ _id: prefix + (next--).toString(16), asset, asset_alteration: "acquisition" });

    for(let i = 1; i <= 6; ++i)
        await business.post(DAY, [ [ "expenses", i, fields() ], [ "bank", -i, fields() ] ]);
    for(let i = 1; i <= 3; ++i)
        await business.post(DAY, [ [ "expenses", i, { ...fields(), alternate_ledger: "ifrs" } ], [ "equity", -i, { ...fields(), alternate_ledger: "ifrs" } ] ]);
});

describe("general ledger of an asset", () =>
{
    test.each([ [ "main ledger", "", 12 ], [ "alternate ledger", "/ifrs", 18 ] ])("lists postings of the same day in a definite order across pages (%s)", async (_name, ledger, total) =>
    {
        const ids = [];
        for(let skip = 0; skip < total; skip += 5)
        {
            const page = await ok("GET", `/api/v1/assets/${asset}/general-ledger${ledger}?skip=${skip}&limit=5`);
            expect(page.total).toBe(total);
            ids.push(...page.data.map(entry => entry._id));
        }

        expect(new Set(ids).size).toBe(total);
        expect(ids).toEqual([ ...ids ].sort());
    });
});
