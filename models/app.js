const mongoose = require("../services/connector.js"), cmd = require("node:child_process"), jwt = require("jsonwebtoken");
const registerAuditLog = require("../services/audit-log.js");

// app schema
const App = mongoose.model("App", (function()
{
    const webhookSchema = new mongoose.Schema(
    {
        event: { type: String, required: true },
        url: { type: String, required: true }
    });

    const translationSchema = new mongoose.Schema(
    {
        language: { type: String, required: true },
        text: { type: String, required: true }
    });

    // an area the app declares for the permission catalog; stored with the app's namespace (see services/permissions.js)
    const permissionSchema = new mongoose.Schema(
    {
        object: { type: String, required: true, match: /^[\w.-]+(\/[\w.-]+)*$/ },
        scope: { type: String, enum: [ "business", "system" ], required: true },
        actions: { type: [ String ], required: true },
        name: { type: String, required: true },
        translated_names: [ translationSchema ]
    }, { _id: false });

    // an executable the app asks to be run with; it is kept apart from install_path and auto_start_command and only copied
    // there once an administrator approved it (see services/app-executable.js); its id identifies exactly this request
    const requestedExecutableSchema = new mongoose.Schema(
    {
        install_path: { type: String, required: true },
        auto_start_command: { type: String, required: true },
        status: { type: String, enum: [ "pending", "rejected" ], default: "pending" }, // approved ones are removed
        requested_at: { type: Date, default: () => new Date() },
        decided_by: { type: mongoose.Schema.Types.ObjectId, ref: "User" }
    });

    const schemaDefinition = (
    {
        bundle_id: { type: String, index: { unique: true, sparse: true } }, // apps registered without a bundle id have none
        secret: { type: String, required: true, default: () => require("crypto").randomBytes(48).toString("hex") },
        name: { type: String, required: true },
        translated_names: [ translationSchema ],
        description: String,
        icon: String,
        link: String,
        api: String,
        redirect_uris: [ String ], // for oauth flow
        install_path: String,
        auto_start_command: String,
        requested_executable: requestedExecutableSchema,
        license_key: String,
        market_subscription_key: String, // subscription code the app was installed with from the marketplace
        pid: String,
        webhooks: [ webhookSchema ],
        permissions: [ permissionSchema ]
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, autoIndex: false });
    schema.path("pid").index(true);
    registerAuditLog(schema, "App", { redact: [ "secret", "license_key", "market_subscription_key" ] });
    return schema;
})());

// oauth code schema
const OAuthCode = mongoose.model("OAuthCode", (function()
{
    const schemaDefinition = (
    {
        code_hash: { type: String, required: true }, // see services/one-time-code.js
        session: { type: mongoose.Schema.Types.ObjectId, ref: "Session", required: true },
        app_id: { type: mongoose.ObjectId, required: true },
        expires_at: { type: Date, required: true, default: () => new Date(new Date().getTime() + 15 * 60 * 1000) }
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, autoIndex: false });
    schema.index({ expires_at: 1 }, { expireAfterSeconds: 0 }); // expired codes are removed by mongodb
    schema.index({ code_hash: 1 });
    registerAuditLog(schema, "OAuthCode", { redact: [ "code_hash" ] });
    return schema;
})());

// secret used to sign tokens that authenticate core and apps towards other apps (verifiable via /api/v1/apps/:id/verify-token/:token)
App.appToAppTokenSecret = require("../services/config.js").appToAppTokenSecret;

// returns all apps with a webhook registered for the specified event as [ { app_id, url } ], ordered by app id
App.findWebhooks = async function(event)
{
    return await App.aggregate(
    [
        { $unwind: "$webhooks" },
        { $match: { "webhooks.event": event } },
        { $sort: { _id: 1 } },
        { $project: { _id: false, app_id: "$_id", event: "$webhooks.event", url: "$webhooks.url" } }
    ]);
};

// sends a json payload to an app's webhook url, authenticated by a core-issued token (sub "yabooks-core", aud app id)
App.sendWebhook = async function(webhook, body, timeout = 10000)
{
    const token = jwt.sign({ iss: "yabooks-core", sub: "yabooks-core", aud: String(webhook.app_id) }, App.appToAppTokenSecret, { expiresIn: "5m" });

    return await fetch(webhook.url,
    {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout)
    });
};

