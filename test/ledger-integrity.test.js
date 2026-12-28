const { api, ok, cents, request, createUser, setupBusiness, byNumber } = require("./support/helpers.js");

const balances = async (business) => byNumber((await ok("GET", `/api/v1/businesses/${business.id}/general-ledger-balances`)).data);
const openItems = async (business) => (await ok("GET", `/api/v1/businesses/${business.id}/open-items`)).data.map(item => [ item.document_id, cents(item.open_amount) ]);
const onTx = (doc, tx, action, body) => api("POST", `/api/v1/documents/${doc._id}/ledger-transactions/${tx._id}/${action}`, body);
const patch = (doc, body) => api("PATCH", `/api/v1/documents/${doc._id}`, body);

describe("posting a document", () =>
{
    test.each([ "true", 1, "yes" ])("by posted: %j cannot get around the balance check", async (posted) =>
    {
        const business = await setupBusiness();
        const lines = [ [ "bank", 100 ], [ "revenue", -1 ] ], draft = await business.post("2026-05-01", lines, { posted: false });
        expect((await patch(draft, { posted })).status).toBe(400);
        expect((await patch(draft, { posted: true })).status).toBe(400);
        await expect(business.post("2026-05-01", lines, { posted })).rejects.toThrow(/400/);
        expect(await balances(business)).toEqual({});
    });

    test("cannot lose concurrent changes", async () =>
    {
        const business = await setupBusiness(), lines = [ [ "expenses", 100 ], [ "bank", -100 ] ];
        const doc = await business.post("2026-01-01", lines);
        const results = await Promise.all(Array.from({ length: 6 }, () => onTx(doc, doc.ledger_transactions[0], "cancel", { posting_date: "2026-01-02" })));
        expect(results.filter(res => res.status === 200)).toHaveLength(1);
        expect(results.every(res => [ 200, 400, 409 ].includes(res.status))).toBe(true);
        expect(await balances(business)).toEqual({ "2800": 0, "7000": 0 });

        // subsequent changes are no conflict
        for(let name of [ "a", "b" ])
            expect((await patch(doc, { name, posted: true })).status).toBe(200);
    });
});

describe("tax data in a locked period", () =>
{
    let business, doc, report;
    beforeAll(async () =>
    {
        business = await setupBusiness();
        const { output } = business.taxCodes, usd = { alternate_currency: "USD" };
        doc = await business.post("2026-01-10", [
            [ "receivables", 120 ],
            [ "revenue", -100, { tax_code_base: output, tax_percent: 20, business_partner_tax_number: "ATU1", ...usd, alternate_currency_amount: -110 } ],
            [ "outputVat", -20, { tax_code: output, tax_percent: 20, ...usd, alternate_currency_amount: -22 } ]
        ]);
        report = () => ok("GET", `/api/v1/businesses/${business.id}/tax-balances?until=2026-01-31`);
        await ok("PATCH", `/api/v1/businesses/${business.id}`, { locked_until: "2026-01-31" });
    });

    const changed = (i, change) => doc.ledger_transactions.map((tx, j) => i === j ? { ...tx, ...change } : tx);

    test.each([ [ 1, { tax_code_base: null } ], [ 2, { tax_code: undefined } ], [ 2, { tax_percent: 10 } ], [ 1, { alternate_currency_amount: -200 } ],
        [ 1, { alternate_currency: "CHF" } ], [ 1, { business_partner_tax_number: "ATU2" } ] ])("cannot be changed: %i %j", async (i, change) =>
    {
        const before = await report();
        expect((await patch(doc, { posted: true, ledger_transactions: changed(i, change) })).status).toBe(403);
        for(let [ field, value ] of Object.entries(change))
            expect((await patch(doc, { [`ledger_transactions.${i}.${field}`]: value ?? null })).status).toBe(403);
        expect(await report()).toEqual(before);
    });

    test("does not keep other fields from being changed", async () =>
    {
        expect((await patch(doc, { posted: true, ledger_transactions: changed(1, { text: "corrected", tax_percent: "20.0" }) })).status).toBe(200);
    });
});

