// AI agents act with the permissions of their user, but may be misled by the content they read (prompt injection), so
// they are kept from what would let them run code on the server, extend their access or take all data at once; this is
// enforced on the API itself, as agents are free to call it without the tools offered to them

// never available to agents: deciding on executables of apps, full backups
const EXCLUDED = /^\/api\/v1\/(apps\/executable-requests|system\/dumps)(\/|$)/i;

// may only be read by agents: apps (installing one runs its code), users (including their sign-in and access) and roles
const READ_ONLY = /^\/api\/v1\/(apps|users|roles)(\/|$)/i;

/** whether an operation is withheld from AI agents; path is either a request path or a path template of the API */
const isRestrictedForAgents = (method, path) =>
    EXCLUDED.test(path) || (READ_ONLY.test(path) && ![ "GET", "HEAD", "OPTIONS" ].includes(method.toUpperCase()));

/** refuses restricted operations if the request is authenticated by an agent's token */
const middleware = (req, res, next) =>
{
    if(req.auth?.agent && isRestrictedForAgents(req.method, req.originalUrl.split("?")[0]))
        return void res.status(403).send({ error: "permission denied", details: "not available to AI agents" });
    next();
};

module.exports = { isRestrictedForAgents, middleware };