// calls all webhooks for the specified event; webhooks registered as "<event>.own" are only called if the event concerns
// a record owned by the webhook's app (owner_app_id)
App.callWebhooks = async function(event, payload, owner_app_id = null)
{
    try
    {
        let webhooks = [
            ...await App.findWebhooks(event),
            ...(owner_app_id ? (await App.findWebhooks(event + ".own")).filter(webhook => String(webhook.app_id) === String(owner_app_id)) : [])
        ];

        await Promise.all(webhooks.map(async webhook =>
        {
            try
            {
                let response = await App.sendWebhook(webhook, { event, payload });
                if(!response.ok)
                    require("../services/logger.js").Logger.log("error", `webhook ${webhook.event} of app ${webhook.app_id} responded with http status ${response.status}`);
            }
            catch(x)
            {
                require("../services/logger.js").Logger.log("error", `webhook ${webhook.event} of app ${webhook.app_id} could not be called`, x?.message || x);
            }
        }));
    }
    catch(x)
    {
        require("../services/logger.js").Logger.log("error", x?.message || x);
    }
};

// returns the webhook url for the specified event and app
App.getWebhook = async function(event, app_id)
{
    let webhooks = await App.aggregate(
    [
        { $match: { _id: new mongoose.Types.ObjectId(app_id) } },
        { $unwind: "$webhooks" },
        { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$webhooks" ] } } },
        { $match: { event } }
    ]);

    if(webhooks && webhooks.length > 0)
        return webhooks[0].url;

    else throw `no webhook for event "${event}" found for app ${app_id}`;
};

// child processes of the locally installed apps started by this core instance, by app id
const processes = new Map();

// starts a locally installed app as a child process
App.startApp = async function(app)
{
    const { Logger } = require("../services/logger.js");

    // install dependencies the app declares but are missing, e.g. if they were not shipped within its package
    await require("../services/app-installer.js").installDependencies(app.install_path);

    // prepare environment variables for app
    let env = {
        PATH: process.env.PATH,
        LOG_LEVEL: require("../services/settings.js").Settings.get("log_level").toUpperCase(),
        YABOOKS_CORE_BASE_URL: process.env.base_url || `http://localhost:${process.env.port}/`,
        YABOOKS_IS_SECONDARY_INSTANCE: String(require("../services/config.js").isSecondaryInstance()), // the sdk only accepts "true"
        YABOOKS_APP_ID: app._id,
        YABOOKS_APP_SECRET: app.secret,
        YABOOKS_APP_LICENSE_KEY: app.license_key || app.market_subscription_key // read by the yabooks-app sdk (getLicenseKey)
    };

    if(process.platform === "win32")
        env.SystemRoot = process.env.SystemRoot;

    // within the desktop app, node is not necessarily installed, so node apps are run by the electron binary acting as node
    let command = app.auto_start_command;
    if(process.versions.electron && /^node(\s|$)/.test(command))
    {
        command = JSON.stringify(process.execPath) + command.substring(4);
        env.ELECTRON_RUN_AS_NODE = "1";
    }

    // start app as child process in its own process group, so it can be stopped including the processes it spawns
    const app_script = (process.env.shell_init ? `${process.env.shell_init};` : "") + command;
    const child = cmd.spawn(app_script, {
        cwd: app.install_path,
        env,
        stdio: [ "ignore", "pipe", "pipe" ],
        shell: process.env.shell || true,
        detached: process.platform !== "win32"
    });

    processes.set(String(app._id), child);

    // route the app's output through the logger, so it shows up in the system log tagged with the app
    require("node:readline").createInterface({ input: child.stdout }).on("line", line => Logger.logFrom(String(app._id), "info", line));
    require("node:readline").createInterface({ input: child.stderr }).on("line", line => Logger.logFrom(String(app._id), "error", line));

    child.on("error", err => Logger.log("error", `app ${app.name} could not be started`, err?.message || err));

    child.on("exit", (code, signal) =>
    {
        if(processes.get(String(app._id)) !== child)
            return; // app has been stopped on purpose

        processes.delete(String(app._id));
        Logger.log("error", `app ${app.name} exited with ${signal ? `signal ${signal}` : `code ${code}`}`);
        App.updateOne({ _id: app._id, pid: String(child.pid) }, { $unset: { pid: true } }).catch(() => null);
    });

    // spawn failures (e.g. a missing shell) are only reported asynchronously, so wait until the process actually started
    const started = await new Promise(resolve =>
    {
        child.once("spawn", () => resolve(true));
        child.once("error", () => resolve(false));
    });

    if(!started)
    {
        if(processes.get(String(app._id)) === child)
            processes.delete(String(app._id));
        await App.updateOne({ _id: app._id }, { $unset: { pid: true } }).catch(() => null);
        return;
    }

    // store process id in the database
    await App.updateOne({ _id: app._id }, { pid: child.pid });
    Logger.log("info", "successfully started app", app.name);
};

// stops a locally installed app started by this core instance, including the processes it spawned
App.stopApp = async function(app_id)
{
    const child = processes.get(String(app_id));
    if(!child)
        return;

    processes.delete(String(app_id));
    const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", resolve));

    try
    {
        if(process.platform === "win32")
            cmd.execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: "ignore" });
        else process.kill(-child.pid, "SIGTERM");
    }
    catch(x) { child.kill(); }

    // give the app a moment to shut down gracefully before it is killed
    const timeout = new Promise(resolve => setTimeout(resolve, 5000).unref());
    if(await Promise.race([ exited.then(() => true), timeout ]) !== true)
        try { process.kill(-child.pid, "SIGKILL"); } catch(x) { child.kill("SIGKILL"); }

    await App.updateOne({ _id: app_id }, { $unset: { pid: true } });
    require("../services/logger.js").Logger.log("info", "stopped app", app_id);
};

