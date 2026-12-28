// API tests of locks per ledger, consolidations and consolidated balances; they run against the real server and an in-memory
// MongoDB of their own, both started here, as they need a user whose permissions are assigned while testing
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server"), { fork } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { locksOf, lockedUntilOf, assertChangeAllowed, PeriodLockError } = require("../services/period-lock.js");

const PASSWORD = "yabooks-test", LEDGER = "Group";
let mongo, server, baseUrl, dataDir, output = "";
const tokens = {};

beforeAll(async () =>
{
    mongo = await MongoMemoryServer.create({ binary: { version: "7.0.14" } });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "yabooks-test-"));

    server = fork(path.join(__dirname, "support", "consolidation-server.js"), [ PASSWORD ], {
        cwd: path.join(__dirname, ".."), stdio: [ "ignore", "pipe", "pipe", "ipc" ],
        env: { ...process.env, MONGODB_URI: mongo.getUri("yabooks"), JWT_SECRET: "test", persistent_data_dir: dataDir, PORT: "", port: "0" }
    });
    for(let stream of [ server.stdout, server.stderr ])
        stream.on("data", chunk => output += chunk);

    const { port } = await new Promise((resolve, reject) =>
    {
        server.once("message", resolve);
        server.once("exit", code => reject(new Error(`server exited with code ${code}: ${output}`)));
    });
    baseUrl = `http://localhost:${port}`;

    for(let user of [ "admin", "limited" ])
        tokens[user] = (await ok("POST", "/api/v1/session", { email: `${user}@yabooks.test`, password: PASSWORD }, null)).user_token;
});

afterAll(async () =>
{
    server?.kill();
    await mongo?.stop();
    if(dataDir)
        fs.rmSync(dataDir, { recursive: true, force: true });
});

const api = async (method, url, body, as = "admin") =>
{
    const res = await fetch(baseUrl + url, { method, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "content-type": "application/json", ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) } });
    const text = await res.text();

    // not res.json(), whose objects have other prototypes than those of the jest sandbox, which strict deepEqual() refuses
    let json = null;
    try { json = JSON.parse(text); }
    catch(x) { /* not JSON */ }

    return { status: res.status, body: json };
};

const ok = async (method, url, body, as) =>
{
    const res = await api(method, url, body, as);
    assert.equal(res.status, 200, `${method} ${url}: ${JSON.stringify(res.body)}`);
    return res.body;
};

const amount = (value) => Math.round(parseFloat(value?.$numberDecimal ?? value) * 100) / 100;

const CHART = { bank: [ "assets", "2800" ], investment: [ "assets", "0900" ], goodwill: [ "assets", "0150" ], receivables: [ "assets", "2000" ],
    payables: [ "liabilities", "3300" ], equity: [ "equity", "9000" ], minority: [ "equity", "9100" ], revenue: [ "revenues", "4000" ], expenses: [ "expenses", "7000" ] };

// creates a business with a chart of accounts; post(day, { account: amount }, ledger, posted) records a document
const setupBusiness = async (name, currency = "EUR", chart = CHART) =>
{
    const owner = await ok("POST", "/api/v1/organizations", { full_name: `${name} owner` });
    const { _id: id } = await ok("POST", `/api/v1/identities/${owner._id}/businesses`, { name, default_currency: currency });

    const accounts = {};
    for(let [ key, [ type, display_number, more ] ] of Object.entries(chart))
        accounts[key] = (await ok("POST", `/api/v1/businesses/${id}/ledger-accounts`, { type, display_number, display_name: `${name} ${key}`, ...more }))._id;

    const post = (posting_date, lines, alternate_ledger, posted = true) => api("POST", `/api/v1/businesses/${id}/documents`, { posted,
        ledger_transactions: Object.entries(lines).map(([ key, amount ]) => ({ posting_date, account: accounts[key], amount, alternate_ledger })) });

    return { id, name, accounts, post, load: () => ok("GET", `/api/v1/businesses/${id}`) };
};

const consolidate = (parent, subsidiary, fields = {}) => api("POST", `/api/v1/businesses/${parent.id}/consolidations`,
    { alternate_ledger: LEDGER, subsidiary: subsidiary.id, share: 100, valid_from: "2025-01-01", ...fields });
