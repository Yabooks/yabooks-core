const { AsyncLocalStorage } = require("node:async_hooks");

// limits for database reads, so that requests nobody waits for anymore do not keep the database busy:
// - every read (find, aggregate, ...) is aborted by the database after MONGODB_MAX_TIME_MS (default 2 minutes, 0 for none)
// - reads of a GET request are aborted as soon as the client disconnects before the response is complete (e.g. closed the
//   page or gave up waiting); writes are never aborted this way, as that could leave changes half done
const storage = new AsyncLocalStorage();

const maxTimeMS = () => Math.max(0, parseInt(process.env.MONGODB_MAX_TIME_MS ?? process.env.mongodb_max_time_ms ?? "120000") || 0);

const readOperations = [ "find", "findOne", "countDocuments", "estimatedDocumentCount", "distinct" ];

// database session of the current request, started when the request reads for the first time; all reads in this session
// can be killed at once
function currentSession(mongoose)
{
    const request = storage.getStore();
    if(!request || request.closed)
        return null;

    return request.session ??= mongoose.connection.getClient().startSession({ causalConsistency: false });
}

/** mongoose plugin applying the limits to all reads */
function plugin(mongoose)
{
    return function(schema)
    {
        schema.pre("aggregate", function()
        {
            if(maxTimeMS() && this.options?.maxTimeMS === undefined)
                this.option({ maxTimeMS: maxTimeMS() });

            const session = !this.options?.session && currentSession(mongoose);
            if(session)
                this.session(session);
        });

        schema.pre(readOperations, function()
        {
            if(maxTimeMS() && this.getOptions().maxTimeMS === undefined)
                this.maxTimeMS(maxTimeMS());

            const session = !this.getOptions().session && currentSession(mongoose);
            if(session)
                this.session(session);
        });
    };
}

/** express middleware aborting the reads of a GET request when the client disconnects before the response is complete */
function middleware(req, res, next)
{
    if(req.method !== "GET")
        return next();

    const request = { session: null, closed: false };

    res.on("close", () =>
    {
        request.closed = true;
        const session = request.session;
        if(!session)
            return;

        const aborted = !res.writableFinished;
        const end = () => session.endSession().catch(() => {});

        if(aborted)
            require("mongoose").connection.db.admin().command({ killSessions: [ session.id ] }).catch(() => {}).finally(end);
        else end();
    });

    storage.run(request, next);
}

/** whether an error means that the database aborted a read because of these limits */
const isAbortedRead = (err) => err?.code === 50 /* MaxTimeMSExpired */ || err?.code === 11601 /* Interrupted */;

module.exports = { plugin, middleware, isAbortedRead };