// deletes the documents of a deleted app that are not assigned to a business (i.e. its app configuration), as nothing
// can access them anymore; documents of businesses are business data and are kept; never throws, failures are logged
App.deleteDocumentsOfDeletedApp = async function(app_id)
{
    const { Document, DocumentVersion, DocumentLink } = require("./document.js"), { Comment } = require("./comment.js");
    const { Logger } = require("../services/logger.js");

    // removes a document together with everything that only exists because of it: its binary on disk, archived
    // versions, links and comments; the individual steps are best effort once the record itself is gone
    const deleteDocumentCompletely = async (id) =>
    {
        await Document.deleteOne({ _id: id });

        await Document.deleteFromDisk(id).catch(x =>
        {
            if(x?.code != "ENOENT")
                Logger.log("error", `could not delete binary of document ${id}`, x?.message || x);
        });
        await DocumentVersion.deleteCompletely({ document: id }).catch(x => Logger.log("error", `could not delete versions of document ${id}`, x?.message || x));
        await DocumentLink.deleteMany({ $or: [ { from: id }, { to: id } ] }).catch(() => {});
        await Comment.deleteMany({ referenced_entity: "Document", referenced_id: id }).catch(() => {});
    };

    try
    {
        // only clean up after the app is really gone, otherwise its configuration would be lost while it still exists
        if(await App.exists({ _id: app_id }))
            return Logger.log("warn", `not deleting documents of app ${app_id}, as it still exists`);

        const documents = await Document.find({ owned_by: app_id, business: null }, "_id").lean();
        for(const { _id } of documents)
            try { await deleteDocumentCompletely(_id); }
            catch(x) { Logger.log("error", `could not delete document ${_id} of deleted app ${app_id}`, x?.message || x); }

        if(documents.length)
            Logger.log("info", `deleted ${documents.length} document(s) without business of deleted app ${app_id}`);
    }
    catch(x) { Logger.log("error", `could not delete documents of deleted app ${app_id}`, x?.message || x); }
};

// apps run in their own process groups, so they need to be stopped explicitly when the core shuts down
const stopAllApps = () =>
{
    for(let child of processes.values())
        try
        {
            if(process.platform === "win32") cmd.execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: "ignore" });
            else process.kill(-child.pid, "SIGTERM");
        }
        catch(x) { /* already gone */ }
};
process.on("exit", stopAllApps);
for(let signal of [ "SIGINT", "SIGTERM" ])
    process.once(signal, () => { stopAllApps(); process.exit(128 + require("node:os").constants.signals[signal]); });

// starts locally installed apps
App.startLocalApps = async function()
{
    let query = await App.find({ install_path: { $ne: null }, auto_start_command: { $ne: null } },
        { _id: true, name: true, install_path: true, auto_start_command: true, secret: true, license_key: true, market_subscription_key: true });

    for(let app of query)
        try
        {
            await App.startApp(app);
        }
        catch(err)
        {
            require("../services/logger.js").Logger.log("error", "could not start app", app.name, err?.message || err);
        }
};

module.exports = { App, OAuthCode };