const lock = (business, locked_until, query = "", as) => api("PUT", `/api/v1/businesses/${business.id}/alternate-ledgers/${LEDGER}/lock${query}`, { locked_until }, as);
const balances = (business, query = "?from=2025-01-01&until=2025-12-31", as) => api("GET", `/api/v1/businesses/${business.id}/consolidated-balances/${LEDGER}${query}`, undefined, as);
const row = (res, number, type) => res.body.data.find(row => row.display_number === number && (!type || row.type === type));
const sumOf = (res, field) => amount(res.body.data.reduce((sum, row) => sum + amount(row[field]), 0));
const locksOfBusiness = async (business) =>
{
    const locks = locksOf(await business.load());
    return [ locks.default, lockedUntilOf(locks, LEDGER) ];
};

describe("period lock rules per ledger", () =>
{
    const locks = locksOf({ locked_until: "2025-12-31", alternate_ledger_locks: [ { ledger: "Group", locked_until: "2024-12-31" }, { ledger: "Open" } ] });
    const doc = (alternate_ledger, amount = 1, day = "2025-06-30") => ({ business: "b", posted: true, ledger_transactions: [
        { posting_date: day, account: "a", amount, alternate_ledger }, { posting_date: day, account: "b", amount: -amount, alternate_ledger } ] });
    const change = (before, after) => assertChangeAllowed(before, after, async () => locks);

    test("a ledger without a lock of its own follows locked_until", () =>
    {
        assert.equal(lockedUntilOf(locks), "2025-12-31");
        assert.equal(lockedUntilOf(locks, "Other"), "2025-12-31");
        assert.equal(lockedUntilOf(locks, "Group"), "2024-12-31");
        assert.equal(lockedUntilOf(locks, "Open"), null);
    });

    test("only postings of the locked ledger are refused", async () =>
    {
        await assert.rejects(change(null, doc(undefined)), PeriodLockError);
        await assert.rejects(change(null, doc("Other")), PeriodLockError);
        await change(null, doc("Group"));
        await change(null, doc("Open"));
        await change(doc("Group", 1), doc("Group", 2));
        await assert.rejects(change(doc("Group", 1, "2024-06-30"), doc("Group", 2, "2024-06-30")), PeriodLockError);
        await assert.rejects(change(doc("Other", 1), doc("Other", 2)), PeriodLockError);
    });

    test("moving a posting from a locked ledger to an open one is refused", async () =>
        await assert.rejects(change(doc(undefined), doc("Open")), PeriodLockError));
});

