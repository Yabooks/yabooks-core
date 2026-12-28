const { PDFDocument } = require("pdf-lib");
const { ok, request, unique, createUser, setupBusiness, byNumber } = require("./support/helpers.js");

const admin = process.env.YABOOKS_TEST_ADMIN_TOKEN, png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const all = [ "official", "restricted", "confidential", "secret", "top secret" ], FILES = "classified-files";
let business, other, clerk, docs;

const accessTo = (businessId) => [ [ "documents", "read" ], [ "documents", "write" ], [ "documents", "delete" ], [ "general-ledger", "read" ], [ "general-ledger", "record" ] ].map(rule => [ `business::${businessId}`, ...rule ]);
const deny = (businessId, action) => [ `business::${businessId}`, FILES, action, "deny" ];

// a document per classification with a pdf, thumbnail and version
const createDocuments = async () =>
{
    const pdf = await PDFDocument.create();
    pdf.addPage([ 100, 100 ]);
    const bytes = Buffer.from(await pdf.save()), result = {};
    for(let classification of all)
    {
        const doc = result[classification] = await business.post("2026-01-01", [ [ "expenses", 1 ], [ "bank", -1 ] ], { classification, name: `${classification}.pdf` });
        for(let i = 0; i < 2; ++i)
            expect((await request(admin, "PUT", `/api/v1/documents/${doc._id}/binary`, bytes, "application/pdf")).status).toBe(200);
        doc.version = (await ok("GET", `/api/v1/documents/${doc._id}/versions`))[0]._id;
    }
    return result;
};

beforeAll(async () =>
{
    business = await setupBusiness("Classified");
    other = await setupBusiness("Other");
    clerk = await createUser([ ...accessTo(business.id), ...accessTo(other.id), deny(business.id, "secret") ]);
    docs = await createDocuments();
});

const reads = (doc) => [ `binary`, `versions/${doc.version}/binary`, `preview/pages/1` ].map(path => [ "GET", `/api/v1/documents/${doc._id}/${path}` ]);
const statuses = async (token, requests) => await Promise.all(requests.map(async ([ method, path, ...rest ]) => (await request(token, method, path, ...rest)).status));
const thumbnail = async (token, doc) => (await request(token, "GET", `/api/v1/documents/${doc._id}/thumbnail`)).headers.get("content-type");

test("files of a denied classification and higher ones cannot be seen, all others can", async () =>
{
    for(let classification of all)
    {
        const denied = [ "secret", "top secret" ].includes(classification), doc = docs[classification];
        expect(await statuses(clerk.token, reads(doc))).toEqual(Array(3).fill(denied ? 403 : 200));
        expect(await thumbnail(clerk.token, doc)).toMatch(denied ? /svg/ : /png/);

        const preview = (await request(clerk.token, "GET", `/api/v1/documents/${doc._id}/preview`)).body;
        expect([ preview.pages, !!preview.access_denied, !!preview.annotations ]).toEqual(denied ? [ 0, true, false ] : [ 1, false, true ]);

        expect(await statuses(admin, reads(doc))).toEqual([ 200, 200, 200 ]);
    }
});

test("thumbnails cannot be read by queries or filters either", async () =>
{
    const path = `/api/v1/businesses/${business.id}/documents`, visible = all.slice(0, 3);
    const names = (rows) => rows.map(row => row.name.replace(".pdf", "")).sort();
    const query = async (pipeline) => (await request(clerk.token, "POST", `${path}/query`, pipeline)).body;

    expect(names((await query([])).filter(row => row.thumbnail))).toEqual([ ...visible ].sort());
    expect(names(await query([ { $match: { thumbnail: { $ne: null } } } ]))).toEqual([ ...visible ].sort());
    expect((await query([ { $project: { copy: "$$ROOT" } } ])).filter(row => row.copy.thumbnail)).toHaveLength(3);
    const filter = encodeURIComponent(JSON.stringify({ $expr: { $gt: [ { $ifNull: [ { $binarySize: "$thumbnail" }, 0 ] }, 0 ] } }));
    expect(names((await request(clerk.token, "GET", `${path}?q=${filter}`)).body.data)).toEqual([ ...visible ].sort());
    expect((await request(clerk.token, "GET", path)).body.total).toBe(5);
});

