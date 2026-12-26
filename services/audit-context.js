const { AsyncLocalStorage } = require("node:async_hooks");
const storage = new AsyncLocalStorage();

// resolves who is acting for the remainder of the request (app and/or user) and remembers it for the request's whole
// lifetime, so that code anywhere down the call stack - in particular the audit log - can attribute data changes
// without every function having to be handed the request explicitly
module.exports.middleware = async function(req, _res, next)
{
    // session_id tells which session user_id was resolved from, so that e.g. permission checks can reuse it
    let actor = { app_id: req.auth?.app_id || null, user_id: null, session_id: null };

    try
    {
        if(req.auth?.session_id)
        {
            const { Session } = require("../models/user.js");
            let session = await Session.findOne({ _id: req.auth.session_id }, "user").lean();
            actor.user_id = session?.user || null;
            actor.session_id = req.auth.session_id;
        }
    }
    catch(x) { /* attribution is best effort and must never block the request */ }

    storage.run(actor, next);
};

module.exports.getActor = () => storage.getStore() || { app_id: null, user_id: null, session_id: null };