describe("consolidated balances", () =>
{
    test("sums up businesses and consolidation entries, with minority interests and pre-acquisition results", async () =>
    {
        const parent = await setupBusiness("P1"), subsidiary = await setupBusiness("S1");
        await parent.post("2024-06-30", { bank: 1000, equity: -1000 });
        await parent.post("2025-07-01", { investment: 500, bank: -500 });
        await subsidiary.post("2024-06-30", { bank: 400, equity: -400 });
        await subsidiary.post("2025-03-31", { bank: 30, revenue: -30 }); // before the acquisition
        await subsidiary.post("2025-08-31", { bank: 50, revenue: -50 });
        await subsidiary.post("2026-01-31", { bank: 999, revenue: -999 }); // after the period

        assert.equal((await consolidate(parent, subsidiary, { share: 80, valid_from: "2025-07-01" })).status, 200);
        assert.equal((await parent.post("2025-07-01", { equity: 430, goodwill: 156, investment: -500, minority: -86 }, LEDGER)).status, 200);

        const res = await balances(parent);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const closing = (number) => amount(amount(row(res, number).balance) + amount(row(res, number).balance_before));

        assert.equal(closing("0900"), 0); // investment eliminated
        assert.equal(closing("0150"), 156);
        assert.equal(closing("9100"), -86);
        assert.equal(closing("2800"), 980);
        assert.equal(amount(row(res, "4000").balance), -50);
        assert.equal(amount(row(res, "4000").balance_before), -30);
        assert.equal(sumOf(res, "balance") + sumOf(res, "balance_before"), 0);

        const bank = row(res, "2800");
        assert.equal(bank.display_name, "P1 bank");
        assert.deepEqual(bank.businesses.map(entry => entry.business), [ parent.id, subsidiary.id ]);
        assert.equal(amount(row(res, "0900").adjustments), -500);
        assert.deepEqual(res.body.businesses.map(entry => [ entry.name, entry.included ]), [ [ "P1", true ], [ "S1", true ] ]);
    });

    test("supports proportional and equity method, indirect subsidiaries and group account numbers", async () =>
    {
        const [ parent, middle, joint, associate ] = [ await setupBusiness("P2"), await setupBusiness("M2"),
            await setupBusiness("J2", "EUR", { bank: [ "assets", "1111", { group_display_number: "2800" } ], equity: CHART.equity }), await setupBusiness("A2") ];
        for(let business of [ parent, middle, joint, associate ])
            await business.post("2025-02-01", { bank: 100, equity: -100 });

        assert.equal((await consolidate(parent, middle)).status, 200);
        assert.equal((await consolidate(middle, joint, { method: "proportional", share: 50 })).status, 200);
        assert.equal((await consolidate(parent, associate, { method: "equity", share: 25 })).status, 200);

        const res = await balances(parent);
        assert.equal(amount(row(res, "2800").balance), 250);
        assert.equal(row(res, "1111"), undefined);
        assert.deepEqual(res.body.businesses.map(entry => [ entry.name, entry.factor, entry.included ]).toSorted(),
            [ [ "A2", 1, false ], [ "J2", .5, true ], [ "M2", 1, true ], [ "P2", 1, true ] ]);
    });

    test("keeps postings of a subsidiary until it left, across changes of the share", async () =>
    {
        const parent = await setupBusiness("P3"), subsidiary = await setupBusiness("S3");
        await consolidate(parent, subsidiary, { share: 80, valid_from: "2025-01-01", valid_to: "2025-06-30" });
        await consolidate(parent, subsidiary, { share: 90, valid_from: "2025-07-01", valid_to: "2025-09-30" });
        for(let day of [ "2025-03-31", "2025-09-30", "2025-10-01" ])
            await subsidiary.post(day, { bank: 10, revenue: -10 });

        const res = await balances(parent);
        assert.equal(amount(row(res, "4000").balance), -20); // the first half year is no result from before the acquisition
        assert.deepEqual(res.body.warnings.map(warning => warning.code), [ "subsidiary-left" ]);
    });

    test("the transactions of an account add up to its balance", async () =>
    {
        const [ parent, subsidiary, associate ] = [ await setupBusiness("P9"), await setupBusiness("S9", "EUR",
            { ...CHART, bank: [ "assets", "1111", { group_display_number: "2800" } ] }), await setupBusiness("A9") ];
        await consolidate(parent, subsidiary, { valid_from: "2025-03-01", valid_to: "2025-09-30" });
        await consolidate(parent, associate, { method: "equity", share: 25 });
        for(let business of [ parent, subsidiary, associate ])
            for(let day of [ "2024-12-31", "2025-02-01", "2025-03-01", "2025-09-30", "2025-10-01", "2026-01-01" ])
                await business.post(day, { bank: 10, revenue: -10 });
        await parent.post("2025-05-01", { bank: 5, revenue: -5 }, LEDGER);
        await parent.post("2025-05-01", { bank: 7, revenue: -7 }, "Other");
        await parent.post("2025-05-01", { bank: 9, revenue: -9 }, LEDGER, false);

        const query = "?from=2025-01-01&until=2025-12-31";
        const ledger = (more, as) => api("GET", `/api/v1/businesses/${parent.id}/consolidated-ledger/${LEDGER}${query}${more}`, undefined, as);
        const res = await balances(parent, query);
        for(let [ number, type ] of [ [ "2800", "assets" ], [ "4000", "revenues" ] ])
        {
            const { status, body } = await ledger(`&display_number=${number}&type=${type}`);
            assert.equal(status, 200, JSON.stringify(body));
            assert.equal(body.total, 7);
            assert.equal(amount(body.data.reduce((sum, entry) => sum + amount(entry.amount), 0)), amount(row(res, number).balance));
            assert.deepEqual([ ...new Set(body.data.map(entry => entry.business)) ].toSorted(), [ parent.id, subsidiary.id ].toSorted());
        }

        assert.equal((await ledger("&display_number=1111")).body.total, 0);
        assert.equal((await ledger("&limit=2")).body.data.length, 2);
        assert.equal((await ledger("", "limited")).status, 403);
        assert.equal((await api("GET", `/api/v1/businesses/${parent.id}/consolidated-ledger/Unknown`)).status, 404);
    });

    test("warns about drafts and conflicting account types, refuses other currencies", async () =>
    {
        const parent = await setupBusiness("P4"), subsidiary = await setupBusiness("S4", "EUR", { ...CHART, bank: [ "liabilities", "2800" ] });
        const foreign = await setupBusiness("F4", "USD");
        await parent.post("2025-02-01", { bank: 100, equity: -100 });
        await subsidiary.post("2025-02-01", { bank: -5, equity: 5 });
        await subsidiary.post("2025-02-01", { bank: -5, equity: 5 }, undefined, false);
        await consolidate(parent, subsidiary);

        const res = await balances(parent);
        assert.equal(amount(row(res, "2800", "assets").balance), 100);
        assert.equal(amount(row(res, "2800", "liabilities").balance), -5);
        assert.deepEqual(res.body.warnings.map(warning => warning.code).toSorted(), [ "account-type-conflict", "unposted-documents" ]);

        await consolidate(parent, foreign);
        assert.equal((await balances(parent)).status, 400);
        assert.equal((await api("GET", `/api/v1/businesses/${parent.id}/consolidated-balances/Typo`)).status, 404);
        assert.equal((await balances(parent, "?from=2025-12-31&until=2025-01-01")).status, 400);
    });

    test("returns more accounts than the usual page size", async () =>
    {
        const chart = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [ `a${i}`, [ "assets", String(1000 + i) ] ]));
        const parent = await setupBusiness("P5", "EUR", { ...chart, equity: CHART.equity });
        await parent.post("2025-02-01", { ...Object.fromEntries(Object.keys(chart).map(key => [ key, 1 ])), equity: -120 });
        await consolidate(parent, await setupBusiness("S5"));
        assert.equal((await balances(parent)).body.data.length, 121);
    });
});

