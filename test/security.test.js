const { api, ok, unique, setupBusiness } = require("./support/helpers.js");

const url = process.env.YABOOKS_TEST_URL, admin = process.env.YABOOKS_TEST_ADMIN_TOKEN;
const redirect_uri = "https://app.example/callback";

// sends a request with any token, cookie or body, without following redirects
const request = async (method, path, { token, cookie, body, type = "application/json" } = {}) =>
{
    const res = await fetch(url + path, { method, redirect: "manual",
        headers: { "content-type": type, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie: `user_token=${cookie}` } : {}) },
        body: body === undefined || typeof body === "string" ? body : JSON.stringify(body) });
    const text = await res.text();

    let json = text;
    try { json = JSON.parse(text); }
    catch(x) { /* not JSON */ }

    return { status: res.status, headers: res.headers, location: res.headers.get("location"), body: json };
};

const createApp = () => ok("POST", "/api/v1/apps", { name: `App ${unique()}`, role: "admin", scope: "*", redirect_uris: [ redirect_uri ] });
const appToken = async (app) => (await request("POST", `/api/v1/apps/${app._id}/session`, { body: { secret: app.secret } })).body.token;
const contextToken = async (app) => new URL((await request("GET",
    `/oauth/auth?response_type=code&client_id=${app._id}&state=s1&redirect_uri=${encodeURIComponent(redirect_uri)}`)).location, url).searchParams.get("context_token");
const oauthCode = async (app, cookie = admin) => (await request("GET", `/oauth/code?context_token=${await contextToken(app)}`, { cookie })).location;
const agentToken = async () => (await ok("POST", "/api/v1/mcp/tokens", {})).token;

// a user who may only read and write documents of the given business
const createClerk = async (business) =>
{
    const email = `clerk-${unique()}@yabooks.test`, password = "yabooks-test";
    const { _id } = await ok("POST", "/api/v1/users", { email, password });
    await ok("PUT", `/api/v1/users/${_id}/access`, { roles: [],
        exceptions: [ "read", "write" ].map(action => ({ scope: `business::${business}`, object: "documents", action, effect: "allow" })) });
    return (await request("POST", "/api/v1/session", { body: { email, password } })).body.user_token;
};

let business;
beforeAll(async () => { business = await setupBusiness("Security"); });

describe("handoff codes", () =>
{
    const create = async () => (await ok("POST", "/api/v1/session/handoff", { path: "/home/" })).url.split("/session-handoff/")[1];

    test("are random and sign in exactly once", async () =>
    {
        const [ a, b ] = [ await create(), await create() ];
        expect(a).toMatch(/^[\w-]{43}$/);
        expect(a.slice(0, 8)).not.toBe(b.slice(0, 8));

        const first = await request("GET", `/session-handoff/${a}`);
        expect([ first.status, first.location ]).toEqual([ 302, "/home/" ]);
        const token = /user_token=([^;]+)/.exec(first.headers.get("set-cookie"))[1];
        expect((await request("GET", "/api/v1/users/me", { token })).body.email).toBe("admin@yabooks.test");
        expect((await request("GET", `/session-handoff/${a}`)).status).toBe(401);
    });
});

describe("content served by the API", () =>
{
    test.each([ "/api/v1", "/API/v1", "/api/V1" ])("must not run scripts under %s", async (base) =>
    {
        const doc = await ok("POST", `/api/v1/businesses/${business.id}/documents`, { name: "picture" });
        await request("PUT", `/api/v1/documents/${doc._id}/binary`, { token: admin, type: "image/svg+xml", body: "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>" });

        const res = await request("GET", `${base}/documents/${doc._id}/preview/pages/1`, { token: admin });
        expect([ res.status, res.headers.get("content-type") ]).toEqual([ 200, "image/svg+xml" ]);
        expect(res.headers.get("content-security-policy")).toMatch(/default-src 'none'.*sandbox/);
    });
});

describe("oauth", () =>
{
    test("the context token does not give access to the API", async () =>
    {
        const token = await contextToken(await createApp());
        expect(token).toBeTruthy();
        for(let path of [ "/api/v1/apps", "/api/v1/info", "/api/v1/permissions/catalog" ])
        {
            expect((await request("GET", path, { token })).status).toBe(401);
            expect((await request("GET", path, { cookie: token })).status).toBe(401);
        }
        expect((await request("GET", "/api/v1/translations", { token })).status).toBe(200); // public
    });

    test("codes are random and can be exchanged once, only with the secret", async () =>
    {
        const app = await createApp(), target = new URL(await oauthCode(app)), code = target.searchParams.get("code");
        expect(code).toMatch(/^[\w-]{43}$/);
        expect(target.searchParams.get("state")).toBe("s1");

        const exchange = (client_secret) => request("POST", "/oauth/token", { body: { code, client_secret } });
        expect((await exchange("wrong")).status).toBe(401);
        const { token } = (await exchange(app.secret)).body;
        expect((await request("GET", "/api/v1/users/me", { token })).body.email).toBe("admin@yabooks.test");
        expect((await exchange(app.secret)).status).toBe(401);
    });

    test("agents cannot sign in to apps", async () =>
    {
        expect(await oauthCode(await createApp())).toContain("code=");
        expect(await oauthCode(await createApp(), await agentToken())).toBeNull(); // no redirect to the app
    });

    test("tokens of a deleted app are not accepted anymore", async () =>
    {
        const app = await createApp(), own = await appToken(app);
        const code = new URL(await oauthCode(app)).searchParams.get("code");
        const { token } = (await request("POST", "/oauth/token", { body: { code, client_secret: app.secret } })).body;

        for(let t of [ own, token ])
            expect((await request("GET", "/api/v1/users", { token: t })).status).toBe(200);
        await ok("DELETE", `/api/v1/apps/${app._id}`);
        for(let t of [ own, token ])
            expect((await request("GET", "/api/v1/users", { token: t })).status).toBe(401);
        expect((await api("GET", "/api/v1/users")).status).toBe(200);
    });
});

