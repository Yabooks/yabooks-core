// catalog of the areas (casbin objects) permissions can be granted for, and the actions available per area;
// areas with scope "business" are granted per business, areas with scope "system" apply to the whole installation
// areas with levels are granted to everybody and can only be denied; denying an action also denies all following ones
const { CLASSIFIED_FILES, actions: classificationActions } = require("./classifications.js");
const coreCatalog = [
    { scope: "business", object: "business", actions: [ "read", "write", "delete", "lock-period", "unlock-period" ] },
    { scope: "business", object: "documents", actions: [ "read", "write", "delete" ] },
    { scope: "business", object: CLASSIFIED_FILES, actions: classificationActions, levels: true }, // files of documents by classification, see classifications.js
    { scope: "business", object: "general-ledger", actions: [ "read", "record" ] },
    { scope: "business", object: "accounts", actions: [ "read", "write", "delete" ] },
    { scope: "business", object: "assets", actions: [ "read", "write", "delete" ] },
    { scope: "business", object: "cost-centers", actions: [ "read", "write", "delete" ] },
    { scope: "system", object: "businesses", actions: [ "write" ] },
    { scope: "system", object: "identities", actions: [ "read", "write", "delete" ] },
    { scope: "system", object: "tax-codes", actions: [ "read", "write", "delete" ] },
    { scope: "system", object: "translations", actions: [ "write", "delete" ] },
    { scope: "system", object: "yacob", actions: [ "use" ] },
    { scope: "system", object: "apps", actions: [ "write", "install", "delete" ] }, // listing apps stays open, as the home screen launches them; install runs app packages locally
    { scope: "system", object: "users", actions: [ "read", "write" ] },
    { scope: "system", object: "permissions", actions: [ "read", "write" ] },
    { scope: "system", object: "settings", actions: [ "read", "write" ] },
    { scope: "system", object: "logs", actions: [ "read" ] },
    { scope: "system", object: "jobs", actions: [ "read", "write" ] },
    { scope: "system", object: "dumps", actions: [ "dump-all" ] } // full backups of the database and data directory, i.e. all data of all businesses
];

// scopes a role can be assigned in: everything, all businesses, or one business
const roleScopeRegex = /^(\*|business::\*|business::[0-9a-f]{24})$/;

// object name of an area declared by an app, namespaced to avoid collisions with core areas and other apps
const appObject = (app, object) => `app/${app.bundle_id || app._id}/${object}`;

/** returns the core catalog plus the areas declared by installed apps */
async function getCatalog()
{
    const { App } = require("../models/app.js");
    const apps = await App.find({ "permissions.0": { $exists: true } }, "name bundle_id permissions").lean();

    return [
        ...coreCatalog.map(entry => ({ ...entry, app: null })),
        ...apps.flatMap(app => app.permissions.map(entry => (
        {
            scope: entry.scope,
            object: appObject(app, entry.object),
            actions: entry.actions,
            name: entry.name,
            translated_names: entry.translated_names,
            app: { _id: app._id, name: app.name }
        })))
    ];
}

/**
 * validates a policy against the catalog and returns an error message, or null if the policy is valid
 * @param {{ object: string, action: string, effect: string, scope?: string }} policy scope is only checked if given
 */
function validatePolicy(catalog, { object, action, effect, scope })
{
    const entry = catalog.find(entry => entry.object === object);

    if(!entry)
        return `unknown area ${object}`;

    if(!entry.actions.includes(action))
        return `unknown action ${action} for area ${object}`;

    if(![ "allow", "deny" ].includes(effect))
        return "effect must be allow or deny";

    if(entry.levels && effect !== "deny")
        return `area ${object} is allowed unless denied`;

    if(scope !== undefined && !(entry.scope === "system" ? scope === "system" : /^business::(\*|[0-9a-f]{24})$/.test(scope)))
        return `scope ${scope} does not fit area ${object}`;

    return null;
}

/**
 * evaluates which actions the given subjects may perform per area; one of the subjects being allowed is enough
 * @param {string[]} subjects
 * @param {string|null} business id of a business to evaluate business areas for; all businesses if null
 * @returns {Promise<Object<string, Object<string, boolean>>>} e.g. { documents: { read: true, write: false } }
 */
async function evaluate(enforcer, catalog, subjects, business = null)
{
    const result = {};

    for(let entry of catalog)
    {
        const scope = entry.scope === "system" ? "system" : `business::${business || "*"}`;
        result[entry.object] = {};

        for(let action of entry.actions)
            result[entry.object][action] = await enforcer.isAllowedFor(subjects, scope, entry.object, action);
    }

    return result;
}

/** all active users holding the administrator role, as [ { _id, preferred_language } ] */
async function activeAdministrators(enforcer)
{
    const { User } = require("../models/user.js"), { ADMIN_ROLE } = require("./casbin.js");

    const ids = (await enforcer.getFilteredGroupingPolicy(1, ADMIN_ROLE, "*"))
        .map(([ subject ]) => subject.match(/^user::([0-9a-f]{24})$/)?.[1])
        .filter(Boolean);

    return await User.find({ _id: { $in: ids }, active: { $ne: false } }, "preferred_language").lean();
}

/** whether an active user other than the given one holds the administrator role, so that nobody gets locked out */
async function hasOtherActiveAdministrator(enforcer, user_id)
{
    return (await activeAdministrators(enforcer)).some(({ _id }) => String(_id) !== String(user_id));
}