describe("consolidations", () =>
{
    test("refuses overlaps, circles and invalid values", async () =>
    {
        const a = await setupBusiness("A6"), b = await setupBusiness("B6"), c = await setupBusiness("C6");
        assert.equal((await consolidate(a, b)).status, 200);
        assert.equal((await consolidate(b, c)).status, 200);
        assert.equal((await consolidate(a, b, { valid_from: "2026-01-01" })).status, 400);
        assert.equal((await consolidate(a, b, { valid_from: "2026-01-01" })).body.code, "overlapping.open-ended");
        assert.equal((await consolidate(c, a)).status, 400);
        assert.equal((await consolidate(c, a)).body.code, "circular");
        assert.equal((await consolidate(a, a)).status, 400);
        assert.equal((await consolidate(a, c, { share: 0 })).status, 400);
        assert.equal((await consolidate(a, c, { share: 101 })).status, 400);
        assert.equal((await consolidate(a, c, { valid_from: "2025-02-01", valid_to: "2025-01-01" })).status, 400);
        assert.equal((await consolidate(a, c, { method: "other" })).status, 400);

        // consolidated directly and indirectly
        assert.equal((await consolidate(a, c)).status, 200);
        assert.equal((await balances(a)).status, 409);
    });

    test("cannot be changed for a locked period, not even by force", async () =>
    {
        const parent = await setupBusiness("P7"), subsidiary = await setupBusiness("S7"), another = await setupBusiness("T7");
        const { body: { _id } } = await consolidate(parent, subsidiary, { share: 80 });
        assert.equal((await lock(parent, "2025-12-31")).status, 200);

        const patch = (body) => api("PATCH", `/api/v1/consolidations/${_id}?force=true`, body);
        assert.equal((await patch({ share: 90 })).status, 403);
        assert.equal((await patch({ method: "equity" })).status, 403);
        assert.equal((await patch({ valid_from: "2025-02-01" })).status, 403);
        assert.equal((await patch({ valid_to: "2025-12-30" })).status, 403);
        assert.equal((await patch({ subsidiary: another.id })).status, 400);
        assert.equal((await api("DELETE", `/api/v1/consolidations/${_id}?force=true`)).status, 403);
        const refused = await consolidate(parent, another, { valid_from: "2025-12-31" });
        assert.equal(refused.status, 403);
        assert.deepEqual([ refused.body.code, refused.body.alternate_ledger, refused.body.locked_until ], [ "period-locked", LEDGER, "2025-12-31" ]);

        assert.equal((await patch({ valid_to: "2025-12-31" })).status, 200);
        assert.equal((await consolidate(parent, subsidiary, { share: 90, valid_from: "2026-01-01" })).status, 200);
        assert.equal((await patch({ valid_to: null })).status, 400); // would overlap

        const { body: { data } } = await api("GET", `/api/v1/businesses/${parent.id}/consolidations`);
        assert.deepEqual(data.map(entry => [ entry.subsidiary.name, amount(entry.share), entry.valid_from, entry.valid_to ?? null ]),
            [ [ "S7", 80, "2025-01-01", "2025-12-31" ], [ "S7", 90, "2026-01-01", null ] ]);

        assert.equal((await lock(parent, null)).status, 200);
        assert.equal((await patch({ share: 85 })).status, 200);
        assert.equal((await api("DELETE", `/api/v1/consolidations/${_id}`)).status, 200);
    });

    test("protects the businesses taking part from being deleted", async () =>
    {
        const [ parent, subsidiary ] = [ await setupBusiness("P8", "EUR", {}), await setupBusiness("S8", "EUR", {}) ];
        await consolidate(parent, subsidiary);
        assert.equal((await api("DELETE", `/api/v1/businesses/${subsidiary.id}`)).status, 409);
    });
});