describe("references to other businesses", () =>
{
    let a, b, clerk, asset, foreign;
    beforeAll(async () =>
    {
        a = await setupBusiness("References A");
        b = await setupBusiness("References B");
        asset = await ok("POST", `/api/v1/businesses/${b.id}/assets`, { name: "Machine" });
        foreign = (await b.post("2026-01-01", [ [ "receivables", 10 ], [ "revenue", -10 ] ])).ledger_transactions[0]._id;
        clerk = await createUser([ [ `business::${a.id}`, "documents", "write" ], [ `business::${a.id}`, "general-ledger", "record" ] ]);
    });

    const lines = (first = {}) => [ { posting_date: "2026-01-01", account: a.accounts.expenses, amount: 5, ...first }, { posting_date: "2026-01-01", account: a.accounts.bank, amount: -5 } ];
    const cases = () => [
        { account: b.accounts.expenses }, { asset: asset._id, asset_alteration: "acquisition" }, { override_default_cost_center: b.costCenter },
        { accrual_of: foreign }, { open_item_allocations: [ { ledger_transaction: foreign, type: "payment", amount: 5 } ] }
    ];

    test("are refused, whether posted or not", async () =>
    {
        const create = (body) => request(clerk.token, "POST", `/api/v1/businesses/${a.id}/documents`, body);
        for(let posted of [ true, false ])
            for(let first of cases())
                expect([ first, (await create({ posted, ledger_transactions: lines(first) })).status ]).toEqual([ first, 400 ]);
        expect((await create({ cost_transactions: [ { cost_center: b.costCenter, value: 1 } ] })).status).toBe(400);
        expect(cents((await ok("GET", `/api/v1/assets/${asset._id}/book-value`)).book_value)).toBe(0);

        const doc = (await create({ posted: true, ledger_transactions: lines(), cost_transactions: [ { cost_center: a.costCenter, value: 1 } ] })).body;
        const change = (body) => request(clerk.token, "PATCH", `/api/v1/documents/${doc._id}`, body);
        for(let first of cases())
            expect((await change({ posted: true, ledger_transactions: lines(first) })).status).toBe(400);
        expect((await change({ "ledger_transactions.0.asset": asset._id })).status).toBe(400);
        expect((await change({ "cost_transactions.0.cost_center": b.costCenter })).status).toBe(400);
        expect((await change({ "cost_transactions.999999999": { cost_center: b.costCenter, value: 1 } })).status).toBe(400);
        expect((await patch(doc, { business: b.id })).status).toBe(400); // accounts would not belong to it
        expect((await change({ name: "fine", posted: true, ledger_transactions: lines() })).status).toBe(200);
    });
});

