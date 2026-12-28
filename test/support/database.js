const { execFile } = require("node:child_process"), path = require("node:path");

// runs a function in the database of the test server, for what cannot be done through the API (e.g. storing outdated records);
// it runs in a process of its own, as the mongodb driver does not work within jest, so it can only use what it is passed:
// { db, ObjectId, require } and args, and both args and the result have to be plain JSON
const inDatabase = (fn, args = {}) => new Promise((resolve, reject) =>
{
    const script = `const mongoose = require("./services/connector.js");
        (async () =>
        {
            await mongoose.connection.asPromise();
            const result = await (${fn})({ db: mongoose.connection.db, ObjectId: mongoose.mongo.ObjectId, require }, ${JSON.stringify(args)});
            process.stdout.write("RESULT" + JSON.stringify(result ?? null), () => process.exit(0));
        })().catch(x => { console.error(x); process.exit(1); });`;

    execFile(process.execPath, [ "-e", script ], { cwd: path.join(__dirname, "..", ".."), env: { ...process.env, MONGODB_URI: process.env.YABOOKS_TEST_MONGO_URI } },
        (x, stdout, stderr) => x ? reject(new Error(stderr || x.message)) : resolve(JSON.parse(stdout.split("RESULT").at(-1))));
});

module.exports = { inDatabase };