describe("locking the consolidation ledger", () =>
{
    test("also locks direct and indirect subsidiaries, but never moves a lock back", async () =>
    {
        const [ parent, middle, leaf, left, later, equity ] = await Promise.all([ "P9", "M9", "L9", "X9", "N9", "E9" ].map(name => setupBusiness(name)));
        await consolidate(parent, middle);
        await consolidate(middle, leaf);
        await consolidate(parent, left, { valid_to: "2025-06-30" });
        await consolidate(parent, equity, { method: "equity", share: 30 });
        await ok("PATCH", `/api/v1/businesses/${later.id}`, { locked_until: "2026-03-31" });
        await consolidate(parent, later);

        const res = await lock(parent, "2025-12-31");
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.locked.at(-1).business, parent.id); // the parent comes last
        assert.deepEqual(await locksOfBusiness(parent), [ "2025-12-31", "2025-12-31" ]);
        assert.deepEqual(await locksOfBusiness(middle), [ "2025-12-31", "2025-12-31" ]);
        assert.deepEqual(await locksOfBusiness(leaf), [ "2025-12-31", "2025-12-31" ]);
        assert.deepEqual(await locksOfBusiness(left), [ "2025-06-30", "2025-06-30" ]);
        assert.deepEqual(await locksOfBusiness(later), [ "2026-03-31", "2026-03-31" ]);
        assert.deepEqual(await locksOfBusiness(equity), [ null, null ]);
        assert.equal((await leaf.post("2025-12-31", { bank: 1, equity: -1 })).status, 403);

        // unlocking the parent leaves the subsidiaries locked
        assert.equal((await lock(parent, null)).status, 200);
        assert.deepEqual(await locksOfBusiness(parent), [ "2025-12-31", null ]);
        assert.deepEqual(await locksOfBusiness(middle), [ "2025-12-31", "2025-12-31" ]);
    });

    test("the lock of the default ledger of the parent does not affect subsidiaries or the consolidation ledger", async () =>
    {
        const parent = await setupBusiness("P10"), subsidiary = await setupBusiness("S10");
        await consolidate(parent, subsidiary);
        await ok("PATCH", `/api/v1/businesses/${parent.id}`, { locked_until: "2025-12-31" });
        assert.deepEqual(await locksOfBusiness(subsidiary), [ null, null ]);
        assert.equal((await parent.post("2025-12-31", { bank: 1, equity: -1 })).status, 403);
        assert.equal((await parent.post("2025-12-31", { bank: 1, equity: -1 }, LEDGER)).status, 200);
        assert.equal((await api("PATCH", `/api/v1/businesses/${parent.id}`, { alternate_ledger_locks: [] })).status, 400);
    });

    test("a subsidiary can be unlocked again after confirmation, and is locked again with the parent", async () =>
    {
        const parent = await setupBusiness("P11"), subsidiary = await setupBusiness("S11");
        await consolidate(parent, subsidiary);
        await lock(parent, "2025-12-31");

        const unlock = (query = "", locked_until = "2025-06-30") => api("PATCH", `/api/v1/businesses/${subsidiary.id}${query}`, { locked_until });
        const res = await unlock();
        assert.equal(res.status, 409);
        assert.equal(res.body.warnings[0].code, "consolidation-locked");
        assert.equal(res.body.warnings[0].parent.name, "P11");
        assert.deepEqual(await locksOfBusiness(subsidiary), [ "2025-12-31", "2025-12-31" ]);
        assert.equal((await lock(subsidiary, null)).status, 409);

        assert.equal((await unlock("?force=true")).status, 200);
        assert.deepEqual(await locksOfBusiness(subsidiary), [ "2025-06-30", "2025-12-31" ]);

        // repeating the date of the parent locks the subsidiary again
        assert.deepEqual((await lock(parent, "2025-12-31")).body.locked.map(entry => entry.name), [ "S11" ]);
        assert.deepEqual(await locksOfBusiness(subsidiary), [ "2025-12-31", "2025-12-31" ]);
    });

    test("warns about drafts that could not be posted anymore", async () =>
    {
        const parent = await setupBusiness("P12"), subsidiary = await setupBusiness("S12");
        await consolidate(parent, subsidiary);
        await subsidiary.post("2025-05-01", { bank: 1, equity: -1 }, undefined, false);

        const res = await lock(parent, "2025-12-31");
        assert.equal(res.status, 409);
        assert.deepEqual(res.body.warnings.map(({ code, count }) => [ code, count ]), [ [ "unposted-documents", 1 ] ]);
        assert.deepEqual(await locksOfBusiness(subsidiary), [ null, null ]);
        assert.equal((await lock(parent, "2025-12-31", "?force=true")).status, 200);
        assert.deepEqual(await locksOfBusiness(subsidiary), [ "2025-12-31", "2025-12-31" ]);
    });

    test("requires permissions in every business, which cannot be forced", async () =>
    {
        const parent = await setupBusiness("P13"), subsidiary = await setupBusiness("S13");
        await consolidate(parent, subsidiary);

        const role = await ok("POST", "/api/v1/roles", { name: "group accountant" });
        await new Promise((resolve, reject) =>
        {
            server.once("message", message => message.error ? reject(new Error(message.error)) : resolve());
            server.send({ role: role._id, scope: `business::${parent.id}` });
        });

        assert.equal((await lock(parent, "2025-12-31", "?force=true", "limited")).status, 403);
        assert.deepEqual(await locksOfBusiness(parent), [ null, null ]);
        assert.deepEqual(await locksOfBusiness(subsidiary), [ null, null ]);
        assert.equal((await balances(parent, undefined, "limited")).status, 403);
        assert.equal((await consolidate(parent, subsidiary)).status, 400); // sanity check: refused as overlap for administrators
        assert.equal((await api("GET", `/api/v1/businesses/${parent.id}/consolidations`, undefined, "limited")).body.data[0].subsidiary.restricted, true);
    });
});