describe("AI agents acting for an administrator", () =>
{
    const some = "000000000000000000000000";

    test.each([
        [ "GET", "/api/v1/apps/executable-requests" ], [ "POST", `/api/v1/apps/executable-requests/${some}` ],
        [ "POST", `/API/v1/Apps/executable-requests/${some}` ], [ "GET", "/api/v1/system/dumps" ], [ "GET", "/api/v1/system/dumps/database" ],
        [ "POST", "/api/v1/apps" ], [ "POST", "/api/v1/apps/packages" ], [ "POST", "/api/v1/users" ], [ "PATCH", `/api/v1/users/${some}` ],
        [ "POST", `/api/v1/users/${some}/password` ], [ "DELETE", `/api/v1/users/${some}/mfa` ],
        [ "PUT", `/api/v1/users/${some}/access` ], [ "PUT", `/api/v1/apps/${some}/access` ], [ "POST", "/api/v1/roles" ]
    ])("are refused %s %s", async (method, path) =>
    {
        const res = await request(method, path, { token: await agentToken(), ...(method === "GET" ? {} : { body: { approve: true } }) });
        expect(res.status).toBe(403);
        expect(res.body.details).toBe("not available to AI agents");
    });

    test("can still read users and write business data", async () =>
    {
        const token = await agentToken();
        expect((await request("GET", "/api/v1/users", { token })).status).toBe(200);
        expect((await request("POST", `/api/v1/businesses/${business.id}/documents`, { token, body: { name: "by agent" } })).status).toBe(200);
    });

    test("are not offered the refused operations as tools", async () =>
    {
        const { body } = await request("POST", "/api/v1/mcp", { token: await agentToken(), body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
        const names = body.result.tools.map(tool => tool.name);
        expect(names.filter(name => /executable|dumps|(post|put|patch|delete)apiv1(users|apps|roles)/i.test(name))).toEqual([]);
        expect(names.some(name => /GetApiV1Users/i.test(name))).toBe(true);
    });
});

describe("configuration database of an app", () =>
{
    const planted = (owned_by) => ({ type: "app config", mime_type: "application/vnd.sqlite3", classification: "top secret", owned_by });
    const sql = (id, token, body, query = "") => request("POST", `/api/v1/documents/${id}/sqlite${query}`, { token, type: "application/sql", body });

    test("cannot be planted by a user", async () =>
    {
        const app = await createApp(), clerk = await createClerk(business.id), path = `/api/v1/businesses/${business.id}/documents`;
        expect((await request("POST", path, { token: clerk, body: planted(app._id) })).status).toBe(403);

        const doc = (await request("POST", path, { token: clerk, body: planted() })).body;
        expect((await request("PATCH", `/api/v1/documents/${doc._id}`, { token: clerk, body: { owned_by: app._id } })).status).toBe(403);
    });

    test("is never a document of a business, even if the app owns it", async () =>
    {
        const app = await createApp(), token = await appToken(app), clerk = await createClerk(business.id);
        const doc = (await request("POST", `/api/v1/businesses/${business.id}/documents`, { token, body: planted(app._id) })).body;
        expect(doc.owned_by).toBe(app._id);

        for(let statement of [ "create table s (k text)", "insert into s values ('secret')" ])
            expect((await sql("app-config", token, statement)).status).toBe(200);
        expect((await sql("app-config", token, "select * from s", "?results=true")).body).toEqual([ { k: "secret" } ]);
        expect((await sql(doc._id, clerk, "select * from s", "?results=true")).status).toBe(400); // no such table
    });

    test("is created only once by concurrent requests", async () =>
    {
        const token = await appToken(await createApp());
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) => sql("app-config", token, `create table t${i} (k text)`)));
        const tables = (await sql("app-config", token, "select name from sqlite_master", "?results=true")).body;
        expect(tables.length).toBe(results.filter(res => res.status === 200).length);
        expect(tables.length).toBeGreaterThan(0);
    });

    test("documents owned by an app can still be saved as a whole by users", async () =>
    {
        const app = await createApp(), token = await appToken(app), clerk = await createClerk(business.id);
        const doc = (await request("POST", `/api/v1/businesses/${business.id}/documents`, { token, body: { name: "a", owned_by: app._id } })).body;
        const path = `/api/v1/documents/${doc._id}`;
        expect((await request("PATCH", path, { token: clerk, body: { name: "b", owned_by: app._id } })).status).toBe(200);
        expect((await request("PATCH", path, { token: clerk, body: { owned_by: null } })).status).toBe(403);
        expect((await request("PATCH", path, { token: await appToken(await createApp()), body: { owned_by: null } })).status).toBe(403);
    });
});
