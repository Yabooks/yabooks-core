const { ok, cents, setupBusiness, unique } = require("./support/helpers.js");

// records with equal values of the field sorted by; ledger transactions have descending ids, so that their definite
// order differs from the one they were recorded in
const DAY = "2026-01-31", COUNT = 12;
let business;
beforeAll(async () =>
{
    business = await setupBusiness("Sorting business");

    let next = 0xffff;
    const id = () => ({ _id: business.id.slice(0, 20) + (next--).toString(16) });
    for(let i = 1; i <= COUNT; ++i)
        await business.post(DAY, [ [ "receivables", i, { ...id(), due_date: DAY } ], [ "revenue", -i, { ...id(), tax_code_base: business.taxCodes.output, tax_percent: 20 } ] ]);
});

// ids of all records, requested page by page
const pageThrough = async (path, field = "_id") =>
{
    const ids = [];
    for(let skip = 0, total = 1; skip < total; skip += 5)
    {
        const page = await ok("GET", `/api/v1/businesses/${business.id}/${path}${path.includes("?") ? "&" : "?"}skip=${skip}&limit=5`);
        total = page.total;
        ids.push(...page.data.map(record => record[field]));
    }
    return ids;
};

describe("records with equal values have a definite order across pages", () =>
{
    test.each([
        [ "open-items", COUNT, 1 ],
        [ "general-ledger?sort_asc=posting_date", 2 * COUNT, 1 ],
        [ "general-ledger?sort_desc=posting_date", 2 * COUNT, -1 ],
        [ "documents?sort_asc=date", COUNT, 1 ],
        [ "documents?sort_desc=date", COUNT, -1 ]
    ])("%s", async (path, total, direction) =>
    {
        const ids = await pageThrough(path), sorted = [ ...ids ].sort();
        expect(new Set(ids).size).toBe(total);
        expect(ids).toEqual(direction > 0 ? sorted : sorted.reverse());
    });
});

test("sorting by _id itself is possible", async () =>
{
    const ids = await pageThrough("documents?sort_desc=_id");
    expect(ids).toEqual([ ...ids ].sort().reverse());
});

// the responses of tax transactions hold no ids, but amounts tell the postings apart; the last one has the lowest id
describe("tax transactions of the same day have a definite order", () =>
{
    const amounts = Array.from({ length: COUNT }, (_, i) => (i - COUNT) * 100);

    test.each([
        [ "by default", "", amounts ],
        [ "sorted ascending", "&sort_asc=document_date", amounts ],
        [ "sorted descending", "&sort_desc=document_date", [ ...amounts ].reverse() ]
    ])("%s", async (_name, query, expected) =>
    {
        const path = `tax-transactions?tax_code=${business.taxCodes.output}${query}`;
        expect((await pageThrough(path, "amount")).map(cents)).toEqual(expected);
        expect((await ok("GET", `/api/v1/businesses/${business.id}/${path}`)).data[0]).not.toHaveProperty("_id");
    });
});

test("documents are listed without their thumbnails", async () =>
{
    const { data } = await ok("GET", `/api/v1/businesses/${business.id}/documents`);
    expect(data).toHaveLength(COUNT);
    for(let document of data)
        expect(document).not.toHaveProperty("thumbnail");
});

describe("lists without a sorting of their own have a definite order", () =>
{
    test.each([ [ "documents", COUNT ], [ "cost-ledger", COUNT ] ])("%s", async (path, total) =>
    {
        const ids = await pageThrough(path);
        expect(new Set(ids).size).toBe(total);
        expect(ids).toEqual([ ...ids ].sort());
    });

    test("tax balances", async () =>
    {
        const other = await setupBusiness("Tax balances business"), codes = [ "K", "C", "H", "A", "L", "E", "B", "J", "D", "I", "G", "F" ];
        for(let tax_sub_code_base of codes)
            await other.post(DAY, [ [ "bank", 1 ], [ "revenue", -1, { tax_code_base: other.taxCodes.output, tax_sub_code_base } ] ]);

        const listed = [];
        for(let skip = 0; skip < codes.length; skip += 5)
            listed.push(...(await ok("GET", `/api/v1/businesses/${other.id}/tax-balances?skip=${skip}&limit=5`)).data.map(row => row.tax_sub_code));
        expect(listed).toEqual([ ...codes ].sort());

        const { data: accounts } = await ok("GET", `/api/v1/businesses/${other.id}/tax-reconciliation`);
        expect(accounts).toHaveLength(1);
        expect(accounts[0].tax_codes).toHaveLength(codes.length);
    });
});

test("cost centers of the same number have a definite order", async () =>
{
    for(let i = 0; i < 6; ++i)
        await ok("POST", `/api/v1/businesses/${business.id}/cost-centers`, { display_number: "500", display_name: unique() });

    const ids = (await pageThrough("cost-centers")).slice(1); // the first one is number 100
    expect(new Set(ids).size).toBe(6);
    expect(ids).toEqual([ ...ids ].sort());
});