test("neither can the files be changed, nor access be gained by changing the document", async () =>
{
    const doc = docs.secret, path = `/api/v1/documents/${doc._id}`;
    const before = Buffer.from(await (await fetch(`${process.env.YABOOKS_TEST_URL}${path}/binary`, { headers: { authorization: `Bearer ${admin}` } })).arrayBuffer());

    expect(await statuses(clerk.token, [
        [ "PUT", `${path}/binary`, png, "image/png" ],
        [ "PUT", `${path}/annotations`, [ [] ] ],
        [ "DELETE", `${path}/versions/${doc.version}` ],
        [ "DELETE", path ],
        [ "PATCH", path, { classification: "official" } ],
        [ "PATCH", path, { classification: null } ],
        [ "PATCH", path, { classification: "top secret" } ],
        [ "PATCH", path, { business: other.id } ],
        [ "PATCH", path, { mime_type: "text/plain" } ],
        [ "PATCH", path, { thumbnail: "x" } ],
        [ "POST", `${path}/sqlite?results=true`, "select 1", "application/sql" ]
    ])).toEqual(Array(11).fill(403));

    const after = Buffer.from(await (await fetch(`${process.env.YABOOKS_TEST_URL}${path}/binary`, { headers: { authorization: `Bearer ${admin}` } })).arrayBuffer());
    expect(after.equals(before)).toBe(true);
    expect((await ok("GET", path)).classification).toBe("secret");
});

test("documents and their ledger transactions stay visible and can be changed", async () =>
{
    const get = async (token, path) => (await request(token, "GET", `/api/v1/businesses/${business.id}/${path}`)).body.data;
    for(let path of [ "general-ledger-balances", "general-ledger" ])
        expect(await get(clerk.token, path)).toEqual(await get(admin, path));
    expect(byNumber(await get(clerk.token, "general-ledger-balances"))).toEqual({ "2800": -500, "7000": 500 });

    const path = `/api/v1/documents/${docs.secret._id}`, doc = (await request(clerk.token, "GET", path)).body;
    expect(doc.ledger_transactions).toHaveLength(2);
    expect((await request(clerk.token, "PATCH", path, { ...doc, external_reference: "changed" })).status).toBe(200); // as the editor does
});

test("nothing but the files reveals thumbnails", async () =>
{
    for(let path of [ "general-ledger", "open-items", "cost-ledger", "documents", `tax-transactions?tax_code=${business.taxCodes.output}` ])
        expect(JSON.stringify((await request(clerk.token, "GET", `/api/v1/businesses/${business.id}/${path}`)).body)).not.toContain("thumbnail");
});

test("denials apply per business and by role, even to administrators", async () =>
{
    const doc = await other.post("2026-01-01", [ [ "expenses", 1 ], [ "bank", -1 ] ], { classification: "top secret" });
    expect((await request(clerk.token, "PUT", `/api/v1/documents/${doc._id}/binary`, "x", "text/plain")).status).toBe(200);

    const role = await ok("POST", "/api/v1/roles", { name: `No files ${unique()}`, permissions: [ { object: FILES, action: "official", effect: "deny" } ] });
    const user = await createUser([], [ { role: "admin", scope: "*" }, { role: role._id, scope: `business::${business.id}` } ]);
    expect(await statuses(user.token, reads(docs.official))).toEqual([ 403, 403, 403 ]);
    expect((await request(user.token, "GET", `/api/v1/documents/${doc._id}/binary`)).status).toBe(200);

    const effective = (await request(admin, "GET", `/api/v1/users/${clerk.id}/effective-permissions?business=${business.id}`)).body[FILES];
    expect(effective).toEqual({ official: true, restricted: true, confidential: true, secret: false, "top-secret": false });

    // it is allowed anyway, so allowing would have no effect
    expect((await request(admin, "POST", "/api/v1/roles", { name: "x", permissions: [ { object: FILES, action: "secret", effect: "allow" } ] })).status).toBe(400);
});