test("accounts used in a locked period can only be rearranged after confirmation", async () =>
{
    const business = await setupBusiness("B14");
    await business.post("2025-05-01", { bank: 1, equity: -1 });
    await ok("PATCH", `/api/v1/businesses/${business.id}`, { locked_until: "2025-12-31" });

    const patch = (account, body, query = "") => api("PATCH", `/api/v1/ledger-accounts/${business.accounts[account]}${query}`, body);
    for(let body of [ { display_number: "2801" }, { type: "liabilities" }, { group_display_number: "1" } ])
    {
        const res = await patch("bank", body);
        assert.equal(res.status, 409);
        assert.equal(res.body.warnings[0].code, "account-used-in-locked-period");
    }

    assert.equal((await patch("bank", { display_name: "Renamed", display_number: "2800", type: "assets" })).status, 200);
    assert.equal((await patch("payables", { display_number: "3301" })).status, 200); // never used
    assert.equal((await patch("bank", { display_number: "2801" }, "?force=true")).status, 200);
});

test("the api documentation covers the endpoints and the schema", async () =>
{
    const doc = await ok("GET", "/api/doc/openapi.json");
    for(let route of [ "/api/v1/businesses/{id}/consolidations", "/api/v1/consolidations/{id}", "/api/v1/businesses/{id}/alternate-ledgers/{alternate_ledger}/lock",
        "/api/v1/businesses/{id}/consolidated-balances/{alternate_ledger}" ])
        assert.ok(doc.paths[route], route);
    assert.ok(doc.components.schemas.Consolidation && doc.components.schemas.ConsolidatedBalance && doc.components.schemas.ConfirmationRequired);
});
