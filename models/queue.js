const mongoose = require("../services/connector.js"), { App } = require("./app.js");
const registerAuditLog = require("../services/audit-log.js");

// queue job schema
const QueueJob = mongoose.model("QueueJob", (function()
{
    // an attempt to hand the job over to an app listening to event "queue.<queue name>"
    const callSchema = new mongoose.Schema(
    {
        app: { type: mongoose.Schema.Types.ObjectId, ref: "App", required: true },
        called_at: { type: Date, required: true },
        accepted: { type: Boolean, required: true },
        http_status: Number,
        error: String
    });

    // an outcome reported back by the app that accepted the job
    const reportSchema = new mongoose.Schema(
    {
        app: { type: mongoose.Schema.Types.ObjectId, ref: "App", required: true },
        reported_at: { type: Date, required: true, default: () => new Date() },
        outcome: { type: String, enum: [ "success", "temporary_error", "permanent_error" ], required: true },
        message: String,
        result: mongoose.Schema.Types.Mixed
    });

    const schemaDefinition = (
    {
        queue: { type: String, required: true },
        payload: mongoose.Schema.Types.Mixed,
        priority: { type: Number, default: 5 }, // higher priority jobs are dispatched first
        max_retries: { type: Number, default: 3, min: 0 },
        retries: { type: Number, default: 0 },
        status: { type: String, enum: [ "queued", "dispatching", "accepted", "succeeded", "failed", "cancelled" ], default: "queued" },
        enqueued_at: { type: Date, default: () => new Date() },
        queued_at: { type: Date, default: () => new Date() }, // position within priority; reset when re-queued after a temporary error
        enqueued_by: {
            app: { type: mongoose.Schema.Types.ObjectId, ref: "App" },
            user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }
        },
        attempts: { type: Number, default: 0 }, // calls in a row without any app accepting the job
        not_before: Date, // the job is not handed over again until then
        dispatching_since: Date,
        dispatching_to: { type: mongoose.Schema.Types.ObjectId, ref: "App" }, // app currently being called
        accepted_by: { type: mongoose.Schema.Types.ObjectId, ref: "App" },
        accepted_at: Date,
        timed_out: Boolean, // failed, as the app that accepted the job did not report any outcome
        finished_at: Date,
        calls: [ callSchema ],
        reports: [ reportSchema ]
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false });
    schema.index({ queue: 1, status: 1, priority: -1, queued_at: 1 });
    registerAuditLog(schema, "QueueJob");
    return schema;
})());

const runningQueues = new Set(), pendingQueues = new Set();

const MAX_CALLS = 20; // only the latest calls of a job are kept
const ACCEPTED_TIMEOUT = 24 * 60 * 60 * 1000; // for reporting the outcome of an accepted job
const DISPATCHING_TIMEOUT = 2 * 60 * 1000; // for a single app to be called, which takes 10 seconds at most
const UNAVAILABLE = [ 429, 502, 503, 504 ]; // http statuses telling that an app cannot be reached or is busy

// waiting time after the given number of attempts: 30 seconds, doubling each time up to an hour
const backOff = (attempts) => Math.min(30 * 1000 * 2 ** Math.min(attempts, 10), 60 * 60 * 1000);

// jobs that are due to be handed over
const dueJobs = () => ({ status: "queued", $or: [ { not_before: null }, { not_before: { $lte: new Date() } } ] });

// hands the job over to the first app listening to "queue.<queue name>" that responds with a 2xx status; returns whether
// it was "accepted" or "refused", or if there is no use in trying other jobs of the queue, as apps are "unavailable"
QueueJob.dispatch = async function(job)
{
    const event = "queue." + job.queue, webhooks = await App.findWebhooks(event);
    let isUnavailable = !webhooks.length;

    for(let webhook of webhooks)
    {
        let call = { app: webhook.app_id, called_at: new Date() };

        try
        {
            await QueueJob.updateOne({ _id: job._id }, { $set: { dispatching_to: webhook.app_id, dispatching_since: new Date() } });

            let response = await App.sendWebhook(webhook, {
                event,
                payload: job.payload,
                job: { _id: job._id, queue: job.queue, priority: job.priority, retries: job.retries, max_retries: job.max_retries, enqueued_at: job.enqueued_at }
            });

            call.http_status = response.status;
            call.accepted = response.ok;

            if(!response.ok)
                call.error = (await response.text()).substring(0, 1000);
        }
        catch(x)
        {
            call.accepted = false;
            call.error = String(x?.message || x);
        }

        await QueueJob.updateOne({ _id: job._id }, { $push: { calls: { $each: [ call ], $slice: -MAX_CALLS } } });
        isUnavailable ||= !call.accepted && (!call.http_status || UNAVAILABLE.includes(call.http_status));

        if(call.accepted)
        {
            // the app might already have reported an outcome while its webhook was still being called
            await QueueJob.updateOne({ _id: job._id, status: "dispatching" },
                { $set: { status: "accepted", accepted_by: webhook.app_id, accepted_at: new Date(), attempts: 0 }, $unset: { dispatching_to: true, dispatching_since: true, not_before: true } });
            return "accepted";
        }
    }

    // no app accepted the job: it keeps its position in the queue, but has to wait longer each time so that it does not hold
    // up other jobs; it fails after being refused max_retries times, but not for apps merely being unavailable
    const attempts = job.attempts ?? 0, isFailed = !isUnavailable && job.retries >= job.max_retries;
    await QueueJob.updateOne({ _id: job._id, status: "dispatching" }, {
        $set: isFailed ? { status: "failed", finished_at: new Date() } : { status: "queued", ...(webhooks.length ? { not_before: new Date(Date.now() + backOff(attempts)) } : {}) },
        $inc: { attempts: webhooks.length ? 1 : 0, retries: isUnavailable || isFailed ? 0 : 1 },
        $unset: { dispatching_to: true, dispatching_since: true }
    });
    return isUnavailable ? "unavailable" : "refused";
};

