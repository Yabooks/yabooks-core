const { spawnSync } = require("node:child_process"), path = require("node:path");
const { ok, request, createUser, setupBusiness, unique } = require("./support/helpers.js");

const allow = (scope, object, action) => ({ scope, object, action, effect: "allow" }), deny = (...args) => ({ ...allow(...args), effect: "deny" });

let a, b;
beforeAll(async () => { a = await setupBusiness("Rights A"); b = await setupBusiness("Rights B"); });

describe("changing the sign-in of another user", () =>
{
    const attempts = (id) => [
        [ "POST", `/api/v1/users/${id}/password`, { password: "another-password" } ],
        [ "PATCH", `/api/v1/users/${id}`, { email: `changed-${unique()}@yabooks.test` } ],
    ];

    test("requires all permissions of that user", async () =>
    {
        const manager = await createUser([ [ "system", "users", "write" ], [ `business::${a.id}`, "documents", "read" ] ]);
        const equal = await createUser([ [ `business::${a.id}`, "documents", "read" ] ]);
        const role = await ok("POST", "/api/v1/roles", { name: `Reader ${unique()}`, permissions: [ { object: "documents", action: "read", effect: "allow" } ] });
        const others = [
            await createUser([ [ "system", "dumps", "dump-all" ] ]),
            await createUser([ [ `business::${b.id}`, "documents", "read" ] ]),
            await createUser([ [ "business::*", "documents", "read" ] ]),
            await createUser([], [ { role: role._id, scope: `business::${b.id}` } ])
        ];

        for(let { id } of others)
        {
            for(let args of attempts(id))
                expect((await request(manager.token, ...args)).status).toBe(403);
            expect((await request(manager.token, "DELETE", `/api/v1/users/${id}/mfa`)).status).toBe(403);
            expect((await request(manager.token, "PATCH", `/api/v1/users/${id}`, { preferred_language: "de" })).status).toBe(200);
        }
        for(let args of attempts(equal.id))
            expect((await request(manager.token, ...args)).status).toBe(200);
    });

    test("considers denials for single businesses", async () =>
    {
        const everything = [ "business::*", "documents", "read" ], except = [ `business::${b.id}`, "documents", "read", "deny" ];
        const manager = await createUser([ [ "system", "users", "write" ], everything, except ]);
        const same = await createUser([ everything, except ]), more = await createUser([ everything ]);

        expect((await request(manager.token, "POST", `/api/v1/users/${same.id}/password`, { password: "another-password" })).status).toBe(200);
        expect((await request(manager.token, "POST", `/api/v1/users/${more.id}/password`, { password: "another-password" })).status).toBe(403);
    });
});

describe("denials", () =>
{
    const manage = [ [ "system", "permissions", "write" ], [ "system", "permissions", "read" ] ];

    test("cannot be lifted by whom they apply to", async () =>
    {
        const manager = await createUser([ ...manage, [ "business::*", "documents", "read" ], [ `business::${b.id}`, "documents", "read", "deny" ] ]);
        const other = await createUser([ [ `business::${b.id}`, "documents", "read", "deny" ] ]);
        const access = `/api/v1/users/${manager.id}/access`, own = (await ok("GET", access)).exceptions;

        expect((await request(manager.token, "PUT", access, { exceptions: own.filter(e => e.effect === "allow") })).status).toBe(403);
        expect((await request(manager.token, "PUT", `/api/v1/users/${other.id}/access`, { exceptions: [] })).status).toBe(403);
        expect((await request(manager.token, "PUT", `/api/v1/users/${other.id}/access`, { exceptions: [ allow("business::*", "documents", "read") ] })).status).toBe(403);
        expect((await request(manager.token, "GET", `/api/v1/businesses/${b.id}/documents`)).status).toBe(403);

        // everything else is still possible: saving unchanged, further denials, and granting what is held
        expect((await request(manager.token, "PUT", access, { exceptions: own })).status).toBe(200);
        expect((await request(manager.token, "PUT", `/api/v1/users/${other.id}/access`, { exceptions: [
            deny(`business::${b.id}`, "documents", "read"), deny(`business::${a.id}`, "documents", "write"), allow(`business::${a.id}`, "documents", "read") ] })).status).toBe(200);
    });

    test("of roles cannot be lifted either", async () =>
    {
        const role = await ok("POST", "/api/v1/roles", { name: `No documents ${unique()}`, permissions: [ { object: "documents", action: "read", effect: "deny" } ] });
        const manager = await createUser([ ...manage, [ "business::*", "documents", "read" ] ], [ { role: role._id, scope: "business::*" } ]);
        const own = await ok("GET", `/api/v1/users/${manager.id}/access`);

        expect((await request(manager.token, "PATCH", `/api/v1/roles/${role._id}`, { permissions: [] })).status).toBe(403);
        expect((await request(manager.token, "DELETE", `/api/v1/roles/${role._id}`)).status).toBe(403);
        expect((await request(manager.token, "PUT", `/api/v1/users/${manager.id}/access`, { exceptions: own.exceptions })).status).toBe(403);
        await ok("PATCH", `/api/v1/roles/${role._id}`, { permissions: [] }); // administrators may
        expect((await request(manager.token, "GET", `/api/v1/businesses/${b.id}/documents`)).status).toBe(200);
    });
});

