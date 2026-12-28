const { newEnforcer, Util } = require("casbin"), { MongoAdapter } = require("casbin-mongodb-adapter");
const { Session } = require("../models/user.js"), { CLASSIFIED_FILES, requiredActions } = require("./classifications.js");

// subjects, scopes and the built-in administrator role as used in the policies (see casbin-allow-deny.conf):
// - subjects are "user::<id>", "app::<id>" and "role::<id>"
// - scopes are "business::<id>" for data belonging to a business, "system" for everything else; role assignments and
//   policies may use the patterns "business::*" (all businesses, including ones created later) and "*" (everything)
const ADMIN_ROLE = "role::admin";
const SYSTEM = "system";

const subjectOfUser = (user_id) => `user::${user_id}`;
const subjectOfApp = (app_id) => `app::${app_id}`;
const subjectOfRole = (role_id) => `role::${role_id}`;
const scopeOf = (business_id) => business_id ? `business::${business_id}` : SYSTEM; // "*" for all businesses

let enforcerPromise = null;

/** returns the enforcer, which is created once and shared by all requests */
function getEnforcer()
{
    return enforcerPromise ??= createEnforcer().catch(x =>
    {
        enforcerPromise = null; // retry on next call
        throw x;
    });
}

async function createEnforcer()
{
    // keep the policies in the same database as all other data (the adapter would use a separate "casbindb" otherwise),
    // so that they are covered by dumps and backups and several installations can share one server; the database is
    // the one mongoose uses, i.e. the one named in the connection string (or mongoose's default if none is named)
    const connection = require("./connector.js").connection;
    await connection.asPromise();
    const database = connection.db.databaseName;

    const adapter = await MongoAdapter.newAdapter(
    {
        uri: require("./config.js").mongoUri(),
        database,
        collection: "casbin",
    });

    const confFile = require("path").resolve(__dirname, "..", "casbin-allow-deny.conf");
    const enforcer = await newEnforcer(confFile, adapter);

    // let role assignments in "business::*" or "*" apply to concrete businesses
    await enforcer.addNamedDomainMatchingFunc("g", Util.keyMatchFunc);

    // the built-in administrator role may do everything everywhere
    if(!await enforcer.hasPolicy(ADMIN_ROLE, "*", "*", "*", "allow"))
        await enforcer.addPolicy(ADMIN_ROLE, "*", "*", "*", "allow");

    // files of all classifications are accessible to everybody who may access documents, unless it is denied
    if(!await enforcer.hasPolicy("*", "*", CLASSIFIED_FILES, "*", "allow"))
        await enforcer.addPolicy("*", "*", CLASSIFIED_FILES, "*", "allow");

    // denying a classification also denies all higher ones
    const enforce = enforcer.enforce.bind(enforcer);
    enforcer.enforce = async (subject, scope, object, action) =>
    {
        if(object !== CLASSIFIED_FILES)
            return await enforce(subject, scope, object, action);

        const required = requiredActions(action);
        for(let lower of required)
            if(!await enforce(subject, scope, object, lower))
                return false;
        return required.length > 0;
    };

    // policy changes are made through the primary instance, so secondary instances need to pick them up
    if(require("./config.js").isSecondaryInstance())
        setInterval(() => enforcer.loadPolicy().catch(x =>
            require("./logger.js").Logger.log("error", "could not reload permissions", x?.message || x)), 60000).unref();

    for(let [ key, func ] of Object.entries({ requirePermission, isAllowed, isAllowedFor, subjectsOf, isAdministrator, businessOf }))
        enforcer[key] = func.bind(enforcer);

    return enforcer;
}

/**
 * returns the subjects acting in a request: the user of the session and/or the app
 * @param {Express.Request} req
 * @returns {Promise<string[]>}
 */
async function subjectsOf(req)
{
    let subjects = [];

    if(req?.auth?.session_id)
    {
        // the user of the session was already resolved for this request (see audit-context.js), saving a lookup per check
        const actor = require("./audit-context.js").getActor();
        const user = actor.session_id && String(actor.session_id) === String(req.auth.session_id) ? actor.user_id :
            (await Session.findOne({ _id: req.auth.session_id }, "user").lean())?.user;

        if(user)
            subjects.push(subjectOfUser(user));
    }

    if(req?.auth?.app_id)
        subjects.push(subjectOfApp(req.auth.app_id));

    return subjects;
}

/**
 * checks if the request may perform an action on an object
 *
 * An app may act on its own permissions. If it holds a token with a user session attached (oauth flow), it may also
 * do whatever that user may do, even if the app itself is not authorized to. A request is therefore allowed if either
 * its app or its user is allowed.
 *
 * @param {Express.Request} req
 * @param {string} action e.g. "read", "write", "delete" or a named action such as "record"
 * @param {string} object area from the permission catalog, e.g. "documents"
 * @param {string|null} business id of the business the object belongs to, or null for system areas
 * @returns {Promise<boolean>}
 */
async function isAllowed(req, action, object, business = null)
{
    return await this.isAllowedFor(await this.subjectsOf(req), scopeOf(business), object, action);
}

/**
 * whether one of the subjects may perform an action on an object; access to classified files is only taken away by
 * permissions though, so none of the subjects may be denied it: a user must not get around that by using an app
 */
async function isAllowedFor(subjects, scope, object, action)
{
    for(let subject of subjects)
        if(await this.enforce(subject, scope, object, action) !== (object === CLASSIFIED_FILES))
            return object !== CLASSIFIED_FILES;

    return object === CLASSIFIED_FILES && subjects.length > 0;
}

/**
 * like isAllowed(), but responds with 403 and throws "handled" if the request is not allowed
 * @throws {string} "handled" if the permission is denied, which the api error handler ignores
 */
async function requirePermission(req, action, object, business, res)
{
    if(await this.isAllowed(req, action, object, business))
        return true;

    res.status(403).send({ error: "permission denied", details: `${action} ${object}` });
    throw "handled";
}

/**
 * returns the id of the business a record belongs to, to check permissions for records addressed by their own id;
 * returns "*" for records that belong to no business (or do not exist), so that permission for all businesses is required
 */
async function businessOf(model, id)
{
    const record = await model.findOne({ _id: id }, "business").lean().catch(() => null);
    return record?.business ?? "*";
}

/** whether a subject holds full permissions everywhere, i.e. the administrator role */
async function isAdministrator(subject)
{
    return await this.enforce(subject, "*", "*", "*");
}

module.exports = { getEnforcer, ADMIN_ROLE, SYSTEM, subjectOfUser, subjectOfApp, subjectOfRole, scopeOf };