// dispatches queued jobs of a queue in order of priority and queue position until none is due or no app is available
QueueJob.processQueue = async function(queue)
{
    if(runningQueues.has(queue))
        return pendingQueues.add(queue);

    runningQueues.add(queue);

    try
    {
        do
        {
            pendingQueues.delete(queue);

            for(;;)
            {
                let job = await QueueJob.findOneAndUpdate({ queue, ...dueJobs() }, { $set: { status: "dispatching", dispatching_since: new Date() } },
                    { sort: { priority: -1, queued_at: 1 }, returnDocument: "after" });

                if(!job || await QueueJob.dispatch(job) === "unavailable")
                    break;
            }
        }
        while(pendingQueues.has(queue));
    }
    catch(x)
    {
        require("../services/logger.js").Logger.log("error", `could not process queue ${queue}`, x?.message || x);
    }
    finally
    {
        runningQueues.delete(queue);
    }
};

// records an app's reported outcome; temporary errors re-add the job to the back of its queue until max_retries is exceeded
QueueJob.report = async function(job, app_id, outcome, message, result)
{
    const now = new Date(), report = { app: app_id, reported_at: now, outcome, message, result };
    let update;

    if(outcome === "success")
        update = { $set: { status: "succeeded", finished_at: now } };

    else if(outcome === "permanent_error" || job.retries >= job.max_retries)
        update = { $set: { status: "failed", finished_at: now } };

    else update = { $set: { status: "queued", queued_at: now }, $inc: { retries: 1 } };

    update.$set.accepted_by = app_id;
    update.$set.accepted_at = job.accepted_at || now;
    update.$unset = { dispatching_to: true, dispatching_since: true, timed_out: true };
    update.$push = { reports: report };

    // only the app that accepted the job (or is currently being handed the job) may report its outcome, even if it is late
    let { matchedCount } = await QueueJob.updateOne({ _id: job._id, $or: [
        { status: "accepted", accepted_by: app_id },
        { status: "failed", timed_out: true, accepted_by: app_id },
        { status: "dispatching", dispatching_to: app_id }
    ] }, update);

    if(matchedCount && update.$set.status === "queued")
        QueueJob.processQueue(job.queue);

    return matchedCount > 0;
};

// recovers jobs interrupted by a restart, and gives up on accepted jobs without a reported outcome; they are not handed over
// again automatically, as the app might have done its work and only failed to report it
QueueJob.recover = async function()
{
    const olderThan = (field, age) => ({ $or: [ { [field]: null }, { [field]: { $lt: new Date(Date.now() - age) } } ] });

    await QueueJob.updateMany({ status: "dispatching", ...olderThan("dispatching_since", DISPATCHING_TIMEOUT) },
        { $set: { status: "queued" }, $unset: { dispatching_to: true, dispatching_since: true } });
    await QueueJob.updateMany({ status: "accepted", ...olderThan("accepted_at", ACCEPTED_TIMEOUT) },
        { $set: { status: "failed", timed_out: true, finished_at: new Date() } });
};

// periodically recovers jobs and dispatches those that are due; must only be run by one of several instances
QueueJob.startDispatcher = async function(interval = 30000)
{
    const sweep = async () =>
    {
        try
        {
            await QueueJob.recover();
            for(let queue of await QueueJob.distinct("queue", dueJobs()))
                QueueJob.processQueue(queue);
        }
        catch(x)
        {
            require("../services/logger.js").Logger.log("error", "could not sweep queues", x?.message || x);
        }
    };

    await sweep();
    setInterval(sweep, interval).unref();
};

module.exports = { QueueJob };
