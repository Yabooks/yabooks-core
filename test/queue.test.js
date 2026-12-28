const http = require("node:http");
const { ok, request } = require("./support/helpers.js"), { inDatabase } = require("./support/database.js");

const unique = () => Math.random().toString(36).slice(2, 10), waitingTime = (job) => new Date(job.not_before) - Date.now();
let server, answer;

beforeAll(async () =>
{
    server = http.createServer((req, res) =>
    {
        let body = "";
        req.on("data", chunk => body += chunk).on("end", () => { res.statusCode = answer(JSON.parse(body)); res.end("answer"); });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
});
afterAll(() => server.close());

const listen = async (queue, url = `http://127.0.0.1:${server.address().port}/`) =>
{
    const app = await ok("POST", "/api/v1/apps", { name: queue, role: "admin", scope: "*", webhooks: [ { event: `queue.${queue}`, url } ] });
    return { ...app, token: (await request(null, "POST", `/api/v1/apps/${app._id}/session`, { secret: app.secret })).body.token };
};
const enqueue = async (queue, payload, max_retries = 3) => (await request(process.env.YABOOKS_TEST_ADMIN_TOKEN, "POST", `/api/v1/enqueue/${queue}/job?max_retries=${max_retries}`, payload)).body._id;
const waitFor = async (id, condition) =>
{
    for(let i = 0; i < 60; ++i)
    {
        const job = await ok("GET", `/api/v1/jobs/${id}`);
        if(condition(job))
            return job;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`job ${id} did not get there: ${JSON.stringify(await ok("GET", `/api/v1/jobs/${id}`))}`);
};

test("refused jobs wait, do not hold up others and finally fail", async () =>
{
    const queue = `refused-${unique()}`;
    answer = ({ payload }) => payload?.bad ? 422 : 200;
    await listen(queue);

    const bad = await enqueue(queue, { bad: true }), good = await enqueue(queue, {}), last = await enqueue(queue, { bad: true }, 0);
    expect((await waitFor(good, job => job.status === "accepted")).calls).toHaveLength(1);

    const waiting = await waitFor(bad, job => job.not_before);
    expect([ waiting.status, waiting.retries, waiting.calls.length ]).toEqual([ "queued", 1, 1 ]);
    expect(waitingTime(waiting)).toBeGreaterThan(20000);
    expect((await waitFor(last, job => job.status === "failed")).calls).toHaveLength(1);

    // waits longer each time, and only the latest calls are kept
    await inDatabase(({ db, ObjectId }, { bad }) => db.collection("queuejobs").updateOne({ _id: new ObjectId(bad) },
        { $set: { not_before: new Date(0), calls: Array(30).fill({ app: new ObjectId(), called_at: new Date(), accepted: false }) } }), { bad });
    await enqueue(queue, {});
    const again = await waitFor(bad, job => job.retries === 2);
    expect(again.calls).toHaveLength(20);
    expect(waitingTime(again)).toBeGreaterThan(50000);

    answer = () => 200;
    await ok("POST", `/api/v1/jobs/${last}/retry`);
    await waitFor(last, job => job.status === "accepted");
});

test("jobs do not fail because of an app being unavailable or missing", async () =>
{
    const queue = `unavailable-${unique()}`, waiting = await enqueue(queue, {}, 0);
    expect((await waitFor(waiting, job => job.status === "queued")).not_before).toBeUndefined(); // nobody is listening

    await listen(queue, "http://127.0.0.1:1/");
    await enqueue(queue, {}, 0);
    expect(await waitFor(waiting, job => job.not_before)).toMatchObject({ status: "queued", retries: 0, attempts: 1 });
});

test("accepted jobs without an outcome time out, but can still be reported", async () =>
{
    const queue = `timeout-${unique()}`;
    answer = () => 200;
    const app = await listen(queue), id = await enqueue(queue, {}), recent = await enqueue(queue, {});
    for(let job of [ id, recent ])
        await waitFor(job, ({ status }) => status === "accepted");

    await inDatabase(async ({ db, ObjectId, require }, { id }) =>
    {
        await db.collection("queuejobs").updateOne({ _id: new ObjectId(id) }, { $set: { accepted_at: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
        await require("./models/queue.js").QueueJob.recover(); // the server does this every 30 seconds
    }, { id });

    expect(await ok("GET", `/api/v1/jobs/${id}`)).toMatchObject({ status: "failed", timed_out: true });
    expect((await ok("GET", `/api/v1/jobs/${recent}`)).status).toBe("accepted");
    expect((await request(app.token, "POST", `/api/v1/jobs/${id}/result`, { outcome: "success" })).status).toBe(200);
    const job = await ok("GET", `/api/v1/jobs/${id}`);
    expect([ job.status, job.timed_out ]).toEqual([ "succeeded", undefined ]);
});
