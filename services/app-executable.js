// Apps running on this server are started with the command auto_start_command within the directory install_path, i.e. whoever
// sets them can run anything on the server. Apps may therefore only ask for changing them: the request is stored apart from
// the values in use (requested_executable), and all administrators get a task. The first one to approve or reject it
// decides for everyone; an approved executable replaces the current one and the app is (re)started with it.

const path = require("node:path");
const { App } = require("../models/app.js"), { ObjectId } = require("./connector.js").Types;
const { activeAdministrators } = require("./permissions.js"), { notify, remove } = require("./notifications.js");

const MAX_LENGTH = 1000;

const fail = (message) => { throw Object.assign(new Error(message), { statusCode: 400 }); };

/**
 * reads the executable an app asks for from a request body; a field that is missing keeps its current value
 * @returns {Promise<{ install_path: string, auto_start_command: string }|null>} null if the body does not contain any
 */
async function resolveExecutable(app_id, body)
{
    const fields = [ "install_path", "auto_start_command" ];
    if(fields.every(field => body?.[field] === undefined))
        return null;

    const current = await App.findOne({ _id: app_id }, fields).lean(), executable = {};
    for(let field of fields)
    {
        const value = executable[field] = body[field] === undefined ? current?.[field] : body[field];

        if(typeof value !== "string" || !value.trim())
            fail(`${field} must be a non-empty string`);
        if(value.length > MAX_LENGTH)
            fail(`${field} is too long`);

        // administrators have to see what they approve, so nothing may hide parts of it (e.g. line breaks, text direction marks)
        if(/[\p{C}\p{Zl}\p{Zp}]/u.test(value))
            fail(`${field} contains invisible characters`);
    }

    if(!path.isAbsolute(executable.install_path))
        fail("install_path must be an absolute path");

    return executable;
}

const isSame = (a, b) => a?.install_path === b.install_path && a?.auto_start_command === b.auto_start_command;

/** deletes the tasks of all administrators for a request */
const removeTasks = async (request_id) => await remove({ executable_request: request_id });

// creates a task for every administrator in their language
async function createTasks(enforcer, app, request_id, executable)
{
    const { FieldTranslation } = require("../models/translation.js"), { Logger } = require("./logger.js");
    const texts = await FieldTranslation.find({ code: { $in: [ "apps-registry.executable.task", "apps-registry.executable.task.text" ] } }).lean();

    for(let user of await activeAdministrators(enforcer))
        try
        {
            const language = String(user.preferred_language ?? "en").split("-")[0];
            const translate = (code) =>
            {
                const matches = texts.filter(text => text.code === code);
                const text = (matches.find(t => t.language === language) ?? matches.find(t => t.language === "en"))?.text ?? "{app}: {command} ({path})";

                // apps choose their name and bundle id freely, so these must not be able to imitate further lines of the text
                const plain = (value) => String(value).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").slice(0, 80);
                const values = { app: plain(app.name), id: plain(app.bundle_id || app._id), command: executable.auto_start_command, path: executable.install_path };
                return text.replace(/\{(app|id|command|path)\}/g, (_, key) => values[key]);
            };

            await notify({ user: user._id, type: "user_task", title: translate("apps-registry.executable.task"), text: translate("apps-registry.executable.task.text"),
                icon: "🛡️", link: "/apps/", executable_request: request_id });
        }
        catch(x) { Logger.log("error", "could not ask administrator to approve an executable", String(user._id), x?.message || x); }
}

/**
 * asks all administrators to approve an executable, unless it is already approved, pending or rejected
 * @returns {Promise<"approved"|"pending"|"rejected">} state of the executable
 */
async function requestExecutable(enforcer, app_id, executable)
{
    const app = await App.findOne({ _id: app_id }, "name bundle_id install_path auto_start_command requested_executable").lean();
    const previous = app.requested_executable;

    if(isSame(previous, executable))
        return previous.status;

    const approved = isSame(app, executable), _id = new ObjectId();

    // only replaces the request read above, so that a simultaneous request does not leave tasks behind
    const { matchedCount } = await App.updateOne({ _id: app_id, "requested_executable._id": previous?._id ?? null },
        approved ? { $unset: { requested_executable: true } } : { $set: { requested_executable: { ...executable, _id, status: "pending", requested_at: new Date() } } });
    if(!matchedCount)
        throw Object.assign(new Error("the executable is being changed by another request"), { statusCode: 409 });

    if(previous)
        await removeTasks(previous._id);
    if(approved)
        return "approved"; // the app went back to the executable in use

    await createTasks(enforcer, app, _id, executable);

    // decided on, replaced or removed while the tasks were being created
    if(!await App.exists({ _id: app_id, "requested_executable._id": _id, "requested_executable.status": "pending" }))
        await removeTasks(_id);

    return "pending";
}

/**
 * approves or rejects a requested executable; must only be called for administrators
 * @param {boolean} options.reconsider whether to approve an executable that has been rejected before
 * @returns {Promise<boolean>} false if someone else already decided, or the app replaced the request meanwhile
 */
async function decideExecutable(request_id, approve, { reconsider = false } = {})
{
    const { Logger } = require("./logger.js"), { user_id } = require("./audit-context.js").getActor();

    if(!/^[0-9a-f]{24}$/.test(request_id))
        return false;

    // requests are never altered, a new one gets a new id: what is applied below is what the administrator has seen
    const filter = { "requested_executable._id": request_id, "requested_executable.status": approve && reconsider ? "rejected" : "pending" };
    const requested = (await App.findOne(filter, "requested_executable").lean())?.requested_executable;
    if(!requested)
        return false;

    const { install_path, auto_start_command } = requested;
    const app = await App.findOneAndUpdate(filter, approve ?
        { $set: { install_path, auto_start_command }, $unset: { requested_executable: true } } :
        { $set: { "requested_executable.status": "rejected", "requested_executable.decided_by": user_id } }, { returnDocument: "after" });
    if(!app)
        return false;

    await removeTasks(request_id);
    Logger.log("info", `executable of app ${app.name} (${app._id}) ${approve ? "approved" : "rejected"} by user ${user_id}: ${auto_start_command} in ${install_path}`);

    // starting may take a while (e.g. installing dependencies), and the decision stands even if it fails
    if(approve)
        App.stopApp(app._id).then(() => App.startApp(app)).catch(x => Logger.log("error", "could not start app", app.name, x?.message || x));

    return true;
}

module.exports = { resolveExecutable, requestExecutable, decideExecutable, removeTasks };
