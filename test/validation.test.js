const { api, ok, setupBusiness } = require("./support/helpers.js");
const { inDatabase } = require("./support/database.js");

const unique = () => Math.random().toString(36).slice(2, 10);

describe("filters", () =>
{
    let business, names;
    beforeAll(async () =>
    {
        business = await setupBusiness("Filters");
        for(let [ name, amount ] of [ [ "2024", 0.1 ], [ "true", 2 ], [ "2024-01-01 report", 3 ], [ "007", 4 ] ])
            await business.post("2024-01-01", [ [ "expenses", amount ], [ "bank", -amount ] ], { name });
        names = async (query) => (await ok("GET", `/api/v1/businesses/${business.id}/documents?${query}`)).data.map(doc => doc.name).sort();
    });

    test("compare values by the type of the field", async () =>
    {
        for(let name of [ "2024", "true", "2024-01-01 report", "007" ])
            expect(await names(`name=${encodeURIComponent(name)}`)).toEqual([ name ]);
        expect(await names("ledger_transactions.amount=0.1")).toEqual([ "2024" ]);
        expect(await names("ledger_transactions.amount__gte=3&posted=true")).toEqual([ "007", "2024-01-01 report" ]);
        expect(await names(`base_ledger_transactions.account=${business.accounts.bank}&date__exists=true`)).toHaveLength(4);
        expect(await names("name__regex=^20")).toEqual([ "2024", "2024-01-01 report" ]);
    });

    test("accept lists", async () =>
    {
        expect(await names("name__in=2024,007,none")).toEqual([ "007", "2024" ]);
        expect(await names("name__nin=2024,007")).toEqual([ "2024-01-01 report", "true" ]);
        expect(await names("name__ne=2024")).toHaveLength(3);
    });

    test("work for fields added by the pipeline", async () =>
    {
        const rows = async (query) => (await ok("GET", `/api/v1/businesses/${business.id}/general-ledger?${query}`)).data;
        expect(await rows("amount=0.1")).toHaveLength(1);
        expect(await rows("account.display_number=2800")).toHaveLength(4);
        expect(await rows(`account._id=${business.accounts.bank}`)).toHaveLength(4);
    });
});

test("updates are validated", async () =>
{
    const business = await setupBusiness(), asset = await ok("POST", `/api/v1/businesses/${business.id}/assets`, { name: "Machine" });
    for(let [ path, body ] of [ [ `ledger-accounts/${business.accounts.bank}`, { type: "nonsense" } ], [ `assets/${asset._id}`, { name: "" } ] ])
        expect((await api("PATCH", `/api/v1/${path}`, body)).status).toBe(400);
    expect((await api("PATCH", `/api/v1/assets/${asset._id}`, { name: "Machine 2" })).status).toBe(200);
});

test("tax codes in use can neither be deleted nor renamed", async () =>
{
    const business = await setupBusiness(), { output } = business.taxCodes;
    const { _id } = (await ok("GET", `/api/v1/tax-codes?code=${output}`)).data[0], path = `/api/v1/tax-codes/${_id}`;
    await business.post("2026-01-01", [ [ "receivables", 10 ], [ "revenue", -10, { tax_code_base: output } ] ]);

    expect((await api("PATCH", path, { type: "nonsense" })).status).toBe(400);
    expect((await api("PATCH", path, { code: `other-${unique()}` })).status).toBe(409);
    expect((await api("PATCH", path, { code: output, description: "Output" })).status).toBe(200);
    expect((await api("DELETE", path)).status).toBe(409);

    const unused = await ok("POST", "/api/v1/tax-codes", { code: `unused-${unique()}`, type: "tax payable" });
    expect((await api("DELETE", `/api/v1/tax-codes/${unused._id}`)).status).toBe(200);
});

test("identities in use cannot be deleted", async () =>
{
    const business = await setupBusiness(), create = () => ok("POST", "/api/v1/organizations", { full_name: `Org ${unique()}` });
    const [ onDocument, onRecord, onAccount, owner, unused ] = await Promise.all(Array.from({ length: 5 }, create));
    await business.post("2026-01-01", [ [ "expenses", 1, { override_business_partner: onRecord._id } ], [ "bank", -1 ] ], { business_partner: onDocument._id });
    await ok("PATCH", `/api/v1/ledger-accounts/${business.accounts.bank}`, { business_partner: onAccount._id });
    await ok("PATCH", `/api/v1/businesses/${business.id}`, { owner: owner._id });

    for(let { _id } of [ onDocument, onRecord, onAccount, owner ])
        expect((await api("DELETE", `/api/v1/identities/${_id}`)).status).toBe(409);
    expect((await api("DELETE", `/api/v1/identities/${unused._id}`)).status).toBe(200);
});

test("the data check finds inconsistent records without changing them", async () =>
{
    const a = await setupBusiness("Check A"), b = await setupBusiness("Check B");
    const clean = await a.post("2026-01-01", [ [ "expenses", 1, { alternate_currency: "USD", alternate_currency_amount: 2 } ], [ "bank", -1 ] ]);

    const { broken, config, findings, unchanged } = await inDatabase(async ({ db, ObjectId, require }, { a, b, original }) =>
    {
        const id = (value) => new ObjectId(value), posting_date = new Date("2026-01-01"), documents = db.collection("documents");
        const open_item_allocations = [ { type: "cancelation", ledger_transaction: id(original), amount: -1 } ];
        const { insertedId: broken } = await documents.insertOne({ name: "broken", business: id(a.id), posted: true, business_partner: id(b.id), ledger_transactions: [
            { _id: id(), posting_date, account: id(b.accounts.bank), amount: 5, alternate_currency_amount: 2, open_item_allocations },
            { _id: id(), posting_date, account: id(a.accounts.bank), amount: -1, alternate_currency_amount: -2, open_item_allocations } ] });
        const { insertedId: config } = await documents.insertOne({ type: "app config", business: id(a.id), owned_by: id() });

        const read = async () => JSON.stringify(await documents.findOne({ _id: broken })), before = await read();
        const findings = Object.values(await require("./scripts/check-data.js").checkData(db)).map(items => items.join("\n"));
        const unchanged = await read() === before;
        await documents.deleteMany({ _id: { $in: [ broken, config ] } });
        return { broken, config, findings, unchanged };
    }, { a: { id: a.id, accounts: a.accounts }, b: { id: b.id, accounts: b.accounts }, original: clean.ledger_transactions[0]._id });

    for(let [ i, expected ] of [ broken, clean.ledger_transactions[0]._id, broken, b.accounts.bank, config, b.id ].entries())
        expect(findings[i]).toContain(expected);
    expect(findings.join()).not.toContain(`document ${clean._id}`);
    expect(unchanged).toBe(true);
});