test("who is denied files can neither lift the denial nor grant access to others", async () =>
{
    const rules = [ ...accessTo(business.id), deny(business.id, "secret") ], system = [ "read", "write" ].map(action => [ "system", "permissions", action ]);
    const manager = await createUser([ ...rules, ...system ]), target = await createUser(rules);
    const setAccess = async (id, exceptions) => (await request(manager.token, "PUT", `/api/v1/users/${id}/access`,
        { exceptions: exceptions.map(([ scope, object, action, effect = "allow" ]) => ({ scope, object, action, effect })) })).status;

    expect(await setAccess(target.id, accessTo(business.id))).toBe(403);
    expect(await setAccess(target.id, [ ...accessTo(business.id), deny(business.id, "top-secret") ])).toBe(403);
    expect(await setAccess(manager.id, [ ...accessTo(business.id), ...system ])).toBe(403);
    expect(await setAccess((await createUser()).id, accessTo(business.id))).toBe(403);
    expect(await setAccess(target.id, [ ...accessTo(business.id), deny(business.id, "restricted"), deny(business.id, "secret") ])).toBe(200);
});

test("apps can always access files of their own documents, but do not extend the access of users", async () =>
{
    const redirect_uri = "http://localhost/callback";
    const app = await ok("POST", "/api/v1/apps", { name: `App ${unique()}`, role: "admin", scope: "*", redirect_uris: [ redirect_uri ],
        webhooks: [ { event: "document.editor", url: "http://localhost/app/$$ID$$" } ] });
    const token = (await request(null, "POST", `/api/v1/apps/${app._id}/session`, { secret: app.secret })).body.token;
    await ok("PUT", `/api/v1/apps/${app._id}/access`, { roles: [ { role: "admin", scope: "*" } ], exceptions: [ { scope: "business::*", object: FILES, action: "official", effect: "deny" } ] });

    const own = (await request(token, "POST", `/api/v1/businesses/${business.id}/documents`, { classification: "top secret", owned_by: app._id })).body, path = `/api/v1/documents/${own._id}`;
    expect(await statuses(token, [ [ "PUT", `${path}/binary`, png, "image/png" ], [ "GET", `${path}/binary` ], [ "GET", `${path}/editor` ], [ "PATCH", path, { classification: "secret" } ] ])).toEqual([ 200, 200, 200, 200 ]);
    expect(await thumbnail(token, own)).toMatch(/png/);
    const rows = (await request(token, "POST", `/api/v1/businesses/${business.id}/documents/query`, [ { $match: { thumbnail: { $ne: null } } } ])).body;
    expect(rows.map(row => row._id)).toEqual([ own._id ]);

    // others remain inaccessible, and cannot be taken over
    expect((await request(token, "GET", `/api/v1/documents/${docs.official._id}/binary`)).status).toBe(403);
    expect((await request(token, "PATCH", `/api/v1/documents/${docs.official._id}`, { owned_by: app._id })).status).toBe(403);

    // users are still denied, with the editor of the app as well
    expect(await statuses(clerk.token, [ [ "GET", `${path}/binary` ], [ "GET", `${path}/editor` ] ])).toEqual([ 403, 403 ]);

    // the app is not denied anything anymore, but is used by the clerk
    await ok("PUT", `/api/v1/apps/${app._id}/access`, { roles: [ { role: "admin", scope: "*" } ], exceptions: [] });
    expect((await request(token, "GET", `/api/v1/documents/${docs.secret._id}/binary`)).status).toBe(200);
    const location = async (url, cookie) => (await fetch(process.env.YABOOKS_TEST_URL + url, { redirect: "manual", headers: cookie ? { cookie } : {} })).headers.get("location");
    const context = new URL(await location(`/oauth/auth?response_type=code&client_id=${app._id}&redirect_uri=${encodeURIComponent(redirect_uri)}`), process.env.YABOOKS_TEST_URL).searchParams.get("context_token");
    const code = new URL(await location(`/oauth/code?context_token=${context}`, `user_token=${clerk.token}`)).searchParams.get("code");
    const joint = (await request(null, "POST", "/oauth/token", { code, client_secret: app.secret })).body.token;
    expect((await request(joint, "GET", `/api/v1/documents/${docs.secret._id}/binary`)).status).toBe(403);
    expect((await request(joint, "GET", `${path}/binary`)).status).toBe(200);
});