/** whether one of the subjects of a request (user or app) is an administrator */
async function isRequestedByAdministrator(enforcer, req)
{
    for(let subject of await enforcer.subjectsOf(req))
        if(await enforcer.isAdministrator(subject))
            return true;
    return false;
}

/**
 * the permissions a role assignment grants, as [ { scope, object, action } ] in the scopes they apply to: roles assigned
 * for everything ("*") grant system areas and business areas of all businesses, roles assigned for businesses grant
 * business areas of these businesses only; with effect "deny", the permissions the assignment takes away
 */
async function roleGrants(enforcer, catalog, role_id, scope, ofEffect = "allow")
{
    const { subjectOfRole } = require("./casbin.js");
    const grants = [];

    for(let [ , , object, action, effect ] of await enforcer.getFilteredPolicy(0, subjectOfRole(role_id)))
    {
        const entry = catalog.find(entry => entry.object === object);
        if(effect !== ofEffect || !entry)
            continue;

        if(entry.scope === "system" && scope === "*")
            grants.push({ scope: "system", object, action });
        else if(entry.scope === "business")
            grants.push({ scope: scope === "*" ? "business::*" : scope, object, action });
    }

    return grants;
}

// scopes of single businesses that rules of the given subjects mention; permissions in there may differ from the ones held
// for all businesses, e.g. because of a denial
async function businessScopesOf(enforcer, subjects)
{
    const scopes = [];
    for(let subject of [ "*", ...subjects ])
        scopes.push(...(await enforcer.getFilteredPolicy(0, subject)).map(([ , scope ]) => scope),
            ...(await enforcer.getFilteredGroupingPolicy(0, subject)).map(([ , , scope ]) => scope));
    return [ ...new Set(scopes) ].filter(scope => /^business::[0-9a-f]{24}$/.test(scope));
}

/**
 * throws an error with status 403 unless the requester holds all the given permissions ([ { scope, object, action } ])
 * itself, so that nobody can grant more than they may do; administrators may grant anything
 */
async function assertMayGrant(enforcer, req, grants)
{
    const requesters = await enforcer.subjectsOf(req);

    for(let requester of requesters)
        if(await enforcer.isAdministrator(requester))
            return;

    // access to documents includes their files, unless denied; so nobody can grant it who is denied some of the files
    const highest = classificationActions.at(-1);
    grants = [ ...grants, ...grants.filter(({ object }) => object === "documents").map(({ scope }) => ({ scope, object: CLASSIFIED_FILES, action: highest })) ];

    // who is denied something for a single business does not hold it for all businesses
    const businessScopes = await businessScopesOf(enforcer, requesters);

    for(let grant of grants)
        for(let scope of grant.scope === "business::*" ? [ grant.scope, ...businessScopes ] : [ grant.scope ])
            if(!await enforcer.isAllowedFor(requesters, scope, grant.object, grant.action))
                throw Object.assign(new Error(`permissions can only be granted by someone holding them: ${grant.action} ${grant.object} (${scope})`), { statusCode: 403 });
}

/** whether the requester holds all permissions of the given subject, i.e. gains nothing by acting as that subject */
async function holdsPermissionsOf(enforcer, req, subject)
{
    if(await isRequestedByAdministrator(enforcer, req))
        return true;
    if(await enforcer.isAdministrator(subject))
        return false;

    const requesters = await enforcer.subjectsOf(req);
    const businessScopes = [ "business::*", ...await businessScopesOf(enforcer, [ ...requesters, subject ]) ];

    for(let { scope: kind, object, actions } of await getCatalog())
        for(let scope of kind === "system" ? [ "system" ] : businessScopes)
            for(let action of actions)
                if(await enforcer.enforce(subject, scope, object, action) && !await enforcer.isAllowedFor(requesters, scope, object, action))
                    return false;

    return true;
}

/**
 * validates the role a requester wants to assign to a new subject (e.g. an app being installed) and returns the casbin
 * grouping rule for it; throws an error with a status code if the assignment is invalid or not permitted
 * @param {{ role: string, scope?: string }} assignment scope defaults to all businesses
 */
async function roleAssignmentRule(enforcer, req, subject, { role, scope = "business::*" } = {})
{
    const { Role } = require("../models/role.js"), { ADMIN_ROLE, subjectOfRole } = require("./casbin.js");
    const fail = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };

    if(!role)
        fail(400, "a role needs to be assigned");
    if(!roleScopeRegex.test(scope))
        fail(400, `invalid scope ${scope}`);
    if(role !== "admin" && !(/^[0-9a-f]{24}$/.test(role) && await Role.exists({ _id: role })))
        fail(400, `unknown role ${role}`);

    // only administrators may grant the administrator role
    if(subjectOfRole(role) === ADMIN_ROLE)
    {
        let administrator = false;
        for(let requester of await enforcer.subjectsOf(req))
            administrator ||= await enforcer.isAdministrator(requester);

        if(!administrator)
            fail(403, "only administrators may grant the administrator role");
    }
    else await assertMayGrant(enforcer, req, await roleGrants(enforcer, await getCatalog(), role, scope));

    return [ subject, subjectOfRole(role), scope ];
}

module.exports = { coreCatalog, getCatalog, validatePolicy, evaluate, appObject, activeAdministrators, isRequestedByAdministrator, hasOtherActiveAdministrator, roleScopeRegex, roleAssignmentRule, roleGrants, assertMayGrant, holdsPermissionsOf };
