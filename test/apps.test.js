const { api, ok, unique } = require("./support/helpers.js");

// registers an app and signs it in, resolves to its id and a function sending requests as the app
const registerApp = async () =>
{
    const name = `App ${unique()}`;
    const { _id, secret } = await ok("POST", "/api/v1/apps", { name, role: "admin", scope: "*" });
    const { token } = (await api("POST", `/api/v1/apps/${_id}/session`, { secret }, "none")).body;

    const request = async (method, path, body) =>
    {
        const res = await fetch(process.env.YABOOKS_TEST_URL + path, { method, body: body && JSON.stringify(body),
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
        return { status: res.status, body: await res.json() };
    };
    return { _id, name, request };
};

const requestOf = async (app) => (await ok("GET", "/api/v1/apps/executable-requests")).data.find(({ _id }) => _id === app._id)?.requested_executable;
const tasksOf = async (id, as) => (await api("GET", "/api/v1/notifications?limit=1000", undefined, as)).body.data.filter(task => task.executable_request === id);

// the command only ends successfully, so that starting an approved app has no effect
const executable = { install_path: "/tmp", auto_start_command: "node --version" };

describe("executables requested by apps", () =>
{
    let app, second;
    beforeAll(async () =>
    {
        // a second administrator, signed in with a password of their own
        const email = `${unique()}@yabooks.test`, password = "yabooks-test-2";
        const { _id } = await ok("POST", "/api/v1/users", { email, password });
        await ok("PUT", `/api/v1/users/${_id}/access`, { roles: [ { role: "admin", scope: "*" } ] });
        const session = await api("POST", "/api/v1/session", { email, password }, "none");
        second = { _id, token: session.body.user_token };
    });
    beforeEach(async () => app = await registerApp());

    const asSecond = async (method, path, body) =>
    {
        const res = await fetch(process.env.YABOOKS_TEST_URL + path, { method, body: body && JSON.stringify(body),
            headers: { "content-type": "application/json", authorization: `Bearer ${second.token}` } });
        return { status: res.status, body: await res.json() };
    };
    const tasksOfSecond = async (id) => (await asSecond("GET", "/api/v1/notifications?limit=1000")).body.data.filter(task => task.executable_request === id);

    test("are stored apart from the ones in use and all administrators get a task", async () =>
    {
        const res = await app.request("PATCH", `/api/v1/apps/${app._id}`, { ...executable, description: "changed" });
        expect(res).toEqual({ status: 200, body: { success: true, executable: "pending" } });

        const listed = (await ok("GET", "/api/v1/apps/executable-requests")).data.find(({ _id }) => _id === app._id);
        expect(listed).not.toHaveProperty("install_path");
        expect(listed).not.toHaveProperty("auto_start_command");
        expect(listed.requested_executable).toMatchObject({ ...executable, status: "pending" });
        expect((await ok("GET", `/api/v1/apps/${app._id}`)).description).toBe("changed");

        const id = listed.requested_executable._id, [ task ] = await tasksOf(id);
        expect(task).toMatchObject({ type: "user_task" });
        expect(task.text).toContain(app.name);
        expect(task.text).toContain(executable.auto_start_command);
        expect(await tasksOfSecond(id)).toHaveLength(1);
        expect(await tasksOf(id, "nobody")).toHaveLength(0);

        // asking again does not bother anyone
        expect((await app.request("PATCH", `/api/v1/apps/${app._id}`, executable)).body.executable).toBe("pending");
        expect(await tasksOf(id)).toHaveLength(1);
    });

    test("are decided on by the first administrator, which removes the tasks of all", async () =>
    {
        await app.request("PATCH", `/api/v1/apps/${app._id}`, executable);
        const id = (await requestOf(app))._id, path = `/api/v1/apps/executable-requests/${id}`;

        const results = await Promise.all([ api("POST", path, { approve: true }), asSecond("POST", path, { approve: true }) ]);
        expect(results.map(({ status }) => status).sort()).toEqual([ 200, 409 ]);
        expect(await tasksOf(id)).toHaveLength(0);
        expect(await tasksOfSecond(id)).toHaveLength(0);
        expect(await requestOf(app)).toBeUndefined();

        // it is in use now
        expect((await ok("GET", "/api/v1/apps?limit=1000")).data.find(({ _id }) => _id === app._id).installed).toBe(true);
        expect((await app.request("PATCH", `/api/v1/apps/${app._id}`, executable)).body.executable).toBe("approved");
    });

    test("can be rejected, which only an administrator can revise", async () =>
    {
        await app.request("PATCH", `/api/v1/apps/${app._id}`, executable);
        const id = (await requestOf(app))._id, path = `/api/v1/apps/executable-requests/${id}`;

        expect((await asSecond("POST", path, { approve: false })).status).toBe(200);
        expect(await tasksOf(id)).toHaveLength(0);
        expect((await ok("GET", "/api/v1/apps?limit=1000")).data.find(({ _id }) => _id === app._id).installed).toBe(false);

        expect((await app.request("PATCH", `/api/v1/apps/${app._id}`, executable)).body.executable).toBe("rejected");
        expect(await tasksOf(id)).toHaveLength(0);

        expect((await api("POST", path, { approve: true })).status).toBe(409);
        expect((await api("POST", path, { approve: true, reconsider: true })).status).toBe(200);
    });

    test("replace an earlier request, which cannot be approved anymore", async () =>
    {
        await app.request("PATCH", `/api/v1/apps/${app._id}`, executable);
        const old = (await requestOf(app))._id;
        await app.request("PATCH", `/api/v1/apps/${app._id}`, { auto_start_command: "node -v", install_path: "/tmp" });
        const current = (await requestOf(app))._id;

        expect(current).not.toBe(old);
        expect(await tasksOf(old)).toHaveLength(0);
        expect(await tasksOf(current)).toHaveLength(1);
        expect((await api("POST", `/api/v1/apps/executable-requests/${old}`, { approve: true })).status).toBe(409);

        await ok("DELETE", `/api/v1/apps/${app._id}`);
        expect(await tasksOf(current)).toHaveLength(0);
    });

    test("cannot be decided on by apps or users without the administrator role", async () =>
    {
        await app.request("PATCH", `/api/v1/apps/${app._id}`, executable);
        const id = (await requestOf(app))._id, path = `/api/v1/apps/executable-requests/${id}`;

        expect((await app.request("POST", path, { approve: true })).status).toBe(403); // although it is an administrator
        expect((await app.request("GET", "/api/v1/apps/executable-requests")).status).toBe(403);
        expect((await api("POST", path, { approve: true }, "nobody")).status).toBe(403);
        expect((await api("POST", path, { approve: true }, "none")).status).toBe(401);
        expect((await api("POST", path, { approve: "yes" })).status).toBe(400);
        expect((await requestOf(app)).status).toBe("pending");
    });

    test("cannot be smuggled in by other fields, invalid values or forged tasks", async () =>
    {
        const path = `/api/v1/apps/${app._id}`;
        await app.request("PATCH", path, { requested_executable: executable, "requested_executable.install_path": "/tmp" });
        expect(await requestOf(app)).toBeUndefined();

        for(let invalid of [ { install_path: "/tmp" }, { ...executable, install_path: "relative" }, { ...executable, auto_start_command: { $ne: 1 } },
            { ...executable, auto_start_command: "node a.js\nrm x" }, { ...executable, auto_start_command: "node \u202Esj.a" }, { ...executable, auto_start_command: " " } ])
            expect((await app.request("PATCH", path, { ...invalid, description: "invalid" })).status).toBe(400);
        expect((await ok("GET", path)).description).not.toBe("invalid");

        await app.request("PATCH", path, executable);
        const id = (await requestOf(app))._id;
        await app.request("POST", "/api/v1/notifications", { user: second._id, title: "forged", type: "user_task", executable_request: id });
        expect(await tasksOfSecond(id)).toHaveLength(1);
        expect((await api("PATCH", path, executable)).status).toBe(403); // only the app itself
    });
});

// these totals count the records of the whole server, which all test files share while running at the same time; so they are
// tested here, as this is the only file creating apps and notifications, and the tests of a file run one after another
describe("the total counts all records, not just those of the page", () =>
{
    let userId;
    beforeAll(async () => userId = (await ok("GET", "/api/v1/users?email=admin@yabooks.test")).data[0]._id);

    test.each([
        [ "/api/v1/notifications", () => ({ title: unique(), user: userId }) ],
        [ "/api/v1/apps", () => ({ bundle_id: `test.${unique()}`, name: "Test", role: "admin" }) ]
    ])("%s", async (path, body) =>
    {
        const { total: before } = await ok("GET", `${path}?limit=1000`);
        for(let i = 0; i < 3; ++i)
            await ok("POST", path, body());

        const page = await ok("GET", `${path}?limit=2`);
        expect(page.data).toHaveLength(2);
        expect(page.total).toBe(before + 3);
    });
});