describe("guessing", () =>
{
    const statuses = async (count, attempt) => (await Promise.all(Array.from({ length: count }, attempt))).map(res => res.status);
    const times = (list, status) => list.filter(s => s === status).length;

    test("passwords in parallel is limited, signing in is not", async () =>
    {
        const { email, password } = await createUser();
        const signIn = (pw) => request(null, "POST", "/api/v1/session", { email, password: pw });

        for(let i = 0; i < 15; ++i)
            expect((await signIn(password)).status).toBe(200);
        const results = await statuses(20, () => signIn("wrong"));
        expect([ times(results, 401), times(results, 429) ]).toEqual([ 10, 10 ]);
        expect((await signIn(password)).status).toBe(429);
    });

    test("the own current password is limited", async () =>
    {
        const { id, token, password } = await createUser();
        const change = (current_password) => request(token, "POST", `/api/v1/users/${id}/password`, { current_password, password: "yabooks-test-new" });

        expect((await change(password)).status).toBe(200);
        const results = await statuses(15, () => change("wrong"));
        expect([ times(results, 401), times(results, 429) ]).toEqual([ 10, 5 ]);
    });
});

describe("api request log", () =>
{
    test("contains no credentials, keeps unauthenticated requests briefly and does not charge them", async () =>
    {
        const mark = unique(), fairUse = async () => (await ok("GET", "/api/v1/system/info")).fair_use_this_month;
        const before = await fairUse();
        await Promise.all(Array.from({ length: 200 }, () => request(null, "GET", `/api/v1/none-${mark}?token=SECRET1&a=1`)));
        expect(Math.round((await fairUse() - before) * 100000)).toBeLessThan(150); // other tests are sending requests meanwhile

        await request(process.env.YABOOKS_TEST_ADMIN_TOKEN, "GET", `/api/v1/apps/${mark}/verify-token/SECRET2?limit=1`);
        await new Promise(resolve => setTimeout(resolve, 200));

        const { data } = await ok("GET", `/api/v1/system/api-requests?search=${mark}`);
        const days = (entry) => Math.round((new Date(entry.expires_at) - Date.now()) / 86400000);
        const verify = data.find(entry => entry.path.includes("verify-token")), open = data.find(entry => entry.path.includes("none-"));
        expect(JSON.stringify(data)).not.toContain("SECRET");
        expect(open.path).toMatch(/\?token=\[redacted\]&a=1$/);
        expect(verify.path).toMatch(/verify-token\/\[redacted\]\?limit=1$/);
        expect([ days(open), days(verify) ]).toEqual([ 7, 400 ]);
    });
});

test("the example JWT_SECRET of the documentation is refused", () =>
{
    const load = (JWT_SECRET) => spawnSync(process.execPath, [ "-e", `require(${JSON.stringify(path.resolve("services/config.js"))}).jwtSecret; process.exit(0)` ],
        { env: { ...process.env, JWT_SECRET }, encoding: "utf8" });
    expect(load("change-this-to-a-long-random-string").stderr).toMatch(/JWT_SECRET is still the example/);
    expect(load("x".repeat(40)).status).toBe(0);
});