describe("canceling", () =>
{
    test("reverses foreign currencies in tax reports", async () =>
    {
        const business = await setupBusiness(), { output } = business.taxCodes;
        const usd = (alternate_currency_amount) => ({ tax_percent: 20, alternate_currency: "USD", alternate_currency_amount });
        const doc = await business.post("2026-01-10", [ [ "receivables", 120 ], [ "revenue", -100, { tax_code_base: output, ...usd("-110.123") } ], [ "outputVat", -20, { tax_code: output, ...usd(-22) } ] ]);
        expect((await onTx(doc, doc.ledger_transactions[0], "cancel", { posting_date: "2026-01-11" })).status).toBe(200);

        for(let currency of [ "EUR", "USD" ])
            for(let row of (await ok("GET", `/api/v1/businesses/${business.id}/tax-balances?currency=${currency}`)).data)
                expect([ cents(row.tax), cents(row.tax_base) ].map(Math.abs)).toEqual([ 0, 0 ]);
    });

    test("a payment opens the invoice again", async () =>
    {
        const business = await setupBusiness();
        const invoice = await business.post("2026-01-01", [ [ "receivables", 100 ], [ "revenue", -100 ] ]);
        const pay = (amount, rest = 0) => business.post("2026-01-05", [ [ "bank", amount + rest ], [ "receivables", -amount - rest,
            { open_item_allocations: [ { ledger_transaction: invoice.ledger_transactions[0]._id, type: "payment", amount: -amount } ] } ] ]);

        const payment = await pay(100);
        expect(await openItems(business)).toEqual([]);
        await onTx(payment, payment.ledger_transactions[0], "cancel", { posting_date: "2026-01-06" });
        expect(await openItems(business)).toEqual([ [ invoice._id, 10000 ] ]);

        const excess = await pay(100, 20); // 20 more than invoiced
        expect(await openItems(business)).toEqual([ [ excess._id, -2000 ] ]);
        await onTx(excess, excess.ledger_transactions[0], "cancel", { posting_date: "2026-01-06" });
        expect(await openItems(business)).toEqual([ [ invoice._id, 10000 ] ]);
    });

    test("an accrued posting is possible once its accruals are canceled, even on the same day", async () =>
    {
        const business = await setupBusiness();
        const doc = await business.post("2026-01-01", [ [ "expenses", 100 ], [ "bank", -100 ] ]), [ original ] = doc.ledger_transactions;
        const { body: accruals } = await onTx(doc, original, "accrue", { account: business.accounts.prepaid, from: "2026-01", to: "2026-02" });

        expect((await onTx(doc, original, "cancel", { posting_date: "2026-01-01" })).status).toBe(400);
        for(let day of [ "2026-01-31", "2026-02-28" ])
            expect((await onTx(doc, accruals.find(tx => tx.posting_date === day), "cancel", { posting_date: "2026-01-01" })).status).toBe(200);
        expect((await onTx(doc, original, "cancel", { posting_date: "2026-01-01" })).status).toBe(200);
        expect(await balances(business)).toEqual({ "2800": 0, "2900": 0, "7000": 0 });
        expect((await onTx(doc, original, "cancel", { posting_date: "2026-01-01" })).status).toBe(400);
    });
});

test("no more than the open amount can be transferred", async () =>
{
    const business = await setupBusiness();
    const invoice = await business.post("2026-01-01", [ [ "receivables", 100 ], [ "revenue", -100 ] ]), [ tx ] = invoice.ledger_transactions;
    await business.post("2026-01-05", [ [ "bank", 30 ], [ "receivables", -30, { open_item_allocations: [ { ledger_transaction: tx._id, type: "payment", amount: -30 } ] } ] ]);
    const transfer = (amount) => onTx(invoice, tx, "transfer", { account: business.accounts.payables, posting_date: "2026-02-01", amount });

    for(let amount of [ 100, 70.01, -10, 0 ])
        expect((await transfer(amount)).status).toBe(400);
    expect((await transfer(20)).status).toBe(200);
    expect((await transfer()).body.map(record => cents(record.amount))).toEqual([ -5000, 5000 ]);
    expect((await transfer()).status).toBe(400);
});

test("accruals need real months and a reasonable period", async () =>
{
    const business = await setupBusiness(), doc = await business.post("2026-01-01", [ [ "expenses", 100 ], [ "bank", -100 ] ]);
    for(let [ from, to ] of [ [ "2026-13", "2027-01" ], [ "2026-00", "2026-03" ], [ "2026-01", "2026-13" ], [ "2026-01", "9999-12" ] ])
        expect((await onTx(doc, doc.ledger_transactions[0], "accrue", { account: business.accounts.prepaid, from, to })).status).toBe(400);
});

test("tax transactions name the business partner", async () =>
{
    const business = await setupBusiness(), { output } = business.taxCodes;
    const [ partner, other ] = [ await ok("POST", "/api/v1/organizations", { full_name: "Partner Ltd" }), await ok("POST", "/api/v1/organizations", { full_name: "Other Ltd" }) ];
    await business.post("2026-01-10", [ [ "receivables", 24 ], [ "revenue", -10, { tax_code_base: output, tax_percent: 20 } ], [ "revenue", -10, { tax_code_base: output, tax_percent: 20, override_business_partner: other._id } ],
        [ "outputVat", -4, { tax_code: output, tax_percent: 20 } ] ], { business_partner: partner._id });
    const { data } = await ok("GET", `/api/v1/businesses/${business.id}/tax-transactions?tax_code=${output}`);
    expect(data.map(row => row.business_partner_name).sort()).toEqual([ "Other Ltd", "Partner Ltd", "Partner Ltd" ]);
});
